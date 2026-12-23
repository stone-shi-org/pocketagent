import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentInfo,
  CronJob,
  DocWorkspace,
  PlannerWorkspace,
  WorkspaceEntry,
} from '@pocketagent/protocol';

// Minimal deterministic React hook harness (apps/web runs in Node without jsdom;
// mirrors `SessionRoute.test.tsx`) so we can mount `CronJobEditorPage`, drive
// agent/vault selector `onChange` handlers, and inspect the real payloads sent
// to `useHostApi().createCronJob` / `updateCronJob`.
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
    listAgents: vi.fn(),
    listWorkspaces: vi.fn(),
    listProjects: vi.fn(),
    listPlannerWorkspaces: vi.fn(),
    listDocWorkspaces: vi.fn(),
    listPlannerModels: vi.fn(),
    listPlannerProviders: vi.fn(),
    getCronJob: vi.fn(),
    listCronRuns: vi.fn(),
    createCronJob: vi.fn(),
    updateCronJob: vi.fn(),
    runCronJobNow: vi.fn(),
    deleteCronJob: vi.fn(),
  },
}));

function resetHooks(): void {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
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
      if (idx >= hookState.refs.length) {
        hookState.refs.push({ current: initial });
      }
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
    useCallback: <T,>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookState.memos[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    },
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
}));

import {
  buildCronCreatePayload,
  buildCronDocWorkspaceOptions,
  buildCronUpdatePayload,
  CronJobEditorPage,
  type CronJobFormValues,
} from './CronJobEditorPage.js';
import { CronJobVaultBadge } from './CronJobsPage.js';
import { SelectRowNative } from '../components/SelectRowNative.js';
import { TextRow } from './SettingsPage.js';

interface ReactElLike {
  type: unknown;
  props: Record<string, unknown>;
}

function isEl(node: unknown): node is ReactElLike {
  return Boolean(node) && typeof node === 'object' && 'type' in (node as object) && 'props' in (node as object);
}

function findElements(root: unknown, predicate: (el: ReactElLike) => boolean): ReactElLike[] {
  const matches: ReactElLike[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isEl(node)) return;
    if (predicate(node)) matches.push(node);
    visit(node.props.children);
  };
  visit(root);
  return matches;
}

const SAMPLE_DOC_WORKSPACES: DocWorkspace[] = [
  {
    id: 'vault-1',
    name: 'Knowledge Vault',
    path: '/data/vaults/knowledge',
    createdAt: 1000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: false,
    versionStoreAvailable: true,
    inboxDir: 'inbox',
  },
  {
    id: 'vault-2',
    name: 'Study Notes',
    path: '/data/vaults/study',
    createdAt: 2000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: true,
    versionStoreAvailable: true,
    inboxDir: 'inbox',
  },
  {
    id: 'doc-1',
    name: 'Deal Room',
    path: '/data/docs/deal-room',
    createdAt: 3000,
    kind: 'documents',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: false,
    versionStoreAvailable: true,
    inboxDir: 'inbox',
  },
];

function makeAgentInfo(overrides: Partial<AgentInfo> & { id: string; displayName: string }): AgentInfo {
  return {
    description: overrides.displayName,
    available: true,
    transports: ['structured'],
    defaultTransport: 'structured',
    supportsSkipPermissions: true,
    forcesSkipPermissions: false,
    defaultModel: null,
    defaultEffort: null,
    cachedModels: [],
    staticModels: [],
    providerDisclosure: null,
    lastRefreshAt: null,
    lastRefreshOk: null,
    lastRefreshError: null,
    setupState: 'ready',
    setupDetail: null,
    binOverridden: false,
    lastInstallAt: null,
    lastInstallOk: null,
    lastInstallError: null,
    installedVersion: null,
    latestVersion: null,
    hasUpdate: false,
    resolvedPath: null,
    officialInstall: null,
    otherCopies: [],
    ...overrides,
  };
}

const SAMPLE_AGENTS: AgentInfo[] = [
  makeAgentInfo({
    id: 'claude',
    displayName: 'Claude Code',
    transports: ['structured', 'terminal'],
  }),
  makeAgentInfo({
    id: 'codex',
    displayName: 'Codex',
    transports: ['structured'],
  }),
];

const SAMPLE_WORKSPACES: WorkspaceEntry[] = [
  { path: '/data/repos/app', name: 'app', isRoot: true, isGitRepo: true },
];
const SAMPLE_PLANNER_WORKSPACES: PlannerWorkspace[] = [
  {
    id: 'pw-default',
    name: 'Pocket Agent',
    path: '/var/lib/pocketagent/planner-workspaces/default',
    isDefault: true,
    createdAt: 1000,
    defaultModelId: null,
    memoryEnabled: true,
    lastConsolidatedAt: null,
    mcpEnabled: true,
    identityPrompt: null,
    liveProvider: 'pipeline',
  },
];

const stableOnApiError = vi.fn();
const stableOnOpenSession = vi.fn();
const stableOnOpenChat = vi.fn();

function renderEditor(jobId: string, onDone = vi.fn()): ReactElLike {
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
  const tree = CronJobEditorPage({
    jobId,
    onApiError: stableOnApiError,
    onOpenSession: stableOnOpenSession,
    onOpenChat: stableOnOpenChat,
    onDone,
  }) as unknown as ReactElLike;
  flushEffects();
  return tree;
}

describe('PA-328: CronJobEditorPage vault selector & payloads', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    mockApi.listAgents.mockResolvedValue({ agents: SAMPLE_AGENTS });
    mockApi.listWorkspaces.mockResolvedValue({ workspaces: SAMPLE_WORKSPACES });
    mockApi.listProjects.mockResolvedValue({ projects: [] });
    mockApi.listPlannerWorkspaces.mockResolvedValue({ workspaces: SAMPLE_PLANNER_WORKSPACES });
    mockApi.listDocWorkspaces.mockResolvedValue({ workspaces: SAMPLE_DOC_WORKSPACES });
    mockApi.listPlannerModels.mockResolvedValue({ models: [] });
    mockApi.listPlannerProviders.mockResolvedValue({ providers: [] });
    mockApi.listCronRuns.mockResolvedValue({ runs: [] });
    mockApi.createCronJob.mockResolvedValue({ id: 'job-created' });
    mockApi.updateCronJob.mockResolvedValue({ id: 'job-1' });
  });

  afterEach(() => {
    resetHooks();
  });

  it('groups Notes vaults and Document workspaces and preserves a missing-workspace fallback', () => {
    const opts = buildCronDocWorkspaceOptions(SAMPLE_DOC_WORKSPACES, '');
    expect(opts).toEqual([
      { value: '', label: 'None (unattached)' },
      { value: 'vault-1', label: 'Knowledge Vault', group: 'Notes vaults' },
      { value: 'vault-2', label: 'Study Notes', group: 'Notes vaults' },
      { value: 'doc-1', label: 'Deal Room', group: 'Document workspaces' },
    ]);

    const withMissing = buildCronDocWorkspaceOptions(SAMPLE_DOC_WORKSPACES, 'vault-deleted');
    expect(withMissing[1]).toEqual({
      value: 'vault-deleted',
      label: 'Missing workspace (vault-deleted)',
    });
  });

  it('builds create/update payloads including docWorkspaceId only for pocketagent', () => {
    const base: CronJobFormValues = {
      name: 'Weekly Wiki Lint',
      enabled: true,
      cwd: '/var/lib/pocketagent/planner-workspaces/default',
      agent: 'pocketagent',
      docWorkspaceId: 'vault-1',
      prompt: 'Lint wiki.',
      worktreeMode: 'none',
      model: '',
      effort: '',
      skipPermissions: true,
      overlapPolicy: 'skip',
      retentionDays: 10,
      timeZone: 'UTC',
      schedule: { preset: { every: 'day', hour: 9, minute: 0 } },
    };

    expect(buildCronCreatePayload(base).docWorkspaceId).toBe('vault-1');
    expect(buildCronCreatePayload({ ...base, docWorkspaceId: '' }).docWorkspaceId).toBeUndefined();
    expect(buildCronCreatePayload({ ...base, agent: 'claude' }).docWorkspaceId).toBeUndefined();

    expect(buildCronUpdatePayload(base).docWorkspaceId).toBe('vault-1');
    expect(buildCronUpdatePayload({ ...base, docWorkspaceId: '' }).docWorkspaceId).toBeNull();
    expect(buildCronUpdatePayload({ ...base, agent: 'claude' }).docWorkspaceId).toBeNull();
  });

  it('shows vault selector only for pocketagent, sends docWorkspaceId on create, and clears it when switching agents', async () => {
    const onDone = vi.fn();
    renderEditor('new', onDone);
    await flushMicrotasks();

    // Initial render defaults to structured coding agent (`claude`): vault selector must NOT appear.
    let tree = renderEditor('new', onDone);
    expect(mockApi.listDocWorkspaces).toHaveBeenCalledTimes(1);
    const initialSelects = findElements(tree, (el) => el.type === SelectRowNative);
    expect(
      initialSelects.find((el) => el.props.label === 'Attach Notes vault / document workspace'),
    ).toBeUndefined();

    // Switch Agent to `pocketagent`: vault selector appears with available vaults/doc workspaces.
    const agentSelect = initialSelects.find((el) => el.props.label === 'Agent')!;
    (agentSelect.props.onChange as (v: string) => void)('pocketagent');

    tree = renderEditor('new', onDone);
    let selects = findElements(tree, (el) => el.type === SelectRowNative);
    const vaultSelect = selects.find(
      (el) => el.props.label === 'Attach Notes vault / document workspace',
    );
    expect(vaultSelect).toBeDefined();
    expect(vaultSelect!.props.value).toBe('');
    expect(vaultSelect!.props.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 'vault-1', label: 'Knowledge Vault', group: 'Notes vaults' }),
        expect.objectContaining({ value: 'doc-1', label: 'Deal Room', group: 'Document workspaces' }),
      ]),
    );

    // Fill name, prompt, and select vault-1, then save -> createCronJob receives docWorkspaceId.
    const textRows = findElements(tree, (el) => el.type === TextRow);
    (textRows.find((el) => el.props.label === 'Name')!.props.onChange as (v: string) => void)(
      'Feed Scout',
    );
    (textRows.find((el) => el.props.label === 'Prompt')!.props.onChange as (v: string) => void)(
      'Scout feeds into inbox.',
    );
    (vaultSelect!.props.onChange as (v: string) => void)('vault-1');

    tree = renderEditor('new', onDone);
    const createBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Create job',
    )[0]!;
    await (createBtn.props.onClick as () => Promise<void>)();

    expect(mockApi.createCronJob).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Feed Scout',
        agent: 'pocketagent',
        docWorkspaceId: 'vault-1',
      }),
    );

    // Now switch Agent back to `claude`: selector hides AND docWorkspaceId clears.
    selects = findElements(tree, (el) => el.type === SelectRowNative);
    (selects.find((el) => el.props.label === 'Agent')!.props.onChange as (v: string) => void)(
      'claude',
    );

    tree = renderEditor('new', onDone);
    selects = findElements(tree, (el) => el.type === SelectRowNative);
    expect(
      selects.find((el) => el.props.label === 'Attach Notes vault / document workspace'),
    ).toBeUndefined();

    // Switching back to `pocketagent` confirms the previous vault selection was cleared.
    (selects.find((el) => el.props.label === 'Agent')!.props.onChange as (v: string) => void)(
      'pocketagent',
    );
    tree = renderEditor('new', onDone);
    const reopenedVaultSelect = findElements(tree, (el) => el.type === SelectRowNative).find(
      (el) => el.props.label === 'Attach Notes vault / document workspace',
    );
    expect(reopenedVaultSelect?.props.value).toBe('');
  });

  it('hydrates docWorkspaceId on edit, sends updated docWorkspaceId in PATCH, and clears on switch to coding agent', async () => {
    const existingJob: CronJob = {
      id: 'job-1',
      name: 'Study Nudge',
      enabled: true,
      cronExpr: '0 9 * * *',
      timeZone: 'UTC',
      schedule: { kind: 'preset', preset: { every: 'day', hour: 9, minute: 0 } },
      cwd: SAMPLE_PLANNER_WORKSPACES[0]!.path,
      workspaceLabel: 'Pocket Agent',
      agent: 'pocketagent',
      agentDisplayName: 'Pocket Agent',
      docWorkspaceId: 'vault-1',
      docWorkspaceName: 'Knowledge Vault',
      worktreeMode: 'none',
      model: null,
      skipPermissionsEnabled: true,
      prompt: 'Send daily study nudge.',
      overlapPolicy: 'skip',
      retentionDays: 10,
      createdAt: 1000,
      updatedAt: 1000,
      nextRunAt: 2000,
      lastRunAt: null,
      lastError: null,
      lastRunStatus: null,
    };
    mockApi.getCronJob.mockResolvedValue(existingJob);

    const onDone = vi.fn();
    renderEditor('job-1', onDone);
    await flushMicrotasks();

    let tree = renderEditor('job-1', onDone);
    let selects = findElements(tree, (el) => el.type === SelectRowNative);
    const vaultSelect = selects.find(
      (el) => el.props.label === 'Attach Notes vault / document workspace',
    );
    expect(vaultSelect?.props.value).toBe('vault-1');

    // Switch vault to vault-2 and save PATCH.
    (vaultSelect!.props.onChange as (v: string) => void)('vault-2');
    tree = renderEditor('job-1', onDone);
    let saveBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Save changes',
    )[0]!;
    await (saveBtn.props.onClick as () => Promise<void>)();

    expect(mockApi.updateCronJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        agent: 'pocketagent',
        docWorkspaceId: 'vault-2',
      }),
    );

    // Switch Agent to claude and save PATCH -> docWorkspaceId cleared to null.
    selects = findElements(tree, (el) => el.type === SelectRowNative);
    (selects.find((el) => el.props.label === 'Agent')!.props.onChange as (v: string) => void)(
      'claude',
    );
    tree = renderEditor('job-1', onDone);
    saveBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Save changes',
    )[0]!;
    await (saveBtn.props.onClick as () => Promise<void>)();

    expect(mockApi.updateCronJob).toHaveBeenLastCalledWith(
      'job-1',
      expect.objectContaining({
        agent: 'claude',
        docWorkspaceId: null,
      }),
    );
  });
});

describe('PA-328: CronJobVaultBadge', () => {
  it('renders a compact vault badge when docWorkspaceId is set, flags missing vaults, and hides when unset', () => {
    const attachedHtml = renderToStaticMarkup(
      <CronJobVaultBadge job={{ docWorkspaceId: 'vault-1', docWorkspaceName: 'Knowledge Vault' }} />,
    );
    expect(attachedHtml).toContain('cron-vault-badge');
    expect(attachedHtml).toContain('Knowledge Vault');
    expect(attachedHtml).not.toContain('cron-vault-badge--missing');

    const missingHtml = renderToStaticMarkup(
      <CronJobVaultBadge job={{ docWorkspaceId: 'vault-gone', docWorkspaceName: null }} />,
    );
    expect(missingHtml).toContain('cron-vault-badge--missing');
    expect(missingHtml).toContain('Missing vault');

    const unattachedHtml = renderToStaticMarkup(
      <CronJobVaultBadge job={{ docWorkspaceId: null, docWorkspaceName: null }} />,
    );
    expect(unattachedHtml).toBe('');
  });
});
