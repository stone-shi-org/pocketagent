import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInfo, NoteVaultInfo } from '@pocketagent/protocol';

/**
 * PA-332 (Review round 1): Unit tests verifying that `VaultChatPanel` strictly
 * routes worktree lint prompts (`targetKind: 'coding'`, `targetCwd: <worktree>`)
 * to a structured coding-agent session whose `cwd` is the lint worktree (never
 * to a Pocket Agent chat on the main vault, whose file tools refuse `.worktrees/`),
 * and that clicking the "Lint in worktree" quick-action chip invokes
 * `onStartWorktreeLint`.
 */

interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState, mockApi, capturedPanes } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as EffectEntry[],
    memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
    cursor: { state: 0, ref: 0, effect: 0, memo: 0 },
  },
  mockApi: {
    listVaultChats: vi.fn(),
    listAgents: vi.fn(),
    listPlannerWorkspaces: vi.fn(),
    listPlannerModels: vi.fn(),
    listPlannerProviders: vi.fn(),
    createSession: vi.fn(),
    createPlannerChat: vi.fn(),
    getVault: vi.fn(),
  },
  capturedPanes: {
    agentProps: [] as Array<Record<string, unknown>>,
    plannerProps: [] as Array<Record<string, unknown>>,
  },
}));

function resetHooks(): void {
  for (const eff of hookState.effects) eff.cleanup?.();
  hookState.states = [];
  hookState.refs = [];
  hookState.effects = [];
  hookState.memos = [];
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
  capturedPanes.agentProps = [];
  capturedPanes.plannerProps = [];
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

vi.mock('./AgentPane.js', () => ({
  AgentPane: (props: Record<string, unknown>) => {
    capturedPanes.agentProps.push(props);
    return (
      <div
        data-testid="mock-agent-pane"
        data-session-id={String(props.sessionId ?? '')}
        data-has-prompt={props.pendingQuestionPrompt ? 'true' : 'false'}
      />
    );
  },
}));

vi.mock('./PlannerChatPane.js', () => ({
  PlannerChatPane: (props: Record<string, unknown>) => {
    capturedPanes.plannerProps.push(props);
    return (
      <div
        data-testid="mock-planner-pane"
        data-chat-id={String(props.chatId ?? '')}
        data-has-prompt={props.pendingQuestionPrompt ? 'true' : 'false'}
      />
    );
  },
}));

vi.mock('./ChatPreviewPane.js', () => ({
  ChatPreviewPane: () => <div data-testid="mock-preview-pane" />,
}));

import { VaultChatPanel, type VaultChatPanelProps } from './VaultChatPanel.js';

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
    id: 'vault-k1',
    name: 'ML Studio',
    path: '/data/vaults/ml',
    workspaceLabel: '~/vaults/ml',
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

function makeClaudeAgent(available = true): AgentInfo {
  return {
    id: 'claude',
    displayName: 'Claude Code',
    description: 'Anthropic coding agent',
    available,
    transports: ['structured'],
    supportsSkipPermissions: true,
    cachedModels: [],
    defaultModel: 'claude-sonnet-4-5',
    defaultEffort: null,
  } as unknown as AgentInfo;
}

function renderPanel(props: VaultChatPanelProps): JSX.Element {
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
  return VaultChatPanel(props);
}

function makeBaseProps(overrides: Partial<VaultChatPanelProps> = {}): VaultChatPanelProps {
  return {
    vault: makeVault(),
    vaultFiles: ['wiki/index.md'],
    noteContext: {
      notePath: 'wiki/index.md',
      includeNotePath: true,
      selection: null,
      includeSelection: false,
    },
    knowledgeEnabled: true,
    onDismissNoteChip: vi.fn(),
    onDismissSelectionChip: vi.fn(),
    onRestoreNoteChip: vi.fn(),
    panelVisible: true,
    activeChatStore: { load: () => null, save: vi.fn() },
    onVaultUpdated: vi.fn(),
    onOpenNote: vi.fn(),
    onOpenDiff: vi.fn(),
    onOpenFullSession: vi.fn(),
    onOpenFullPlannerChat: vi.fn(),
    onClose: vi.fn(),
    onApiError: vi.fn(),
    ...overrides,
  };
}

describe('VaultChatPanel Knowledge worktree lint routing (PA-332)', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    mockApi.listVaultChats.mockResolvedValue({
      codingChats: [],
      plannerChats: [
        {
          id: 'p-main-1',
          workspaceId: 'pws-1',
          workspaceName: 'Default',
          docWorkspaceId: 'vault-k1',
          title: 'Main Vault Pocket Chat',
          createdAt: 1_700_000_000_000,
          lastActivityAt: 1_700_000_100_000,
          pinned: false,
        },
      ],
    });
    mockApi.listAgents.mockResolvedValue({ agents: [makeClaudeAgent(true)] });
    mockApi.listPlannerWorkspaces.mockResolvedValue({
      workspaces: [{ id: 'pws-1', name: 'Default', path: '/data/planner/default', isDefault: true }],
    });
    mockApi.listPlannerModels.mockResolvedValue({ models: [] });
    mockApi.listPlannerProviders.mockResolvedValue({ providers: [] });
    mockApi.createSession.mockResolvedValue({
      id: 'sess-wt-lint-1',
      cwd: '/data/vaults/ml/.worktrees/wiki-lint-2026-12-22',
      agent: 'claude',
      transport: 'structured',
    });
  });

  afterEach(() => {
    resetHooks();
  });

  it('launches a structured coding-agent session in the lint worktree cwd and never sends the lint prompt to Pocket Agent', async () => {
    const worktreeCwd = '/data/vaults/ml/.worktrees/wiki-lint-2026-12-22';
    const lintPrompt = {
      seq: 1,
      questionId: 'knowledge:1',
      prompt: 'Run a wiki lint pass inside worktree `wiki-lint-2026-12-22`.',
      mode: 'prefill' as const,
      targetKind: 'coding' as const,
      targetCwd: worktreeCwd,
    };

    // Start with a Pocket Agent chat already open so we prove Pocket Agent is NOT given the coding prompt.
    const props = makeBaseProps({
      activeChatStore: { load: () => ({ kind: 'pocket', chatId: 'p-main-1' }), save: vi.fn() },
      pendingQuestionPrompt: lintPrompt,
    });

    // Initial render while catalogs/chats are loading: PlannerChatPane MUST receive `null` for `pendingQuestionPrompt`.
    const initialTree = renderPanel(props);
    const initialHtml = renderToStaticMarkup(initialTree);
    expect(initialHtml).toContain('data-testid="mock-planner-pane"');
    expect(initialHtml).toContain('data-has-prompt="false"');

    // Run effects so `listVaultChats` and `listAgents` settle.
    flushEffects();
    await flushMicrotasks();

    // Re-render & flush effects now that chats and catalogs are loaded -> creates coding session in worktree cwd.
    renderPanel(props);
    flushEffects();
    await flushMicrotasks();

    expect(mockApi.createPlannerChat).not.toHaveBeenCalled();
    expect(mockApi.createSession).toHaveBeenCalledTimes(1);
    expect(mockApi.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'claude',
        cwd: worktreeCwd,
        transport: 'structured',
        skipPermissions: false,
      }),
    );

    // Final render mounts AgentPane for `sess-wt-lint-1` with the prefill prompt delivered to it.
    const finalTree = renderPanel(props);
    const finalHtml = renderToStaticMarkup(finalTree);
    expect(finalHtml).toContain('data-active-chat-kind="coding-session"');
    expect(finalHtml).toContain(`data-active-chat-cwd="${worktreeCwd}"`);
    expect(finalHtml).toContain('data-testid="mock-agent-pane"');
    expect(finalHtml).toContain('data-session-id="sess-wt-lint-1"');
    expect(finalHtml).toContain('data-has-prompt="true"');
    expect(capturedPanes.plannerProps.every((p) => p.pendingQuestionPrompt === null)).toBe(true);
  });

  it('reuses an existing live coding session at the lint worktree cwd instead of spawning a duplicate', async () => {
    const worktreeCwd = '/data/vaults/ml/.worktrees/wiki-lint-2026-12-22';
    mockApi.listVaultChats.mockResolvedValue({
      codingChats: [
        {
          id: 'c-existing-wt',
          sessionId: 'sess-existing-wt',
          conversationId: null,
          title: 'Existing Lint Session',
          agent: 'claude',
          agentDisplayName: 'Claude Code',
          updatedAt: 1_700_000_200_000,
          live: true,
          resuming: false,
          pinned: false,
          cwd: worktreeCwd,
          worktreeBranch: 'wiki-lint-2026-12-22',
        },
      ],
      plannerChats: [],
    });

    const props = makeBaseProps({
      pendingQuestionPrompt: {
        seq: 2,
        questionId: 'knowledge:2',
        prompt: 'Lint wiki in worktree',
        mode: 'prefill',
        targetKind: 'coding',
        targetCwd: worktreeCwd,
      },
    });

    renderPanel(props);
    flushEffects();
    await flushMicrotasks();

    renderPanel(props);
    flushEffects();
    await flushMicrotasks();

    expect(mockApi.createSession).not.toHaveBeenCalled();
    const finalHtml = renderToStaticMarkup(renderPanel(props));
    expect(finalHtml).toContain('data-session-id="sess-existing-wt"');
    expect(finalHtml).toContain('data-has-prompt="true"');
  });

  it('invokes onStartWorktreeLint when clicking the "Lint in worktree" quick-action chip, and falls back to coding New Chat if no coding agent is available', async () => {
    const onStartWorktreeLint = vi.fn().mockResolvedValue(undefined);
    const props = makeBaseProps({ onStartWorktreeLint });

    const tree = renderPanel(props);
    const lintChip = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'vault-chat-knowledge-chip-lint',
    );
    expect(lintChip).toBeTruthy();
    (lintChip!.props!.onClick as () => void)();
    expect(onStartWorktreeLint).toHaveBeenCalledTimes(1);
    expect(mockApi.createPlannerChat).not.toHaveBeenCalled();

    // Now simulate no available coding agent -> falls back to New Chat coding launcher targeted at the worktree cwd.
    resetHooks();
    vi.clearAllMocks();
    mockApi.listVaultChats.mockResolvedValue({ codingChats: [], plannerChats: [] });
    mockApi.listAgents.mockResolvedValue({ agents: [makeClaudeAgent(false)] });
    mockApi.listPlannerWorkspaces.mockResolvedValue({ workspaces: [] });
    mockApi.listPlannerModels.mockResolvedValue({ models: [] });
    mockApi.listPlannerProviders.mockResolvedValue({ providers: [] });

    const worktreeCwd = '/data/vaults/ml/.worktrees/wiki-lint-2026-12-22';
    const noAgentProps = makeBaseProps({
      pendingQuestionPrompt: {
        seq: 3,
        questionId: 'knowledge:3',
        prompt: 'Lint wiki in worktree',
        mode: 'prefill',
        targetKind: 'coding',
        targetCwd: worktreeCwd,
      },
    });

    renderPanel(noAgentProps);
    flushEffects();
    await flushMicrotasks();

    renderPanel(noAgentProps);
    flushEffects();
    await flushMicrotasks();

    expect(mockApi.createSession).not.toHaveBeenCalled();
    expect(mockApi.createPlannerChat).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(renderPanel(noAgentProps));
    expect(html).toContain('data-testid="vault-chat-target-cwd"');
    expect(html).toContain(worktreeCwd);
  });
});
