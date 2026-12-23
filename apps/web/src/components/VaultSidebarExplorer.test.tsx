import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultInfo, VaultConfigResponse } from '@pocketagent/protocol';

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Verifies that the Knowledge Hub
 * virtual entry (`__knowledge__`, `data-virtual-entry="knowledge"`) is hidden
 * by default when `knowledge.enabled` is false/absent and appears directly
 * below Calendar when `knowledge.enabled === true`.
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
    getVaultTree: vi.fn(),
    listDocWorkspaceTrash: vi.fn(),
    getVaultTags: vi.fn(),
    getVaultConfig: vi.fn(),
    getVaultIcons: vi.fn(),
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
    useLayoutEffect: () => undefined,
  };
});

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
  useHostEndpoint: () => ({ id: 'local', basePath: '' }),
}));

vi.mock('../notes/useVaultEvents.js', () => ({
  useVaultEvents: () => undefined,
}));

vi.mock('../notes/vault-icons-store.js', () => ({
  useVaultIcons: () => ({ iconsData: null, refresh: vi.fn() }),
}));

import { VaultSidebarExplorer } from './VaultSidebarExplorer.js';

function makeVault(): NoteVaultInfo {
  return {
    id: 'vault-sb-1',
    name: 'Studio Vault',
    path: '/data/vaults/studio',
    workspaceLabel: '~/vaults/studio',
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

function makeConfig(enabled: boolean): VaultConfigResponse {
  return {
    vaultId: 'vault-sb-1',
    exists: true,
    version: 'cfg-sb-1',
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
      },
    },
  };
}

describe('VaultSidebarExplorer Knowledge Hub virtual entry (PA-332)', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    mockApi.getVaultTree.mockResolvedValue({ entries: [], truncated: false });
    mockApi.listDocWorkspaceTrash.mockResolvedValue({ entries: [] });
    mockApi.getVaultTags.mockResolvedValue({ tags: [] });
  });

  afterEach(() => {
    resetHooks();
  });

  it('hides Knowledge Hub by default when knowledge.enabled is false', async () => {
    mockApi.getVaultConfig.mockResolvedValue(makeConfig(false));
    const props = {
      vault: makeVault(),
      selectedPath: null,
      onSelectNote: vi.fn(),
      onApiError: vi.fn(),
    };
    hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
    VaultSidebarExplorer(props);
    flushEffects();
    await flushMicrotasks();

    hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
    const html = renderToStaticMarkup(VaultSidebarExplorer(props));
    expect(html).toContain('data-virtual-entry="calendar"');
    expect(html).not.toContain('data-virtual-entry="knowledge"');
    expect(html).not.toContain('Knowledge Hub');
  });

  it('shows Knowledge Hub directly below Calendar when knowledge.enabled is true', async () => {
    mockApi.getVaultConfig.mockResolvedValue(makeConfig(true));
    const props = {
      vault: makeVault(),
      selectedPath: '__knowledge__',
      onSelectNote: vi.fn(),
      onApiError: vi.fn(),
    };
    hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
    VaultSidebarExplorer(props);
    flushEffects();
    await flushMicrotasks();

    hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
    const html = renderToStaticMarkup(VaultSidebarExplorer(props));
    const calIdx = html.indexOf('data-virtual-entry="calendar"');
    const khIdx = html.indexOf('data-virtual-entry="knowledge"');
    expect(calIdx).toBeGreaterThan(-1);
    expect(khIdx).toBeGreaterThan(calIdx);
    expect(html).toContain('Knowledge Hub');
  });
});
