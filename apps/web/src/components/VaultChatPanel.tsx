import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  chatDotState,
  KNOWLEDGE_STUDIO_STARTER_PROMPTS,
  plannerChatDotLabel,
  plannerChatDotState,
  type AgentInfo,
  type ChatDotState,
  type CoderPadStatusSummary,
  type DetectedBrowserQuestion,
  type EffortLevel,
  type NoteAnnotation,
  type NoteVaultCodingChat,
  type NoteVaultInfo,
  type PlannerChat,
  type PlannerModel,
  type PlannerProvider,
  type PlannerWorkspace,
  type VaultKnowledgeFolders,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { agentIconName } from '../agent/agent-icon.js';
import { isInstallable } from '../agent/agent-setup.js';
import { toPlannerModelInfos } from '../agent/planner-models.js';
import { resolveCurrentModel } from '../agent/transcript.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import {
  loadVaultActiveChat,
  saveVaultActiveChat,
  type VaultActiveChatRef,
} from '../notes/chat-panel-pref.js';
import { buildKnowledgeChatQuickActions } from '../notes/knowledge-helpers.js';
import type { ActiveNoteContext } from '../notes/note-context.js';
import type { ChangedFileDiffTarget } from '../notes/turn-changed-files.js';
import { AgentPane } from './AgentPane.js';
import { AgentSetupDialog } from './AgentSetupDialog.js';
import { ChatPreviewPane } from './ChatPreviewPane.js';
import { ChatStatusDot } from './ChatStatusDot.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { DetectedQuestionChips } from './DetectedQuestionChips.js';
import { Icon } from './Icon.js';
import { PlannerChatPane } from './PlannerChatPane.js';
import {
  effortLabel,
  type PendingInlineImageAttachment,
  type PendingQuestionPrompt,
} from './PromptBox.js';
import { SelectorRow, type SelectorOption } from './SelectorRow.js';
import { formatRelative } from './StatusBadge.js';

export const VAULT_STARTER_PROMPTS: readonly { label: string; prompt: string }[] = [
  {
    label: 'Summarize note',
    prompt: 'Summarize the current note and list any key action items.',
  },
  {
    label: 'Tighten wording',
    prompt: 'Tighten and clarify the wording of the current note while preserving its meaning and structure.',
  },
  {
    label: 'Find related notes',
    prompt: 'Search this vault for related notes and suggest wikilinks to connect them.',
  },
  {
    label: 'Draft outline',
    prompt: 'Draft a clear outline to expand the current note.',
  },
];

const DOT_PRIORITY: Record<ChatDotState, number> = {
  approval: 0,
  running: 1,
  unread: 2,
  idle: 3,
};

export function highestDotState(states: readonly (ChatDotState | null)[]): ChatDotState | null {
  let best: ChatDotState | null = null;
  for (const s of states) {
    if (!s) continue;
    if (!best || DOT_PRIORITY[s] < DOT_PRIORITY[best]) {
      best = s;
    }
  }
  return best;
}

/**
 * PA-191: Computes the vault panel's aggregate status dot. `livePaneDot` only
 * applies while a pane is actually mounted (`view === 'chat' && hasActiveChat`),
 * so unmounting a pane or returning to the chat list never leaves a stale dot.
 */
export function computeVaultAggregateDot(
  rowDots: readonly (ChatDotState | null)[],
  view: 'list' | 'chat' | 'new',
  hasActiveChat: boolean,
  livePaneDot: ChatDotState | null,
): ChatDotState | null {
  const effectiveLiveDot = view === 'chat' && hasActiveChat ? livePaneDot : null;
  return highestDotState([...rowDots, effectiveLiveDot]);
}

/**
 * PA-191: Determines whether promoting the panel's current chat to a full tab
 * can proceed and which full-view target it opens. When a target is returned,
 * `VaultChatPanel` detaches the side-panel pane first so two copies of the same
 * session/chat are never mounted simultaneously.
 */
export function resolvePromoteToFullTab(
  activeChat: VaultActiveChatRef | null,
  hasOpenFullSession: boolean,
): { kind: 'pocket'; chatId: string } | { kind: 'coding-session'; sessionId: string } | null {
  if (!activeChat) return null;
  if (activeChat.kind === 'pocket') {
    return { kind: 'pocket', chatId: activeChat.chatId };
  }
  if (activeChat.kind === 'coding-session' && hasOpenFullSession) {
    return { kind: 'coding-session', sessionId: activeChat.sessionId };
  }
  return null;
}

export type UnifiedVaultChatRow =
  | {
      kind: 'coding';
      id: string;
      title: string;
      updatedAt: number;
      dot: ChatDotState | null;
      chat: NoteVaultCodingChat;
    }
  | {
      kind: 'pocket';
      id: string;
      title: string;
      updatedAt: number;
      dot: ChatDotState | null;
      chat: PlannerChat;
    };

export type VaultRemovedChatTarget =
  | { kind: 'pocket'; chatId: string }
  | { kind: 'coding'; sessionId?: string | null; conversationId?: string | null };

export type VaultChatRowClosePlan =
  | { action: 'remove-now' }
  | {
      action: 'confirm';
      title: string;
      body: string;
      confirmLabel: string;
      stopFirst: boolean;
    };

export function vaultChatTargetOf(row: UnifiedVaultChatRow): VaultRemovedChatTarget {
  if (row.kind === 'pocket') {
    return { kind: 'pocket', chatId: row.chat.id };
  }
  return {
    kind: 'coding',
    sessionId: row.chat.sessionId,
    conversationId: row.chat.conversationId,
  };
}

export function isVaultChatActiveOrLive(row: UnifiedVaultChatRow): boolean {
  if (row.kind === 'pocket') {
    return row.dot === 'running' || row.dot === 'approval';
  }
  return Boolean(row.chat.live || row.chat.resuming);
}

/**
 * Decides whether closing a vault chat row can happen immediately or requires
 * a confirmation dialog (live/active agent or pinned chat).
 */
export function planVaultChatClose(row: UnifiedVaultChatRow): VaultChatRowClosePlan {
  if (row.kind === 'pocket') {
    if (isVaultChatActiveOrLive(row)) {
      return {
        action: 'confirm',
        title: 'Close active chat?',
        body: `"${row.title}" is currently active. Stop and delete it from this vault? The transcript stays on disk.`,
        confirmLabel: 'Close chat',
        stopFirst: false,
      };
    }
    if (row.chat.pinned) {
      return {
        action: 'confirm',
        title: 'Delete pinned chat?',
        body: `"${row.title}" is pinned. Delete it anyway?`,
        confirmLabel: 'Delete',
        stopFirst: false,
      };
    }
    return { action: 'remove-now' };
  }

  if (row.chat.live || row.chat.resuming) {
    return {
      action: 'confirm',
      title: 'Stop and close agent?',
      body: `"${row.title}" is currently running. Stop the agent session and remove it from this list? The transcript stays on disk.`,
      confirmLabel: 'Stop & close',
      stopFirst: true,
    };
  }
  if (row.chat.pinned) {
    return {
      action: 'confirm',
      title: 'Remove pinned chat?',
      body: `"${row.title}" is pinned. Remove it from the list anyway?`,
      confirmLabel: 'Remove',
      stopFirst: false,
    };
  }
  return { action: 'remove-now' };
}

/**
 * Bulk "Clear" only removes finished/idle, unpinned chats so running agents
 * and pinned chats are never interrupted unexpectedly.
 */
export function isVaultChatClearable(row: UnifiedVaultChatRow): boolean {
  if (row.chat.pinned) return false;
  return !isVaultChatActiveOrLive(row);
}

export function matchesActiveVaultChat(
  activeChat: VaultActiveChatRef | null,
  target: VaultRemovedChatTarget,
): boolean {
  if (!activeChat) return false;
  if (target.kind === 'pocket') {
    return activeChat.kind === 'pocket' && activeChat.chatId === target.chatId;
  }
  if (activeChat.kind === 'coding-session') {
    return Boolean(target.sessionId) && activeChat.sessionId === target.sessionId;
  }
  if (activeChat.kind === 'coding-preview') {
    return Boolean(target.conversationId) && activeChat.conversationId === target.conversationId;
  }
  return false;
}

const STOP_THEN_REMOVE_RETRY_DELAYS_MS = [120, 200, 300, 400, 500, 500, 500] as const;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface VaultChatPanelProps {
  vault: NoteVaultInfo;
  vaultFiles: readonly string[];
  noteContext: ActiveNoteContext;
  onDismissNoteChip: () => void;
  onDismissSelectionChip: () => void;
  onRestoreNoteChip: () => void;
  /** PA-191: notified when a prompt is sent so one-shot note selection chips clear. */
  onPromptSent?: () => void;
  /** PA-285: exported ink PNG to attach as inline image in the active chat composer. */
  pendingInlineImage?: PendingInlineImageAttachment | null;
  onConsumePendingInlineImage?: (seq: number) => void;
  /** Live CoderPad.io context & detected spoken question chips. */
  coderpadContext?: CoderPadStatusSummary | null;
  detectedQuestions?: readonly DetectedBrowserQuestion[];
  onAnswerDetectedQuestion?: (question: DetectedBrowserQuestion) => void;
  onDismissDetectedQuestion?: (questionId: string) => void;
  pendingQuestionPrompt?: PendingQuestionPrompt | null;
  onConsumePendingQuestionPrompt?: (seq: number) => void;
  /** PA-332: Opt-in Knowledge Studio quick-action chips (`knowledge.enabled === true`). */
  knowledgeEnabled?: boolean;
  knowledgeFolders?: Partial<VaultKnowledgeFolders> | null;
  /**
   * PA-332: Creates/reuses `.worktrees/wiki-lint-<date>` and opens a coding-agent
   * session rooted at that worktree (invoked by the "Lint in worktree" chip).
   */
  onStartWorktreeLint?: () => Promise<void> | void;
  /** True only when the vault tab is active AND the chat panel is visible. */
  panelVisible: boolean;
  /** Triggered by Vault Actions or worktree buttons to open New Chat in a specific mode. */
  launchRequest?: { kind: 'coding' | 'pocket'; seq: number; cwd?: string } | null;
  /**
   * PA-263: Optional custom persistence for the panel's selected chat.
   * Breakout windows supply a store backed by `pocketagent:breakout:<host>:<vault>`
   * so breakout active-chat selection stays isolated from `chat-panel-pref`.
   */
  activeChatStore?: {
    load: () => VaultActiveChatRef | null;
    save: (next: VaultActiveChatRef | null) => void;
  };
  onVaultUpdated: (vault: NoteVaultInfo) => void;
  onOpenNote: (relPath: string, heading?: string | null) => void;
  onOpenDiff: (target: ChangedFileDiffTarget) => void;
  /** PA-284: Notes annotations Ask AI → Annotate callbacks. */
  activeNotePath?: string | null;
  onAnnotationsChanged?: () => void;
  onFocusAnnotation?: (ann: NoteAnnotation) => void;
  onOpenFullSession?: (sessionId: string) => void;
  onOpenFullPlannerChat: (chatId: string) => void;
  /** Called after a chat is closed/deleted so the host shell can close any matching open tab. */
  onChatRemoved?: (target: VaultRemovedChatTarget) => void;
  onClose: () => void;
  /** PA-201: Hide the inline close X when hosted inside the floating window (which has its own minimize header). */
  hideCloseButton?: boolean;
  onTurnComplete?: () => void;
  onUndoTurnCompleted?: () => void;
  onDotStateChange?: (dot: ChatDotState | null) => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-191 (Notes 4): Right-hand side panel (and phone full-screen sheet) inside
 * `NotesVaultPage`. Lists this vault's structured coding-agent sessions and
 * Pocket Agent chats, embeds a composer-style New Chat launcher (no terminal
 * transport), and mounts the shared `AgentPane` / `ChatPreviewPane` /
 * `PlannerChatPane` components directly.
 */
export function VaultChatPanel({
  vault,
  vaultFiles,
  noteContext,
  onDismissNoteChip,
  onDismissSelectionChip,
  onRestoreNoteChip,
  onPromptSent,
  pendingInlineImage = null,
  onConsumePendingInlineImage,
  coderpadContext = null,
  detectedQuestions,
  onAnswerDetectedQuestion,
  onDismissDetectedQuestion,
  pendingQuestionPrompt = null,
  onConsumePendingQuestionPrompt,
  knowledgeEnabled = false,
  knowledgeFolders = null,
  onStartWorktreeLint,
  panelVisible,
  launchRequest = null,
  activeChatStore,
  onVaultUpdated,
  onOpenNote,
  onOpenDiff,
  activeNotePath = null,
  onAnnotationsChanged,
  onFocusAnnotation,
  onOpenFullSession,
  onOpenFullPlannerChat,
  onChatRemoved,
  onClose,
  hideCloseButton = false,
  onTurnComplete,
  onUndoTurnCompleted,
  onDotStateChange,
  onApiError,
}: VaultChatPanelProps): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();

  const loadStoredActiveChat = useCallback(
    () => (activeChatStore ? activeChatStore.load() : loadVaultActiveChat(endpoint.id, vault.id)),
    [activeChatStore, endpoint.id, vault.id],
  );
  const saveStoredActiveChat = useCallback(
    (next: VaultActiveChatRef | null) => {
      if (activeChatStore) {
        activeChatStore.save(next);
      } else {
        saveVaultActiveChat(endpoint.id, vault.id, next);
      }
    },
    [activeChatStore, endpoint.id, vault.id],
  );

  const [activeChat, setActiveChatState] = useState<VaultActiveChatRef | null>(() =>
    loadStoredActiveChat(),
  );
  const [view, setView] = useState<'list' | 'chat' | 'new'>(() =>
    loadStoredActiveChat() ? 'chat' : 'list',
  );
  const [filter, setFilter] = useState<'all' | 'coding' | 'pocket'>('all');

  // Vault chat lists
  const [codingChats, setCodingChats] = useState<NoteVaultCodingChat[]>([]);
  const [plannerChats, setPlannerChats] = useState<PlannerChat[]>([]);
  const [loadingChats, setLoadingChats] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  // Live status override from the currently mounted pane so dot updates immediately
  const [livePaneDot, setLivePaneDot] = useState<ChatDotState | null>(null);

  // New Chat launcher state
  const [newKind, setNewKind] = useState<'coding' | 'pocket'>('coding');
  const [targetCwd, setTargetCwd] = useState<string>(vault.path);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [codingModel, setCodingModel] = useState<string>('');
  const [codingEffort, setCodingEffort] = useState<EffortLevel | null>(null);
  const [skipPermissions, setSkipPermissions] = useState(false);
  const [setupAgentId, setSetupAgentId] = useState<string | null>(null);

  const [plannerWorkspaces, setPlannerWorkspaces] = useState<PlannerWorkspace[]>([]);
  const [plannerModels, setPlannerModels] = useState<PlannerModel[]>([]);
  const [plannerProviders, setPlannerProviders] = useState<PlannerProvider[]>([]);
  const [selectedPlannerWorkspaceId, setSelectedPlannerWorkspaceId] = useState<string>('');
  const [selectedPlannerModelId, setSelectedPlannerModelId] = useState<string>('');
  const [togglingAutoApprove, setTogglingAutoApprove] = useState(false);

  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [catalogsLoaded, setCatalogsLoaded] = useState(false);
  const sessionCwdByIdRef = useRef<Map<string, string>>(new Map());
  const [localQuickPrompt, setLocalQuickPrompt] = useState<PendingQuestionPrompt | null>(null);
  const localQuickPromptSeqRef = useRef(0);
  // If a newer prompt arrives from the parent (e.g., Health tab "Run AI Lint in Worktree"),
  // clear any unconsumed local chip prompt so the parent request takes precedence.
  const prevParentPromptSeqRef = useRef<number | null>(pendingQuestionPrompt?.seq ?? null);
  useEffect(() => {
    const nextSeq = pendingQuestionPrompt?.seq ?? null;
    if (nextSeq !== prevParentPromptSeqRef.current) {
      prevParentPromptSeqRef.current = nextSeq;
      if (nextSeq !== null) setLocalQuickPrompt(null);
    }
  }, [pendingQuestionPrompt?.seq]);
  const effectivePendingQuestionPrompt = localQuickPrompt ?? pendingQuestionPrompt;
  const handleConsumeEffectiveQuestionPrompt = useCallback(
    (seq: number) => {
      if (localQuickPrompt && localQuickPrompt.seq === seq) {
        setLocalQuickPrompt(null);
      } else {
        onConsumePendingQuestionPrompt?.(seq);
      }
    },
    [localQuickPrompt, onConsumePendingQuestionPrompt],
  );
  const knowledgeQuickActions = useMemo(
    () =>
      knowledgeEnabled
        ? buildKnowledgeChatQuickActions({
            activeNotePath: activeNotePath ?? noteContext.notePath,
            folders: knowledgeFolders,
          })
        : [],
    [knowledgeEnabled, activeNotePath, noteContext.notePath, knowledgeFolders],
  );
  const effectiveStarterPrompts = useMemo(
    () => (knowledgeEnabled ? KNOWLEDGE_STUDIO_STARTER_PROMPTS : VAULT_STARTER_PROMPTS),
    [knowledgeEnabled],
  );
  const handleSelectKnowledgeQuickAction = useCallback(
    (actionId: string, prompt: string) => {
      if (actionId === 'lint') {
        if (!vault.isGitRepo) {
          setListError(
            'Worktree lint requires a git-backed vault so changes can be reviewed before merging.',
          );
          return;
        }
        if (onStartWorktreeLint) {
          setLocalQuickPrompt(null);
          void Promise.resolve(onStartWorktreeLint()).catch((err) => {
            onApiError(err);
            setListError(err instanceof ApiError ? err.message : 'Could not launch worktree lint.');
          });
          return;
        }
      }
      // Negative sequence numbers stay disjoint from parent `pendingQuestionPrompt.seq` (1, 2, ...).
      const seq = -(++localQuickPromptSeqRef.current);
      setLocalQuickPrompt({
        seq,
        questionId: `knowledge-quick:${actionId}:${seq}`,
        prompt,
        mode: 'prefill',
        targetKind: actionId === 'lint' ? 'coding' : 'pocket',
      });
    },
    [vault.isGitRepo, onStartWorktreeLint, onApiError],
  );
  const [removingIds, setRemovingIds] = useState<Set<string>>(() => new Set());
  const [confirmClose, setConfirmClose] = useState<{
    rowId: string;
    target: VaultRemovedChatTarget;
    plan: Extract<VaultChatRowClosePlan, { action: 'confirm' }>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [clearingFinished, setClearingFinished] = useState(false);

  const setActiveChat = useCallback(
    (next: VaultActiveChatRef | null) => {
      setActiveChatState(next);
      saveStoredActiveChat(next);
      setLivePaneDot(null);
    },
    [saveStoredActiveChat],
  );

  const activeChatKey =
    activeChat === null
      ? null
      : activeChat.kind === 'pocket'
        ? `pocket:${activeChat.chatId}`
        : activeChat.kind === 'coding-session'
          ? `coding-session:${activeChat.sessionId}`
          : `coding-preview:${activeChat.conversationId}`;

  // PA-191: Reset `livePaneDot` whenever the active pane unmounts (switching
  // back to the list, opening New Chat, or switching to a different chat).
  useEffect(() => {
    setLivePaneDot(null);
  }, [view, activeChatKey]);

  // PA-191: Keep latest vault flags fresh when opening the New Chat launcher
  // (e.g. if `autoApproveEdits` was toggled from a full-page chat or another device),
  // while ignoring stale responses that started before a newer local toggle.
  const vaultRef = useRef(vault);
  vaultRef.current = vault;
  const vaultMutationGenRef = useRef(0);
  const prevVaultAutoRef = useRef<{ id: string; autoApproveEdits: boolean; versionStoreAvailable: boolean }>({
    id: vault.id,
    autoApproveEdits: vault.autoApproveEdits,
    versionStoreAvailable: vault.versionStoreAvailable,
  });
  if (
    prevVaultAutoRef.current.id !== vault.id ||
    prevVaultAutoRef.current.autoApproveEdits !== vault.autoApproveEdits ||
    prevVaultAutoRef.current.versionStoreAvailable !== vault.versionStoreAvailable
  ) {
    prevVaultAutoRef.current = {
      id: vault.id,
      autoApproveEdits: vault.autoApproveEdits,
      versionStoreAvailable: vault.versionStoreAvailable,
    };
    vaultMutationGenRef.current += 1;
  }

  useEffect(() => {
    if (view !== 'new' || !panelVisible) return;
    let cancelled = false;
    const reqGen = vaultMutationGenRef.current;
    void api
      .getVault(vault.id)
      .then((fresh) => {
        if (!cancelled && reqGen === vaultMutationGenRef.current) onVaultUpdated(fresh);
      })
      .catch(() => {
        // Non-fatal refresh.
      });
    return () => {
      cancelled = true;
    };
  }, [api, view, panelVisible, vault.id, onVaultUpdated]);

  const handleDocWorkspaceSynced = useCallback(
    (info: { autoApproveEdits: boolean; versionStoreAvailable: boolean }) => {
      const cur = vaultRef.current;
      if (
        cur.autoApproveEdits === info.autoApproveEdits &&
        cur.versionStoreAvailable === info.versionStoreAvailable
      ) {
        return;
      }
      onVaultUpdated({
        ...cur,
        autoApproveEdits: info.autoApproveEdits,
        versionStoreAvailable: info.versionStoreAvailable,
      });
    },
    [onVaultUpdated],
  );

  // Re-initialize active chat when switching vaults
  useEffect(() => {
    const stored = loadStoredActiveChat();
    setActiveChatState(stored);
    setView(stored ? 'chat' : 'list');
    setTargetCwd(vault.path);
    setLivePaneDot(null);
  }, [loadStoredActiveChat, vault.path]);

  // Honor external launch requests (e.g. Vault Actions -> New coding/Pocket chat)
  const [lastLaunchSeq, setLastLaunchSeq] = useState(0);
  useEffect(() => {
    if (!launchRequest || launchRequest.seq === lastLaunchSeq) return;
    setLastLaunchSeq(launchRequest.seq);
    setNewKind(launchRequest.kind);
    setTargetCwd(launchRequest.cwd ?? vault.path);
    setSkipPermissions(false);
    setCreateError(null);
    setView('new');
  }, [launchRequest, lastLaunchSeq, vault.path]);

  const refreshChats = useCallback(async () => {
    try {
      const res = await api.listVaultChats(vault.id);
      setCodingChats(res.codingChats);
      setPlannerChats(res.plannerChats);
      setListError(null);
    } catch (err) {
      onApiError(err);
      setListError(err instanceof ApiError ? err.message : 'Could not load vault chats.');
    } finally {
      setLoadingChats(false);
    }
  }, [api, vault.id, onApiError]);

  useEffect(() => {
    setLoadingChats(true);
    void refreshChats();
  }, [refreshChats]);

  useEffect(() => {
    if (!panelVisible) return;
    const timer = setInterval(() => {
      void refreshChats();
    }, 5000);
    return () => clearInterval(timer);
  }, [panelVisible, refreshChats]);

  // Fetch agent + planner catalogs when New Chat view is opened (or eagerly once)
  const refreshCatalogs = useCallback(async () => {
    try {
      const [agentsRes, pwRes, pmRes, ppRes] = await Promise.all([
        api.listAgents(),
        api.listPlannerWorkspaces().catch(() => ({ workspaces: [] as PlannerWorkspace[] })),
        api.listPlannerModels().catch(() => ({ models: [] as PlannerModel[] })),
        api.listPlannerProviders().catch(() => ({ providers: [] as PlannerProvider[] })),
      ]);
      setAgents(agentsRes.agents);
      setPlannerWorkspaces(pwRes.workspaces);
      setPlannerModels(pmRes.models);
      setPlannerProviders(ppRes.providers);

      const structuredAgents = agentsRes.agents.filter(
        (a) => a.id !== 'shell' && a.transports.includes('structured'),
      );
      setSelectedAgentId((prev) => {
        if (prev && structuredAgents.some((a) => a.id === prev)) return prev;
        return structuredAgents.find((a) => a.available)?.id ?? structuredAgents[0]?.id ?? '';
      });
      setSelectedPlannerWorkspaceId((prev) => {
        if (prev && pwRes.workspaces.some((w) => w.id === prev)) return prev;
        return pwRes.workspaces.find((w) => w.isDefault)?.id ?? pwRes.workspaces[0]?.id ?? '';
      });
    } catch {
      // Non-fatal until user tries to create a chat.
    } finally {
      setCatalogsLoaded(true);
    }
  }, [api]);

  useEffect(() => {
    void refreshCatalogs();
  }, [refreshCatalogs]);

  // Keep coding model & effort seeded from selected agent's cached defaults
  const structuredAgents = useMemo(
    () => agents.filter((a) => a.id !== 'shell' && a.transports.includes('structured')),
    [agents],
  );
  const selectedAgent = useMemo(
    () => structuredAgents.find((a) => a.id === selectedAgentId) ?? null,
    [structuredAgents, selectedAgentId],
  );
  useEffect(() => {
    setSkipPermissions(false);
    if (!selectedAgent) {
      setCodingModel('');
      setCodingEffort(null);
      return;
    }
    const resolved = resolveCurrentModel(selectedAgent.cachedModels, selectedAgent.defaultModel);
    setCodingModel(resolved?.value ?? '');
    setCodingEffort(selectedAgent.defaultEffort ?? null);
  }, [selectedAgent]);

  // Keep Pocket Agent model seeded from chosen Pocket Agent's default
  const selectedPlannerWorkspace = useMemo(
    () => plannerWorkspaces.find((w) => w.id === selectedPlannerWorkspaceId) ?? null,
    [plannerWorkspaces, selectedPlannerWorkspaceId],
  );
  const plannerModelInfos = useMemo(
    () => toPlannerModelInfos(plannerModels, plannerProviders, { includeImageModels: true }),
    [plannerModels, plannerProviders],
  );
  useEffect(() => {
    const def = selectedPlannerWorkspace?.defaultModelId;
    if (def && plannerModelInfos.some((m) => m.value === def)) {
      setSelectedPlannerModelId(def);
    } else {
      setSelectedPlannerModelId(
        plannerModelInfos.find((m) => !m.imageOnly)?.value ?? plannerModelInfos[0]?.value ?? '',
      );
    }
  }, [selectedPlannerWorkspace, plannerModelInfos]);

  // Unified sorted chat list
  const unifiedRows = useMemo<UnifiedVaultChatRow[]>(() => {
    const rows: UnifiedVaultChatRow[] = [];
    for (const c of codingChats) {
      rows.push({
        kind: 'coding',
        id: `coding:${c.id}`,
        title: c.title,
        updatedAt: c.updatedAt,
        dot: chatDotState(c),
        chat: c,
      });
    }
    for (const p of plannerChats) {
      rows.push({
        kind: 'pocket',
        id: `pocket:${p.id}`,
        title: p.title ?? 'Untitled chat',
        updatedAt: p.lastActivityAt,
        dot: plannerChatDotState(p),
        chat: p,
      });
    }
    rows.sort((a, b) => {
      const aRank = a.dot ? DOT_PRIORITY[a.dot] : 4;
      const bRank = b.dot ? DOT_PRIORITY[b.dot] : 4;
      if (aRank !== bRank) return aRank - bRank;
      return b.updatedAt - a.updatedAt;
    });
    return rows;
  }, [codingChats, plannerChats]);

  const filteredRows = useMemo(() => {
    if (filter === 'all') return unifiedRows;
    return unifiedRows.filter((r) => r.kind === filter);
  }, [unifiedRows, filter]);

  const clearableRows = useMemo(
    () => filteredRows.filter(isVaultChatClearable),
    [filteredRows],
  );

  const activeRow = useMemo(() => {
    if (!activeChat) return null;
    return (
      unifiedRows.find((row) => matchesActiveVaultChat(activeChat, vaultChatTargetOf(row))) ?? null
    );
  }, [unifiedRows, activeChat]);

  const aggregateDot = useMemo(
    () =>
      computeVaultAggregateDot(
        unifiedRows.map((r) => r.dot),
        view,
        activeChat !== null,
        livePaneDot,
      ),
    [unifiedRows, view, activeChat, livePaneDot],
  );

  useEffect(() => {
    onDotStateChange?.(aggregateDot);
  }, [onDotStateChange, aggregateDot]);

  // Dot for *other* chats in this vault when viewing one chat (so approvals elsewhere stay visible)
  const otherChatDot = useMemo(() => {
    if (!activeChat) return null;
    const states: (ChatDotState | null)[] = [];
    for (const row of unifiedRows) {
      if (
        row.kind === 'coding' &&
        activeChat.kind === 'coding-session' &&
        row.chat.sessionId === activeChat.sessionId
      ) {
        continue;
      }
      if (
        row.kind === 'coding' &&
        activeChat.kind === 'coding-preview' &&
        row.chat.conversationId === activeChat.conversationId
      ) {
        continue;
      }
      if (
        row.kind === 'pocket' &&
        activeChat.kind === 'pocket' &&
        row.chat.id === activeChat.chatId
      ) {
        continue;
      }
      states.push(row.dot);
    }
    return highestDotState(states);
  }, [unifiedRows, activeChat]);

  const openChatRow = useCallback(
    (row: UnifiedVaultChatRow): void => {
      if (row.kind === 'pocket') {
        setActiveChat({ kind: 'pocket', chatId: row.chat.id });
        setView('chat');
        return;
      }
      if (row.chat.sessionId) {
        setActiveChat({ kind: 'coding-session', sessionId: row.chat.sessionId });
        setView('chat');
        return;
      }
      if (row.chat.conversationId) {
        setActiveChat({
          kind: 'coding-preview',
          conversationId: row.chat.conversationId,
          cwd: row.chat.cwd,
        });
        setView('chat');
      }
    },
    [setActiveChat],
  );

  const handleToggleAutoApprove = async (next: boolean): Promise<void> => {
    if (togglingAutoApprove || !vault.versionStoreAvailable) return;
    setTogglingAutoApprove(true);
    setCreateError(null);
    vaultMutationGenRef.current += 1;
    try {
      const updated = await api.updateVault(vault.id, { autoApproveEdits: next });
      vaultMutationGenRef.current += 1;
      onVaultUpdated(updated);
    } catch (err) {
      onApiError(err);
      setCreateError(err instanceof ApiError ? err.message : 'Could not update auto-approve setting.');
    } finally {
      setTogglingAutoApprove(false);
    }
  };

  const selectedCodingModelInfo = selectedAgent
    ? resolveCurrentModel(selectedAgent.cachedModels, codingModel)
    : null;
  const showCodingModelPicker = Boolean(selectedAgent && selectedAgent.cachedModels.length > 0);
  const showCodingEffortPicker = Boolean(
    showCodingModelPicker && selectedCodingModelInfo?.supportsEffort === true,
  );

  const codingAgentOptions = useMemo<SelectorOption[]>(
    () =>
      structuredAgents.map((a) => {
        const canInstall = isInstallable(a.id);
        return {
          value: a.id,
          label: a.displayName,
          detail: a.available
            ? a.description
            : canInstall
              ? 'Not installed — tap to install'
              : 'Not available on this host',
          disabled: !a.available && !canInstall,
        };
      }),
    [structuredAgents],
  );

  const codingModelOptions = useMemo<SelectorOption[]>(
    () =>
      (selectedAgent?.cachedModels ?? []).map((m) => ({
        value: m.value,
        label: m.displayName,
        detail: m.description || undefined,
      })),
    [selectedAgent],
  );

  const codingEffortOptions = useMemo<SelectorOption[]>(() => {
    const levels = selectedCodingModelInfo?.supportedEffortLevels ?? [];
    return [
      { value: '__default__', label: 'Default' },
      ...levels.map((l) => ({ value: l, label: effortLabel(l) })),
    ];
  }, [selectedCodingModelInfo]);

  const plannerWorkspaceOptions = useMemo<SelectorOption[]>(
    () =>
      plannerWorkspaces.map((w) => ({
        value: w.id,
        label: w.name,
        detail: w.isDefault ? 'Default Pocket Agent' : undefined,
      })),
    [plannerWorkspaces],
  );

  const plannerModelOptions = useMemo<SelectorOption[]>(
    () =>
      plannerModelInfos.map((m) => ({
        value: m.value,
        label: m.displayName,
        detail: m.group || m.description || undefined,
      })),
    [plannerModelInfos],
  );

  const handleStartCodingChat = async (): Promise<void> => {
    if (!selectedAgent || !selectedAgent.available || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api.createSession({
        agent: selectedAgent.id,
        cwd: targetCwd,
        cols: 80,
        rows: 24,
        // Panel invariant (PA-191): terminal transport is never offered here.
        transport: 'structured',
        skipPermissions: selectedAgent.supportsSkipPermissions ? skipPermissions : false,
        ...(codingModel ? { model: codingModel } : {}),
        ...(showCodingEffortPicker && codingEffort !== null ? { effort: codingEffort } : {}),
      });
      sessionCwdByIdRef.current.set(created.id, created.cwd || targetCwd);
      setActiveChat({ kind: 'coding-session', sessionId: created.id });
      setView('chat');
      setSkipPermissions(false);
      void refreshChats();
    } catch (err) {
      onApiError(err);
      setCreateError(err instanceof ApiError ? err.message : 'Could not start coding session.');
    } finally {
      setCreating(false);
    }
  };

  const handleStartPocketChat = async (): Promise<void> => {
    if (creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api.createPlannerChat({
        ...(selectedPlannerWorkspaceId ? { workspaceId: selectedPlannerWorkspaceId } : {}),
        docWorkspaceId: vault.id,
        ...(selectedPlannerModelId ? { modelId: selectedPlannerModelId } : {}),
      });
      setActiveChat({ kind: 'pocket', chatId: created.id });
      setView('chat');
      void refreshChats();
    } catch (err) {
      onApiError(err);
      setCreateError(err instanceof ApiError ? err.message : 'Could not start Pocket Agent chat.');
    } finally {
      setCreating(false);
    }
  };

  const handleCodingStatusChange = useCallback(
    (info: { awaitingApproval: boolean; busy: boolean; status: string }) => {
      if (info.awaitingApproval) setLivePaneDot('approval');
      else if (info.busy) setLivePaneDot('running');
      else if (info.status === 'running' || info.status === 'starting') setLivePaneDot('idle');
      else setLivePaneDot(null);
    },
    [],
  );

  const handlePocketStatusChange = useCallback(
    (info: { awaitingApproval: boolean; busy: boolean; waiting?: boolean }) => {
      if (info.awaitingApproval) setLivePaneDot('approval');
      else if (info.busy || info.waiting) setLivePaneDot('running');
      else setLivePaneDot(null);
    },
    [],
  );

  const handlePaneTurnComplete = useCallback(() => {
    void refreshChats();
    onTurnComplete?.();
  }, [refreshChats, onTurnComplete]);

  // PA-285: When an exported diagram/sketch PNG arrives while showing the chat
  // list, switch into the active or most-recent chat so `PromptBox` attaches it
  // immediately (or open New Chat when the vault has no chats yet).
  const lastAutoOpenedImageSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!pendingInlineImage || pendingInlineImage.seq === lastAutoOpenedImageSeqRef.current) return;
    if (view === 'chat' && activeChat) {
      lastAutoOpenedImageSeqRef.current = pendingInlineImage.seq;
      return;
    }
    if (loadingChats) return;
    lastAutoOpenedImageSeqRef.current = pendingInlineImage.seq;
    if (activeChat) {
      setView('chat');
      return;
    }
    const latest = unifiedRows[0];
    if (latest) {
      openChatRow(latest);
    } else {
      setView('new');
    }
  }, [pendingInlineImage, view, activeChat, loadingChats, unifiedRows, openChatRow]);

  const activeCodingCwd = useMemo<string | null>(() => {
    if (!activeChat) return null;
    if (activeChat.kind === 'coding-preview') return activeChat.cwd;
    if (activeChat.kind === 'coding-session') {
      const cached = sessionCwdByIdRef.current.get(activeChat.sessionId);
      if (cached) return cached;
      const found = codingChats.find((c) => c.sessionId === activeChat.sessionId);
      return found?.cwd ?? null;
    }
    return null;
  }, [activeChat, codingChats]);

  // Only deliver a targeted prompt to the pane that satisfies its `targetKind`
  // and `targetCwd` constraints (e.g., never deliver a `.worktrees/wiki-lint-*`
  // coding prompt to a Pocket Agent chat attached to the main vault).
  const promptForCodingPane = useMemo<PendingQuestionPrompt | null>(() => {
    if (!effectivePendingQuestionPrompt) return null;
    if (effectivePendingQuestionPrompt.targetKind === 'pocket') return null;
    if (
      effectivePendingQuestionPrompt.targetKind === 'coding' &&
      effectivePendingQuestionPrompt.targetCwd &&
      activeCodingCwd !== effectivePendingQuestionPrompt.targetCwd
    ) {
      return null;
    }
    return effectivePendingQuestionPrompt;
  }, [effectivePendingQuestionPrompt, activeCodingCwd]);

  const promptForPocketPane = useMemo<PendingQuestionPrompt | null>(() => {
    if (!effectivePendingQuestionPrompt) return null;
    if (effectivePendingQuestionPrompt.targetKind === 'coding') return null;
    return effectivePendingQuestionPrompt;
  }, [effectivePendingQuestionPrompt]);

  // When a detected question chip or Knowledge Studio quick action arrives,
  // route to the matching chat kind & working directory:
  // - `targetKind === 'coding'` (e.g. worktree wiki lint): reuse or create a
  //   structured coding-agent session in `targetCwd` (never a Pocket Agent chat,
  //   since Pocket Agent tools refuse `.worktrees/` paths), falling back to the
  //   New Chat coding launcher pre-targeted at `targetCwd` if no agent is ready.
  // - `targetKind === 'pocket'` / untargeted: reuse or create a Pocket Agent
  //   chat attached to this vault.
  const lastAutoOpenedQuestionSeqRef = useRef<number>(0);
  useEffect(() => {
    if (
      !effectivePendingQuestionPrompt ||
      effectivePendingQuestionPrompt.seq === lastAutoOpenedQuestionSeqRef.current
    ) {
      return;
    }

    const desiredKind = effectivePendingQuestionPrompt.targetKind;
    const desiredCwd = effectivePendingQuestionPrompt.targetCwd ?? vault.path;

    if (desiredKind === 'coding') {
      if (
        view === 'chat' &&
        activeChat?.kind === 'coding-session' &&
        (!effectivePendingQuestionPrompt.targetCwd || activeCodingCwd === desiredCwd)
      ) {
        lastAutoOpenedQuestionSeqRef.current = effectivePendingQuestionPrompt.seq;
        return;
      }
      if (loadingChats || !catalogsLoaded) return;
      lastAutoOpenedQuestionSeqRef.current = effectivePendingQuestionPrompt.seq;

      const existingLive = codingChats.find(
        (c) =>
          Boolean(c.sessionId) &&
          (c.live || c.resuming) &&
          c.cwd === desiredCwd,
      );
      if (existingLive?.sessionId) {
        sessionCwdByIdRef.current.set(existingLive.sessionId, existingLive.cwd);
        setActiveChat({ kind: 'coding-session', sessionId: existingLive.sessionId });
        setView('chat');
        return;
      }

      const chosenAgent =
        (selectedAgent?.available ? selectedAgent : null) ??
        structuredAgents.find((a) => a.available) ??
        null;
      if (!chosenAgent) {
        setNewKind('coding');
        setTargetCwd(desiredCwd);
        setCreateError(null);
        setView('new');
        return;
      }

      const resolvedModel = resolveCurrentModel(chosenAgent.cachedModels, chosenAgent.defaultModel);
      void api
        .createSession({
          agent: chosenAgent.id,
          cwd: desiredCwd,
          cols: 80,
          rows: 24,
          transport: 'structured',
          skipPermissions: false,
          ...(resolvedModel?.value ? { model: resolvedModel.value } : {}),
          ...(chosenAgent.defaultEffort ? { effort: chosenAgent.defaultEffort } : {}),
        })
        .then((created) => {
          sessionCwdByIdRef.current.set(created.id, created.cwd || desiredCwd);
          setActiveChat({ kind: 'coding-session', sessionId: created.id });
          setView('chat');
          void refreshChats();
        })
        .catch((err) => {
          onApiError(err);
          setNewKind('coding');
          setTargetCwd(desiredCwd);
          setCreateError(
            err instanceof ApiError ? err.message : 'Could not start coding session in worktree.',
          );
          setView('new');
        });
      return;
    }

    if (view === 'chat' && activeChat) {
      if (desiredKind !== 'pocket' || activeChat.kind === 'pocket') {
        lastAutoOpenedQuestionSeqRef.current = effectivePendingQuestionPrompt.seq;
        return;
      }
    }
    if (loadingChats) return;
    lastAutoOpenedQuestionSeqRef.current = effectivePendingQuestionPrompt.seq;
    if (activeChat && (desiredKind !== 'pocket' || activeChat.kind === 'pocket')) {
      setView('chat');
      return;
    }
    const latestPocket = plannerChats[0];
    if (latestPocket) {
      setActiveChat({ kind: 'pocket', chatId: latestPocket.id });
      setView('chat');
      return;
    }
    if (desiredKind !== 'pocket') {
      const latestAny = unifiedRows[0];
      if (latestAny) {
        openChatRow(latestAny);
        return;
      }
    }
    void api
      .createPlannerChat({
        ...(selectedPlannerWorkspaceId ? { workspaceId: selectedPlannerWorkspaceId } : {}),
        docWorkspaceId: vault.id,
        ...(selectedPlannerModelId ? { modelId: selectedPlannerModelId } : {}),
      })
      .then((created) => {
        setActiveChat({ kind: 'pocket', chatId: created.id });
        setView('chat');
        void refreshChats();
      })
      .catch((err) => {
        onApiError(err);
        setView('new');
      });
  }, [
    effectivePendingQuestionPrompt,
    view,
    activeChat,
    activeCodingCwd,
    loadingChats,
    catalogsLoaded,
    codingChats,
    structuredAgents,
    selectedAgent,
    plannerChats,
    unifiedRows,
    openChatRow,
    api,
    vault.id,
    vault.path,
    selectedPlannerWorkspaceId,
    selectedPlannerModelId,
    setActiveChat,
    refreshChats,
    onApiError,
  ]);

  const handlePaneBack = useCallback(() => {
    setActiveChat(null);
    setView('list');
    void refreshChats();
  }, [setActiveChat, refreshChats]);

  const removeVaultChatTarget = useCallback(
    async (
      target: VaultRemovedChatTarget,
      opts?: { stopFirst?: boolean; rowId?: string },
    ): Promise<boolean> => {
      const rowId = opts?.rowId;
      if (rowId) {
        setRemovingIds((prev) => {
          const next = new Set(prev);
          next.add(rowId);
          return next;
        });
      }
      setListError(null);
      try {
        if (target.kind === 'pocket') {
          await api.deletePlannerChat(target.chatId);
          setPlannerChats((prev) => prev.filter((c) => c.id !== target.chatId));
        } else {
          const removePayload = {
            ...(target.sessionId ? { sessionId: target.sessionId } : {}),
            ...(target.conversationId ? { conversationId: target.conversationId } : {}),
          };
          if (opts?.stopFirst && target.sessionId) {
            await api.deleteSession(target.sessionId);
            // `DELETE /api/sessions/:id` signals termination asynchronously;
            // `POST /api/chats/remove` refuses with 409 `session_running` until
            // the child process finishes exiting, so retry briefly before giving up.
            let removed = false;
            for (let attempt = 0; attempt <= STOP_THEN_REMOVE_RETRY_DELAYS_MS.length; attempt++) {
              try {
                await api.removeChat(removePayload);
                removed = true;
                break;
              } catch (err) {
                if (
                  err instanceof ApiError &&
                  err.code === 'session_running' &&
                  attempt < STOP_THEN_REMOVE_RETRY_DELAYS_MS.length
                ) {
                  await sleepMs(STOP_THEN_REMOVE_RETRY_DELAYS_MS[attempt]!);
                  continue;
                }
                if (err instanceof ApiError && err.code === 'session_running') {
                  setListError(
                    'Stop requested — once the agent finishes exiting, click close again to remove it.',
                  );
                  void refreshChats();
                  return false;
                }
                throw err;
              }
            }
            if (!removed) return false;
          } else {
            await api.removeChat(removePayload);
          }
          setCodingChats((prev) =>
            prev.filter(
              (c) =>
                !(
                  (target.sessionId && c.sessionId === target.sessionId) ||
                  (target.conversationId && c.conversationId === target.conversationId)
                ),
            ),
          );
        }

        if (matchesActiveVaultChat(activeChat, target)) {
          setActiveChat(null);
          setView('list');
        }
        onChatRemoved?.(target);
        void refreshChats();
        return true;
      } catch (err) {
        onApiError(err);
        setListError(err instanceof ApiError ? err.message : 'Could not close that chat.');
        void refreshChats();
        return false;
      } finally {
        if (rowId) {
          setRemovingIds((prev) => {
            if (!prev.has(rowId)) return prev;
            const next = new Set(prev);
            next.delete(rowId);
            return next;
          });
        }
      }
    },
    [api, activeChat, setActiveChat, onChatRemoved, refreshChats, onApiError],
  );

  const requestCloseRow = useCallback(
    (row: UnifiedVaultChatRow): void => {
      if (removingIds.has(row.id)) return;
      const target = vaultChatTargetOf(row);
      const plan = planVaultChatClose(row);
      if (plan.action === 'confirm') {
        setConfirmClose({ rowId: row.id, target, plan });
        return;
      }
      void removeVaultChatTarget(target, { rowId: row.id });
    },
    [removingIds, removeVaultChatTarget],
  );

  const requestCloseActiveChat = useCallback((): void => {
    if (!activeChat) return;
    if (activeRow) {
      requestCloseRow(activeRow);
      return;
    }
    if (activeChat.kind === 'pocket') {
      const target: VaultRemovedChatTarget = { kind: 'pocket', chatId: activeChat.chatId };
      const rowId = `pocket:${activeChat.chatId}`;
      if (livePaneDot === 'running' || livePaneDot === 'approval') {
        setConfirmClose({
          rowId,
          target,
          plan: {
            action: 'confirm',
            title: 'Close active chat?',
            body: 'This chat is currently active. Stop and delete it from this vault? The transcript stays on disk.',
            confirmLabel: 'Close chat',
            stopFirst: false,
          },
        });
        return;
      }
      void removeVaultChatTarget(target, { rowId });
      return;
    }
    if (activeChat.kind === 'coding-session') {
      const target: VaultRemovedChatTarget = { kind: 'coding', sessionId: activeChat.sessionId };
      const rowId = `coding-session:${activeChat.sessionId}`;
      if (livePaneDot !== null) {
        setConfirmClose({
          rowId,
          target,
          plan: {
            action: 'confirm',
            title: 'Stop and close agent?',
            body: 'This agent session is currently running. Stop the session and remove it from this list? The transcript stays on disk.',
            confirmLabel: 'Stop & close',
            stopFirst: true,
          },
        });
        return;
      }
      void removeVaultChatTarget(target, { rowId });
      return;
    }
    void removeVaultChatTarget(
      { kind: 'coding', conversationId: activeChat.conversationId },
      { rowId: `coding-preview:${activeChat.conversationId}` },
    );
  }, [activeChat, activeRow, livePaneDot, requestCloseRow, removeVaultChatTarget]);

  const handleConfirmClearFinished = useCallback(async (): Promise<void> => {
    const targets = clearableRows.map((row) => ({ row, target: vaultChatTargetOf(row) }));
    if (targets.length === 0) {
      setConfirmingClear(false);
      return;
    }
    setClearingFinished(true);
    setListError(null);
    let failedCount = 0;
    try {
      const results = await Promise.allSettled(
        targets.map(async ({ target }) => {
          if (target.kind === 'pocket') {
            await api.deletePlannerChat(target.chatId);
          } else {
            await api.removeChat({
              ...(target.sessionId ? { sessionId: target.sessionId } : {}),
              ...(target.conversationId ? { conversationId: target.conversationId } : {}),
            });
          }
          return target;
        }),
      );

      const removedTargets: VaultRemovedChatTarget[] = [];
      for (const res of results) {
        if (res.status === 'fulfilled') {
          removedTargets.push(res.value);
        } else {
          failedCount++;
          onApiError(res.reason);
        }
      }

      if (removedTargets.length > 0) {
        const removedPocketIds = new Set(
          removedTargets.filter((t) => t.kind === 'pocket').map((t) => t.chatId),
        );
        const removedSessionIds = new Set(
          removedTargets
            .filter((t): t is Extract<VaultRemovedChatTarget, { kind: 'coding' }> => t.kind === 'coding')
            .map((t) => t.sessionId)
            .filter((v): v is string => Boolean(v)),
        );
        const removedConvIds = new Set(
          removedTargets
            .filter((t): t is Extract<VaultRemovedChatTarget, { kind: 'coding' }> => t.kind === 'coding')
            .map((t) => t.conversationId)
            .filter((v): v is string => Boolean(v)),
        );
        setPlannerChats((prev) => prev.filter((c) => !removedPocketIds.has(c.id)));
        setCodingChats((prev) =>
          prev.filter(
            (c) =>
              !(
                (c.sessionId && removedSessionIds.has(c.sessionId)) ||
                (c.conversationId && removedConvIds.has(c.conversationId))
              ),
          ),
        );
        if (removedTargets.some((t) => matchesActiveVaultChat(activeChat, t))) {
          setActiveChat(null);
          setView('list');
        }
        for (const t of removedTargets) onChatRemoved?.(t);
      }

      if (failedCount > 0) {
        setListError(
          `Could not clear ${failedCount} ${failedCount === 1 ? 'chat' : 'chats'}.`,
        );
      }
      void refreshChats();
    } finally {
      setClearingFinished(false);
      setConfirmingClear(false);
    }
  }, [clearableRows, api, activeChat, setActiveChat, onChatRemoved, refreshChats, onApiError]);

  const activeChatIsLiveCoding = Boolean(
    activeChat &&
      ((activeRow && activeRow.kind === 'coding' && isVaultChatActiveOrLive(activeRow)) ||
        (!activeRow && activeChat.kind === 'coding-session' && livePaneDot !== null)),
  );
  const activeChatCloseLabel = activeChatIsLiveCoding
    ? 'Stop and close agent'
    : activeChat?.kind === 'pocket'
      ? 'Delete chat'
      : 'Remove chat from list';
  const activeChatRemoving = Boolean(
    activeChat &&
      ((activeRow && removingIds.has(activeRow.id)) ||
        (activeChat.kind === 'pocket' && removingIds.has(`pocket:${activeChat.chatId}`)) ||
        (activeChat.kind === 'coding-session' &&
          removingIds.has(`coding-session:${activeChat.sessionId}`)) ||
        (activeChat.kind === 'coding-preview' &&
          removingIds.has(`coding-preview:${activeChat.conversationId}`))),
  );

  const openCurrentInFullTab = (): void => {
    const target = resolvePromoteToFullTab(activeChat, Boolean(onOpenFullSession));
    if (!target) return;
    // PA-191: Detach the embedded pane before opening the full desktop tab so
    // two mounted copies of the same session/chat never double-capture voice or
    // double-play TTS while the vault tab stays mounted in the background.
    setActiveChat(null);
    setView('list');
    if (target.kind === 'pocket') {
      onOpenFullPlannerChat(target.chatId);
    } else if (onOpenFullSession) {
      onOpenFullSession(target.sessionId);
    }
  };

  return (
    <div className="vault-chat-panel">
      <div className="vault-chat-panel-bar">
        {view === 'chat' && activeChat ? (
          <>
            <button
              type="button"
              className="vault-chat-bar-btn"
              onClick={() => {
                setView('list');
                void refreshChats();
              }}
              aria-label="Back to vault chats list"
            >
              <Icon name="chevron-left" size={16} />
              <span>Chats</span>
              {otherChatDot && <ChatStatusDot state={otherChatDot} />}
            </button>
            <span className="vault-chat-kind-pill">
              {activeChat.kind === 'pocket' ? 'Pocket Agent' : 'Coding agent'}
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="vault-chat-bar-btn"
              onClick={() => {
                setTargetCwd(vault.path);
                setCreateError(null);
                setView('new');
              }}
              title="Start a new chat in this vault"
              aria-label="New chat"
            >
              <Icon name="plus" size={15} />
              <span>New</span>
            </button>
            {(activeChat.kind === 'pocket' || (activeChat.kind === 'coding-session' && onOpenFullSession)) && (
              <button
                type="button"
                className="vault-chat-bar-btn icon-only"
                onClick={openCurrentInFullTab}
                title="Open chat in full view"
                aria-label="Open chat in full view"
              >
                <Icon name="link" size={15} />
              </button>
            )}
            <button
              type="button"
              className="vault-chat-bar-btn icon-only vault-chat-bar-btn--danger"
              disabled={activeChatRemoving}
              onClick={requestCloseActiveChat}
              title={activeChatCloseLabel}
              aria-label={activeChatCloseLabel}
            >
              <Icon name="trash" size={15} />
            </button>
          </>
        ) : view === 'new' ? (
          <>
            <button
              type="button"
              className="vault-chat-bar-btn"
              onClick={() => setView(activeChat ? 'chat' : 'list')}
              aria-label="Cancel new chat"
            >
              <Icon name="chevron-left" size={16} />
              <span>{activeChat ? 'Back' : 'Chats'}</span>
            </button>
            <strong className="vault-chat-bar-title">New vault chat</strong>
            <span className="spacer" />
          </>
        ) : (
          <>
            <strong className="vault-chat-bar-title">
              <Icon name="agents" size={15} />
              <span>Vault AI chats</span>
            </strong>
            <span className="spacer" />
            {clearableRows.length > 0 && (
              <button
                type="button"
                className="vault-chat-bar-btn vault-chat-clear-btn"
                disabled={clearingFinished}
                onClick={() => setConfirmingClear(true)}
                title={`Clear ${clearableRows.length} finished unpinned ${clearableRows.length === 1 ? 'chat' : 'chats'}`}
                aria-label={`Clear ${clearableRows.length} finished chats`}
              >
                <Icon name="trash" size={13} />
                <span>Clear</span>
              </button>
            )}
            <button
              type="button"
              className="vault-chat-bar-btn primary"
              onClick={() => {
                setTargetCwd(vault.path);
                setCreateError(null);
                setView('new');
              }}
            >
              <Icon name="plus" size={14} />
              <span>New chat</span>
            </button>
          </>
        )}
        {!hideCloseButton && (
          <button
            type="button"
            className="round-btn plain vault-chat-close-btn"
            onClick={onClose}
            aria-label="Close AI chat panel"
            title="Close AI chat panel"
          >
            <Icon name="close" size={16} />
          </button>
        )}
      </div>

      {knowledgeEnabled && knowledgeQuickActions.length > 0 && (
        <div
          className="vault-chat-knowledge-actions"
          data-testid="vault-chat-knowledge-actions"
          role="toolbar"
          aria-label="Knowledge Studio quick actions"
        >
          {knowledgeQuickActions.map((action) => {
            const lintDisabled = action.id === 'lint' && !vault.isGitRepo;
            return (
              <button
                key={action.id}
                type="button"
                className="vault-chat-knowledge-chip"
                data-testid={`vault-chat-knowledge-chip-${action.id}`}
                disabled={lintDisabled}
                title={
                  lintDisabled
                    ? 'Initialize git in this vault to run AI lint in a worktree.'
                    : action.prompt
                }
                onClick={() => handleSelectKnowledgeQuickAction(action.id, action.prompt)}
              >
                {action.label}
              </button>
            );
          })}
        </div>
      )}

      {view === 'chat' && listError && (
        <div className="error-box vault-chat-inline-error" role="alert">
          {listError}
        </div>
      )}

      {view !== 'chat' &&
        detectedQuestions &&
        detectedQuestions.length > 0 &&
        onAnswerDetectedQuestion &&
        onDismissDetectedQuestion && (
          <div className="vault-chat-detected-questions">
            <DetectedQuestionChips
              questions={detectedQuestions}
              coderpad={coderpadContext}
              hasOpenNote={Boolean(noteContext.notePath && noteContext.includeNotePath)}
              variant="inline"
              onAnswer={onAnswerDetectedQuestion}
              onDismiss={onDismissDetectedQuestion}
            />
          </div>
        )}

      {view === 'list' && (
        <div className="vault-chat-list-view">
          <div className="vault-chat-filters" role="tablist" aria-label="Filter vault chats">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={filter === 'all' ? 'active' : ''}
              onClick={() => setFilter('all')}
            >
              All ({unifiedRows.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'coding'}
              className={filter === 'coding' ? 'active' : ''}
              onClick={() => setFilter('coding')}
            >
              Coding ({codingChats.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'pocket'}
              className={filter === 'pocket' ? 'active' : ''}
              onClick={() => setFilter('pocket')}
            >
              Pocket Agent ({plannerChats.length})
            </button>
          </div>

          {listError && (
            <div className="error-box" role="alert">
              {listError}
            </div>
          )}

          {loadingChats && unifiedRows.length === 0 ? (
            <div className="spinner">Loading chats…</div>
          ) : filteredRows.length === 0 ? (
            <div className="vault-chat-empty">
              <Icon name="agents" size={28} />
              <p className="vault-chat-empty-title">No chats in this vault yet</p>
              <p className="vault-chat-empty-desc">
                Start a structured coding-agent session or a Pocket Agent chat to ask questions, edit
                notes, or refactor this vault.
              </p>
              <div className="vault-chat-empty-actions">
                <button
                  type="button"
                  className="notes-btn small primary"
                  onClick={() => {
                    setNewKind('coding');
                    setTargetCwd(vault.path);
                    setView('new');
                  }}
                >
                  New coding chat
                </button>
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => {
                    setNewKind('pocket');
                    setTargetCwd(vault.path);
                    setView('new');
                  }}
                >
                  New Pocket Agent chat
                </button>
              </div>
            </div>
          ) : (
            <ul className="vault-chat-list" aria-label="Previous vault chats">
              {filteredRows.map((row) => {
                const isSelected =
                  activeChat !== null &&
                  ((row.kind === 'pocket' &&
                    activeChat.kind === 'pocket' &&
                    activeChat.chatId === row.chat.id) ||
                    (row.kind === 'coding' &&
                      activeChat.kind === 'coding-session' &&
                      activeChat.sessionId === row.chat.sessionId) ||
                    (row.kind === 'coding' &&
                      activeChat.kind === 'coding-preview' &&
                      activeChat.conversationId === row.chat.conversationId));
                const isLiveCoding = row.kind === 'coding' && isVaultChatActiveOrLive(row);
                const isRemoving = removingIds.has(row.id);
                const closeLabel = isLiveCoding
                  ? `Stop and close ${row.title}`
                  : row.kind === 'pocket'
                    ? `Delete ${row.title}`
                    : `Remove ${row.title} from list`;
                const closeTitle = isLiveCoding
                  ? 'Stop and close agent'
                  : row.kind === 'pocket'
                    ? 'Delete chat'
                    : 'Remove chat from list';
                return (
                  <li key={row.id}>
                    <div
                      className={`vault-chat-row${isSelected ? ' active' : ''}${isRemoving ? ' is-removing' : ''}`}
                    >
                      <button
                        type="button"
                        className="vault-chat-row-open"
                        disabled={isRemoving}
                        onClick={() => openChatRow(row)}
                      >
                        <span className="vault-chat-row-icon">
                          <Icon
                            name={row.kind === 'coding' ? agentIconName(row.chat.agent ?? '') : 'agent-generic'}
                            size={16}
                          />
                        </span>
                        <span className="vault-chat-row-main">
                          <span className="vault-chat-row-title">{row.title}</span>
                          <span className="vault-chat-row-meta">
                            <span>
                              {row.kind === 'coding'
                                ? row.chat.agentDisplayName
                                : `Pocket Agent · ${row.chat.workspaceName}`}
                            </span>
                            {row.kind === 'coding' && row.chat.worktreeBranch && (
                              <span className="vault-chat-wt-badge">
                                <Icon name="branch" size={11} />
                                {row.chat.worktreeBranch}
                              </span>
                            )}
                            <span>· {formatRelative(row.updatedAt)}</span>
                          </span>
                        </span>
                        {row.dot && (
                          <span className="vault-chat-row-dot">
                            <ChatStatusDot
                              state={row.dot}
                              label={row.kind === 'pocket' ? plannerChatDotLabel(row.chat) : undefined}
                            />
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className={`vault-chat-row-close${isLiveCoding ? ' is-live' : ''}`}
                        disabled={isRemoving}
                        onClick={() => requestCloseRow(row)}
                        aria-label={closeLabel}
                        title={closeTitle}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {view === 'new' && (
        <div className="vault-chat-new-view">
          <div className="notes-segmented vault-chat-kind-tabs" role="tablist" aria-label="Chat kind">
            <button
              type="button"
              role="tab"
              aria-selected={newKind === 'coding'}
              className={newKind === 'coding' ? 'active' : ''}
              onClick={() => {
                setNewKind('coding');
                setCreateError(null);
              }}
            >
              Coding agent
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={newKind === 'pocket'}
              className={newKind === 'pocket' ? 'active' : ''}
              onClick={() => {
                setNewKind('pocket');
                setCreateError(null);
              }}
            >
              Pocket Agent
            </button>
          </div>

          {createError && (
            <div className="error-box" role="alert">
              {createError}
            </div>
          )}

          {newKind === 'coding' ? (
            <div className="vault-chat-launcher-form">
              <p className="vault-chat-launcher-hint">
                Starts a structured coding-agent session in{' '}
                <code data-testid="vault-chat-target-cwd">
                  {targetCwd === vault.path ? vault.name : targetCwd}
                </code>
                . Tool approvals appear inside this panel.
              </p>

              <SelectorRow
                icon={agentIconName(selectedAgentId)}
                label="Agent"
                ariaLabel="Coding agent"
                value={selectedAgentId}
                options={codingAgentOptions}
                onChange={(val) => {
                  const chosen = structuredAgents.find((a) => a.id === val);
                  if (chosen && !chosen.available) {
                    setSetupAgentId(chosen.id);
                    return;
                  }
                  setSelectedAgentId(val);
                }}
              />

              {showCodingModelPicker && (
                <SelectorRow
                  icon="brain"
                  label="Model"
                  ariaLabel="Coding model"
                  value={codingModel}
                  options={codingModelOptions}
                  onChange={setCodingModel}
                />
              )}

              {showCodingEffortPicker && (
                <SelectorRow
                  icon="stepper"
                  label="Effort"
                  ariaLabel="Reasoning effort"
                  value={codingEffort ?? '__default__'}
                  options={codingEffortOptions}
                  onChange={(val) => setCodingEffort(val === '__default__' ? null : val)}
                />
              )}

              {selectedAgent?.forcesSkipPermissions ? (
                <p className="warn-note danger-note">
                  {selectedAgent.displayName} has no approval gate in this mode — every tool call
                  runs immediately, unattended. This cannot be turned off.
                </p>
              ) : (
                selectedAgent?.supportsSkipPermissions && (
                  <div className="vault-chat-approval-box">
                    <label className="vault-chat-checkbox">
                      <input
                        type="checkbox"
                        checked={skipPermissions}
                        onChange={(e) => setSkipPermissions(e.target.checked)}
                      />
                      <span>Skip approvals for this session</span>
                    </label>
                    <p className="warn-note danger-note">
                      Off by default. Every tool call runs immediately without asking.
                    </p>
                  </div>
                )
              )}

              {selectedAgent?.providerDisclosure && (
                <p className="warn-note">{selectedAgent.providerDisclosure}</p>
              )}
              {selectedAgent?.approvalDisclosure && (
                <p className="warn-note">{selectedAgent.approvalDisclosure}</p>
              )}

              <button
                type="button"
                className="notes-btn primary vault-chat-start-btn"
                disabled={creating || !selectedAgent || !selectedAgent.available}
                onClick={() => void handleStartCodingChat()}
              >
                {creating ? 'Starting…' : 'Start coding chat'}
              </button>
            </div>
          ) : (
            <div className="vault-chat-launcher-form">
              <p className="vault-chat-launcher-hint">
                Starts a Pocket Agent chat attached to <strong>{vault.name}</strong> with version
                history and &ldquo;Undo this turn&rdquo;.
              </p>

              {plannerWorkspaceOptions.length > 0 && (
                <SelectorRow
                  icon="agent-generic"
                  label="Pocket Agent"
                  ariaLabel="Pocket Agent"
                  value={selectedPlannerWorkspaceId}
                  options={plannerWorkspaceOptions}
                  onChange={setSelectedPlannerWorkspaceId}
                />
              )}

              {plannerModelOptions.length > 0 && (
                <SelectorRow
                  icon="brain"
                  label="Model"
                  ariaLabel="Pocket Agent model"
                  value={selectedPlannerModelId}
                  options={plannerModelOptions}
                  onChange={setSelectedPlannerModelId}
                />
              )}

              <div className="vault-chat-approval-box">
                <label className="vault-chat-checkbox">
                  <input
                    type="checkbox"
                    checked={vault.autoApproveEdits && vault.versionStoreAvailable}
                    disabled={!vault.versionStoreAvailable || togglingAutoApprove}
                    onChange={(e) => void handleToggleAutoApprove(e.target.checked)}
                  />
                  <span>Auto-approve Pocket Agent edits in this vault</span>
                </label>
                <p className="warn-note">
                  {vault.versionStoreAvailable
                    ? 'Applies to file, notebook, annotation, sticker, and image tools inside this vault (file, notebook, and annotation changes are versioned and undoable; image/sticker generation may incur provider API cost). Shell commands and paths outside this vault always ask for approval.'
                    : 'Unavailable because this vault’s version store could not be initialized.'}
                </p>
              </div>

              <button
                type="button"
                className="notes-btn primary vault-chat-start-btn"
                disabled={creating || plannerModelOptions.length === 0}
                onClick={() => void handleStartPocketChat()}
              >
                {creating ? 'Starting…' : 'Start Pocket Agent chat'}
              </button>
            </div>
          )}
        </div>
      )}

      {view === 'chat' && activeChat && (
        <div
          className="vault-chat-active-pane"
          data-active-chat-kind={activeChat.kind}
          data-active-chat-cwd={activeCodingCwd ?? undefined}
        >
          {activeChat.kind === 'coding-session' ? (
            <AgentPane
              key={activeChat.sessionId}
              sessionId={activeChat.sessionId}
              embedded
              active={panelVisible}
              workspaceFiles={vaultFiles}
              noteContext={noteContext}
              onDismissNoteChip={onDismissNoteChip}
              onDismissSelectionChip={onDismissSelectionChip}
              onRestoreNoteChip={onRestoreNoteChip}
              onPromptSent={onPromptSent}
              pendingInlineImage={pendingInlineImage}
              onConsumePendingInlineImage={onConsumePendingInlineImage}
              coderpadContext={coderpadContext}
              detectedQuestions={detectedQuestions}
              onAnswerDetectedQuestion={onAnswerDetectedQuestion}
              onDismissDetectedQuestion={onDismissDetectedQuestion}
              pendingQuestionPrompt={promptForCodingPane}
              onConsumePendingQuestionPrompt={handleConsumeEffectiveQuestionPrompt}
              vaultRootPath={vault.path}
              onOpenChangedFileNote={onOpenNote}
              onOpenChangedFileDiff={onOpenDiff}
              activeVaultId={vault.id}
              activeNotePath={activeNotePath ?? noteContext.notePath}
              onAnnotationsChanged={onAnnotationsChanged}
              onFocusAnnotation={onFocusAnnotation}
              onOpenNoteWithHeading={onOpenNote}
              starterPrompts={effectiveStarterPrompts}
              onBack={handlePaneBack}
              onResumed={(nextSessionId) => {
                setActiveChat({ kind: 'coding-session', sessionId: nextSessionId });
                void refreshChats();
              }}
              onTurnComplete={handlePaneTurnComplete}
              onStatusChange={handleCodingStatusChange}
              onApiError={onApiError}
            />
          ) : activeChat.kind === 'coding-preview' ? (
            <ChatPreviewPane
              key={activeChat.conversationId}
              conversationId={activeChat.conversationId}
              initialCwd={activeChat.cwd}
              embedded
              workspaceFiles={vaultFiles}
              noteContext={noteContext}
              onDismissNoteChip={onDismissNoteChip}
              onDismissSelectionChip={onDismissSelectionChip}
              onRestoreNoteChip={onRestoreNoteChip}
              onPromptSent={onPromptSent}
              pendingInlineImage={pendingInlineImage}
              onConsumePendingInlineImage={onConsumePendingInlineImage}
              coderpadContext={coderpadContext}
              detectedQuestions={detectedQuestions}
              onAnswerDetectedQuestion={onAnswerDetectedQuestion}
              onDismissDetectedQuestion={onDismissDetectedQuestion}
              pendingQuestionPrompt={promptForCodingPane}
              onConsumePendingQuestionPrompt={handleConsumeEffectiveQuestionPrompt}
              vaultRootPath={vault.path}
              onOpenChangedFileNote={onOpenNote}
              onOpenChangedFileDiff={onOpenDiff}
              onBack={handlePaneBack}
              onStarted={(nextSessionId) => {
                sessionCwdByIdRef.current.set(nextSessionId, activeChat.cwd);
                setActiveChat({ kind: 'coding-session', sessionId: nextSessionId });
                void refreshChats();
              }}
              onApiError={onApiError}
            />
          ) : (
            <PlannerChatPane
              key={activeChat.chatId}
              chatId={activeChat.chatId}
              embedded
              active={panelVisible}
              lockedDocWorkspaceId={vault.id}
              vaultInfo={{
                name: vault.name,
                autoApproveEdits: vault.autoApproveEdits,
                versionStoreAvailable: vault.versionStoreAvailable,
              }}
              onDocWorkspaceSynced={handleDocWorkspaceSynced}
              vaultFiles={vaultFiles}
              noteContext={noteContext}
              onDismissNoteChip={onDismissNoteChip}
              onDismissSelectionChip={onDismissSelectionChip}
              onRestoreNoteChip={onRestoreNoteChip}
              onPromptSent={onPromptSent}
              pendingInlineImage={pendingInlineImage}
              onConsumePendingInlineImage={onConsumePendingInlineImage}
              coderpadContext={coderpadContext}
              detectedQuestions={detectedQuestions}
              onAnswerDetectedQuestion={onAnswerDetectedQuestion}
              onDismissDetectedQuestion={onDismissDetectedQuestion}
              pendingQuestionPrompt={promptForPocketPane}
              onConsumePendingQuestionPrompt={handleConsumeEffectiveQuestionPrompt}
              starterPrompts={effectiveStarterPrompts}
              onOpenChangedFileNote={onOpenNote}
              onOpenChangedFileDiff={onOpenDiff}
              activeVaultId={vault.id}
              activeNotePath={activeNotePath ?? noteContext.notePath}
              onAnnotationsChanged={onAnnotationsChanged}
              onFocusAnnotation={onFocusAnnotation}
              onOpenNoteWithHeading={onOpenNote}
              onUndoTurnCompleted={onUndoTurnCompleted}
              onTurnComplete={handlePaneTurnComplete}
              onStatusChange={handlePocketStatusChange}
              onBack={handlePaneBack}
              onOpenSession={(sid) => {
                setActiveChat({ kind: 'coding-session', sessionId: sid });
                void refreshChats();
              }}
              onOpenPlannerChat={(cid) => {
                setActiveChat({ kind: 'pocket', chatId: cid });
                void refreshChats();
              }}
              onApiError={onApiError}
            />
          )}
        </div>
      )}

      {setupAgentId && (
        <AgentSetupDialog
          focusAgentId={setupAgentId}
          onApiError={onApiError}
          onChanged={() => {
            void refreshCatalogs();
          }}
          onClose={() => setSetupAgentId(null)}
        />
      )}

      {confirmClose && (
        <ConfirmDialog
          title={confirmClose.plan.title}
          body={confirmClose.plan.body}
          confirmLabel={confirmClose.plan.confirmLabel}
          danger
          busy={confirmBusy}
          onConfirm={() => {
            const pending = confirmClose;
            setConfirmBusy(true);
            void removeVaultChatTarget(pending.target, {
              stopFirst: pending.plan.stopFirst,
              rowId: pending.rowId,
            }).finally(() => {
              setConfirmBusy(false);
              setConfirmClose(null);
            });
          }}
          onCancel={() => {
            if (!confirmBusy) setConfirmClose(null);
          }}
        />
      )}

      {confirmingClear && (
        <ConfirmDialog
          title={`Clear ${clearableRows.length} finished ${clearableRows.length === 1 ? 'chat' : 'chats'}?`}
          body={`Removes ${clearableRows.length} finished, unpinned ${clearableRows.length === 1 ? 'chat' : 'chats'} from this vault's list. Running agents and pinned chats stay untouched, and transcripts remain on disk.`}
          confirmLabel={`Clear ${clearableRows.length}`}
          danger
          busy={clearingFinished}
          onConfirm={() => {
            void handleConfirmClearFinished();
          }}
          onCancel={() => {
            if (!clearingFinished) setConfirmingClear(false);
          }}
        />
      )}
    </div>
  );
}
