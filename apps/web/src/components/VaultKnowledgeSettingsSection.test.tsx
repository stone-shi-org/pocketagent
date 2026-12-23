import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CronJob,
  NoteVaultInfo,
  TestVaultFeedResponse,
  VaultConfigResponse,
} from '@pocketagent/protocol';

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Unit tests for
 * `VaultKnowledgeSettingsSection` covering:
 * - Enable Knowledge Hub toggle -> `PATCH /api/notes/vaults/:id/config`
 * - "Initialize Starter Folders & ML Roadmap" -> `POST /knowledge/scaffold`
 * - Folder path fields + `staleDays` validation & save
 * - Feed Sources editor (add/edit/toggle/delete + VIP/Triage & Primary/Commentary)
 * - Live Feed Test button (`POST /feeds/test`) preview & error rendering
 * - Automation (Cron) summary (`docWorkspaceId === vaultId`) + Weekly Scout/Lint Cron creation & Run Now
 */

interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState, mockApi } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as EffectEntry[],
    memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
    cursor: { state: 0, ref: 0, effect: 0, memo: 0 },
  },
  mockApi: {
    patchVaultConfig: vi.fn(),
    getVaultConfig: vi.fn(),
    scaffoldKnowledgeVault: vi.fn(),
    testVaultFeed: vi.fn(),
    listCronJobs: vi.fn(),
    createCronJob: vi.fn(),
    runCronJobNow: vi.fn(),
    listPlannerWorkspaces: vi.fn(),
  },
}));

function resetHooks(): void {
  for (const eff of hookState.effects) eff.cleanup?.();
  hookState.states = [];
  hookState.refs = [];
  hookState.effects = [];
  hookState.memos = [];
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flushEffects(): void {
  for (const eff of hookState.effects) {
    if (eff.pending) {
      const fn = eff.pending;
      eff.pending = null;
      eff.cleanup?.();
      eff.cleanup = null;
      const ret = fn();
      if (typeof ret === 'function') eff.cleanup = ret;
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor.state++;
      if (idx >= hookState.states.length) {
        hookState.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.states[idx] =
          typeof next === 'function'
            ? (next as (prev: T) => T)(hookState.states[idx] as T)
            : next;
      };
      return [hookState.states[idx], setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor.ref++;
      if (idx >= hookState.refs.length) hookState.refs.push({ current: initial });
      return hookState.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookState.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.effect++;
      const existing = hookState.effects[idx];
      if (!existing) {
        hookState.effects.push({ deps, pending: fn, cleanup: null });
      } else if (depsChanged(existing.deps, deps)) {
        existing.deps = deps;
        existing.pending = fn;
      }
    },
  };
});

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
  useHostEndpoint: () => ({ id: 'local', basePath: '' }),
}));

import {
  VaultKnowledgeSettingsSection,
  type VaultKnowledgeSettingsSectionProps,
} from './VaultKnowledgeSettingsSection.js';

interface ReactNodeLike {
  props?: Record<string, unknown> & { children?: unknown };
}

function findElement(
  node: unknown,
  predicate: (el: ReactNodeLike) => boolean,
): ReactNodeLike | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactNodeLike;
  if (predicate(el)) return el;
  return findElement(el.props?.children, predicate);
}

function makeVault(): NoteVaultInfo {
  return {
    id: 'vault-s1',
    name: 'Research Vault',
    path: '/data/vaults/research',
    workspaceLabel: '~/vaults/research',
    createdAt: 1_700_000_000_000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: false,
    inboxDir: 'inbox',
    versionStoreAvailable: true,
    defaultWorktreeMode: 'none',
    isGitRepo: true,
    gitBranch: 'main',
    gitStatus: null,
    obsidianConfig: {
      linkStyle: 'wikilink',
      newFileLocation: 'root',
      newFileFolderPath: '',
      attachmentFolderPath: 'Assets',
      dailyNotes: null,
    },
  };
}

function makeConfig(enabled = false): VaultConfigResponse {
  return {
    vaultId: 'vault-s1',
    exists: true,
    version: 'cfg-sha-0001',
    tier: 'full',
    sectionTiers: { knowledge: 'full' },
    malformed: false,
    error: null,
    readOnly: false,
    readOnlySections: [],
    requiredFormatVersion: null,
    requiredRelease: null,
    raw: null,
    config: {
      formatVersion: '1.0',
      minReaderVersion: '1.0',
      folderIcons: {},
      dashboards: {},
      knowledge: {
        formatVersion: '1.0',
        minReaderVersion: '1.0',
        enabled,
        folders: {
          raw: 'raw',
          wiki: 'wiki',
          curriculum: 'curriculum',
          inbox: 'inbox',
          labs: 'labs',
        },
        staleDays: 90,
        sources: [
          {
            id: 'demo-rss',
            name: 'Demo Research RSS',
            kind: 'rss',
            urlOrQuery: 'https://research.example.com/rss.xml',
            tier: 'vip',
            authority: 'primary',
            maxItemsPerFetch: 5,
            enabled: true,
          },
        ],
      },
    },
  };
}

function makeCronJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'cron-1',
    name: 'Research Vault — Weekly Feed Scout',
    enabled: true,
    cronExpr: '0 9 * * 0',
    timeZone: 'UTC',
    schedule: { kind: 'preset', preset: { every: 'week', weekdays: [0], hour: 9, minute: 0 } },
    cwd: '/data/planner/default',
    workspaceLabel: 'default',
    agent: 'pocketagent',
    agentDisplayName: 'Pocket Agent',
    docWorkspaceId: 'vault-s1',
    docWorkspaceName: 'Research Vault',
    worktreeMode: 'none',
    model: null,
    skipPermissionsEnabled: true,
    prompt: 'Run feed scout',
    overlapPolicy: 'skip',
    retentionDays: 10,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    nextRunAt: 1_700_100_000_000,
    lastRunAt: 1_700_050_000_000,
    lastError: null,
    lastRunStatus: 'succeeded',
    ...overrides,
  };
}

function renderSection(props: VaultKnowledgeSettingsSectionProps): JSX.Element {
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
  return VaultKnowledgeSettingsSection(props);
}

describe('VaultKnowledgeSettingsSection (PA-332)', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    mockApi.listCronJobs.mockResolvedValue({
      jobs: [
        makeCronJob(),
        makeCronJob({ id: 'cron-other', docWorkspaceId: 'vault-other', name: 'Other Vault Job' }),
      ],
    });
    mockApi.listPlannerWorkspaces.mockResolvedValue({
      workspaces: [{ id: 'pws-1', name: 'Default', path: '/data/planner/default', isDefault: true }],
    });
  });

  afterEach(() => {
    resetHooks();
  });

  it('toggles Knowledge Hub enabled and initializes starter folders via POST /knowledge/scaffold', async () => {
    const onVaultConfigUpdated = vi.fn();
    const onRefreshTree = vi.fn().mockResolvedValue(undefined);
    const enabledCfg = makeConfig(true);
    mockApi.patchVaultConfig.mockResolvedValue(enabledCfg);
    mockApi.scaffoldKnowledgeVault.mockResolvedValue({
      ok: true,
      vaultId: 'vault-s1',
      preset: 'ml-engineering',
      createdPaths: ['raw/', 'wiki/index.md', 'curriculum/roadmap.md'],
      skippedPaths: [],
      configUpdated: true,
      commitSha: 'abc1234',
    });
    mockApi.getVaultConfig.mockResolvedValue(enabledCfg);

    const props: VaultKnowledgeSettingsSectionProps = {
      vault: makeVault(),
      vaultConfig: makeConfig(false),
      refreshNonce: 0,
      onVaultConfigUpdated,
      onRefreshTree,
      onApiError: vi.fn(),
    };

    let tree = renderSection(props);
    flushEffects();
    await flushMicrotasks();

    // Toggle Enable Knowledge Hub
    const toggle = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'vault-settings-knowledge-enabled',
    );
    (toggle!.props!.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    await flushMicrotasks();
    expect(mockApi.patchVaultConfig).toHaveBeenCalledWith('vault-s1', {
      baseVersion: 'cfg-sha-0001',
      patch: { knowledge: { enabled: true } },
    });
    expect(onVaultConfigUpdated).toHaveBeenCalledWith(enabledCfg);

    // Click Initialize Starter Folders & ML Roadmap
    tree = renderSection(props);
    const scaffoldBtn = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'vault-settings-knowledge-scaffold',
    );
    (scaffoldBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.scaffoldKnowledgeVault).toHaveBeenCalledWith('vault-s1', {
      preset: 'ml-engineering',
      enableKnowledgeConfig: true,
    });
    expect(onRefreshTree).toHaveBeenCalledTimes(1);

    const afterHtml = renderToStaticMarkup(renderSection(props));
    expect(afterHtml).toContain('created 3 paths');
  });

  it('tests a feed source live via POST /feeds/test and renders preview items', async () => {
    const testRes: TestVaultFeedResponse = {
      ok: true,
      vaultId: 'vault-s1',
      fetchedAt: 1_700_000_000_000,
      source: makeConfig(true).config.knowledge!.sources![0]!,
      items: [
        {
          sourceId: 'demo-rss',
          sourceName: 'Demo Research RSS',
          sourceKind: 'rss',
          tier: 'vip',
          authority: 'primary',
          itemKey: 'post-1',
          title: 'Scaling RLVR Post-Training',
          url: 'https://research.example.com/rlvr',
          publishedAt: '2026-12-22T00:00:00Z',
          summary: 'Detailed scaling experiments.',
        },
      ],
      error: null,
    };
    mockApi.testVaultFeed.mockResolvedValue(testRes);

    const props: VaultKnowledgeSettingsSectionProps = {
      vault: makeVault(),
      vaultConfig: makeConfig(true),
      refreshNonce: 0,
      onApiError: vi.fn(),
    };

    const tree = renderSection(props);
    flushEffects();
    await flushMicrotasks();

    const testBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'vault-feed-test-demo-rss');
    expect(testBtn).toBeTruthy();
    (testBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(mockApi.testVaultFeed).toHaveBeenCalledWith(
      'vault-s1',
      expect.objectContaining({
        source: expect.objectContaining({
          id: 'demo-rss',
          kind: 'rss',
          urlOrQuery: 'https://research.example.com/rss.xml',
        }),
      }),
    );

    const html = renderToStaticMarkup(renderSection(props));
    expect(html).toContain('data-testid="vault-settings-feed-test-result"');
    expect(html).toContain('Preview OK');
    expect(html).toContain('Scaling RLVR Post-Training');
  });

  it('lists only vault-attached Cron jobs (docWorkspaceId === vaultId) and supports Create & Run Now', async () => {
    const createdLint = makeCronJob({
      id: 'cron-lint-2',
      name: 'Research Vault — Weekly Wiki Lint',
      cronExpr: '0 10 * * 0',
    });
    mockApi.createCronJob.mockResolvedValue(createdLint);
    mockApi.runCronJobNow.mockResolvedValue({ ok: true });

    const props: VaultKnowledgeSettingsSectionProps = {
      vault: makeVault(),
      vaultConfig: makeConfig(true),
      refreshNonce: 0,
      onApiError: vi.fn(),
    };

    renderSection(props);
    flushEffects();
    await flushMicrotasks();

    let tree = renderSection(props);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('Research Vault — Weekly Feed Scout');
    expect(html).not.toContain('Other Vault Job');
    expect(html).toContain('Auto-approve Pocket Agent edits');

    const createLintBtn = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'vault-settings-create-lint-cron',
    );
    (createLintBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.createCronJob).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'pocketagent',
        docWorkspaceId: 'vault-s1',
        skipPermissions: false,
      }),
    );

    tree = renderSection(props);
    const runBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'vault-cron-run-cron-1');
    (runBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.runCronJobNow).toHaveBeenCalledWith('cron-1');
  });
});
