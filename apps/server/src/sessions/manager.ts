import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AgentEvent,
  EffortLevel,
  ModelInfo,
  PermissionRequestEvent,
  PushPayload,
  SessionHolderDirectReason,
  SessionHolderMode,
  SessionInfo,
  SessionStatus,
  SessionTransport,
} from '@pocketagent/protocol';
import {
  clampTitle,
  isAutoApprovingAgentMode,
  isCustomClaudeProviderId,
} from '@pocketagent/protocol';
import { buildEffectiveSessionPins, isSessionPinned, readAllPinnedItems } from '../chats/pins.js';
import type { AgentDefaultsRow, Db, SessionRow } from '../db/index.js';
import {
  GLOBAL_SKIP_PERMISSIONS_KEY,
  deleteActiveTurn,
  deleteHolderSharedServer,
  deleteSessionMcpTokens,
  hideChat,
  insertTrashedSession,
  isHumanTurnOrigin,
  markStaleSessionsInterrupted,
  pruneOldSessions,
  pruneSessionMcpTokensExcept,
  readActiveTurn,
  readAgentDefaults,
  readHiddenChats,
  readHolderSharedServer,
  readMcpOwnedWork,
  readSessionLastHumanPromptAt,
  readSessionRow,
  readSetting,
  recordAgentRefresh,
  restoreTrashedSession,
  unhideChat,
  updateActiveTurnBackgroundCommands,
  updateActiveTurnParkedKind,
  updateHolderSharedServer,
  updateSessionHolderState,
  updateSessionLastHumanPromptAt,
  upsertActiveTurn,
  upsertHolderSharedServer,
  writeAgentCommandsCache,
  writeAgentDefaults,
  writeSetting,
  type ActiveTurnOrigin,
  type ActiveTurnParkedKind,
  type HolderSharedServerEngine,
} from '../db/index.js';
import {
  ClaudeHolderProcess,
  holderLabelForServer,
  holderLabelForSession,
  isPocketAgentHolderLabel,
  type ClaudeHolderProcessCallbacks,
  type HolderService,
  type PersistedControlRequest,
} from '../holder/index.js';
import type { AgentAdapter } from '../agents/types.js';
import {
  detectGitPushCommands,
  type AttributionPushCommand,
  type AttributionTurnCandidate,
} from '../ci/push-detector.js';
import type { AgentRegistry } from '../agents/registry.js';
import { resolveApprovalDisclosure, resolveExecutable } from '../agents/registry.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import { treeRootOf } from '../git/worktree-paths.js';
import type { AdoptionService } from '../adopt/index.js';
import { HolderPtyBackend, type ProcessBackend } from '../backends/index.js';
import { usageProbeCwd } from '../usage/probe-cwd.js';
import { PtySession } from './pty-session.js';
import { StructuredSession } from './structured-session.js';
import { AgySession, type AgyHeldState, type AgyPersistedControlItem } from './agy-session.js';
import { formatAgySettingsAutoApproveNotice, readAgySettingsAutoApprove } from '../agents/agy.js';
import { OpencodeSession } from './opencode-session.js';
import { OpencodeServerManager, type OpencodeServerHeldSpawnInfo } from './opencode-server.js';
import { CodexSession } from './codex-session.js';
import { CodexServerManager, type CodexHeldServerState } from './codex-server.js';
import { PiSession, type PiHeldState } from './pi-session.js';
import { buildChildEnv } from './env.js';
import { deleteChatReadMark } from '../chats/read-marks.js';
import { codexHistoryEvents, normalizeCodexModels, normalizeOpencodeModels, opencodeHistoryEvents } from './normalize.js';
import { probeAgyModels, probeClaudeModels, probePiModels } from './agent-probe.js';
import type { ServerLocalCommandRegistry } from './local-commands.js';

/**
 * Any engine behind the `structured` transport. `StructuredSession` holds the
 * Claude Agent SDK's query open for the session's whole life; `AgySession`
 * holds one `agy` CLI process open for the same span, writing one NDJSON
 * prompt per turn to its stdin; `OpencodeSession` and `CodexSession`
 * each talk to a shared daemon (HTTP + SSE for opencode, JSON-RPC over stdio
 * for codex); `PiSession` owns one persistent `pi --mode rpc` process per
 * session, no daemon to share. All five normalize into the same `AgentEvent`
 * union and expose the same approval-adjacent surface (empty for `AgySession`
 * and `PiSession` — see their own docs), so everything below that only
 * checks `transport === 'structured'` can treat them interchangeably.
 */
export type StructuredLikeSession = StructuredSession | AgySession | OpencodeSession | CodexSession | PiSession;

/**
 * Either flavour of session. They share the metadata surface the manager,
 * routes, and persistence need; the WebSocket layer narrows on `transport`
 * for the operations that only make sense for one of them.
 */
export type ManagedSession = PtySession | StructuredLikeSession;

/**
 * A session whose turn is in progress, so `busySince` is known to be set.
 *
 * The intersection is what lets `isMidTurn` be a type predicate: every caller
 * of it goes on to read `busySince`, and without this each of them would have
 * to re-check a null the predicate has already ruled out.
 */
type MidTurnManagedSession = ManagedSession & { readonly busySince: number };

/**
 * The single definition of "this session is mid-turn", shared by the run
 * queue's occupancy check (`busyTreeRoots`) and PA-69's drain check
 * (`midTurnSessions`).
 *
 * Three conditions, each load-bearing and each recorded elsewhere in this
 * file's own comments:
 *
 * - **Structured only.** A PTY has no end-of-turn signal, only the
 *   classifier's advisory idle hint, so counting one would mean a queue that
 *   never drains — and, for a drain, a restart that can never be clean on a
 *   host with an idle shell open.
 * - **`busySince` is set.** Stamped when a prompt goes in, cleared on
 *   `turn_complete`. So a session that is alive but waiting for its *next*
 *   prompt is not busy, while one parked on an unanswered approval still is —
 *   it is genuinely still working, which is the standing no-decay rule.
 * - **Still starting or running.** An exited session holds nothing.
 */
function isMidTurn(session: ManagedSession): session is MidTurnManagedSession {
  if (session.transport !== 'structured') return false;
  if (session.busySince === null) return false;
  return session.status === 'running' || session.status === 'starting';
}

/** One live session that is mid-turn — see `SessionManager.midTurnSessions`. */
export interface MidTurnSession {
  id: string;
  title: string;
  agentDisplayName: string;
  cwd: string;
  /** Epoch ms the turn started. Never null: `isMidTurn` has ruled that out. */
  busySince: number;
  /** True when the turn is parked on a decision only a human can make. */
  awaitingApproval: boolean;
  /**
   * PA-290: true when this session runs inside `pa-holder` (`holder_process_id !== null`)
   * and will survive a PocketAgent restart. Drain blockers skip held sessions.
   */
  held: boolean;
  /**
   * Titles of in-flight background commands keeping an otherwise-idle session
   * busy after its turn ended (e.g. `agy acp` background `run_command`).
   */
  backgroundCommands?: string[];
}

export class SessionError extends Error {
  override readonly name = 'SessionError';
  constructor(
    message: string,
    readonly code:
      | 'unknown_agent'
      | 'agent_unavailable'
      | 'too_many_sessions'
      | 'not_found'
      | 'session_resuming'
      | 'not_running'
      | 'session_running'
      | 'spawn_failed'
      | 'unsupported_transport'
      | 'fleet_mcp_unsupported'
      | 'fleet_mcp_unavailable'
      | 'browser_mcp_unsupported'
      | 'browser_mcp_unavailable'
      | 'desktop_mcp_unsupported'
      | 'desktop_mcp_unavailable',
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface CreateSessionInput {
  agent: string;
  /** Must already be canonicalized and workspace-validated. */
  cwd: string;
  cols: number;
  rows: number;
  title?: string;
  /** Defaults to the adapter's preferred transport. */
  transport?: SessionTransport;
  /** Resume a prior agent conversation (structured transport only). */
  resumeAgentSessionId?: string;
  /** Branch rather than append when resuming. Defaults to false. */
  forkSession?: boolean;
  /**
   * Explicit, off-by-default opt-in to run this session with approvals
   * bypassed. Only has any effect on an adapter that reports
   * `supportsSkipPermissions`; every other adapter ignores it.
   */
  skipPermissions?: boolean;
  /**
   * Explicit model/effort for this session. Only honoured on a brand-new
   * `claude` conversation (see `create()`'s guard below) — a resume already
   * carries its own conversation's model in the SDK's own state, and forcing
   * a different agent's cached value onto it would silently switch a
   * conversation that never asked to change.
   */
  model?: string;
  effort?: EffortLevel | null;
  /**
   * PA-184 / PA-233: initial operating mode for structured sessions whose
   * backend advertises modes (`agy acp`: `default`, `plan`, `accept-edits`,
   * `auto`; Claude SDK: `default`, `plan`, `acceptEdits`, `auto`, `dontAsk`).
   */
  mode?: string;
  /**
   * PA-233: additional working directories (already canonicalized and
   * validated against workspace roots) for spawn-time `Options.additionalDirectories`
   * on structured Claude sessions.
   */
  additionalDirectories?: string[];
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null/undefined when started directly.
   */
  plannerChatId?: string;
  /**
   * PA-169: give this session the Hub's `/mcp` (Fleet tools: list hosts,
   * dispatch to one, wait). Structured `claude`-family sessions only, a human's
   * explicit opt-in — the route refuses it from any MCP principal, which is the
   * loop guard (a session the Hub dispatched never gets it).
   */
  attachFleetMcp?: boolean;
  /**
   * PA-277: attach PocketAgent's loopback Browser MCP server (`pocketagent-browser`)
   * bound to this project's shared PA-178 Chromium. Structured `claude`-family
   * sessions only, explicit per-session human opt-in — refused from any MCP principal.
   */
  attachBrowserMcp?: boolean;
  /**
   * PA-278: attach PocketAgent's loopback Desktop MCP server (`pocketagent-desktop`)
   * for screen capture, UI Automation, and gated input. Structured `claude`-family
   * sessions only, explicit per-session human opt-in — refused from any MCP principal.
   */
  attachDesktopMcp?: boolean;
  /** Attach to an already-running tmux pane instead of starting a process. */
  adopt?: {
    command: string;
    args: string[];
    /** Attach at the pane's current size so the other client is not resized. */
    cols: number;
    rows: number;
    label: string;
    /** The tmux session name being adopted. */
    sessionName?: string;
    /**
     * The pane's stable `AdoptableTarget.id`, persisted onto the session row.
     * Distinct from using it to resolve the target (that already happened in
     * the route handler): this is what lets a later attach to the same pane
     * be recognized as the same chat rather than a new one.
     */
    targetId: string;
  };
}

export interface ManagerOptions {
  db: Db;
  agents: AgentRegistry;
  workspaces: WorkspaceRegistry;
  backend: ProcessBackend;
  /**
   * Always-available direct backend. Adopted sessions use this regardless of
   * the configured backend, because the process we own is a tmux client that
   * must die with us rather than outlive us.
   */
  directBackend: ProcessBackend;
  maxSessions: number;
  outputBufferBytes: number;
  idleTimeoutSeconds: number;
  /** Optional per-session spend ceiling for structured agents. */
  maxBudgetUsd?: number;
  /** Delivers approval notifications. Optional so tests can omit it. */
  push?: {
    isEnabled(): boolean;
    hasListeners?(): boolean;
    send(p: PushPayload): Promise<unknown>;
  };
  /** Rows of finished sessions kept in the history table. */
  historyLimit?: number;
  /**
   * Optional so tests can omit it. Without it, an adopted session's `cols`/
   * `rows` are simply whatever they were at attach time forever — see
   * `reconcileAdoptedSize`'s doc comment for what that costs.
   */
  adoption?: AdoptionService;
  logger?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  /** Boot-time seed for the global skip-permissions switch; the database wins after that. */
  globalSkipPermissionsDefault?: boolean;
  /** PA-232: server-side local slash commands and per-agent terminal-only table. */
  localCommands?: ServerLocalCommandRegistry;
  /**
   * Looks up Claude Code's own generated title for one conversation. Optional
   * so tests can omit it — without it, a structured session simply keeps its
   * fixed creation-time title forever, which is the pre-existing behaviour.
   */
  titleFor?: (cwd: string, agentSessionId: string) => Promise<string | null>;
  /**
   * Looks up agy's own generated title for one conversation (`annotations/*.pbtxt`
   * or `conversation_summaries.db`). Optional so tests can omit it.
   */
  agyTitleFor?: (agentSessionId: string) => Promise<string | null>;
  /**
   * Looks up codex's own generated title for one conversation (`session_index.jsonl`
   * or `state_5.sqlite`). Optional so tests can omit it.
   */
  codexTitleFor?: (agentSessionId: string) => Promise<string | null>;
  /**
   * PA-169: the Hub's `/mcp` address and this host's token for it, read at
   * spawn for a session created with `attachFleetMcp`. Optional so tests can
   * omit it; absent means the toggle is refused.
   */
  fleetMcp?: () => { url: string; token: string } | null;
  /**
   * PA-185: whether spoken-summary instructions are currently enabled in
   * server settings (`config.voiceSpokenSummaryEnabled`), read live because
   * that toggle takes effect without a server restart (PA-84). Optional so
   * unit tests can omit it (defaults to `true`, matching the config default).
   */
  voiceSpokenSummaryEnabled?: () => boolean;
  /**
   * PA-289 / PA-290: optional `pa-holder` session holder service. Absent or
   * unreachable falls back to direct spawning with zero behavioural change.
   */
  holder?: HolderService;
  /**
   * PA-293: Route terminal sessions through `pa-holder` PTY mode when backend
   * is `direct` (auto-enabled for Docker `runner` containers; native keeps tmux).
   */
  holderTerminals?: boolean;
}

const SWEEP_INTERVAL_MS = 15_000;

/**
 * Owns every PTY on the box.
 *
 * The lifecycle is deliberately decoupled from any WebSocket: `attach`/`detach`
 * only move a reference count. Closing a browser tab, losing signal on a train,
 * or force-quitting Safari has no effect on the running process.
 */
/** PA-178: the variable a coding session reads the shared browser's endpoint from. */
export const BROWSER_CDP_ENV = 'PA_BROWSER_CDP_URL';

/** PA-199: provenance attached to the next (or active) turn of a structured session. */
export interface SessionTurnContext {
  origin: ActiveTurnOrigin;
  parentChatId?: string | null;
  webhookDeliveryId?: string | null;
  cronRunId?: string | null;
  attempts?: number;
  preserveStartedAt?: number;
}

/** PA-199: classify a structured session's pending permission/question requests for `active_turns.parked_kind`. */
function parkedKindFromPermissions(
  pending: readonly PermissionRequestEvent[],
): Extract<ActiveTurnParkedKind, 'approval' | 'question'> | null {
  if (pending.length === 0) return null;
  const isQuestion = pending.some(
    (p) =>
      (Array.isArray(p.questions) && p.questions.length > 0) ||
      p.toolName === 'AskUserQuestion' ||
      p.toolName === 'ask_question',
  );
  return isQuestion ? 'question' : 'approval';
}

export class SessionManager {
  private readonly live = new Map<string, ManagedSession>();
  /**
   * PA-199: set before `shutdown()` on graceful stop; `shutdownInterruptedIds`
   * captures ONLY the live mid-turn sessions actually cut off by `shutdown()`
   * right before `terminate()`, so turns that finish naturally during `onClose`
   * still delete their `active_turns` row and settle normally.
   */
  private shuttingDown = false;
  /** PA-199 (Round 4 §3): true once `shutdown()` has begun `terminate()`ing live children. */
  private terminating = false;
  /**
   * PA-259: Recent structured turn activity windows for agent-push attribution.
   *
   * Because `PushDetector` polls reflogs every 15 s, a push executed near the
   * end of a turn is often scanned seconds after `busySince` clears. Recording
   * bounded in-memory `[startedAt, endedAt]` windows alongside live `isMidTurn`
   * checks ensures those pushes are still attributed within the ±30 s window.
   */
  private readonly structuredTurnHistory: {
    sessionId: string;
    conversationId: string | null;
    title: string;
    cwd: string;
    extraCwds: Set<string>;
    pushCommands: AttributionPushCommand[];
    startedAt: number;
    endedAt: number | null;
  }[] = [];
  private shutdownPreserve = { human: true, unattended: true };
  private readonly shutdownInterruptedIds = new Set<string>();
  /** PA-199: creation-time caller opt-in (`input.skipPermissions === true` only, excluding global/forced). */
  private readonly explicitSkipPermissionsBySession = new Map<string, boolean>();
  /**
   * PA-289: per-session holder process id (`null` = direct, string = held in
   * `pa-holder`). Persisted onto `sessions.holder_process_id` as the single
   * source of truth read by boot reconcile, drain blockers, PA-199, and UI.
   */
  private readonly holderProcessIds = new Map<string, string | null>();
  /** PA-290: per-session recorded direct-mode reason (`null` when held). */
  private readonly holderDirectReasons = new Map<string, SessionHolderDirectReason | null>();
  /** PA-290: sessions currently passing through the brief boot reattach window. */
  private readonly reattachingSessionIds = new Set<string>();
  /** PA-290: held sessions successfully reattached live during `init()`. */
  private readonly reattachedHeldSessionIds = new Set<string>();
  /** PA-290: fallback notices for held sessions that fell back to PA-199 on boot. */
  private readonly heldReattachFallbackNotices = new Map<string, string>();
  /** PA-290: throttled SQLite seq persistence timers for high-frequency `stream_event` chunks. */
  private readonly seqFlushTimers = new Map<string, { seq: number; timer: NodeJS.Timeout }>();
  /** PA-291: throttled SQLite seq persistence timers for shared held engine daemons (`codex`). */
  private readonly sharedServerSeqTimers = new Map<
    HolderSharedServerEngine,
    { seq: number; timer: NodeJS.Timeout }
  >();
  /** PA-290: grace timer before terminating orphan holder processes discovered at boot. */
  private orphanReapTimer: NodeJS.Timeout | null = null;
  /** PA-290: re-hydrates persisted hashed per-session MCP tokens on held-session reattach. */
  private mcpTokenRestore:
    | ((sessionId: string) => {
        notesMcpAttached: boolean;
        browserMcpAttached: boolean;
        desktopMcpAttached: boolean;
      })
    | null = null;
  private readonly pendingTurnContext = new Map<string, SessionTurnContext>();
  private readonly lastTurnContext = new Map<string, SessionTurnContext>();
  /** PA-301: in-memory cache of the latest human/MCP prompt timestamp per session. */
  private readonly lastHumanPromptAtMap = new Map<string, number>();
  private readonly currentEffort = new Map<string, { set: boolean; value: string | null }>();
  private readonly sessionExitListeners = new Set<(sessionId: string) => void>();
  private readonly sessionIdleListeners = new Set<(sessionId: string) => void>();
  private readonly sessionReactivatedListeners = new Set<(sessionId: string) => void>();
  /** PA-199 (Round 4 §2): boot-gate status provider so `rowToInfo` exposes `resuming` / `resumingReason`. */
  private resumingProvider: (sessionId: string) => { reason: string } | null = () => null;
  /** PA-199 (Round 5 A1): boot-gate check by `agent_session_id` so no entry point can spawn a second session on a resuming conversation. */
  private conversationResumingChecker: (
    agentSessionId: string,
  ) => { sessionId: string; reason: string } | null = () => null;
  /** PA-199 (Round 5 A6): escape hatch so `terminate()` on a resuming session routes through `failReactivation`. */
  private cancelResumingHandler: ((sessionId: string, reason: string) => boolean) | null = null;
  /** PA-199 (Round 5 Rule A): cwd check so worktree removal refuses while a session in `cwd` is resuming. */
  private hasResumingSessionInProvider: (cwd: string) => boolean = () => false;
  /** PA-199 (Round 4 §1): hook invoked before in-place reactivation to clear any stale RunQueue grant. */
  private onBeforeReactivate: ((sessionId: string) => void) | null = null;
  /**
   * PA-178: extra variables for a new session's environment, by cwd — the
   * shared browser's loopback endpoint when that project's browser is running.
   * Named outside `POCKETAGENT_*`, which `buildChildEnv` strips. Fixed at
   * spawn, so a session started before its browser does not see it (a
   * documented limitation; a Pocket Agent's `browser_endpoint` tool has none).
   */
  private sessionEnvFor: (cwd: string) => Record<string, string> = () => ({});
  /**
   * PA-192 (Notes 5): acquires an ephemeral, read-only Notes search MCP entry
   * when a structured Claude-family session starts inside a Notes vault, and
   * revokes it when the session ends or fails to start. Other structured
   * agents (`codex`, `opencode`, `pi`, `agy`) are follow-ups.
   */
  private notesMcpAcquire: ((sessionId: string, cwd: string) => { url: string; token: string } | null) | null = null;
  private notesMcpRelease: ((sessionId: string) => void) | null = null;
  /**
   * PA-277: acquires an ephemeral, session-scoped Browser MCP entry (`pab_`)
   * when a human explicitly opts in (`attachBrowserMcp: true`) for a structured
   * Claude-family session, and revokes it immediately when the session ends or
   * fails to start.
   */
  private browserMcpAcquire:
    | ((sessionId: string, cwd: string) => { url: string; token: string } | { unavailableReason: string })
    | null = null;
  private browserMcpRelease: ((sessionId: string) => void) | null = null;
  /**
   * PA-278: acquires an ephemeral, session-scoped Desktop MCP entry (`pad_`)
   * when a human explicitly opts in (`attachDesktopMcp: true`) for a structured
   * Claude-family session, and revokes it immediately when the session ends or
   * fails to start (stopping the helper when no session uses it).
   */
  private desktopMcpAcquire:
    | ((sessionId: string, cwd: string) => { url: string; token: string } | { unavailableReason: string })
    | null = null;
  private desktopMcpRelease: ((sessionId: string) => void) | null = null;

  setSessionEnvProvider(provider: (cwd: string) => Record<string, string>): void {
    this.sessionEnvFor = provider;
  }

  setNotesMcpProvider(
    acquire: (sessionId: string, cwd: string) => { url: string; token: string } | null,
    release: (sessionId: string) => void,
  ): void {
    this.notesMcpAcquire = acquire;
    this.notesMcpRelease = release;
  }

  setBrowserMcpProvider(
    acquire: (sessionId: string, cwd: string) => { url: string; token: string } | { unavailableReason: string },
    release: (sessionId: string) => void,
  ): void {
    this.browserMcpAcquire = acquire;
    this.browserMcpRelease = release;
  }

  setDesktopMcpProvider(
    acquire: (sessionId: string, cwd: string) => { url: string; token: string } | { unavailableReason: string },
    release: (sessionId: string) => void,
  ): void {
    this.desktopMcpAcquire = acquire;
    this.desktopMcpRelease = release;
  }

  /** PA-290: restore persisted hashed per-session MCP tokens when reattaching a held session. */
  setMcpTokenRestoreProvider(
    restore: (sessionId: string) => {
      notesMcpAttached: boolean;
      browserMcpAttached: boolean;
      desktopMcpAttached: boolean;
    },
  ): void {
    this.mcpTokenRestore = restore;
  }

  /** PA-290: true when `id` was reattached live to its existing `pa-holder` process on boot. */
  isReattachedHeldSession(id: string): boolean {
    return this.reattachedHeldSessionIds.has(id);
  }

  /** PA-290: consume any boot fallback notice for a held session routed through PA-199. */
  takeHeldReattachFallbackNotice(id: string): string | null {
    const notice = this.heldReattachFallbackNotices.get(id) ?? null;
    if (notice !== null) this.heldReattachFallbackNotices.delete(id);
    return notice;
  }

  /** PA-290: true during the brief boot reattach window for a held session. */
  isReattaching(id: string): boolean {
    return this.reattachingSessionIds.has(id);
  }
  /**
   * PA-165: when each session's most recent turn completed — what the chat
   * status dot's "unread" state compares a read mark against. In memory only:
   * after a restart nothing reads as unread, which is the safe direction.
   */
  private readonly lastTurnEndedAt = new Map<string, number>();
  /**
   * PA-182: per-session active model value/wire id and advertised model catalog
   * for live structured sessions, so `SessionInfo.model` stays accurate even if
   * early events roll out of the bounded `EventBuffer` or before a client's
   * peek WebSocket replay lands.
   */
  private readonly currentModel = new Map<string, string>();
  private readonly sessionModels = new Map<string, ModelInfo[]>();
  private readonly attachCounts = new Map<string, number>();
  /**
   * PA-20 Phase 2: sessions with live-listen/talk-back on right now. A plain
   * `Set` here — not a field on `StructuredSession` itself — because the
   * toggle is a PocketAgent-side concept, not a property of any particular
   * backend's SDK handle (unlike `model`/`effort`, which really do live on
   * the agent), and `StructuredLikeSession` is a bare union across five
   * backends with no shared field to add it to without touching all five.
   * Deliberately in-memory only: it must reset to empty on every restart,
   * the same "never comes back on by itself" requirement
   * `globalSkipPermissions` explicitly does *not* have to honor but this
   * mode does — see `SessionInfo.voiceModeEnabled`'s own doc comment.
   */
  private readonly voiceModeSessions = new Set<string>();
  // PA-83: `cancel` widened onto this narrow interface (previously
  // `attach`-only) specifically for `terminate()` below — see that call
  // site's own comment for why an explicit stop can't wait for the
  // session's eventual `'exit'` event to silence talk-back.
  private voiceTts: {
    attach(session: StructuredLikeSession): void;
    cancel(sessionId: string): void;
  } | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  setVoiceTts(voiceTts: {
    attach(session: StructuredLikeSession): void;
    cancel(sessionId: string): void;
  }): void {
    this.voiceTts = voiceTts;
  }
  /**
   * The operator's server-wide "skip all approvals" switch. See CLAUDE.md —
   * this is a deliberate override of the per-session, off-by-default
   * `skipPermissions` invariant, not a config knob like any other.
   */
  private globalSkipPermissions: boolean;
  /**
   * Lazily started on the first opencode session and shared by every one
   * after that — see `OpencodeServerManager`'s own docs for why one process
   * serves every directory rather than one per chat. PA-291: mode (held vs
   * direct) is per server instance — a held server and a direct server are
   * never both live simultaneously.
   */
  private opencodeServer: OpencodeServerManager | null = null;
  /**
   * PA-291: Held shared `codex app-server` running inside `pa-holder`, and
   * direct shared `codex app-server` running as a child of Node. Kept separate
   * so held and direct Codex sessions can live side-by-side in mixed mode.
   */
  private codexServerHeld: CodexServerManager | null = null;
  private codexServerDirect: CodexServerManager | null = null;
  /** PA-293: Holder PTY backend for container terminal sessions (native keeps tmux). */
  private readonly holderPtyBackend: HolderPtyBackend | null;

  constructor(private readonly opts: ManagerOptions) {
    this.holderPtyBackend = opts.holder?.configured ? new HolderPtyBackend(opts.holder) : null;
    const stored = readSetting(opts.db, GLOBAL_SKIP_PERMISSIONS_KEY);
    if (stored === null) {
      // First boot: seed from configuration, same as `workspaces` does, so a
      // later restart with a *different* env var does not fight whatever gets
      // toggled at runtime from here on.
      this.globalSkipPermissions = opts.globalSkipPermissionsDefault === true;
      writeSetting(
        opts.db,
        GLOBAL_SKIP_PERMISSIONS_KEY,
        this.globalSkipPermissions ? '1' : '0',
      );
    } else {
      this.globalSkipPermissions = stored === '1';
    }
  }

  private resolveAgentExecutable(command: string): string | null {
    return this.opts.holder?.isAvailable()
      ? this.opts.holder.resolveExecutable(command)
      : resolveExecutable(command);
  }

  private shouldUseHolderForTerminals(): boolean {
    if (!this.opts.holder || !this.holderPtyBackend) return false;
    return this.opts.holder.shouldUseForTerminals(
      this.opts.backend.id,
      this.opts.holderTerminals === true,
    );
  }

  getGlobalSkipPermissions(): boolean {
    return this.globalSkipPermissions;
  }

  /**
   * Flip the global "skip all approvals" switch.
   *
   * Persists immediately so a restart does not revert it, and reaches into
   * every currently live *structured* session so the effect is immediate
   * rather than "starting with the next session". Terminal/PTY sessions
   * already running are left alone: `--dangerously-skip-permissions` is baked
   * into argv at spawn, there is no way to change it for a running process
   * short of killing it, and `terminal/classifier.ts` must never grow an
   * answerable approval channel to fake one. New sessions of either transport
   * pick up the switch automatically via the gate in `create()` below.
   */
  async setGlobalSkipPermissions(enabled: boolean): Promise<void> {
    this.globalSkipPermissions = enabled;
    writeSetting(this.opts.db, GLOBAL_SKIP_PERMISSIONS_KEY, enabled ? '1' : '0');
    this.opts.logger?.[enabled ? 'warn' : 'info'](
      { enabled },
      'global skip-permissions switch changed',
    );
    await Promise.all(
      [...this.live.values()]
        .filter((s): s is StructuredLikeSession => s.transport === 'structured')
        .map((s) => s.applyGlobalSkipPermissions(enabled)),
    );
  }

  /**
   * Reconcile the database with reality.
   *
   * With the direct backend that is simple: nothing survived, so everything
   * still marked running becomes `interrupted`. With a durable backend we first
   * try to re-adopt the processes that are genuinely still there, and only mark
   * the rest interrupted.
   */
  async init(): Promise<{ interrupted: number; recovered: number }> {
    const ptyRecovered = await this.recoverSessions();
    const holderRecovered = await this.reattachHeldSessions();
    // Prune hashed per-session MCP tokens for any session that did not come back live.
    pruneSessionMcpTokensExcept(this.opts.db, [...this.live.keys()]);
    // Anything not re-adopted or reattached above is genuinely gone.
    const interrupted = markStaleSessionsInterrupted(this.opts.db, [...this.live.keys()]);
    pruneOldSessions(this.opts.db, this.opts.historyLimit ?? 200);
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    return { interrupted, recovered: ptyRecovered + holderRecovered };
  }

  /**
   * PA-290: Build holder lifecycle callbacks that persist holder process id,
   * saved `initialize` reply, unanswered CLI control requests, and EventBuffer-
   * acknowledged sequence numbers onto the session row.
   */
  private buildHolderCallbacks(sessionId: string): ClaudeHolderProcessCallbacks {
    return {
      onSpawned: ({ holderProcessId, pid }) => {
        this.holderProcessIds.set(sessionId, holderProcessId);
        this.holderDirectReasons.set(sessionId, null);
        this.opts.db
          .prepare('UPDATE sessions SET holder_process_id = ?, pid = ?, holder_direct_reason = NULL WHERE id = ?')
          .run(holderProcessId, pid, sessionId);
      },
      onInitReply: (reply) => {
        updateSessionHolderState(this.opts.db, sessionId, {
          holder_init_reply_json: JSON.stringify(reply),
        });
      },
      onPendingControlRequestsChanged: (pending) => {
        updateSessionHolderState(this.opts.db, sessionId, {
          holder_pending_control_requests_json:
            pending.length > 0 ? JSON.stringify(pending) : null,
        });
      },
      onProcessedSeqChanged: (seq, { immediate }) => {
        this.persistSessionHolderSeq(sessionId, seq, immediate);
      },
    };
  }

  private persistSessionHolderSeq(sessionId: string, seq: number, immediate: boolean): void {
    if (!this.opts.db.open) return;
    if (immediate) {
      this.cancelSeqFlushTimer(sessionId);
      updateSessionHolderState(this.opts.db, sessionId, { holder_last_seq: seq });
      return;
    }
    const existing = this.seqFlushTimers.get(sessionId);
    if (existing) {
      existing.seq = Math.max(existing.seq, seq);
      return;
    }
    const entry = {
      seq,
      timer: setTimeout(() => {
        this.seqFlushTimers.delete(sessionId);
        if (!this.opts.db.open) return;
        updateSessionHolderState(this.opts.db, sessionId, { holder_last_seq: entry.seq });
      }, 100),
    };
    entry.timer.unref?.();
    this.seqFlushTimers.set(sessionId, entry);
  }

  private persistSharedServerSeq(
    engine: HolderSharedServerEngine,
    seq: number,
    immediate: boolean,
  ): void {
    if (!this.opts.db.open) return;
    if (immediate) {
      const existing = this.sharedServerSeqTimers.get(engine);
      if (existing) {
        clearTimeout(existing.timer);
        this.sharedServerSeqTimers.delete(engine);
      }
      updateHolderSharedServer(this.opts.db, engine, { last_seq: seq });
      return;
    }
    const existing = this.sharedServerSeqTimers.get(engine);
    if (existing) {
      existing.seq = Math.max(existing.seq, seq);
      return;
    }
    const entry = {
      seq,
      timer: setTimeout(() => {
        this.sharedServerSeqTimers.delete(engine);
        if (!this.opts.db.open) return;
        updateHolderSharedServer(this.opts.db, engine, { last_seq: entry.seq });
      }, 100),
    };
    entry.timer.unref?.();
    this.sharedServerSeqTimers.set(engine, entry);
  }

  private persistHolderSeenUuids(sessionId: string, uuids: string[]): void {
    if (!this.opts.db.open) return;
    updateSessionHolderState(this.opts.db, sessionId, {
      holder_seen_uuids_json: uuids.length > 0 ? JSON.stringify(uuids) : null,
    });
  }

  private cancelSeqFlushTimer(sessionId: string): void {
    const entry = this.seqFlushTimers.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.seqFlushTimers.delete(sessionId);
  }

  private flushAllSeqTimers(): void {
    for (const [sessionId, entry] of [...this.seqFlushTimers]) {
      clearTimeout(entry.timer);
      this.seqFlushTimers.delete(sessionId);
      if (this.opts.db.open) {
        updateSessionHolderState(this.opts.db, sessionId, { holder_last_seq: entry.seq });
      }
    }
    for (const [engine, entry] of [...this.sharedServerSeqTimers]) {
      clearTimeout(entry.timer);
      this.sharedServerSeqTimers.delete(engine);
      if (this.opts.db.open) {
        updateHolderSharedServer(this.opts.db, engine, { last_seq: entry.seq });
      }
    }
  }

  /**
   * PA-290: Reattach live structured sessions owned by `pa-holder` on boot.
   *
   * - Lists processes from `pa-holder` and matches to `running`/`starting`
   *   held session rows by label (`pa:session:<sessionId>`, falling back to
   *   `holder_process_id`).
   * - Rebuilds SDK options, attaches via `ClaudeHolderProcess`, answers
   *   `initialize` from the saved reply, re-injects unanswered control requests,
   *   and replays buffered output after `holder_last_seq`.
   * - Rows whose holder is unreachable or whose process is gone stay out of
   *   `this.live` so `markStaleSessionsInterrupted` + PA-199 handles them with
   *   a visible fallback notice.
   * - Live holder processes with no matching session row are reported as
   *   orphans and killed only after `holder.orphanGraceMs`.
   */
  private async reattachHeldSessions(): Promise<number> {
    const holder = this.opts.holder;
    const heldRows = this.opts.db
      .prepare(
        `SELECT * FROM sessions
          WHERE status IN ('starting', 'running')
            AND transport = 'structured'
            AND holder_process_id IS NOT NULL`,
      )
      .all() as SessionRow[];

    if (!holder || !holder.configured) {
      if (heldRows.length > 0) {
        for (const row of heldRows) {
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held session after restart (session holder is not configured); resumed as a new process.',
          );
        }
      }
      return 0;
    }

    let processes;
    try {
      if (!holder.isAvailable()) {
        await holder.probe();
      }
      if (!holder.isAvailable()) {
        throw new Error('session holder unreachable');
      }
      processes = await holder.listProcesses();
    } catch (err) {
      if (heldRows.length > 0) {
        this.opts.logger?.warn(
          {
            heldCount: heldRows.length,
            err: err instanceof Error ? err.message : String(err),
          },
          'session holder unreachable on boot; held sessions will fall back to PA-199 resume',
        );
        for (const row of heldRows) {
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held session after restart (session holder was unreachable); resumed as a new process.',
          );
        }
      }
      return 0;
    }

    const byLabel = new Map<string, (typeof processes)[number]>();
    const byId = new Map<string, (typeof processes)[number]>();
    for (const proc of processes) {
      byId.set(proc.id, proc);
      if (proc.label) {
        const existing = byLabel.get(proc.label);
        // Prefer a live process over a retained exited one if a label collides.
        if (!existing || (existing.exited && !proc.exited)) {
          byLabel.set(proc.label, proc);
        }
      }
    }

    const matchedHolderIds = new Set<string>();
    let recovered = 0;

    // PA-291 Phase A: Reattach shared held engine daemons (`opencode serve`, `codex app-server`).
    const opencodeServerRow = readHolderSharedServer(this.opts.db, 'opencode');
    if (opencodeServerRow) {
      const ocProc =
        byLabel.get(holderLabelForServer('opencode')) ??
        byId.get(opencodeServerRow.holder_process_id);
      const ocState = safeParseOpencodeServerState(opencodeServerRow.state_json);
      const ocAdapter = this.opts.agents.get('opencode');
      if (ocProc && !ocProc.exited && ocState && ocAdapter) {
        const rootCwd = this.opts.workspaces.getRoots()[0] ?? process.cwd();
        const built = ocAdapter.buildCommand({ cwd: rootCwd, cols: 80, rows: 24, skipPermissions: false });
        const executable = this.resolveAgentExecutable(built.command);
        if (executable) {
          const env = buildChildEnv({ cwd: rootCwd, overrides: built.env });
          try {
            const reattachedOc = await OpencodeServerManager.reattach({
              executablePath: executable,
              env,
              cwd: rootCwd,
              logger: this.opts.logger,
              holderSocketPath: holder.socketPath!,
              holderProcessId: ocProc.id,
              pid: ocProc.pid,
              fromSeq: ocProc.seq,
              baseUrl: ocState.baseUrl,
              apiVersion: ocState.apiVersion,
              password: ocState.password,
              onExited: () => {
                if (this.opts.db.open) deleteHolderSharedServer(this.opts.db, 'opencode');
                if (this.opencodeServer === reattachedOc) this.opencodeServer = null;
                void holder.forgetProcess(ocProc.id);
              },
            });
            reattachedOc.on('crashed', () => {
              if (this.opencodeServer === reattachedOc) this.opencodeServer = null;
              for (const session of this.live.values()) {
                if (session instanceof OpencodeSession) session.markServerCrashed();
              }
            });
            this.opencodeServer = reattachedOc;
            matchedHolderIds.add(ocProc.id);
          } catch (err) {
            this.opts.logger?.warn(
              { holderProcessId: ocProc.id, err: err instanceof Error ? err.message : String(err) },
              'failed to reattach held opencode serve on boot',
            );
            deleteHolderSharedServer(this.opts.db, 'opencode');
          }
        } else {
          deleteHolderSharedServer(this.opts.db, 'opencode');
        }
      } else {
        deleteHolderSharedServer(this.opts.db, 'opencode');
        if (ocProc?.exited) void holder.forgetProcess(ocProc.id);
      }
    }

    const codexServerRow = readHolderSharedServer(this.opts.db, 'codex');
    let codexReattachedForReplay = false;
    if (codexServerRow) {
      const cxProc =
        byLabel.get(holderLabelForServer('codex')) ??
        byId.get(codexServerRow.holder_process_id);
      const cxState = safeParseCodexServerState(codexServerRow.state_json);
      const cxAdapter = this.opts.agents.get('codex');
      if (cxProc && !cxProc.exited && cxState && cxAdapter) {
        const rootCwd = this.opts.workspaces.getRoots()[0] ?? process.cwd();
        const built = cxAdapter.buildCommand({ cwd: rootCwd, cols: 80, rows: 24, skipPermissions: false });
        const executable = this.resolveAgentExecutable(built.command);
        if (executable) {
          const env = buildChildEnv({ cwd: rootCwd, overrides: built.env });
          try {
            const reattachedCx = await CodexServerManager.reattach({
              executablePath: executable,
              env,
              cwd: rootCwd,
              holderSocketPath: holder.socketPath!,
              holderProcessId: cxProc.id,
              pid: cxProc.pid,
              fromSeq: codexServerRow.last_seq ?? 0,
              savedState: cxState,
              onStateChanged: (nextState) => {
                if (!this.opts.db.open) return;
                updateHolderSharedServer(this.opts.db, 'codex', {
                  state_json: JSON.stringify(nextState),
                });
              },
              onProcessedSeqChanged: (seq, { immediate }) => {
                this.persistSharedServerSeq('codex', seq, immediate);
              },
              onExited: () => {
                if (this.opts.db.open) deleteHolderSharedServer(this.opts.db, 'codex');
                if (this.codexServerHeld === reattachedCx) this.codexServerHeld = null;
                void holder.forgetProcess(cxProc.id);
              },
            });
            reattachedCx.on('crashed', () => {
              if (this.codexServerHeld === reattachedCx) this.codexServerHeld = null;
              for (const session of this.live.values()) {
                if (session instanceof CodexSession && session.survivesServerRestart) {
                  session.markServerCrashed();
                }
              }
            });
            this.codexServerHeld = reattachedCx;
            matchedHolderIds.add(cxProc.id);
            codexReattachedForReplay = true;
          } catch (err) {
            this.opts.logger?.warn(
              { holderProcessId: cxProc.id, err: err instanceof Error ? err.message : String(err) },
              'failed to reattach held codex app-server on boot',
            );
            deleteHolderSharedServer(this.opts.db, 'codex');
          }
        } else {
          deleteHolderSharedServer(this.opts.db, 'codex');
        }
      } else {
        deleteHolderSharedServer(this.opts.db, 'codex');
        if (cxProc?.exited) void holder.forgetProcess(cxProc.id);
      }
    }

    const reattachedCodexSessions: CodexSession[] = [];

    for (const row of heldRows) {
      const adapter = this.opts.agents.get(row.agent);
      if (!adapter || !adapter.transports.includes('structured')) {
        this.heldReattachFallbackNotices.set(
          row.id,
          `Could not reattach to the previous held session (agent "${row.agent}" is unavailable); resumed as a new process.`,
        );
        continue;
      }

      let resolvedCwd: string;
      try {
        resolvedCwd = await this.opts.workspaces.resolveWorkspacePath(row.cwd);
      } catch {
        this.heldReattachFallbackNotices.set(
          row.id,
          'Could not reattach to the previous held session (workspace folder is no longer allowed).',
        );
        continue;
      }

      const callerExplicitSkipPermissions =
        row.explicit_skip_permissions === 1 &&
        adapter.supportsSkipPermissions === true &&
        adapter.forcesSkipPermissions !== true;
      const skipPermissions =
        adapter.forcesSkipPermissions === true ||
        ((row.explicit_skip_permissions === 1 || this.globalSkipPermissions) &&
          adapter.supportsSkipPermissions === true);

      const built = adapter.buildCommand({
        cwd: resolvedCwd,
        cols: row.cols || 120,
        rows: row.rows || 40,
        skipPermissions,
      });
      const executable = this.resolveAgentExecutable(built.command);
      if (!executable) {
        this.heldReattachFallbackNotices.set(
          row.id,
          `Could not reattach to the previous held session (${adapter.displayName} binary was not found).`,
        );
        continue;
      }

      const env = buildChildEnv({
        cwd: resolvedCwd,
        overrides: { ...this.sessionEnvFor(resolvedCwd), ...built.env },
      });
      const workspaceLabel = this.opts.workspaces.labelFor(resolvedCwd);
      const model = row.model ?? undefined;
      const effort =
        row.effort_set === 1 ? ((row.effort ?? null) as EffortLevel | null) : undefined;
      const mode = row.mode ?? undefined;
      const activeTurn = readActiveTurn(this.opts.db, 'session', row.id);
      const activeBgCommands = safeParseStringArray(activeTurn?.background_commands_json);

      // ---- PA-291: opencode reattach (shared held `opencode serve`) ----
      if (adapter.structuredKind === 'opencode-server') {
        if (!this.opencodeServer?.isHeld || !this.opencodeServer.holderProcessId || !row.agent_session_id) {
          this.heldReattachFallbackNotices.set(
            row.id,
            'The previous held opencode server was no longer running after restart; resumed as a new process.',
          );
          continue;
        }
        const ocHolderId = this.opencodeServer.holderProcessId;
        const persistedPerms = safeParsePermissionRequests(row.holder_pending_control_requests_json);
        this.reattachingSessionIds.add(row.id);
        const session = new OpencodeSession(
          {
            id: row.id,
            title: row.title,
            agent: adapter.id,
            agentDisplayName: adapter.displayName,
            cwd: resolvedCwd,
            workspaceLabel,
            eventBufferBytes: this.opts.outputBufferBytes,
            createdAt: row.created_at,
            resumeAgentSessionId: row.agent_session_id,
            ...(model !== undefined ? { model } : {}),
            plannerChatId: row.planner_chat_id ?? null,
            skipPermissions,
            holder: {
              mode: 'reattach',
              initialStartedAt: row.started_at,
              initialBusySince: activeTurn?.started_at ?? null,
              initialBusy: Boolean(activeTurn),
              persistedPermissions: persistedPerms,
              onPendingPermissionsChanged: (pending) => {
                if (!this.opts.db.open) return;
                updateSessionHolderState(this.opts.db, row.id, {
                  holder_pending_control_requests_json:
                    pending.length > 0 ? JSON.stringify(pending) : null,
                });
              },
            },
          },
          this.opencodeServer,
        );
        this.holderProcessIds.set(row.id, ocHolderId);
        this.holderDirectReasons.set(row.id, null);
        this.explicitSkipPermissionsBySession.set(row.id, callerExplicitSkipPermissions);
        if (activeTurn) {
          this.lastTurnContext.set(row.id, {
            origin: activeTurn.origin,
            ...(activeTurn.parent_chat_id ? { parentChatId: activeTurn.parent_chat_id } : {}),
            ...(activeTurn.webhook_delivery_id ? { webhookDeliveryId: activeTurn.webhook_delivery_id } : {}),
            ...(activeTurn.cron_run_id ? { cronRunId: activeTurn.cron_run_id } : {}),
          });
        }
        this.live.set(row.id, session);
        this.wire(session);
        session.on('event', (_seq, event) => {
          if (event.kind === 'session_started') this.persist(session);
        });
        try {
          await session.start();
        } catch (err) {
          this.live.delete(row.id);
          this.holderProcessIds.delete(row.id);
          session.dispose();
          this.opts.logger?.warn({ sessionId: row.id, holderProcessId: ocHolderId, err }, 'held opencode session reattach failed');
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held opencode session after restart; resumed as a new process.',
          );
          continue;
        } finally {
          this.reattachingSessionIds.delete(row.id);
        }
        if (!session.busy) {
          deleteActiveTurn(this.opts.db, 'session', row.id);
        }
        this.persist(session);
        this.reattachedHeldSessionIds.add(row.id);
        recovered += 1;
        this.opts.logger?.info(
          {
            sessionId: row.id,
            holderProcessId: ocHolderId,
            pid: session.pid,
            busy: session.busy,
            pendingApprovals: session.pendingPermissions().length,
          },
          'reattached held opencode session',
        );
        continue;
      }

      // ---- PA-291: codex reattach (shared held `codex app-server`) ----
      if (adapter.structuredKind === 'codex-app-server') {
        if (!this.codexServerHeld?.isHeld || !this.codexServerHeld.holderProcessId || !row.agent_session_id) {
          this.heldReattachFallbackNotices.set(
            row.id,
            'The previous held codex app-server was no longer running after restart; resumed as a new process.',
          );
          continue;
        }
        const cxHolderId = this.codexServerHeld.holderProcessId;
        const cxSessionMeta = safeParseJsonObject(row.holder_init_reply_json);
        const initialTurnId =
          typeof cxSessionMeta?.currentTurnId === 'string' ? cxSessionMeta.currentTurnId : null;
        this.reattachingSessionIds.add(row.id);
        const session = new CodexSession(
          {
            id: row.id,
            title: row.title,
            agent: adapter.id,
            agentDisplayName: adapter.displayName,
            cwd: resolvedCwd,
            workspaceLabel,
            eventBufferBytes: this.opts.outputBufferBytes,
            createdAt: row.created_at,
            resumeAgentSessionId: row.agent_session_id,
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(mode !== undefined ? { mode } : {}),
            plannerChatId: row.planner_chat_id ?? null,
            skipPermissions,
            holder: {
              mode: 'reattach',
              initialStartedAt: row.started_at,
              initialBusySince: activeTurn?.started_at ?? null,
              initialBusy: Boolean(activeTurn),
              initialTurnId,
              onTurnIdChanged: (turnId) => {
                if (!this.opts.db.open) return;
                updateSessionHolderState(this.opts.db, row.id, {
                  holder_init_reply_json: turnId ? JSON.stringify({ currentTurnId: turnId }) : null,
                });
              },
            },
          },
          this.codexServerHeld,
        );
        this.holderProcessIds.set(row.id, cxHolderId);
        this.holderDirectReasons.set(row.id, null);
        this.explicitSkipPermissionsBySession.set(row.id, callerExplicitSkipPermissions);
        if (activeTurn) {
          this.lastTurnContext.set(row.id, {
            origin: activeTurn.origin,
            ...(activeTurn.parent_chat_id ? { parentChatId: activeTurn.parent_chat_id } : {}),
            ...(activeTurn.webhook_delivery_id ? { webhookDeliveryId: activeTurn.webhook_delivery_id } : {}),
            ...(activeTurn.cron_run_id ? { cronRunId: activeTurn.cron_run_id } : {}),
          });
        }
        this.live.set(row.id, session);
        this.wire(session);
        session.on('event', (_seq, event) => {
          if (event.kind === 'session_started') this.persist(session);
          if (event.kind === 'turn_complete') void this.refreshDerivedTitle(session);
        });
        try {
          await session.start();
          reattachedCodexSessions.push(session);
        } catch (err) {
          this.live.delete(row.id);
          this.holderProcessIds.delete(row.id);
          session.dispose();
          this.opts.logger?.warn({ sessionId: row.id, holderProcessId: cxHolderId, err }, 'held codex session reattach failed');
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held codex session after restart; resumed as a new process.',
          );
        } finally {
          this.reattachingSessionIds.delete(row.id);
        }
        continue;
      }

      // Per-session held processes (`claude`, `pi`, `agy`)
      const expectedLabel = holderLabelForSession(row.id);
      const proc =
        byLabel.get(expectedLabel) ??
        (row.holder_process_id ? byId.get(row.holder_process_id) : undefined);

      if (!proc) {
        this.heldReattachFallbackNotices.set(
          row.id,
          'The previous held agent process was no longer running after restart; resumed as a new process.',
        );
        continue;
      }

      matchedHolderIds.add(proc.id);

      if (row.status === 'starting') {
        // A per-session process whose row never reached `'running'` did not
        // finish its startup handshake (or came from a failed start); never
        // reattach it as a running session.
        if (!proc.exited) {
          void holder.signalProcess(proc.id, 'SIGTERM').catch(() => undefined);
        } else {
          void holder.forgetProcess(proc.id);
        }
        continue;
      }

      // ---- PA-291: pi RPC reattach ----
      if (adapter.structuredKind === 'pi-rpc') {
        const savedPiState = safeParsePiHeldState(row.holder_init_reply_json);
        this.reattachingSessionIds.add(row.id);
        const session = new PiSession({
          id: row.id,
          title: row.title,
          agent: adapter.id,
          agentDisplayName: adapter.displayName,
          cwd: resolvedCwd,
          env,
          workspaceLabel,
          eventBufferBytes: this.opts.outputBufferBytes,
          createdAt: row.created_at,
          executablePath: executable,
          ...(row.agent_session_id ? { resumeAgentSessionId: row.agent_session_id } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          plannerChatId: row.planner_chat_id ?? null,
          skipPermissions: true,
          holder: {
            mode: 'reattach',
            socketPath: holder.socketPath!,
            holderProcessId: proc.id,
            fromSeq: row.holder_last_seq ?? 0,
            savedState: savedPiState,
            initialStartedAt: row.started_at,
            initialBusySince: activeTurn?.started_at ?? null,
            initialBusy: !proc.exited && Boolean(activeTurn),
            onStateChanged: (state) => {
              if (!this.opts.db.open) return;
              updateSessionHolderState(this.opts.db, row.id, {
                holder_init_reply_json: JSON.stringify(state),
              });
            },
            onProcessedSeqChanged: (seq, { immediate }) => {
              this.persistSessionHolderSeq(row.id, seq, immediate);
            },
          },
        });
        this.holderProcessIds.set(row.id, proc.id);
        this.holderDirectReasons.set(row.id, null);
        this.explicitSkipPermissionsBySession.set(row.id, callerExplicitSkipPermissions);
        if (activeTurn) {
          this.lastTurnContext.set(row.id, {
            origin: activeTurn.origin,
            ...(activeTurn.parent_chat_id ? { parentChatId: activeTurn.parent_chat_id } : {}),
            ...(activeTurn.webhook_delivery_id ? { webhookDeliveryId: activeTurn.webhook_delivery_id } : {}),
            ...(activeTurn.cron_run_id ? { cronRunId: activeTurn.cron_run_id } : {}),
          });
        }
        this.live.set(row.id, session);
        this.wire(session);
        session.on('event', (_seq, event) => {
          if (event.kind === 'session_started') this.persist(session);
        });
        try {
          await session.start();
        } catch (err) {
          this.live.delete(row.id);
          this.holderProcessIds.delete(row.id);
          session.detachProcess();
          session.dispose();
          this.opts.logger?.warn({ sessionId: row.id, holderProcessId: proc.id, err }, 'held pi session reattach failed');
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held pi session after restart; resumed as a new process.',
          );
          continue;
        } finally {
          this.reattachingSessionIds.delete(row.id);
        }
        this.persist(session);
        if (session.isAlive()) {
          if (!session.busy) deleteActiveTurn(this.opts.db, 'session', row.id);
          this.reattachedHeldSessionIds.add(row.id);
          recovered += 1;
          this.opts.logger?.info(
            { sessionId: row.id, holderProcessId: proc.id, pid: session.pid, busy: session.busy },
            'reattached held pi session',
          );
        } else {
          deleteActiveTurn(this.opts.db, 'session', row.id);
          void holder.forgetProcess(proc.id);
        }
        continue;
      }

      // ---- PA-291: agy ACP reattach ----
      if (adapter.structuredKind === 'agy-cli') {
        const savedAgyState = safeParseAgyHeldState(row.holder_init_reply_json);
        if (!savedAgyState) {
          if (!proc.exited) {
            void holder.signalProcess(proc.id, 'SIGTERM').catch(() => undefined);
          }
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held agy session after restart (missing handshake state); resumed as a new process.',
          );
          continue;
        }
        const persistedItems = safeParseAgyControlItems(row.holder_pending_control_requests_json);
        this.reattachingSessionIds.add(row.id);
        const session = new AgySession({
          id: row.id,
          title: row.title,
          agent: adapter.id,
          agentDisplayName: adapter.displayName,
          cwd: resolvedCwd,
          env,
          workspaceLabel,
          eventBufferBytes: this.opts.outputBufferBytes,
          createdAt: row.created_at,
          executablePath: executable,
          ...(row.agent_session_id ? { resumeAgentSessionId: row.agent_session_id } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(mode !== undefined ? { mode } : {}),
          plannerChatId: row.planner_chat_id ?? null,
          skipPermissions,
          bypassedBySettings: savedAgyState.bypassedBySettings,
          shouldAppendSpokenSummary: () =>
            (this.opts.voiceSpokenSummaryEnabled?.() ?? true) && this.isVoiceModeEnabled(row.id),
          holder: {
            mode: 'reattach',
            socketPath: holder.socketPath!,
            holderProcessId: proc.id,
            fromSeq: row.holder_last_seq ?? 0,
            savedState: savedAgyState,
            persistedControlItems: persistedItems,
            initialStartedAt: row.started_at,
            initialBusySince: activeTurn?.started_at ?? null,
            onSpawned: ({ holderProcessId, pid }) => {
              this.holderProcessIds.set(row.id, holderProcessId);
              this.holderDirectReasons.set(row.id, null);
              if (this.opts.db.open) {
                this.opts.db
                  .prepare('UPDATE sessions SET holder_process_id = ?, pid = ?, holder_direct_reason = NULL WHERE id = ?')
                  .run(holderProcessId, pid, row.id);
              }
            },
            onStateChanged: (state) => {
              if (!this.opts.db.open) return;
              updateSessionHolderState(this.opts.db, row.id, {
                holder_init_reply_json: JSON.stringify(state),
              });
            },
            onPendingControlItemsChanged: (items) => {
              if (!this.opts.db.open) return;
              updateSessionHolderState(this.opts.db, row.id, {
                holder_pending_control_requests_json:
                  items.length > 0 ? JSON.stringify(items) : null,
              });
            },
            onProcessedSeqChanged: (seq, { immediate }) => {
              this.persistSessionHolderSeq(row.id, seq, immediate);
            },
            onProcessExited: (holderProcessId) => {
              void holder.forgetProcess(holderProcessId);
            },
          },
        });
        this.holderProcessIds.set(row.id, proc.id);
        this.holderDirectReasons.set(row.id, null);
        this.explicitSkipPermissionsBySession.set(row.id, callerExplicitSkipPermissions);
        if (activeTurn) {
          this.lastTurnContext.set(row.id, {
            origin: activeTurn.origin,
            ...(activeTurn.parent_chat_id ? { parentChatId: activeTurn.parent_chat_id } : {}),
            ...(activeTurn.webhook_delivery_id ? { webhookDeliveryId: activeTurn.webhook_delivery_id } : {}),
            ...(activeTurn.cron_run_id ? { cronRunId: activeTurn.cron_run_id } : {}),
          });
        }
        this.live.set(row.id, session);
        this.wire(session);
        session.on('title', (rawTitle) => {
          const clamped = clampTitle(rawTitle);
          if (!clamped || clamped === session.derivedTitle) return;
          session.setDerivedTitle(clamped);
          this.persist(session);
        });
        session.on('event', (_seq, event) => {
          if (event.kind === 'session_started') this.persist(session);
          if (event.kind === 'turn_complete') void this.refreshDerivedTitle(session);
        });
        try {
          await session.start();
        } catch (err) {
          this.live.delete(row.id);
          this.holderProcessIds.delete(row.id);
          session.detachProcess();
          session.dispose();
          this.opts.logger?.warn({ sessionId: row.id, holderProcessId: proc.id, err }, 'held agy session reattach failed');
          this.heldReattachFallbackNotices.set(
            row.id,
            'Could not reattach to the previous held agy session after restart; resumed as a new process.',
          );
          continue;
        } finally {
          this.reattachingSessionIds.delete(row.id);
        }
        this.persist(session);
        if (session.isAlive()) {
          if (!session.busy) deleteActiveTurn(this.opts.db, 'session', row.id);
          this.reattachedHeldSessionIds.add(row.id);
          recovered += 1;
          this.opts.logger?.info(
            {
              sessionId: row.id,
              holderProcessId: proc.id,
              pid: session.pid,
              busy: session.busy,
              pendingApprovals: session.pendingPermissions().length,
              backgroundCommands: session.backgroundCommands.length,
            },
            'reattached held agy session',
          );
        } else {
          deleteActiveTurn(this.opts.db, 'session', row.id);
          void holder.forgetProcess(proc.id);
        }
        continue;
      }

      // ---- PA-290: Claude (`StructuredSession`) reattach ----
      const savedInitReply = safeParseJsonObject(row.holder_init_reply_json);
      if (!savedInitReply) {
        if (!proc.exited) {
          void holder.signalProcess(proc.id, 'SIGTERM').catch(() => undefined);
        }
        this.heldReattachFallbackNotices.set(
          row.id,
          'Could not reattach to the previous held session after restart (missing handshake state); resumed as a new process.',
        );
        continue;
      }

      const persistedControlRequests = safeParseControlRequests(
        row.holder_pending_control_requests_json,
      );
      const seenUuids = safeParseStringArray(row.holder_seen_uuids_json);
      const additionalDirectories = safeParseStringArray(row.additional_directories_json);

      this.reattachingSessionIds.add(row.id);
      let reattachProc: ClaudeHolderProcess;
      try {
        reattachProc = await ClaudeHolderProcess.attach(holder.socketPath!, proc.id, {
          fromSeq: row.holder_last_seq ?? 0,
          savedInitReply,
          persistedControlRequests,
          callbacks: this.buildHolderCallbacks(row.id),
        });
      } catch (err) {
        this.reattachingSessionIds.delete(row.id);
        this.opts.logger?.warn(
          { sessionId: row.id, holderProcessId: proc.id, err },
          'failed to attach to held session on boot',
        );
        this.heldReattachFallbackNotices.set(
          row.id,
          'Could not reattach to the previous held session after restart; resumed as a new process.',
        );
        continue;
      }

      const restoredMcp = this.mcpTokenRestore?.(row.id) ?? {
        notesMcpAttached: false,
        browserMcpAttached: false,
        desktopMcpAttached: false,
      };

      const initialTurnActive =
        !proc.exited &&
        (persistedControlRequests.length > 0 ||
          Boolean(activeTurn && (activeBgCommands.length === 0 || activeTurn.parked_kind !== null)));

      const session = new StructuredSession({
        id: row.id,
        title: row.title,
        agent: adapter.id,
        agentDisplayName: adapter.displayName,
        cwd: resolvedCwd,
        env,
        workspaceLabel,
        eventBufferBytes: this.opts.outputBufferBytes,
        createdAt: row.created_at,
        executablePath: executable,
        ...(adapter.staticModels && adapter.staticModels.length > 0
          ? { staticModels: adapter.staticModels }
          : {}),
        ...(row.agent_session_id ? { resumeAgentSessionId: row.agent_session_id } : {}),
        ...(this.opts.maxBudgetUsd !== undefined ? { maxBudgetUsd: this.opts.maxBudgetUsd } : {}),
        skipPermissions,
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
        plannerChatId: row.planner_chat_id ?? null,
        holder: {
          mode: 'reattach',
          process: reattachProc,
          initialStartedAt: row.started_at,
          initialBusySince: activeTurn?.started_at ?? null,
          initialTurnActive,
          initialBackgroundCommands: activeBgCommands,
          initialSeenUuids: seenUuids,
          fleetMcpAttached: row.attach_fleet_mcp === 1,
          notesMcpAttached: restoredMcp.notesMcpAttached,
          browserMcpAttached: restoredMcp.browserMcpAttached,
          desktopMcpAttached: restoredMcp.desktopMcpAttached,
          onSeenUuidsChanged: (uuids) => this.persistHolderSeenUuids(row.id, uuids),
        },
      });

      this.holderProcessIds.set(row.id, proc.id);
      this.holderDirectReasons.set(row.id, null);
      this.explicitSkipPermissionsBySession.set(row.id, callerExplicitSkipPermissions);
      if (activeTurn) {
        this.lastTurnContext.set(row.id, {
          origin: activeTurn.origin,
          ...(activeTurn.parent_chat_id ? { parentChatId: activeTurn.parent_chat_id } : {}),
          ...(activeTurn.webhook_delivery_id ? { webhookDeliveryId: activeTurn.webhook_delivery_id } : {}),
          ...(activeTurn.cron_run_id ? { cronRunId: activeTurn.cron_run_id } : {}),
        });
      }

      this.live.set(row.id, session);
      this.wire(session);
      session.on('event', (_seq, event) => {
        if (event.kind === 'session_started') {
          this.persist(session);
        }
        if (event.kind === 'turn_complete') void this.refreshDerivedTitle(session);
      });

      try {
        await session.start();
        await session.waitForReattachDrain(1_500);
      } catch (err) {
        this.reattachingSessionIds.delete(row.id);
        this.live.delete(row.id);
        this.holderProcessIds.delete(row.id);
        this.notesMcpRelease?.(row.id);
        this.browserMcpRelease?.(row.id);
        this.desktopMcpRelease?.(row.id);
        reattachProc.detach();
        this.opts.logger?.warn({ sessionId: row.id, holderProcessId: proc.id, err }, 'held session reattach failed');
        this.heldReattachFallbackNotices.set(
          row.id,
          'Could not reattach to the previous held session after restart; resumed as a new process.',
        );
        continue;
      } finally {
        this.reattachingSessionIds.delete(row.id);
      }

      this.persist(session);
      if (session.isAlive()) {
        this.reattachedHeldSessionIds.add(row.id);
        recovered += 1;
        this.opts.logger?.info(
          {
            sessionId: row.id,
            holderProcessId: proc.id,
            pid: session.pid,
            busy: session.busy,
            pendingApprovals: session.pendingPermissions().length,
          },
          'reattached held Claude session',
        );
      } else {
        // Process exited while detached; replay drained its remaining output and
        // recorded its real exit status cleanly. Clear any lingering active_turns row.
        deleteActiveTurn(this.opts.db, 'session', row.id);
        void holder.forgetProcess(proc.id);
        this.opts.logger?.info(
          {
            sessionId: row.id,
            holderProcessId: proc.id,
            status: session.status,
            exitCode: session.exitCode,
          },
          'held Claude session exited while detached; replayed final output',
        );
      }
    }

    // PA-291: Now that every surviving CodexSession has registered its threadId
    // on `codexServerHeld`, re-inject persisted approvals and replay buffered stdout.
    if (codexReattachedForReplay && this.codexServerHeld) {
      await this.codexServerHeld.finishReattachReplay();
      for (const session of reattachedCodexSessions) {
        session.refreshReadOnlyCapabilitiesAfterReattach();
        if (!session.busy) {
          deleteActiveTurn(this.opts.db, 'session', session.id);
        }
        this.persist(session);
        if (session.isAlive()) {
          this.reattachedHeldSessionIds.add(session.id);
          recovered += 1;
          this.opts.logger?.info(
            {
              sessionId: session.id,
              holderProcessId: this.codexServerHeld?.holderProcessId,
              pid: session.pid,
              busy: session.busy,
              pendingApprovals: session.pendingPermissions().length,
            },
            'reattached held codex session',
          );
        }
      }
    }

    // PA-290 / PA-291: Detect orphan holder processes (live processes with no matching session or shared server row).
    // PA-293: Reattach held terminal PTY sessions (Docker two-container split)
    // before orphan reaping so live PTY children are never mistaken for orphans.
    if (this.holderPtyBackend) {
      const heldPtyRows = this.opts.db
        .prepare(
          `SELECT * FROM sessions
            WHERE status IN ('starting', 'running')
              AND transport = 'terminal'
              AND holder_process_id IS NOT NULL`,
        )
        .all() as SessionRow[];

      for (const row of heldPtyRows) {
        const proc =
          (row.holder_process_id ? byId.get(row.holder_process_id) : undefined) ??
          byLabel.get(holderLabelForSession(row.id));
        if (!proc || proc.exited) {
          if (proc?.exited) void holder.forgetProcess(proc.id);
          continue;
        }
        let handle;
        try {
          handle = await this.holderPtyBackend.recover(proc.id, {
            sessionId: row.id,
            command: row.command,
            args: safeParseArgs(row.args_json),
            cwd: row.cwd,
            env: {},
            cols: row.cols,
            rows: row.rows,
          });
        } catch (err) {
          this.opts.logger?.warn(
            { sessionId: row.id, holderProcessId: proc.id, err },
            'failed to recover held PTY terminal session',
          );
          continue;
        }
        if (!handle) continue;

        const session = new PtySession(
          {
            id: row.id,
            title: row.title,
            agent: row.agent,
            agentDisplayName: this.opts.agents.get(row.agent)?.displayName ?? row.agent,
            command: row.command,
            args: safeParseArgs(row.args_json),
            cwd: row.cwd,
            env: {},
            envOverrideKeys: [],
            cols: row.cols,
            rows: row.rows,
            workspaceLabel: this.opts.workspaces.labelFor(row.cwd),
            outputBufferBytes: this.opts.outputBufferBytes,
            createdAt: row.created_at,
            skipPermissions: row.skip_permissions === 1,
          },
          this.holderPtyBackend,
        );
        this.holderProcessIds.set(row.id, proc.id);
        this.holderDirectReasons.set(row.id, null);
        session.adopt(handle, row.started_at ?? row.created_at);
        this.wire(session);
        this.live.set(row.id, session);
        this.persist(session);
        matchedHolderIds.add(proc.id);
        this.reattachedHeldSessionIds.add(row.id);
        recovered += 1;
        this.opts.logger?.info(
          { sessionId: row.id, holderProcessId: proc.id, pid: session.pid },
          'reattached held PTY terminal session',
        );
      }
    }

    const orphans = processes.filter(
      (p) =>
        !p.exited &&
        !matchedHolderIds.has(p.id) &&
        (p.label === null || isPocketAgentHolderLabel(p.label)),
    );
    holder.setOrphanProcessIds(orphans.map((o) => o.id));
    if (orphans.length > 0) {
      this.opts.logger?.warn(
        {
          orphanCount: orphans.length,
          graceMs: holder.orphanGraceMs,
          orphans: orphans.map((o) => ({ id: o.id, pid: o.pid, label: o.label })),
        },
        'orphan session holder processes detected; scheduling termination after grace period',
      );
      const orphanIds = orphans.map((o) => o.id);
      if (this.orphanReapTimer !== null) clearTimeout(this.orphanReapTimer);
      this.orphanReapTimer = setTimeout(() => {
        this.orphanReapTimer = null;
        void this.reapOrphanHolderProcesses(orphanIds);
      }, holder.orphanGraceMs);
      this.orphanReapTimer.unref?.();
    }

    return recovered;
  }

  private async reapOrphanHolderProcesses(candidateIds: readonly string[]): Promise<void> {
    const holder = this.opts.holder;
    if (!holder || !holder.configured || this.shuttingDown) return;
    try {
      const current = await holder.listProcesses();
      const liveOwnedHolderIds = new Set<string>();
      for (const session of this.live.values()) {
        if (!session.isAlive()) continue;
        const hpId = this.getHolderProcessId(session.id);
        if (hpId) liveOwnedHolderIds.add(hpId);
      }
      if (this.opencodeServer?.isHeld && this.opencodeServer.holderProcessId) {
        liveOwnedHolderIds.add(this.opencodeServer.holderProcessId);
      }
      if (this.codexServerHeld?.isHeld && this.codexServerHeld.holderProcessId) {
        liveOwnedHolderIds.add(this.codexServerHeld.holderProcessId);
      }
      const stillOrphan = current.filter(
        (p) => !p.exited && candidateIds.includes(p.id) && !liveOwnedHolderIds.has(p.id),
      );
      if (stillOrphan.length === 0) {
        holder.setOrphanProcessIds([]);
        return;
      }
      this.opts.logger?.warn(
        {
          orphanCount: stillOrphan.length,
          orphans: stillOrphan.map((o) => ({ id: o.id, pid: o.pid, label: o.label })),
        },
        'terminating orphan session holder processes after grace period',
      );
      await Promise.allSettled(stillOrphan.map((o) => holder.signalProcess(o.id, 'SIGTERM')));
      await new Promise((r) => setTimeout(r, 2_000));
      if (this.shuttingDown) return;
      const after = await holder.listProcesses();
      const stubborn = after.filter(
        (p) => !p.exited && stillOrphan.some((o) => o.id === p.id),
      );
      if (stubborn.length > 0) {
        await Promise.allSettled(stubborn.map((o) => holder.signalProcess(o.id, 'SIGKILL')));
      }
      holder.setOrphanProcessIds([]);
    } catch (err) {
      this.opts.logger?.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'failed to reap orphan session holder processes',
      );
    }
  }

  /**
   * Re-adopt processes left running by a previous server.
   *
   * Each recovered session gets a fresh epoch, because its output buffer starts
   * empty: any client still holding a sequence number from the old stream must
   * resynchronise rather than resume.
   */
  private async recoverSessions(): Promise<number> {
    const backend = this.opts.backend;
    if (!backend.survivesServerRestart || !backend.recover || !backend.listRecoverable) return 0;

    const available = await backend.listRecoverable();
    if (available.length === 0) return 0;
    const availableSet = new Set(available);

    const rows = this.opts.db
      .prepare(
        `SELECT * FROM sessions
          WHERE status IN ('starting', 'running')
            AND backend = ?
            AND external_id IS NOT NULL`,
      )
      .all(backend.id) as SessionRow[];

    let recovered = 0;
    for (const row of rows) {
      if (!row.external_id || !availableSet.has(row.external_id)) continue;

      const session = new PtySession(
        {
          id: row.id,
          title: row.title,
          agent: row.agent,
          agentDisplayName: this.opts.agents.get(row.agent)?.displayName ?? row.agent,
          command: row.command,
          args: safeParseArgs(row.args_json),
          cwd: row.cwd,
          env: {},
          envOverrideKeys: [],
          cols: row.cols,
          rows: row.rows,
          workspaceLabel: this.opts.workspaces.labelFor(row.cwd),
          outputBufferBytes: this.opts.outputBufferBytes,
          createdAt: row.created_at,
          skipPermissions: row.skip_permissions === 1,
        },
        backend,
      );

      let handle;
      try {
        handle = await backend.recover(row.external_id, {
          sessionId: row.id,
          command: row.command,
          args: safeParseArgs(row.args_json),
          cwd: row.cwd,
          env: {},
          cols: row.cols,
          rows: row.rows,
        });
      } catch (err) {
        this.opts.logger?.warn({ sessionId: row.id, err }, 'failed to recover session');
        continue;
      }
      if (!handle) continue;

      session.adopt(handle, row.started_at ?? row.created_at);
      this.wire(session);
      this.live.set(row.id, session);
      this.persist(session);
      recovered++;
    }

    if (recovered > 0) {
      this.opts.logger?.info({ recovered, backend: backend.id }, 'recovered running sessions');
    }
    return recovered;
  }

  /**
   * Grace period before an unanswered approval turns into a push.
   *
   * A phone that is awake and looking at the session should answer from the
   * sheet, not get buzzed. Zero delay when nothing is attached at all.
   */
  private static readonly APPROVAL_NOTIFY_DELAY_MS = 15_000;

  private readonly approvalTimers = new Map<string, NodeJS.Timeout>();

  /**
   * Called when a working tree may have just come free.
   *
   * The run queue subscribes here so a directory released by *any* session —
   * a webhook run, a cron run, or a human's own chat — starts whatever was
   * waiting on it. Without this the queue would only notice on its 30s sweep.
   */
  private readonly treeIdleListeners = new Set<(treeRoot: string) => void>();

  /** Subscribe to "a working tree may be free now". Returns an unsubscribe. */
  onTreeIdle(listener: (treeRoot: string) => void): () => void {
    this.treeIdleListeners.add(listener);
    return () => this.treeIdleListeners.delete(listener);
  }

  private readonly scheduledTreeIdleRoots = new Set<string>();

  private notifyTreeIdle(cwd: string): void {
    const root = treeRootOf(cwd);
    for (const listener of this.treeIdleListeners) {
      try {
        listener(root);
      } catch (err) {
        this.opts.logger?.warn({ err, root }, 'tree-idle listener threw');
      }
    }
  }

  /**
   * PA-199 (Round 7 R7-5): defer `notifyTreeIdle` to a microtask (coalesced per
   * tree root) when triggered from structured `'idle'` or `onTurnComplete`.
   * Backends emit `'idle'` inside `setBusy(false)` one statement before
   * `emitEvent(turn_complete)`, and `SessionManager`'s `'event'` listener is
   * registered first — so pumping `RunQueue` synchronously would start the next
   * queued prompt BEFORE later `'event'` listeners (WS tabs, MCP `wait_for_turn`,
   * `RunExecutor.watch`) observe `turn_complete` for the ending turn.
   */
  private scheduleTreeIdle(cwd: string): void {
    const root = treeRootOf(cwd);
    if (this.scheduledTreeIdleRoots.has(root)) return;
    this.scheduledTreeIdleRoots.add(root);
    queueMicrotask(() => {
      this.scheduledTreeIdleRoots.delete(root);
      if (!this.shuttingDown) {
        this.notifyTreeIdle(cwd);
      }
    });
  }

  /**
   * Called when `forget()` actually removes a session's record.
   *
   * The WS layer subscribes here, once, at server setup — not per connection
   * — so a tab already attached to a session that gets removed from a
   * *different* tab/view (PA-40) is told the same way a fresh `attach` to a
   * since-forgotten session already is, rather than sitting idle forever
   * believing the session still exists.
   */
  private readonly forgottenListeners = new Set<(id: string) => void>();

  /** Subscribe to "a session's record was just forgotten". Returns an unsubscribe. */
  onForgotten(listener: (id: string) => void): () => void {
    this.forgottenListeners.add(listener);
    return () => this.forgottenListeners.delete(listener);
  }

  private notifyForgotten(id: string): void {
    for (const listener of this.forgottenListeners) {
      try {
        listener(id);
      } catch (err) {
        this.opts.logger?.warn({ err, id }, 'forgotten listener threw');
      }
    }
  }

  /**
   * Called when `terminate()` actually stops a live session — a deliberate
   * "close this session" action (a fleet card's X, a session header's Stop
   * button, the Active Sessions dialog, ...), not a session finishing on its
   * own. That distinction matters: an agent that simply completes its turn
   * must not chase away a tab someone is reading the result in, but a session
   * someone explicitly closed elsewhere should not go on looking live in a
   * tab that never heard about it (PA-40). Separate from `onForgotten`
   * because `terminate()` leaves the record behind — still resumable, still
   * a 200 from `GET /api/sessions/:id` — so the WS push it drives is a
   * different, milder error code than `forget()`'s `not_found`.
   */
  private readonly terminatedListeners = new Set<(id: string) => void>();

  /** Subscribe to "a live session was just explicitly stopped". Returns an unsubscribe. */
  onTerminated(listener: (id: string) => void): () => void {
    this.terminatedListeners.add(listener);
    return () => this.terminatedListeners.delete(listener);
  }

  private notifyTerminated(id: string): void {
    for (const listener of this.terminatedListeners) {
      try {
        listener(id);
      } catch (err) {
        this.opts.logger?.warn({ err, id }, 'terminated listener threw');
      }
    }
  }

  /**
   * Called when `hideChat()` above actually removes a conversation from the
   * list (PA-40 round 3, reporter: double-click a finished chat to open it
   * read-only in `ChatPreviewPage`, click that same row's "Remove from
   * list", and the open tab never closed). `forgottenListeners`/
   * `terminatedListeners` above both fire only for a *session* id, reaching
   * a tab that `attach`ed to one — `ChatPreviewPage` never does, since it
   * reads a finished transcript once over plain HTTP and has no process to
   * observe. This is the conversation-id counterpart the ws layer's
   * `watch_conversation` subscribes to instead.
   */
  private readonly chatHiddenListeners = new Set<(conversationId: string) => void>();

  /** Subscribe to "a conversation was just removed from the list". Returns an unsubscribe. */
  onChatHidden(listener: (conversationId: string) => void): () => void {
    this.chatHiddenListeners.add(listener);
    return () => this.chatHiddenListeners.delete(listener);
  }

  private notifyChatHidden(conversationId: string): void {
    for (const listener of this.chatHiddenListeners) {
      try {
        listener(conversationId);
      } catch (err) {
        this.opts.logger?.warn({ err, conversationId }, 'chat-hidden listener threw');
      }
    }
  }

  /**
   * PA-76: Called when a structured session turn finishes.
   * Backs SubagentSupervisor and other consumers needing session-specific completion signals.
   */
  private readonly sessionTurnCompleteListeners = new Set<(sessionId: string) => void>();

  /** Subscribe to "a structured session finished its turn". Returns an unsubscribe. */
  onSessionTurnComplete(listener: (sessionId: string) => void): () => void {
    this.sessionTurnCompleteListeners.add(listener);
    return () => this.sessionTurnCompleteListeners.delete(listener);
  }

  private notifySessionTurnComplete(sessionId: string): void {
    for (const listener of this.sessionTurnCompleteListeners) {
      try {
        listener(sessionId);
      } catch (err) {
        this.opts.logger?.warn({ err, sessionId }, 'session-turn-complete listener threw');
      }
    }
  }

  /**
   * PA-76: Called when pending permissions change on a session.
   */
  private readonly sessionPermissionChangeListeners = new Set<
    (sessionId: string, pendingCount: number) => void
  >();

  /** Subscribe to "pending permissions count changed on a session". Returns an unsubscribe. */
  onSessionPermissionChange(listener: (sessionId: string, pendingCount: number) => void): () => void {
    this.sessionPermissionChangeListeners.add(listener);
    return () => this.sessionPermissionChangeListeners.delete(listener);
  }

  private notifySessionPermissionChange(sessionId: string, pendingCount: number): void {
    for (const listener of this.sessionPermissionChangeListeners) {
      try {
        listener(sessionId, pendingCount);
      } catch (err) {
        this.opts.logger?.warn({ err, sessionId, pendingCount }, 'session-permission-change listener threw');
      }
    }
  }

  /**
   * PA-199: enter graceful-shutdown mode at the synchronous cutoff point
   * (after non-turn services stop, right before `cron.stop`/`webhooks.stop`/
   * `browsers.shutdown`/`sessions.shutdown`). Snapshots every currently
   * mid-turn preserved structured session right here so a turn that errors
   * because `browsers.shutdown()` closed its Chromium still stays preserved in
   * `active_turns` and persists as `interrupted` rather than deleting its row.
   */
  beginShutdown(opts: { preserveHuman: boolean; preserveUnattended: boolean }): void {
    this.shuttingDown = true;
    this.shutdownPreserve = {
      human: opts.preserveHuman,
      unattended: opts.preserveUnattended,
    };
    for (const session of this.live.values()) {
      if (
        !session.survivesServerRestart &&
        session.isAlive() &&
        session.transport === 'structured' &&
        isMidTurn(session)
      ) {
        this.syncActiveTurnBackgroundCommands(session);
        const active = readActiveTurn(this.opts.db, 'session', session.id);
        if (active && this.shouldPreserveOriginOnShutdown(active.origin)) {
          this.shutdownInterruptedIds.add(session.id);
        }
      }
    }
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** PA-199: true iff `sessionId` was actively mid-turn and preserved when `shutdown()` cut it off. */
  wasInterruptedByShutdown(sessionId: string): boolean {
    return this.shutdownInterruptedIds.has(sessionId);
  }

  shouldPreserveOriginOnShutdown(origin: ActiveTurnOrigin): boolean {
    if (!this.shuttingDown) return false;
    return isHumanTurnOrigin(origin)
      ? this.shutdownPreserve.human
      : this.shutdownPreserve.unattended;
  }

  /**
   * PA-199: stamp the origin/trigger context for the next turn on `sessionId`.
   * Consumed when the session transitions `busy: false -> true` (or, for a
   * structured session kept busy only by background work or wake-grace — e.g.
   * Claude `StructuredSession` or `AgySession` — when `prompt()` emits
   * `turn_started`, Round 8 R8-N2 / Round 9 R9-3).
   *
   * Round 7 R7-4 / Round 9 R9-3: ignore when `startsNewTurnOnPrompt()` is
   * false (an active turn is already running or parked on an `ask_question`),
   * because a prompt into that turn joins it without starting a new turn and
   * would leave stale context behind for a later self-woken turn.
   */
  setPendingTurnContext(sessionId: string, context: SessionTurnContext): void {
    const live = this.live.get(sessionId);
    if (live && live.transport === 'structured' && !live.startsNewTurnOnPrompt()) {
      return;
    }
    this.pendingTurnContext.set(sessionId, context);
  }

  /**
   * PA-301: record the timestamp of a human/MCP prompt sent to `sessionId` in
   * memory and SQLite (`sessions.last_human_prompt_at`) so Guardrail #4
   * ("session moved on") stays accurate across restarts and resumes.
   */
  recordHumanPromptAt(sessionId: string, timestamp = Date.now()): void {
    const prev = this.lastHumanPromptAtMap.get(sessionId);
    if (prev === undefined || timestamp > prev) {
      this.lastHumanPromptAtMap.set(sessionId, timestamp);
    }
    updateSessionLastHumanPromptAt(this.opts.db, sessionId, timestamp);
  }

  /**
   * PA-301: return the latest human/MCP prompt timestamp for `sessionId` (or
   * across resumed session rows sharing `agentSessionId`), or `null` if none.
   */
  getLastHumanPromptAt(sessionId: string, agentSessionId?: string | null): number | null {
    const inMem = this.lastHumanPromptAtMap.get(sessionId) ?? null;
    const persisted = readSessionLastHumanPromptAt(this.opts.db, sessionId, agentSessionId);
    if (inMem !== null && persisted !== null) return Math.max(inMem, persisted);
    return inMem ?? persisted;
  }

  /** PA-199: subscribe to any live session exiting (for admission-queued re-activations). */
  onSessionExit(listener: (sessionId: string) => void): () => void {
    this.sessionExitListeners.add(listener);
    return () => this.sessionExitListeners.delete(listener);
  }

  /** PA-321: subscribe to a structured session entering idle (for derived transcript indexing). */
  onSessionIdle(listener: (sessionId: string) => void): () => void {
    this.sessionIdleListeners.add(listener);
    return () => this.sessionIdleListeners.delete(listener);
  }

  private notifySessionIdle(sessionId: string): void {
    for (const listener of this.sessionIdleListeners) {
      try {
        listener(sessionId);
      } catch (err) {
        this.opts.logger?.warn({ err, sessionId }, 'session-idle listener threw');
      }
    }
  }

  /** PA-199 (Round 4 §1): subscribe to a session being reactivated in place with a fresh epoch. */
  onSessionReactivated(listener: (sessionId: string) => void): () => void {
    this.sessionReactivatedListeners.add(listener);
    return () => this.sessionReactivatedListeners.delete(listener);
  }

  /** PA-199 (Round 4 §2): register boot-gate status lookup for `SessionInfo.resuming`. */
  setResumingProvider(provider: (sessionId: string) => { reason: string } | null): void {
    this.resumingProvider = provider;
  }

  /** PA-199 (Round 5 A1): register conversation-id boot-gate check for `create()`. */
  setConversationResumingChecker(
    checker: (agentSessionId: string) => { sessionId: string; reason: string } | null,
  ): void {
    this.conversationResumingChecker = checker;
  }

  /** PA-199 (Round 5 Rule A): true when `conversationId` belongs to a session inside the boot gate. */
  isConversationResuming(conversationId: string): boolean {
    return this.conversationResumingChecker(conversationId) !== null;
  }

  /** PA-199 (Round 5 Rule A): register cwd boot-gate check for `hasAliveSessionIn()`. */
  setHasResumingSessionInProvider(provider: (cwd: string) => boolean): void {
    this.hasResumingSessionInProvider = provider;
  }

  /** PA-199 (Round 5 A6): register stop/cancel escape hatch for sessions still in the boot gate. */
  setCancelResumingHandler(handler: (sessionId: string, reason: string) => boolean): void {
    this.cancelResumingHandler = handler;
  }

  /** PA-199 (Round 5 A5): explicitly emit `onSessionReactivated` once boot gate ends. */
  notifyReactivated(sessionId: string): void {
    this.notifySessionReactivated(sessionId);
  }

  /** PA-199 (Round 4 §1): register cache-reset hook (e.g. clearing stale RunQueue grants) before reactivation. */
  setBeforeReactivateHook(hook: (sessionId: string) => void): void {
    this.onBeforeReactivate = hook;
  }

  private notifySessionReactivated(sessionId: string): void {
    for (const listener of this.sessionReactivatedListeners) {
      try {
        listener(sessionId);
      } catch (err) {
        this.opts.logger?.warn({ err, sessionId }, 'session-reactivated listener threw');
      }
    }
  }

  private notifySessionExit(sessionId: string): void {
    for (const listener of this.sessionExitListeners) {
      try {
        listener(sessionId);
      } catch (err) {
        this.opts.logger?.warn({ err, sessionId }, 'session-exit listener threw');
      }
    }
  }

  /** PA-199: mark a dead/interrupted session row as `error` (e.g. crash-loop cap). */
  markSessionError(sessionId: string): void {
    this.opts.db
      .prepare(`UPDATE sessions SET status = 'error', ended_at = COALESCE(ended_at, ?) WHERE id = ?`)
      .run(Date.now(), sessionId);
  }

  private defaultTurnContext(session: StructuredLikeSession): SessionTurnContext {
    if (session.plannerChatId) {
      return { origin: 'subagent', parentChatId: session.plannerChatId };
    }
    if (readMcpOwnedWork(this.opts.db, 'session', session.id) !== null) {
      return { origin: 'mcp' };
    }
    return { origin: 'human' };
  }

  private backgroundCommandsFor(session: ManagedSession): string[] {
    if (session instanceof AgySession || session instanceof StructuredSession) {
      return session.backgroundCommands;
    }
    return [];
  }

  private syncActiveTurnBackgroundCommands(session: ManagedSession): void {
    if (session.transport !== 'structured') return;
    if (this.shutdownInterruptedIds.has(session.id)) return;
    if (!session.isAlive() || !session.busy) return;
    const bg = this.backgroundCommandsFor(session);
    updateActiveTurnBackgroundCommands(
      this.opts.db,
      'session',
      session.id,
      bg.length > 0 ? JSON.stringify(bg) : null,
    );
  }

  private onStructuredBusyChanged(session: StructuredLikeSession, busy: boolean): void {
    if (busy) {
      if (this.shuttingDown) return;
      const ctx =
        this.pendingTurnContext.get(session.id) ??
        this.lastTurnContext.get(session.id) ??
        this.defaultTurnContext(session);
      this.pendingTurnContext.delete(session.id);
      this.lastTurnContext.set(session.id, {
        origin: ctx.origin,
        ...(ctx.parentChatId !== undefined ? { parentChatId: ctx.parentChatId } : {}),
        ...(ctx.webhookDeliveryId !== undefined ? { webhookDeliveryId: ctx.webhookDeliveryId } : {}),
        ...(ctx.cronRunId !== undefined ? { cronRunId: ctx.cronRunId } : {}),
      });
      const bg = this.backgroundCommandsFor(session);
      const startedAt = ctx.preserveStartedAt ?? session.busySince ?? Date.now();
      if (isHumanTurnOrigin(ctx.origin) || ctx.origin === 'mcp') {
        this.recordHumanPromptAt(session.id, startedAt);
      }
      this.recordStructuredTurnStart(session, startedAt);
      upsertActiveTurn(this.opts.db, {
        kind: 'session',
        target_id: session.id,
        origin: ctx.origin,
        parent_chat_id: ctx.parentChatId ?? null,
        webhook_delivery_id: ctx.webhookDeliveryId ?? null,
        cron_run_id: ctx.cronRunId ?? null,
        started_at: startedAt,
        parked_kind: parkedKindFromPermissions(session.pendingPermissions()),
        background_commands_json: bg.length > 0 ? JSON.stringify(bg) : null,
        ...(ctx.attempts !== undefined ? { attempts: ctx.attempts } : {}),
      });
      this.persist(session);
      return;
    }

    if (this.shutdownInterruptedIds.has(session.id)) {
      return;
    }
    this.clearCompletedSessionTurn(session);
  }

  /**
   * PA-199 (Round 8 R8-N2 / Round 9 R9-3 & R9-4): a structured session
   * (Claude `StructuredSession` or `AgySession`) kept busy solely by
   * background work or wake-grace starts a brand-new turn when prompted
   * without firing `busy: false -> true`. Consume any stamped
   * `pendingTurnContext` — or fall back to `defaultTurnContext(session)` with
   * trigger IDs cleared when unstamped (R9-4) — and update `active_turns` +
   * `lastTurnContext` so the new turn never retains the finished turn's
   * webhook/cron origin or trigger IDs.
   */
  private onStructuredTurnStartedWhileBusy(session: StructuredLikeSession): void {
    if (this.shuttingDown) return;
    const stamped = this.pendingTurnContext.get(session.id);
    this.pendingTurnContext.delete(session.id);
    const ctx = stamped ?? this.defaultTurnContext(session);
    this.lastTurnContext.set(session.id, {
      origin: ctx.origin,
      ...(ctx.parentChatId !== undefined ? { parentChatId: ctx.parentChatId } : {}),
      ...(ctx.webhookDeliveryId !== undefined ? { webhookDeliveryId: ctx.webhookDeliveryId } : {}),
      ...(ctx.cronRunId !== undefined ? { cronRunId: ctx.cronRunId } : {}),
    });
    const bg = this.backgroundCommandsFor(session);
    const startedAt = ctx.preserveStartedAt ?? Date.now();
    if (isHumanTurnOrigin(ctx.origin) || ctx.origin === 'mcp') {
      this.recordHumanPromptAt(session.id, startedAt);
    }
    this.recordStructuredTurnStart(session, startedAt);
    upsertActiveTurn(this.opts.db, {
      kind: 'session',
      target_id: session.id,
      origin: ctx.origin,
      parent_chat_id: ctx.parentChatId ?? null,
      webhook_delivery_id: ctx.webhookDeliveryId ?? null,
      cron_run_id: ctx.cronRunId ?? null,
      started_at: startedAt,
      parked_kind: parkedKindFromPermissions(session.pendingPermissions()),
      background_commands_json: bg.length > 0 ? JSON.stringify(bg) : null,
      ...(ctx.attempts !== undefined ? { attempts: ctx.attempts } : {}),
    });
    this.persist(session);
  }

  /**
   * PA-199: clear trigger provenance from `lastTurnContext` and remove the
   * `active_turns` row when a coding session's turn finishes normally.
   * Idempotent so both `busy: false` and error-free `turn_complete` during
   * pre-terminate shutdown (`browsers.shutdown()`) leave clean state.
   */
  private clearCompletedSessionTurn(session: StructuredLikeSession): void {
    // PA-199 (Round 7 R7-4): drop any unconsumed pending turn context when a
    // turn completes so a later self-woken turn can never inherit stale context.
    this.pendingTurnContext.delete(session.id);
    // PA-199: trigger IDs belong only to the turn they started. Once that turn
    // ends naturally, clear them from `lastTurnContext` so later unstamped
    // turns (e.g. a self-waking background task) never inherit an already-settled
    // webhook delivery or cron run.
    const prev = this.lastTurnContext.get(session.id);
    if (
      prev &&
      (prev.webhookDeliveryId !== undefined ||
        prev.cronRunId !== undefined ||
        prev.origin === 'webhook' ||
        prev.origin === 'cron')
    ) {
      const fallback = this.defaultTurnContext(session);
      this.lastTurnContext.set(session.id, {
        origin:
          prev.origin === 'webhook' || prev.origin === 'cron' ? fallback.origin : prev.origin,
        ...(prev.parentChatId !== undefined
          ? { parentChatId: prev.parentChatId }
          : fallback.parentChatId !== undefined
            ? { parentChatId: fallback.parentChatId }
            : {}),
      });
    }
    this.recordStructuredTurnEnd(session);
    deleteActiveTurn(this.opts.db, 'session', session.id);
  }

  private recordStructuredTurnStart(session: StructuredLikeSession, startedAt: number): void {
    const now = Date.now();
    this.pruneStructuredTurnHistory(now);
    const open = this.structuredTurnHistory.find(
      (entry) => entry.sessionId === session.id && entry.endedAt === null,
    );
    if (open) {
      open.title = this.displayTitle(session);
      open.conversationId = session.agentSessionId ?? open.conversationId;
      return;
    }
    this.structuredTurnHistory.push({
      sessionId: session.id,
      conversationId: session.agentSessionId ?? null,
      title: this.displayTitle(session),
      cwd: session.spec.cwd,
      extraCwds: new Set(),
      pushCommands: [],
      startedAt,
      endedAt: null,
    });
  }

  private recordStructuredTurnToolUse(
    session: StructuredLikeSession,
    name: string,
    input: Record<string, unknown>,
  ): void {
    if (
      name !== 'Bash' &&
      name !== 'bash' &&
      name !== 'run_command' &&
      name !== 'commandExecution' &&
      name !== 'exec_command'
    ) {
      return;
    }
    const command =
      typeof input.command === 'string'
        ? input.command
        : typeof input.CommandLine === 'string'
          ? input.CommandLine
          : null;
    if (!command) return;

    const rawToolCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    const baseCwd = rawToolCwd
      ? path.isAbsolute(rawToolCwd)
        ? path.resolve(rawToolCwd)
        : path.resolve(session.spec.cwd, rawToolCwd)
      : session.spec.cwd;

    const hits = detectGitPushCommands(command, baseCwd);
    if (hits.length === 0) return;

    const now = Date.now();
    let open = this.structuredTurnHistory.find(
      (entry) => entry.sessionId === session.id && entry.endedAt === null,
    );
    if (!open) {
      const startedAt = session.busySince ?? now;
      this.recordStructuredTurnStart(session, startedAt);
      open = this.structuredTurnHistory.find(
        (entry) => entry.sessionId === session.id && entry.endedAt === null,
      );
    }
    if (!open) return;

    for (const hit of hits) {
      if (hit.cwd && hit.cwd !== open.cwd) {
        open.extraCwds.add(hit.cwd);
      }
      if (open.pushCommands.length < 20) {
        open.pushCommands.push({
          at: now,
          cwd: hit.cwd,
          targetBranches: hit.targetBranches,
          pushAll: hit.pushAll,
        });
      }
    }
  }

  private recordStructuredTurnEnd(session: ManagedSession): void {
    const now = Date.now();
    for (const entry of this.structuredTurnHistory) {
      if (entry.sessionId === session.id && entry.endedAt === null) {
        entry.endedAt = now;
        entry.title = this.displayTitle(session);
        if (session.transport === 'structured') {
          entry.conversationId = session.agentSessionId ?? entry.conversationId;
        }
      }
    }
    this.pruneStructuredTurnHistory(now);
  }

  private pruneStructuredTurnHistory(now: number): void {
    const cutoff = now - 60 * 60 * 1000;
    let writeIdx = 0;
    for (let i = 0; i < this.structuredTurnHistory.length; i++) {
      const entry = this.structuredTurnHistory[i]!;
      if (entry.endedAt === null || entry.endedAt >= cutoff) {
        this.structuredTurnHistory[writeIdx++] = entry;
      }
    }
    this.structuredTurnHistory.length = writeIdx;
    if (this.structuredTurnHistory.length > 500) {
      this.structuredTurnHistory.splice(0, this.structuredTurnHistory.length - 500);
    }
  }

  /**
   * PA-259: Structured session turn windows (currently `isMidTurn` via
   * `busySince` plus recently completed turns) for `PushDetector` attribution.
   */
  recentStructuredTurnActivity(now = Date.now()): AttributionTurnCandidate[] {
    this.pruneStructuredTurnHistory(now);
    const out: AttributionTurnCandidate[] = [];
    const activeIds = new Set<string>();

    const openBySessionId = new Map<
      string,
      (typeof this.structuredTurnHistory)[number]
    >();
    for (const entry of this.structuredTurnHistory) {
      if (entry.endedAt === null) openBySessionId.set(entry.sessionId, entry);
    }

    for (const session of this.live.values()) {
      if (!isMidTurn(session)) continue;
      activeIds.add(session.id);
      const open = openBySessionId.get(session.id);
      const cwds = open && open.extraCwds.size > 0
        ? [session.spec.cwd, ...open.extraCwds]
        : [session.spec.cwd];
      out.push({
        chatKind: 'session',
        sessionId: session.id,
        conversationId: session.transport === 'structured' ? (session.agentSessionId ?? null) : null,
        chatId: null,
        chatTitle: this.displayTitle(session),
        cwds,
        ...(open && open.pushCommands.length > 0 ? { pushCommands: open.pushCommands } : {}),
        startedAt: session.busySince,
        endedAt: null,
      });
    }

    for (const entry of this.structuredTurnHistory) {
      if (entry.endedAt === null && activeIds.has(entry.sessionId)) continue;
      const live = this.live.get(entry.sessionId);
      const cwds = entry.extraCwds.size > 0 ? [entry.cwd, ...entry.extraCwds] : [entry.cwd];
      out.push({
        chatKind: 'session',
        sessionId: entry.sessionId,
        conversationId:
          live && live.transport === 'structured'
            ? (live.agentSessionId ?? entry.conversationId)
            : entry.conversationId,
        chatId: null,
        chatTitle: live ? this.displayTitle(live) : entry.title,
        cwds,
        ...(entry.pushCommands.length > 0 ? { pushCommands: entry.pushCommands } : {}),
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
      });
    }

    return out;
  }

  /**
   * Working trees with a live session mid-turn right now.
   *
   * This is the run queue's whole notion of "occupied", and it is derived on
   * every call rather than cached: a stale answer either blocks a free tree
   * forever or hands out one that is still busy. `busySince` is stamped when a
   * prompt goes in and cleared on `turn_complete`, so a session that is alive
   * but waiting for its next prompt is *not* counted — which is exactly the
   * "until previous one concludes (waiting for user)" boundary.
   *
   * Terminal sessions are excluded deliberately. A PTY has no end-of-turn
   * signal, only the classifier's advisory idle hint, so counting one would
   * mean a queue that never drains — the same judgement `terminal/classifier.ts`
   * is forbidden from making.
   *
   * `exceptSessionId` answers the *other* question one caller has — "is anyone
   * **else** working here" — and exists so that caller cannot answer it with a
   * different rule than this one. A second prompt into a session already
   * mid-turn is the agent's business, not the queue's.
   */
  busyTreeRoots(exceptSessionId?: string): string[] {
    const roots: string[] = [];
    for (const session of this.live.values()) {
      if (exceptSessionId !== undefined && session.id === exceptSessionId) continue;
      if (!isMidTurn(session)) continue;
      roots.push(treeRootOf(session.spec.cwd));
    }
    return roots;
  }

  /**
   * Live sessions that are mid-turn right now, described well enough to name
   * in a UI (PA-69).
   *
   * Shares `isMidTurn` with `busyTreeRoots` rather than re-testing the same
   * three conditions, which is not tidiness: "what counts as busy" is a single
   * load-bearing rule in this app, and a drain that disagreed with the run
   * queue about it would either refuse while every tree is genuinely free or —
   * far worse — exit cleanly while an agent is working, having reported
   * nothing in the way.
   *
   * `awaitingApproval` splits the one case an operator most needs to tell
   * apart: a turn parked on an unanswered approval is still counted as busy
   * (see `isMidTurn`), but the thing blocking it is *them*, not the agent, so
   * the answer may be to go and answer it rather than to force a restart.
   */
  midTurnSessions(): MidTurnSession[] {
    const busy: MidTurnSession[] = [];
    for (const session of this.live.values()) {
      if (!isMidTurn(session)) continue;
      const bgCommands =
        session instanceof AgySession || session instanceof StructuredSession
          ? session.backgroundCommands
          : [];
      busy.push({
        id: session.id,
        title: this.displayTitle(session),
        agentDisplayName: session.spec.agentDisplayName,
        cwd: session.spec.cwd,
        busySince: session.busySince,
        awaitingApproval:
          session.transport === 'structured' && session.pendingPermissions().length > 0,
        held: this.getHolderProcessId(session.id) !== null,
        ...(bgCommands.length > 0 ? { backgroundCommands: bgCommands } : {}),
      });
    }
    return busy;
  }

  /** Attach the manager's own listeners to a session. */
  private wire(session: ManagedSession): void {
    session.on('status', () => {
      this.persist(session);
      this.syncActiveTurnBackgroundCommands(session);
      // A session that is no longer running holds no working tree. This is a
      // separate signal from `exit` on purpose: `StructuredSession.terminate`
      // sets `killed` without ever emitting one, so without this a killed
      // session's tree would stay blocked until the 30s sweep noticed.
      if (session.status !== 'running' && session.status !== 'starting') {
        if (session.transport === 'structured') {
          this.recordStructuredTurnEnd(session);
        }
        this.cancelSeqFlushTimer(session.id);
        if (this.opts.db.open) {
          updateSessionHolderState(this.opts.db, session.id, {
            holder_pending_control_requests_json: null,
          });
        }
        this.notifyTreeIdle(session.spec.cwd);
        this.notesMcpRelease?.(session.id);
        this.browserMcpRelease?.(session.id);
        this.desktopMcpRelease?.(session.id);
        this.notifySessionExit(session.id);
      }
    });
    if (session.transport === 'structured') {
      session.on('busy', (busy) => {
        this.onStructuredBusyChanged(session, busy);
      });
      session.on('turn_started', () => {
        this.onStructuredTurnStartedWhileBusy(session);
      });
      session.on('idle', () => {
        // PA-199 (Round 7 R7-5): coalesced microtask so `turn_complete`
        // finishes dispatching across all listeners before `RunQueue.pump()`.
        this.scheduleTreeIdle(session.spec.cwd);
        this.notifySessionIdle(session.id);
      });
    }
    session.on('exit', () => {
      this.cancelSeqFlushTimer(session.id);
      if (this.opts.db.open) {
        updateSessionHolderState(this.opts.db, session.id, {
          holder_pending_control_requests_json: null,
        });
      }
      const hpId = this.getHolderProcessId(session.id);
      if (hpId && !(session instanceof OpencodeSession) && !(session instanceof CodexSession)) {
        void this.opts.holder?.forgetProcess(hpId);
      }
      if (hpId) {
        this.opts.holder?.notifyHeldSessionStopped();
      }
      this.persist(session);
      // A dead session holds nothing, so its tree may now be free.
      this.notifyTreeIdle(session.spec.cwd);
      this.notesMcpRelease?.(session.id);
      this.browserMcpRelease?.(session.id);
      this.desktopMcpRelease?.(session.id);
      this.notifySessionExit(session.id);
      // Keep the object (and its output buffer) around so the user can read the
      // final screen after the process dies. The sweep evicts it later.
      this.opts.logger?.info(
        { sessionId: session.id, exitCode: session.exitCode, signal: session.exitSignal },
        'session exited',
      );
      this.clearApprovalTimer(session.id);
    });

    if (session.transport === 'structured') {
      if (this.opts.localCommands) {
        const localCommands = this.opts.localCommands;
        session.buffer.setEventTransform((event) => {
          if (event.kind !== 'commands_available') return event;
          return {
            kind: 'commands_available',
            commands: localCommands.augmentCommands(event.commands, session.spec.agent, session),
          };
        });
      }
      if (session.spec.model) {
        this.currentModel.set(session.id, session.spec.model);
      }
      if ('effort' in session.spec && session.spec.effort !== undefined) {
        this.currentEffort.set(session.id, { set: true, value: session.spec.effort });
      }
      this.voiceTts?.attach(session);
      session.on('permission', (pending) => this.onPermissionChange(session.id, pending));
      session.on('event', (_seq, event) => {
        if (event.kind === 'tool_use') {
          this.recordStructuredTurnToolUse(session, event.name, event.input);
        }
        if (event.kind === 'turn_complete') this.onTurnComplete(session, event.isError);
        if (event.kind === 'mode_changed') {
          this.persist(session);
        }
        // Write-through cache of "what did a live session actually run with",
        // keyed by agent id — see `agent_defaults` in db/index.ts. This is
        // the one shared subscription point for every structured backend
        // (agy/opencode/codex/pi as well as the SDK), so any of them reporting
        // these event kinds gets cached the same way, with no per-backend
        // wiring needed. Only the SDK-backed `claude` sessions currently read
        // this cache back at spawn time (see `create()`), but caching it here
        // for every backend costs nothing and is ready for that to extend.
        if (event.kind === 'session_started') {
          if (event.agentSessionId) {
            this.unhideChat(event.agentSessionId);
          }
          if (event.model) {
            // Preserve an explicit user alias if it already resolves to this
            // wire model id (matching `transcript.ts`'s `session_started` rule).
            const existing = this.currentModel.get(session.id);
            const liveCatalog = this.sessionModels.get(session.id) ?? [];
            const existingMatchesWire =
              existing !== undefined &&
              (existing === event.model ||
                liveCatalog.some((m) => m.value === existing && m.resolvedModel === event.model));
            if (!existingMatchesWire) {
              this.currentModel.set(session.id, event.model);
            }
            // If the model is a wire id (e.g. 'claude-opus-5[1m]'), map it back to
            // the concrete alias in this agent's cached catalog (e.g. 'opus[1m]')
            // so `agent_defaults` stores the picker alias rather than the raw wire id.
            const cached = readAgentDefaults(this.opts.db, session.spec.agent);
            let modelToWrite = event.model;
            if (cached?.models_json) {
              try {
                const catalog = JSON.parse(cached.models_json) as ModelInfo[];
                const concrete = catalog.find((m) => m.value !== 'default' && m.resolvedModel === event.model);
                if (concrete) modelToWrite = concrete.value;
              } catch {
                // Ignore malformed cache row
              }
            }
            writeAgentDefaults(this.opts.db, session.spec.agent, { model: modelToWrite });
          }
        }
        if (event.kind === 'model_changed') {
          this.currentModel.set(session.id, event.model);
          writeAgentDefaults(this.opts.db, session.spec.agent, { model: event.model });
          this.persist(session);
        }
        if (event.kind === 'effort_changed') {
          this.currentEffort.set(session.id, { set: true, value: event.effort });
          writeAgentDefaults(this.opts.db, session.spec.agent, { effort: event.effort });
          this.persist(session);
        }
        if (event.kind === 'models_available') {
          this.sessionModels.set(session.id, event.models);
          writeAgentDefaults(this.opts.db, session.spec.agent, {
            modelsJson: JSON.stringify(event.models),
          });
        }
        if (event.kind === 'commands_available') {
          writeAgentCommandsCache(
            this.opts.db,
            session.spec.agent,
            session.spec.cwd,
            JSON.stringify(event.commands),
          );
        }
      });
    } else {
      session.on('hint', (hints) => {
        if (hints.includes('idle')) this.onIdleHint(session);
      });
    }
  }

  /**
   * Notify when an approval is left hanging.
   *
   * The payload deliberately says only that a decision is needed — the push
   * relay is a third party, so the tool, the file, and the diff stay on the
   * device where the user can read them behind authentication.
   */
  private onPermissionChange(
    sessionId: string,
    pending: readonly PermissionRequestEvent[],
  ): void {
    // PA-199: record whether this coding session is parked on an unanswered
    // tool approval or question so boot re-activation warns the agent not to
    // treat the lost request as granted. Skip clearing when `shutdown()` is
    // actively terminating this session (which rejects/clears pending cards).
    if (!this.shutdownInterruptedIds.has(sessionId)) {
      updateActiveTurnParkedKind(
        this.opts.db,
        'session',
        sessionId,
        parkedKindFromPermissions(pending),
      );
    }
    const pendingCount = pending.length;
    this.notifySessionPermissionChange(sessionId, pendingCount);
    this.clearApprovalTimer(sessionId);
    if (pendingCount === 0) return;

    const push = this.opts.push;
    if (!push || (!push.isEnabled() && !push.hasListeners?.())) return;

    const fire = (): void => {
      this.approvalTimers.delete(sessionId);
      const session = this.live.get(sessionId);
      if (!session || session.transport !== 'structured') return;
      const pendingList = session.pendingPermissions();
      if (pendingList.length === 0) return;
      const first = pendingList[0];
      // Only attach `approvalId` for binary tool approvals; `AskUserQuestion`
      // prompts need structured answers entered in-app, never bare Allow/Deny.
      const approvalId = first && first.questions === null ? first.id : undefined;

      void push
        .send({
          title: 'PocketAgent — approval needed',
          body: `${session.spec.title} is waiting for your decision.`,
          url: `/#/s/${encodeURIComponent(sessionId)}`,
          tag: `approval-${sessionId}`,
          ...(approvalId ? { approvalId } : {}),
        })
        .catch(() => undefined);
    };

    if (this.attachedCount(sessionId) === 0) {
      fire();
      return;
    }
    const timer = setTimeout(fire, SessionManager.APPROVAL_NOTIFY_DELAY_MS);
    timer.unref?.();
    this.approvalTimers.set(sessionId, timer);
  }

  private clearApprovalTimer(sessionId: string): void {
    const timer = this.approvalTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.approvalTimers.delete(sessionId);
  }

  /**
   * Pending approval payloads across all active structured sessions.
   *
   * Used by `GET /api/push/events` to replay hanging approvals to a freshly
   * connected Hub, so a Hub restart or brief network blip does not leave an
   * operator unaware of an agent waiting on a decision.
   */
  getPendingApprovals(): PushPayload[] {
    const payloads: PushPayload[] = [];
    for (const session of this.live.values()) {
      if (session.transport === 'structured') {
        const pendingList = session.pendingPermissions();
        if (pendingList.length === 0) continue;
        const first = pendingList[0];
        const approvalId = first && first.questions === null ? first.id : undefined;
        payloads.push({
          title: 'PocketAgent — approval needed',
          body: `${session.spec.title} is waiting for your decision.`,
          url: `/#/s/${encodeURIComponent(session.id)}`,
          tag: `approval-${session.id}`,
          ...(approvalId ? { approvalId } : {}),
        });
      }
    }
    return payloads;
  }

  /**
   * Notify when a structured turn finishes and nobody is attached.
   *
   * Unlike an approval, a finished turn does not block the agent, so there is
   * no "still deciding" window worth waiting out — if a client is attached at
   * all, the transcript already shows the turn ending live, and a
   * backgrounded tab covers itself with its own local notification (see
   * `notifyTurnComplete` on the client). This only fires the one case neither
   * of those reach: nobody attached whatsoever, e.g. the browser is closed.
   * `turn_complete` itself is emitted at most once per turn (including the
   * synthesized one on a pump-loop error — see `structured-session.ts`), so
   * no debouncing is needed here the way `onPermissionChange` needs it.
   */
  private onTurnComplete(session: StructuredLikeSession, isError = false): void {
    // PA-199 (Round 4 §3): a turn snapshotted at the synchronous cutoff that
    // completes cleanly WITHOUT error before `shutdown()` begins `terminate()`
    // (e.g. while `browsers.shutdown()` runs) leaves the preserved set and
    // settles normally — deleting `active_turns` and letting `RunExecutor`
    // settle its trigger. Error completions (e.g. Chromium closed under the
    // agent) and shutdown kills stay preserved.
    if (this.shutdownInterruptedIds.has(session.id)) {
      if (!this.terminating && !isError) {
        this.shutdownInterruptedIds.delete(session.id);
        this.clearCompletedSessionTurn(session);
      } else {
        return;
      }
    }
    // PA-199 (Round 7 R7-5): settle this turn's own completion listeners
    // (`onSessionTurnComplete`) synchronously, and defer `notifyTreeIdle` to a
    // microtask (coalesced with `'idle'`) so every later `'event'` listener on
    // `session` (WS tabs, MCP `wait_for_turn`, `RunExecutor.watch`) observes
    // `turn_complete` BEFORE `RunQueue.pump()` starts the next queued turn.
    this.lastTurnEndedAt.set(session.id, Date.now());
    this.notifySessionTurnComplete(session.id);
    this.scheduleTreeIdle(session.spec.cwd);

    const push = this.opts.push;
    if (!push || (!push.isEnabled() && !push.hasListeners?.())) return;
    if (this.attachedCount(session.id) !== 0) return;

    void push
      .send({
        title: 'PocketAgent — turn complete',
        body: `${this.displayTitle(session)} finished and is waiting for your next prompt.`,
        url: `/#/s/${encodeURIComponent(session.id)}`,
        tag: `turn-complete-${session.id}`,
      })
      .catch(() => undefined);
  }

  /**
   * Notify when a terminal session goes quiet and nobody is attached.
   *
   * There is no structured end-of-turn signal for a raw PTY, only the
   * classifier's advisory `idle` hint (30s of no output — see
   * `terminal/classifier.ts`). That hint is heuristic and must never gate a
   * decision, but a push notification doesn't decide anything either; it just
   * tells someone who has walked away that the pane looks done. The
   * classifier only emits `idle` once per quiet period (`checkIdle`
   * deduplicates against the last emitted hint set), so this fires at most
   * once per idle stretch, not on every sweep tick.
   */
  private onIdleHint(session: PtySession): void {
    const push = this.opts.push;
    if (!push || (!push.isEnabled() && !push.hasListeners?.())) return;
    if (this.attachedCount(session.id) !== 0) return;

    void push
      .send({
        title: 'PocketAgent — session idle',
        body: `${this.displayTitle(session)} looks like it's waiting for you.`,
        url: `/#/s/${encodeURIComponent(session.id)}`,
        tag: `idle-${session.id}`,
      })
      .catch(() => undefined);
  }

  async create(input: CreateSessionInput): Promise<ManagedSession> {
    // PA-199 (Round 5 Rule A / A1 / Round 9 R9-1): refuse spawning a second
    // session on a conversation that is currently inside the boot gate or
    // already held by a live non-fork structured session so two agents can
    // never end up on one transcript and one working tree.
    if (input.resumeAgentSessionId) {
      const resuming = this.conversationResumingChecker(input.resumeAgentSessionId);
      if (resuming) {
        throw new SessionError(
          `Session ${resuming.sessionId} is currently resuming after a server restart; wait for it to resume or send a follow-up prompt to it instead.`,
          'session_resuming',
          409,
        );
      }
      if (input.forkSession !== true) {
        const liveHolder = this.findLiveConversationHolder(input.resumeAgentSessionId);
        if (liveHolder) {
          throw new SessionError(
            `Conversation ${input.resumeAgentSessionId} is already running in live session ${liveHolder.id}.`,
            'session_running',
            409,
          );
        }
      }
    }

    const adapter = this.opts.agents.get(input.agent);
    if (!adapter) {
      throw new SessionError(`Unknown agent: ${input.agent}`, 'unknown_agent', 400);
    }

    const transport = input.transport ?? adapter.defaultTransport;
    if (!adapter.transports.includes(transport)) {
      throw new SessionError(
        `${adapter.displayName} cannot be driven over the "${transport}" transport ` +
          `(supported: ${adapter.transports.join(', ')}).`,
        'unsupported_transport',
        400,
      );
    }

    // PA-169: only the Claude Agent SDK path takes an `mcpServers` option, so
    // only a structured session with no other engine can attach Fleet MCP.
    // Refused rather than ignored: a person who asked for it must not get a
    // session that silently lacks it.
    let fleetMcp: { url: string; token: string } | undefined;
    if (input.attachFleetMcp === true) {
      if (transport !== 'structured' || adapter.structuredKind !== undefined || input.adopt) {
        throw new SessionError(
          `Fleet MCP can only be attached to a structured Claude session, not ${adapter.displayName} over "${transport}".`,
          'fleet_mcp_unsupported',
          400,
        );
      }
      const credential = this.opts.fleetMcp?.() ?? null;
      if (credential === null) {
        throw new SessionError(
          'This host has no Fleet MCP to attach. Turn it on from the Hub page (MCP clients → attach to sessions).',
          'fleet_mcp_unavailable',
          409,
        );
      }
      fleetMcp = credential;
    }

    // PA-277: Browser MCP follows the same structured-Claude-only rule as Fleet MCP.
    if (input.attachBrowserMcp === true) {
      if (transport !== 'structured' || adapter.structuredKind !== undefined || input.adopt) {
        throw new SessionError(
          `Browser MCP can only be attached to a structured Claude session, not ${adapter.displayName} over "${transport}".`,
          'browser_mcp_unsupported',
          400,
        );
      }
      if (!this.browserMcpAcquire) {
        throw new SessionError(
          'Browser MCP is not available on this host.',
          'browser_mcp_unavailable',
          409,
        );
      }
    }

    // PA-278: Desktop MCP follows the same structured-Claude-only rule as Browser/Fleet MCP.
    if (input.attachDesktopMcp === true) {
      if (transport !== 'structured' || adapter.structuredKind !== undefined || input.adopt) {
        throw new SessionError(
          `Desktop MCP can only be attached to a structured Claude session, not ${adapter.displayName} over "${transport}".`,
          'desktop_mcp_unsupported',
          400,
        );
      }
      if (!this.desktopMcpAcquire) {
        throw new SessionError(
          'Desktop MCP is not available on this host.',
          'desktop_mcp_unavailable',
          409,
        );
      }
    }

    // Only honour the opt-in on an adapter that actually declares support for
    // it; anything else silently ignores it rather than erroring, since the
    // client is expected to gate the control on `supportsSkipPermissions` too.
    // The global switch ORs in here rather than being applied after the fact,
    // so a session created while it is on is honest about it from birth —
    // `spec.skipPermissions` (and therefore what gets persisted and shown)
    // reflects reality instead of needing a second source of truth.
    //
    // `forcesSkipPermissions` overrides all of that unconditionally: an
    // adapter that sets it (e.g. `pi` — see `agents/pi.ts`) has no
    // synchronous approval channel at all in its structured mode, so there is
    // no "off" state to honour an opt-out into. This is the one case where
    // `skipPermissions` is not actually a choice made per session.
    const skipPermissions =
      adapter.forcesSkipPermissions === true ||
      ((input.skipPermissions === true || this.globalSkipPermissions) &&
        adapter.supportsSkipPermissions === true);
    // PA-199: record ONLY the caller's explicit per-session opt-in (never the
    // operator-wide `globalSkipPermissions` switch or `adapter.forcesSkipPermissions`)
    // so disabling the global switch before a restart resumes supervised.
    const callerExplicitSkipPermissions =
      input.skipPermissions === true &&
      adapter.supportsSkipPermissions === true &&
      adapter.forcesSkipPermissions !== true;

    // Adoption replaces the adapter's argv with an attach command the server
    // built from a validated target. The browser never supplies argv.
    const built = input.adopt
      ? { command: input.adopt.command, args: input.adopt.args, env: undefined }
      : adapter.buildCommand({ cwd: input.cwd, cols: input.cols, rows: input.rows, skipPermissions });
    const executable = input.adopt
      ? resolveExecutable(built.command)
      : this.resolveAgentExecutable(built.command);

    if (executable === null) {
      throw new SessionError(
        `The "${adapter.displayName}" executable (${built.command}) was not found on PATH.`,
        'agent_unavailable',
        503,
      );
    }

    if (this.countAlive() >= this.opts.maxSessions) {
      throw new SessionError(
        `Session limit reached (${this.opts.maxSessions}). Terminate a session first.`,
        'too_many_sessions',
        429,
      );
    }

    const id = crypto.randomBytes(9).toString('base64url');
    this.explicitSkipPermissionsBySession.set(id, callerExplicitSkipPermissions);
    const workspaceLabel = this.opts.workspaces.labelFor(input.cwd);
    if (input.resumeAgentSessionId) {
      this.unhideChat(input.resumeAgentSessionId);
    }
    const title = clampTitle(
      input.title?.trim() ||
        input.adopt?.label ||
        `${adapter.displayName} · ${path.basename(input.cwd)}`,
    );
    const createdAt = Date.now();

    if (input.adopt) {
      // Attaching to someone else's session is a terminal operation by nature.
      if (transport !== 'terminal') {
        throw new SessionError(
          'An existing tmux pane can only be adopted over the terminal transport.',
          'unsupported_transport',
          400,
        );
      }
    }

    if (transport === 'structured') {
      const env = buildChildEnv({ cwd: input.cwd, overrides: { ...this.sessionEnvFor(input.cwd), ...built.env } });

      // Only a brand-new conversation gets an auto-applied model/effort
      // default — a resume already carries its own conversation's model in
      // that agent's own state (the SDK's, agy's `--conversation`, codex's
      // thread, opencode's session, pi's session file), and forcing this
      // agent's most-recently-seen value onto it could silently switch a
      // conversation that never asked to change.
      //
      // The one exception is a cross-provider resume (e.g. `custom-claude:*`
      // <-> stock `claude`): the previous provider's model id is not valid on
      // the target endpoint, so an incompatible `input.model` must be dropped
      // and replaced with the target agent's own default rather than failing
      // the first turn with an unknown-model 404.
      const previousSessionAgent = input.resumeAgentSessionId
        ? ((this.opts.db
            .prepare(
              `SELECT agent FROM sessions
                WHERE agent_session_id = ?
                ORDER BY created_at DESC LIMIT 1`,
            )
            .get(input.resumeAgentSessionId) as { agent: string } | undefined)?.agent ?? null)
        : null;
      const switchingProviderOnResume = Boolean(
        previousSessionAgent && previousSessionAgent !== input.agent,
      );
      const targetDefaults =
        !input.resumeAgentSessionId || switchingProviderOnResume
          ? readAgentDefaults(this.opts.db, input.agent)
          : null;
      const { model, effort } = resolveStructuredStartModelAndEffort({
        adapter,
        inputModel: input.model,
        inputEffort: input.effort,
        isResume: Boolean(input.resumeAgentSessionId),
        switchingProviderOnResume,
        targetDefaults,
      });

      if (adapter.structuredKind === 'agy-cli') {
        return this.startAgy({
          id,
          title,
          adapter,
          cwd: input.cwd,
          workspaceLabel,
          createdAt,
          executable,
          env,
          ...(input.resumeAgentSessionId
            ? { resumeAgentSessionId: input.resumeAgentSessionId }
            : {}),
          ...(model !== undefined ? { model } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.plannerChatId ? { plannerChatId: input.plannerChatId } : {}),
          skipPermissions,
        });
      }

      if (adapter.structuredKind === 'opencode-server') {
        return this.startOpencode({
          id,
          title,
          adapter,
          cwd: input.cwd,
          workspaceLabel,
          createdAt,
          executable,
          env,
          ...(input.resumeAgentSessionId
            ? { resumeAgentSessionId: input.resumeAgentSessionId }
            : {}),
          ...(model !== undefined ? { model } : {}),
          ...(input.plannerChatId ? { plannerChatId: input.plannerChatId } : {}),
          skipPermissions,
        });
      }

      if (adapter.structuredKind === 'codex-app-server') {
        return this.startCodex({
          id,
          title,
          adapter,
          cwd: input.cwd,
          workspaceLabel,
          createdAt,
          executable,
          env,
          ...(input.resumeAgentSessionId
            ? { resumeAgentSessionId: input.resumeAgentSessionId }
            : {}),
          ...(input.forkSession !== undefined ? { forkSession: input.forkSession } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.additionalDirectories && input.additionalDirectories.length > 0
            ? { additionalDirectories: input.additionalDirectories }
            : {}),
          ...(input.plannerChatId ? { plannerChatId: input.plannerChatId } : {}),
          skipPermissions,
        });
      }

      if (adapter.structuredKind === 'pi-rpc') {
        return this.startPi({
          id,
          title,
          adapter,
          cwd: input.cwd,
          workspaceLabel,
          createdAt,
          executable,
          env,
          ...(input.resumeAgentSessionId
            ? { resumeAgentSessionId: input.resumeAgentSessionId }
            : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.additionalDirectories && input.additionalDirectories.length > 0
            ? { additionalDirectories: input.additionalDirectories }
            : {}),
          ...(input.plannerChatId ? { plannerChatId: input.plannerChatId } : {}),
        });
      }

      // PA-192 (Notes 5): auto-attach read-only Notes search MCP in memory for
      // Claude-family structured sessions started inside a Notes vault.
      // Other agents (codex, opencode, pi, agy) return earlier above and are
      // tracked as follow-ups since each needs its own config mechanism.
      const notesMcp = this.notesMcpAcquire?.(id, input.cwd) ?? undefined;

      // PA-277: acquire ephemeral `pab_` token bound to this session & project browser.
      let browserMcp: { url: string; token: string } | undefined;
      if (input.attachBrowserMcp === true) {
        const acquired = this.browserMcpAcquire?.(id, input.cwd);
        if (!acquired || 'unavailableReason' in acquired) {
          if (notesMcp) this.notesMcpRelease?.(id);
          throw new SessionError(
            acquired?.unavailableReason ?? 'Shared browser is not available for this project.',
            'browser_mcp_unavailable',
            409,
          );
        }
        browserMcp = acquired;
      }

      // PA-278: acquire ephemeral `pad_` token bound to this session & desktop helper lease.
      let desktopMcp: { url: string; token: string } | undefined;
      if (input.attachDesktopMcp === true) {
        const acquired = this.desktopMcpAcquire?.(id, input.cwd);
        if (!acquired || 'unavailableReason' in acquired) {
          if (notesMcp) this.notesMcpRelease?.(id);
          if (browserMcp) this.browserMcpRelease?.(id);
          throw new SessionError(
            acquired?.unavailableReason ?? 'Desktop control is not available on this host.',
            'desktop_mcp_unavailable',
            409,
          );
        }
        desktopMcp = acquired;
      }

      try {
        return await this.startStructured({
          id,
          title,
          adapter,
          cwd: input.cwd,
          workspaceLabel,
          createdAt,
          executable,
          env,
          ...(input.resumeAgentSessionId
            ? { resumeAgentSessionId: input.resumeAgentSessionId }
            : {}),
          ...(input.forkSession !== undefined ? { forkSession: input.forkSession } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.additionalDirectories && input.additionalDirectories.length > 0
            ? { additionalDirectories: input.additionalDirectories }
            : {}),
          ...(input.plannerChatId ? { plannerChatId: input.plannerChatId } : {}),
          skipPermissions,
          ...(fleetMcp ? { fleetMcp } : {}),
          ...(notesMcp ? { notesMcp } : {}),
          ...(browserMcp ? { browserMcp } : {}),
          ...(desktopMcp ? { desktopMcp } : {}),
        });
      } catch (err) {
        // Release ephemeral tokens on ANY failure path — including throws
        // before `session.start()` (constructor, insertRow, wire) or during persist.
        if (notesMcp) this.notesMcpRelease?.(id);
        if (browserMcp) this.browserMcpRelease?.(id);
        if (desktopMcp) this.desktopMcpRelease?.(id);
        throw err;
      }
    }

    const useHolderPty = !input.adopt && this.shouldUseHolderForTerminals() && this.holderPtyBackend !== null;
    const terminalBackend = input.adopt
      ? this.opts.directBackend
      : useHolderPty
        ? this.holderPtyBackend!
        : this.opts.backend;
    const runnerPath = useHolderPty ? this.opts.holder?.getRunnerEnv().path : null;
    const terminalEnv = buildChildEnv({
      cwd: input.cwd,
      overrides: {
        ...(runnerPath ? { PATH: runnerPath } : {}),
        ...this.sessionEnvFor(input.cwd),
        ...built.env,
      },
    });
    const session = new PtySession(
      {
        createdAt,
        id,
        title,
        agent: adapter.id,
        agentDisplayName: adapter.displayName,
        command: useHolderPty ? executable : built.command,
        args: built.args,
        cwd: input.cwd,
        env: terminalEnv,
        envOverrideKeys: Object.keys(built.env ?? {}),
        // An adopted pane keeps the size it already has; resizing it here
        // would shrink whatever terminal is also looking at it.
        cols: input.adopt?.cols ?? input.cols,
        rows: input.adopt?.rows ?? input.rows,
        workspaceLabel,
        outputBufferBytes: this.opts.outputBufferBytes,
        adopted: input.adopt !== undefined,
        adoptTargetId: input.adopt?.targetId ?? null,
        adoptSessionName: input.adopt?.sessionName ?? null,
        plannerChatId: input.plannerChatId ?? null,
        skipPermissions,
      },
      // Adoption always runs the attach client as our own child: the thing we
      // spawn is a tmux *client*, and killing it must only detach.
      terminalBackend,
    );

    if (!useHolderPty) {
      this.holderProcessIds.set(id, null);
      this.holderDirectReasons.set(id, 'terminal_transport');
    }

    this.insertRow(session, createdAt);
    this.live.set(id, session);
    this.wire(session);

    try {
      await session.start();
    } catch (err) {
      this.cleanupFailedStart(id, session);
      throw new SessionError(
        `Failed to start ${adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        'spawn_failed',
        500,
      );
    }

    if (useHolderPty && session.externalId) {
      this.holderProcessIds.set(id, session.externalId);
      this.holderDirectReasons.set(id, null);
    }

    this.persist(session);
    this.opts.logger?.info(
      {
        sessionId: id,
        agent: adapter.id,
        pid: session.pid,
        backend: terminalBackend.id,
        ...(useHolderPty && session.externalId ? { holderProcessId: session.externalId } : {}),
      },
      'session started',
    );
    return session;
  }

  /**
   * PA-199 (Round 8 R8-3 / Round 9 R9-1 & R9-N2): find any live structured
   * session currently holding `agentSessionId` (including a starting non-fork
   * session whose `spec.resumeAgentSessionId` matches). Forked siblings
   * (`spec.forkSession === true`) write a new transcript and are ignored while
   * starting before their new conversation id arrives.
   */
  findLiveConversationHolder(
    agentSessionId: string,
    exceptSessionId?: string,
  ): StructuredLikeSession | null {
    for (const existing of this.live.values()) {
      if (existing.transport !== 'structured' || !existing.isAlive()) continue;
      if (exceptSessionId !== undefined && existing.id === exceptSessionId) continue;
      const isFork = 'forkSession' in existing.spec && existing.spec.forkSession === true;
      const specResumeId = isFork ? null : (existing.spec.resumeAgentSessionId ?? null);
      const liveAgentId =
        isFork && existing.agentSessionId === existing.spec.resumeAgentSessionId
          ? null
          : existing.agentSessionId;
      const heldConversationId = liveAgentId ?? specResumeId;
      if (heldConversationId === agentSessionId) {
        return existing;
      }
    }
    return null;
  }

  /**
   * PA-199 (Round 8 R8-3 / Round 9 R9-N2): refuse to reactivate a session if
   * any live structured session already holds the same `sessions.id` or
   * `agent_session_id`, so two agents can never write one transcript and edit
   * one working tree.
   */
  private assertNoLiveConversationHolder(sessionId: string, agentSessionId: string): void {
    const same = this.live.get(sessionId);
    if (same && same.transport === 'structured' && same.isAlive()) {
      throw new SessionError(`Session ${sessionId} is already running.`, 'session_running', 409);
    }
    const existing = this.findLiveConversationHolder(agentSessionId, sessionId);
    if (existing) {
      throw new SessionError(
        `Conversation ${agentSessionId} is already running in live session ${existing.id}.`,
        'session_running',
        409,
      );
    }
  }

  /**
   * PA-199 (Round 4 §1): re-create a live structured session **in place** under
   * its existing `sessions.id`, reusing the same conversation (`resumeAgentSessionId`,
   * `forkSession: false`) with a brand-new `epoch`, re-validated `cwd`, restored
   * model/effort/mode/explicit-skipPermissions/plannerChatId/Fleet MCP, and all
   * per-process caches reset before flipping `status` back to `running`.
   */
  async reactivate(
    row: SessionRow,
    opts?: { deferReactivatedNotification?: boolean },
  ): Promise<{ session: StructuredLikeSession; fleetMcpMissing: boolean }> {
    if (row.transport !== 'structured') {
      throw new SessionError('Only structured coding sessions can be reactivated.', 'unsupported_transport', 400);
    }
    if (!row.agent_session_id) {
      throw new SessionError(
        'The session was interrupted before its conversation id was recorded.',
        'spawn_failed',
        409,
      );
    }
    this.assertNoLiveConversationHolder(row.id, row.agent_session_id);
    const adapter = this.opts.agents.get(row.agent);
    if (!adapter) {
      throw new SessionError(`Unknown agent: ${row.agent}`, 'unknown_agent', 400);
    }
    if (!adapter.transports.includes('structured')) {
      throw new SessionError(
        `${adapter.displayName} does not support structured mode.`,
        'unsupported_transport',
        400,
      );
    }
    const resolvedCwd = await this.opts.workspaces.resolveWorkspacePath(row.cwd);
    // Re-check after the async realpath in case a sibling session started in the meantime.
    this.assertNoLiveConversationHolder(row.id, row.agent_session_id);

    const callerExplicitSkipPermissions =
      row.explicit_skip_permissions === 1 &&
      adapter.supportsSkipPermissions === true &&
      adapter.forcesSkipPermissions !== true;
    const skipPermissions =
      adapter.forcesSkipPermissions === true ||
      ((row.explicit_skip_permissions === 1 || this.globalSkipPermissions) &&
        adapter.supportsSkipPermissions === true);

    const built = adapter.buildCommand({
      cwd: resolvedCwd,
      cols: row.cols || 120,
      rows: row.rows || 40,
      skipPermissions,
    });
    const executable = this.resolveAgentExecutable(built.command);
    if (executable === null) {
      throw new SessionError(
        `The "${adapter.displayName}" executable (${built.command}) was not found on PATH.`,
        'agent_unavailable',
        503,
      );
    }

    // If an older dead instance for `row.id` is still cached in `this.live`,
    // exclude it from the alive count and clear all per-process caches below.
    if (this.countAlive() >= this.opts.maxSessions) {
      throw new SessionError(
        `Session limit reached (${this.opts.maxSessions}). Terminate a session first.`,
        'too_many_sessions',
        429,
      );
    }

    let fleetMcp: { url: string; token: string } | undefined;
    let fleetMcpMissing = false;
    if (row.attach_fleet_mcp === 1 && adapter.structuredKind === undefined) {
      const credential = this.opts.fleetMcp?.() ?? null;
      if (credential !== null) {
        fleetMcp = credential;
      } else {
        fleetMcpMissing = true;
      }
    }

    const id = row.id;
    this.resetPerProcessCachesForReactivation(id);
    this.explicitSkipPermissionsBySession.set(id, callerExplicitSkipPermissions);
    this.unhideChat(row.agent_session_id);

    const workspaceLabel = this.opts.workspaces.labelFor(resolvedCwd);
    const title = clampTitle(row.title || `${adapter.displayName} · ${path.basename(resolvedCwd)}`);
    const createdAt = row.created_at;
    const env = buildChildEnv({
      cwd: resolvedCwd,
      overrides: { ...this.sessionEnvFor(resolvedCwd), ...built.env },
    });
    const model = row.model ?? undefined;
    const effort =
      row.effort_set === 1 ? ((row.effort ?? null) as EffortLevel | null) : undefined;
    const mode = row.mode ?? undefined;
    const plannerChatId = row.planner_chat_id ?? null;

    const wasDirect = !row.holder_process_id;
    const fallbackDirectReason = parseHolderDirectReason(row.holder_direct_reason);
    const holderModeOverride = wasDirect
      ? {
          forceDirect: true as const,
          directReason:
            fallbackDirectReason ??
            this.computeDirectReason(adapter.id, 'structured'),
        }
      : { fallbackDirectReason: 'reattach_failed' as const };

    let session: StructuredLikeSession;
    if (adapter.structuredKind === 'agy-cli') {
      session = await this.startAgy({
        id,
        title,
        adapter,
        cwd: resolvedCwd,
        workspaceLabel,
        createdAt,
        executable,
        env,
        resumeAgentSessionId: row.agent_session_id,
        ...(model !== undefined ? { model } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(plannerChatId ? { plannerChatId } : {}),
        skipPermissions,
        reuseExistingRow: true,
        ...holderModeOverride,
      });
    } else if (adapter.structuredKind === 'opencode-server') {
      session = await this.startOpencode({
        id,
        title,
        adapter,
        cwd: resolvedCwd,
        workspaceLabel,
        createdAt,
        executable,
        env,
        resumeAgentSessionId: row.agent_session_id,
        ...(model !== undefined ? { model } : {}),
        ...(plannerChatId ? { plannerChatId } : {}),
        skipPermissions,
        reuseExistingRow: true,
        ...holderModeOverride,
      });
    } else if (adapter.structuredKind === 'codex-app-server') {
      session = await this.startCodex({
        id,
        title,
        adapter,
        cwd: resolvedCwd,
        workspaceLabel,
        createdAt,
        executable,
        env,
        resumeAgentSessionId: row.agent_session_id,
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(plannerChatId ? { plannerChatId } : {}),
        skipPermissions,
        reuseExistingRow: true,
        ...holderModeOverride,
      });
    } else if (adapter.structuredKind === 'pi-rpc') {
      session = await this.startPi({
        id,
        title,
        adapter,
        cwd: resolvedCwd,
        workspaceLabel,
        createdAt,
        executable,
        env,
        resumeAgentSessionId: row.agent_session_id,
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(plannerChatId ? { plannerChatId } : {}),
        reuseExistingRow: true,
        ...holderModeOverride,
      });
    } else {
      const notesMcp = this.notesMcpAcquire?.(id, resolvedCwd) ?? undefined;
      try {
        session = await this.startStructured({
          id,
          title,
          adapter,
          cwd: resolvedCwd,
          workspaceLabel,
          createdAt,
          executable,
          env,
          resumeAgentSessionId: row.agent_session_id,
          forkSession: false,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(plannerChatId ? { plannerChatId } : {}),
          skipPermissions,
          ...(fleetMcp ? { fleetMcp } : {}),
          ...(notesMcp ? { notesMcp } : {}),
          reuseExistingRow: true,
          // Direct sessions stay direct across PA-199 resume; held sessions
          // that fell back to PA-199 record `reattach_failed` if they still
          // cannot spawn through the holder.
          ...holderModeOverride,
        });
      } catch (err) {
        if (notesMcp) this.notesMcpRelease?.(id);
        throw err;
      }
    }

    if (!opts?.deferReactivatedNotification) {
      this.notifySessionReactivated(id);
    }
    return { session, fleetMcpMissing };
  }

  /**
   * PA-199 (Round 4 §1): clear every per-process cache for `id` before
   * reinstantiating it under a fresh epoch.
   */
  private resetPerProcessCachesForReactivation(id: string): void {
    const existing = this.live.get(id);
    if (existing) {
      existing.dispose();
      this.live.delete(id);
    }
    this.lastTurnEndedAt.delete(id);
    this.clearApprovalTimer(id);
    this.attachCounts.delete(id);
    this.pendingTurnContext.delete(id);
    this.lastTurnContext.delete(id);
    this.lastHumanPromptAtMap.delete(id);
    this.currentModel.delete(id);
    this.currentEffort.delete(id);
    this.sessionModels.delete(id);
    this.voiceModeSessions.delete(id);
    this.voiceTts?.cancel(id);
    this.shutdownInterruptedIds.delete(id);
    this.onBeforeReactivate?.(id);
  }

  private resetRowForReactivation(session: StructuredLikeSession): void {
    const restore = this.restorationColumnsFor(session);
    const holderProcessId = this.getHolderProcessId(session.id);
    const holderDirectReason =
      holderProcessId !== null ? null : this.getHolderDirectReason(session.id);
    this.opts.db
      .prepare(
        `UPDATE sessions
            SET status = ?, pid = ?, cwd = ?, title = ?, exit_code = NULL, exit_signal = NULL,
                started_at = ?, ended_at = NULL, last_activity_at = ?,
                agent_session_id = COALESCE(?, agent_session_id),
                model = COALESCE(?, model),
                effort = CASE WHEN ? = 1 THEN ? ELSE effort END,
                effort_set = MAX(effort_set, ?),
                mode = COALESCE(?, mode),
                attach_fleet_mcp = MAX(attach_fleet_mcp, ?),
                holder_process_id = ?,
                holder_last_seq = 0,
                holder_init_reply_json = NULL,
                holder_pending_control_requests_json = NULL,
                holder_seen_uuids_json = NULL,
                holder_direct_reason = ?
          WHERE id = ?`,
      )
      .run(
        session.status,
        session.pid,
        session.spec.cwd,
        this.displayTitle(session),
        session.startedAt,
        session.lastActivityAt,
        session.agentSessionId,
        restore.model,
        restore.effortSet,
        restore.effort,
        restore.effortSet,
        restore.mode,
        restore.attachFleetMcp,
        holderProcessId,
        holderDirectReason,
        session.id,
      );
  }

  /**
   * Compute why a non-held session is running directly right now (for tooltips &
   * `SessionInfo.holderDirectReason`).
   */
  private computeDirectReason(
    engineId: string,
    transport: SessionTransport,
  ): SessionHolderDirectReason {
    if (transport !== 'structured') return 'terminal_transport';
    const holder = this.opts.holder;
    if (!holder) return 'holder_not_configured';
    const decision = holder.resolveSessionMode(engineId, transport);
    return decision.mode === 'direct' ? decision.reason : 'setting_disabled';
  }

  /**
   * Structured sessions bypass the process backend entirely: the Agent SDK
   * owns the child process (or `pa-holder` owns it in held mode, PA-290).
   */
  private async startStructured(args: {
    id: string;
    title: string;
    adapter: { id: string; displayName: string; staticModels?: ModelInfo[] };
    cwd: string;
    workspaceLabel: string;
    createdAt: number;
    executable: string;
    env: Record<string, string>;
    resumeAgentSessionId?: string;
    forkSession?: boolean;
    skipPermissions?: boolean;
    model?: string;
    effort?: EffortLevel | null;
    mode?: string;
    additionalDirectories?: string[];
    plannerChatId?: string | null;
    fleetMcp?: { url: string; token: string };
    notesMcp?: { url: string; token: string };
    browserMcp?: { url: string; token: string };
    desktopMcp?: { url: string; token: string };
    reuseExistingRow?: boolean;
    forceDirect?: boolean;
    directReason?: SessionHolderDirectReason;
    fallbackDirectReason?: SessionHolderDirectReason;
  }): Promise<StructuredSession> {
    const holder = this.opts.holder;
    let useHeld = false;
    let directReason: SessionHolderDirectReason | null = null;
    if (args.forceDirect) {
      directReason = args.directReason ?? this.computeDirectReason(args.adapter.id, 'structured');
    } else if (!holder) {
      directReason = args.fallbackDirectReason ?? 'holder_not_configured';
    } else {
      const decision = holder.resolveSessionMode(args.adapter.id, 'structured');
      if (decision.mode === 'held' && holder.socketPath) {
        useHeld = true;
      } else if (decision.mode === 'direct') {
        directReason = args.fallbackDirectReason ?? decision.reason;
      }
    }

    const session = new StructuredSession({
      id: args.id,
      title: args.title,
      agent: args.adapter.id,
      agentDisplayName: args.adapter.displayName,
      cwd: args.cwd,
      env: args.env,
      workspaceLabel: args.workspaceLabel,
      eventBufferBytes: this.opts.outputBufferBytes,
      createdAt: args.createdAt,
      executablePath: args.executable,
      // Only forwarded when the adapter actually declares one; absent leaves
      // `StructuredSession` asking the SDK exactly as it always has.
      ...(args.adapter.staticModels && args.adapter.staticModels.length > 0
        ? { staticModels: args.adapter.staticModels }
        : {}),
      ...(args.resumeAgentSessionId
        ? { resumeAgentSessionId: args.resumeAgentSessionId }
        : {}),
      ...(args.forkSession !== undefined ? { forkSession: args.forkSession } : {}),
      ...(this.opts.maxBudgetUsd !== undefined ? { maxBudgetUsd: this.opts.maxBudgetUsd } : {}),
      skipPermissions: args.skipPermissions === true,
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.effort !== undefined ? { effort: args.effort } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      ...(args.additionalDirectories && args.additionalDirectories.length > 0
        ? { additionalDirectories: args.additionalDirectories }
        : {}),
      plannerChatId: args.plannerChatId ?? null,
      ...(args.fleetMcp ? { fleetMcp: args.fleetMcp } : {}),
      ...(args.notesMcp ? { notesMcp: args.notesMcp } : {}),
      ...(args.browserMcp ? { browserMcp: args.browserMcp } : {}),
      ...(args.desktopMcp ? { desktopMcp: args.desktopMcp } : {}),
      ...(useHeld && holder?.socketPath
        ? {
            holder: {
              mode: 'spawn',
              socketPath: holder.socketPath,
              label: holderLabelForSession(args.id),
              callbacks: this.buildHolderCallbacks(args.id),
              onSeenUuidsChanged: (uuids) => this.persistHolderSeenUuids(args.id, uuids),
            },
          }
        : {}),
    });

    this.holderProcessIds.set(args.id, null);
    this.holderDirectReasons.set(args.id, useHeld ? null : directReason);

    if (args.reuseExistingRow) {
      this.resetRowForReactivation(session);
    } else {
      this.insertRow(session, args.createdAt);
    }
    this.live.set(args.id, session);
    this.wire(session);
    // The agent id arrives asynchronously in the first event; persist it then
    // so a restart can offer to resume the conversation. Each completed turn
    // is also a cheap opportunity to pick up Claude Code's own generated
    // title for the conversation, once it exists.
    session.on('event', (_seq, event) => {
      if (event.kind === 'session_started') {
        this.persist(session);
        if (args.resumeAgentSessionId) void this.refreshDerivedTitle(session);
      }
      if (event.kind === 'turn_complete') void this.refreshDerivedTitle(session);
    });

    try {
      await session.start();
    } catch (err) {
      this.notesMcpRelease?.(args.id);
      this.browserMcpRelease?.(args.id);
      this.desktopMcpRelease?.(args.id);
      this.cleanupFailedStart(args.id, session);
      throw new SessionError(
        `Failed to start ${args.adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        'spawn_failed',
        500,
      );
    }

    if (useHeld && session.holderProcessId) {
      this.holderProcessIds.set(args.id, session.holderProcessId);
      this.holderDirectReasons.set(args.id, null);
    }
    this.persist(session);
    this.opts.logger?.info(
      {
        sessionId: args.id,
        agent: args.adapter.id,
        transport: 'structured',
        mode: useHeld ? 'held' : 'direct',
        ...(useHeld && session.holderProcessId
          ? { holderProcessId: session.holderProcessId, pid: session.pid }
          : {}),
      },
      'session started',
    );
    return session;
  }

  /**
   * Structured, but via `AgySession` (`agy acp`) instead of the Claude Agent
   * SDK — see that class for why it is a distinct code path rather than a flag
   * on `startStructured`.
   */
  private resolveEngineHolderMode(
    engineId: string,
    opts?: {
      forceDirect?: boolean;
      directReason?: SessionHolderDirectReason;
      fallbackDirectReason?: SessionHolderDirectReason;
    },
  ): { useHeld: boolean; directReason: SessionHolderDirectReason | null } {
    const holder = this.opts.holder;
    if (opts?.forceDirect) {
      return {
        useHeld: false,
        directReason: opts.directReason ?? this.computeDirectReason(engineId, 'structured'),
      };
    }
    if (!holder) {
      return {
        useHeld: false,
        directReason: opts?.fallbackDirectReason ?? 'holder_not_configured',
      };
    }
    const decision = holder.resolveSessionMode(engineId, 'structured');
    if (decision.mode === 'held' && holder.socketPath) {
      return { useHeld: true, directReason: null };
    }
    return {
      useHeld: false,
      directReason:
        opts?.fallbackDirectReason ??
        (decision.mode === 'direct' ? decision.reason : 'holder_not_configured'),
    };
  }

  private async startAgy(args: {
    id: string;
    title: string;
    adapter: { id: string; displayName: string };
    cwd: string;
    workspaceLabel: string;
    createdAt: number;
    executable: string;
    env: Record<string, string>;
    resumeAgentSessionId?: string;
    model?: string;
    mode?: string;
    plannerChatId?: string | null;
    skipPermissions?: boolean;
    reuseExistingRow?: boolean;
    forceDirect?: boolean;
    directReason?: SessionHolderDirectReason;
    fallbackDirectReason?: SessionHolderDirectReason;
  }): Promise<AgySession> {
    const holder = this.opts.holder;
    const { useHeld, directReason } = this.resolveEngineHolderMode(args.adapter.id, args);

    const settingsCheck = readAgySettingsAutoApprove({ homeDir: args.env.HOME });
    const bypassedBySettings = !args.skipPermissions && settingsCheck.autoApproves;
    const settingsAutoApproveNotice = bypassedBySettings
      ? formatAgySettingsAutoApproveNotice(settingsCheck)
      : undefined;

    const session = new AgySession({
      id: args.id,
      title: args.title,
      agent: args.adapter.id,
      agentDisplayName: args.adapter.displayName,
      cwd: args.cwd,
      env: args.env,
      workspaceLabel: args.workspaceLabel,
      eventBufferBytes: this.opts.outputBufferBytes,
      createdAt: args.createdAt,
      executablePath: args.executable,
      ...(args.resumeAgentSessionId
        ? { resumeAgentSessionId: args.resumeAgentSessionId }
        : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      plannerChatId: args.plannerChatId ?? null,
      skipPermissions: args.skipPermissions === true,
      bypassedBySettings,
      ...(settingsAutoApproveNotice ? { settingsAutoApproveNotice } : {}),
      shouldAppendSpokenSummary: () =>
        (this.opts.voiceSpokenSummaryEnabled?.() ?? true) && this.isVoiceModeEnabled(args.id),
      ...(useHeld && holder?.socketPath
        ? {
            holder: {
              mode: 'spawn' as const,
              socketPath: holder.socketPath,
              label: holderLabelForSession(args.id),
              onSpawned: ({ holderProcessId, pid }) => {
                this.holderProcessIds.set(args.id, holderProcessId);
                this.holderDirectReasons.set(args.id, null);
                if (this.opts.db.open) {
                  this.opts.db
                    .prepare(
                      'UPDATE sessions SET holder_process_id = ?, pid = ?, holder_direct_reason = NULL WHERE id = ?',
                    )
                    .run(holderProcessId, pid, args.id);
                }
              },
              onStateChanged: (state) => {
                if (!this.opts.db.open) return;
                updateSessionHolderState(this.opts.db, args.id, {
                  holder_init_reply_json: JSON.stringify(state),
                });
              },
              onPendingControlItemsChanged: (items) => {
                if (!this.opts.db.open) return;
                updateSessionHolderState(this.opts.db, args.id, {
                  holder_pending_control_requests_json:
                    items.length > 0 ? JSON.stringify(items) : null,
                });
              },
              onProcessedSeqChanged: (seq, { immediate }) => {
                this.persistSessionHolderSeq(args.id, seq, immediate);
              },
              onProcessExited: (holderProcessId) => {
                void holder.forgetProcess(holderProcessId);
              },
            },
          }
        : {}),
    });

    this.holderProcessIds.set(args.id, null);
    this.holderDirectReasons.set(args.id, useHeld ? null : directReason);

    if (args.reuseExistingRow) {
      this.resetRowForReactivation(session);
    } else {
      this.insertRow(session, args.createdAt);
    }
    this.live.set(args.id, session);
    this.wire(session);
    // `agy acp` pushes titles live via `session_info_update`; persist them
    // immediately and keep `refreshDerivedTitle` as a fallback for resumed
    // sessions and on-disk annotations.
    session.on('title', (rawTitle) => {
      const clamped = clampTitle(rawTitle);
      if (!clamped || clamped === session.derivedTitle) return;
      session.setDerivedTitle(clamped);
      this.persist(session);
    });
    session.on('event', (_seq, event) => {
      if (event.kind === 'session_started') {
        this.persist(session);
        if (args.resumeAgentSessionId) void this.refreshDerivedTitle(session);
      }
      if (event.kind === 'turn_complete') void this.refreshDerivedTitle(session);
    });

    try {
      await session.start();
    } catch (err) {
      this.cleanupFailedStart(args.id, session);
      throw new SessionError(
        `Failed to start ${args.adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        'spawn_failed',
        500,
      );
    }

    if (useHeld && session.holderProcessId) {
      this.holderProcessIds.set(args.id, session.holderProcessId);
      this.holderDirectReasons.set(args.id, null);
    }
    this.persist(session);
    this.opts.logger?.info(
      {
        sessionId: args.id,
        agent: args.adapter.id,
        transport: 'structured',
        backend: 'agy-cli',
        mode: useHeld ? 'held' : 'direct',
        ...(useHeld && session.holderProcessId
          ? { holderProcessId: session.holderProcessId, pid: session.pid }
          : {}),
      },
      'session started',
    );
    return session;
  }

  /**
   * Structured, but via `PiSession` — a persistent per-session `pi --mode
   * rpc` process, not a shared daemon like opencode/codex. `skipPermissions` is not a parameter here
   * for the same reason as `startAgy`: it is always `true`, enforced in
   * `create()` via `adapter.forcesSkipPermissions`.
   */
  private async startPi(args: {
    id: string;
    title: string;
    adapter: { id: string; displayName: string };
    cwd: string;
    workspaceLabel: string;
    createdAt: number;
    executable: string;
    env: Record<string, string>;
    resumeAgentSessionId?: string;
    model?: string;
    effort?: EffortLevel | null;
    mode?: string;
    additionalDirectories?: string[];
    plannerChatId?: string | null;
    reuseExistingRow?: boolean;
    forceDirect?: boolean;
    directReason?: SessionHolderDirectReason;
    fallbackDirectReason?: SessionHolderDirectReason;
  }): Promise<PiSession> {
    const holder = this.opts.holder;
    const { useHeld, directReason } = this.resolveEngineHolderMode(args.adapter.id, args);

    const session = new PiSession({
      id: args.id,
      title: args.title,
      agent: args.adapter.id,
      agentDisplayName: args.adapter.displayName,
      cwd: args.cwd,
      env: args.env,
      workspaceLabel: args.workspaceLabel,
      eventBufferBytes: this.opts.outputBufferBytes,
      createdAt: args.createdAt,
      executablePath: args.executable,
      ...(args.resumeAgentSessionId
        ? { resumeAgentSessionId: args.resumeAgentSessionId }
        : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.effort !== undefined ? { effort: args.effort } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      ...(args.additionalDirectories && args.additionalDirectories.length > 0
        ? { additionalDirectories: args.additionalDirectories }
        : {}),
      plannerChatId: args.plannerChatId ?? null,
      skipPermissions: true,
      ...(useHeld && holder?.socketPath
        ? {
            holder: {
              mode: 'spawn' as const,
              socketPath: holder.socketPath,
              label: holderLabelForSession(args.id),
              onSpawned: ({ holderProcessId, pid }) => {
                this.holderProcessIds.set(args.id, holderProcessId);
                this.holderDirectReasons.set(args.id, null);
                if (this.opts.db.open) {
                  this.opts.db
                    .prepare(
                      'UPDATE sessions SET holder_process_id = ?, pid = ?, holder_direct_reason = NULL WHERE id = ?',
                    )
                    .run(holderProcessId, pid, args.id);
                }
              },
              onStateChanged: (state) => {
                if (!this.opts.db.open) return;
                updateSessionHolderState(this.opts.db, args.id, {
                  holder_init_reply_json: JSON.stringify(state),
                });
              },
              onProcessedSeqChanged: (seq, { immediate }) => {
                this.persistSessionHolderSeq(args.id, seq, immediate);
              },
            },
          }
        : {}),
    });

    this.holderProcessIds.set(args.id, null);
    this.holderDirectReasons.set(args.id, useHeld ? null : directReason);

    if (args.reuseExistingRow) {
      this.resetRowForReactivation(session);
    } else {
      this.insertRow(session, args.createdAt);
    }
    this.live.set(args.id, session);
    this.wire(session);
    // No derived-title lookup: pi's on-disk JSONL sessions record no AI-generated
    // conversation title, so the creation-time title stands.
    session.on('event', (_seq, event) => {
      if (event.kind === 'session_started') this.persist(session);
    });

    try {
      await session.start();
    } catch (err) {
      this.cleanupFailedStart(args.id, session);
      throw new SessionError(
        `Failed to start ${args.adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        'spawn_failed',
        500,
      );
    }

    if (useHeld && session.holderProcessId) {
      this.holderProcessIds.set(args.id, session.holderProcessId);
      this.holderDirectReasons.set(args.id, null);
    }
    this.persist(session);
    this.opts.logger?.info(
      {
        sessionId: args.id,
        agent: args.adapter.id,
        transport: 'structured',
        backend: 'pi-rpc',
        mode: useHeld ? 'held' : 'direct',
        ...(useHeld && session.holderProcessId
          ? { holderProcessId: session.holderProcessId, pid: session.pid }
          : {}),
      },
      'session started',
    );
    return session;
  }

  /**
   * The one `opencode serve` process shared by every `OpencodeSession`.
   * PA-291: mode (held vs direct) is per server instance — a held server and
   * a direct server must NEVER both be live. If a server is already live, it
   * is reused regardless of subsequent setting changes; switching the setting
   * takes effect when the current server is next started.
   */
  private getOrCreateOpencodeServer(
    executable: string,
    env: Record<string, string>,
    modeOpts?: {
      forceDirect?: boolean;
      directReason?: SessionHolderDirectReason;
      fallbackDirectReason?: SessionHolderDirectReason;
    },
  ): OpencodeServerManager {
    if (this.opencodeServer && this.opencodeServer.isLive) return this.opencodeServer;

    const holder = this.opts.holder;
    const { useHeld, directReason } = this.resolveEngineHolderMode('opencode', modeOpts);

    const server = new OpencodeServerManager({
      executablePath: executable,
      env,
      cwd: this.opts.workspaces.getRoots()[0] ?? process.cwd(),
      logger: this.opts.logger,
      ...(useHeld && holder?.socketPath
        ? {
            holder: {
              socketPath: holder.socketPath,
              label: holderLabelForServer('opencode'),
              onSpawned: (info: OpencodeServerHeldSpawnInfo) => {
                if (!this.opts.db.open) return;
                upsertHolderSharedServer(this.opts.db, {
                  engine: 'opencode',
                  holder_process_id: info.holderProcessId,
                  pid: info.pid,
                  last_seq: 0,
                  state_json: JSON.stringify({
                    baseUrl: info.baseUrl,
                    apiVersion: info.apiVersion,
                    password: info.password,
                  }),
                  updated_at: Date.now(),
                });
              },
              onExited: () => {
                const hpId = server.holderProcessId;
                if (this.opts.db.open) deleteHolderSharedServer(this.opts.db, 'opencode');
                if (this.opencodeServer === server) this.opencodeServer = null;
                if (hpId) void holder.forgetProcess(hpId);
              },
            },
          }
        : { directReason }),
    });
    // A crash after startup takes every live opencode session's server-side
    // state with it — there is nothing left to reconnect to, so each one is
    // told directly rather than left to time out silently.
    server.on('crashed', () => {
      if (this.opencodeServer === server) this.opencodeServer = null;
      for (const session of this.live.values()) {
        if (session instanceof OpencodeSession) session.markServerCrashed();
      }
    });
    this.opencodeServer = server;
    return server;
  }

  /**
   * Structured, but via `OpencodeSession` talking to a shared
   * `opencode serve` process instead of the Claude Agent SDK or a session's
   * own `agy` subprocess. See `OpencodeSession`/`OpencodeServerManager` for why
   * this is its own code path.
   */
  private async startOpencode(args: {
    id: string;
    title: string;
    adapter: { id: string; displayName: string };
    cwd: string;
    workspaceLabel: string;
    createdAt: number;
    executable: string;
    env: Record<string, string>;
    resumeAgentSessionId?: string;
    model?: string;
    plannerChatId?: string | null;
    skipPermissions?: boolean;
    reuseExistingRow?: boolean;
    forceDirect?: boolean;
    directReason?: SessionHolderDirectReason;
    fallbackDirectReason?: SessionHolderDirectReason;
  }): Promise<OpencodeSession> {
    const server = this.getOrCreateOpencodeServer(args.executable, args.env, args);
    const useHeld = server.isHeld;
    const directReason = useHeld
      ? null
      : (server.directReason ?? this.computeDirectReason(args.adapter.id, 'structured'));

    const session = new OpencodeSession(
      {
        id: args.id,
        title: args.title,
        agent: args.adapter.id,
        agentDisplayName: args.adapter.displayName,
        cwd: args.cwd,
        workspaceLabel: args.workspaceLabel,
        eventBufferBytes: this.opts.outputBufferBytes,
        createdAt: args.createdAt,
        ...(args.resumeAgentSessionId
          ? { resumeAgentSessionId: args.resumeAgentSessionId }
          : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        plannerChatId: args.plannerChatId ?? null,
        skipPermissions: args.skipPermissions === true,
        ...(useHeld
          ? {
              holder: {
                mode: 'spawn' as const,
                onPendingPermissionsChanged: (pending) => {
                  if (!this.opts.db.open) return;
                  updateSessionHolderState(this.opts.db, args.id, {
                    holder_pending_control_requests_json:
                      pending.length > 0 ? JSON.stringify(pending) : null,
                  });
                },
              },
            }
          : {}),
      },
      server,
    );

    this.holderProcessIds.set(args.id, useHeld ? server.holderProcessId : null);
    this.holderDirectReasons.set(args.id, useHeld ? null : directReason);

    if (args.reuseExistingRow) {
      this.resetRowForReactivation(session);
    } else {
      this.insertRow(session, args.createdAt);
    }
    this.live.set(args.id, session);
    this.wire(session);
    // No derived-title lookup wired yet for opencode (`OpencodeSession.start`
    // seeds opencode's session title from `spec.title` at creation).
    session.on('event', (_seq, event) => {
      if (event.kind === 'session_started') this.persist(session);
    });

    try {
      await session.start();
    } catch (err) {
      this.cleanupFailedStart(args.id, session);
      throw new SessionError(
        `Failed to start ${args.adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        'spawn_failed',
        500,
      );
    }

    if (useHeld && server.holderProcessId) {
      this.holderProcessIds.set(args.id, server.holderProcessId);
      this.holderDirectReasons.set(args.id, null);
      if (this.opts.db.open) {
        this.opts.db
          .prepare(
            'UPDATE sessions SET holder_process_id = ?, pid = ?, holder_direct_reason = NULL WHERE id = ?',
          )
          .run(server.holderProcessId, session.pid, args.id);
      }
    }
    this.persist(session);
    this.opts.logger?.info(
      {
        sessionId: args.id,
        agent: args.adapter.id,
        transport: 'structured',
        backend: 'opencode-server',
        mode: useHeld ? 'held' : 'direct',
        ...(useHeld && server.holderProcessId
          ? { holderProcessId: server.holderProcessId, pid: session.pid }
          : {}),
      },
      'session started',
    );
    return session;
  }

  /**
   * The shared `codex app-server` process for either held mode (`pa-holder`)
   * or direct mode (child of Node). Keeping the two pools separate allows
   * held and direct Codex sessions to coexist cleanly in mixed mode.
   */
  private getOrCreateCodexServer(
    executable: string,
    env: Record<string, string>,
    mode: 'held' | 'direct',
  ): CodexServerManager {
    if (mode === 'held') {
      if (this.codexServerHeld && this.codexServerHeld.isLive) return this.codexServerHeld;
      const holder = this.opts.holder!;
      const server = new CodexServerManager({
        executablePath: executable,
        env,
        cwd: this.opts.workspaces.getRoots()[0] ?? process.cwd(),
        holder: {
          socketPath: holder.socketPath!,
          label: holderLabelForServer('codex'),
          onSpawned: ({ holderProcessId, pid, state }) => {
            if (!this.opts.db.open) return;
            upsertHolderSharedServer(this.opts.db, {
              engine: 'codex',
              holder_process_id: holderProcessId,
              pid,
              last_seq: 0,
              state_json: JSON.stringify(state),
              updated_at: Date.now(),
            });
          },
          onStateChanged: (state) => {
            if (!this.opts.db.open) return;
            updateHolderSharedServer(this.opts.db, 'codex', {
              state_json: JSON.stringify(state),
            });
          },
          onProcessedSeqChanged: (seq, { immediate }) => {
            this.persistSharedServerSeq('codex', seq, immediate);
          },
          onExited: () => {
            const hpId = server.holderProcessId;
            if (this.opts.db.open) deleteHolderSharedServer(this.opts.db, 'codex');
            if (this.codexServerHeld === server) this.codexServerHeld = null;
            if (hpId) void holder.forgetProcess(hpId);
          },
        },
      });
      server.on('crashed', () => {
        if (this.codexServerHeld === server) this.codexServerHeld = null;
        for (const session of this.live.values()) {
          if (session instanceof CodexSession && session.survivesServerRestart) {
            session.markServerCrashed();
          }
        }
      });
      this.codexServerHeld = server;
      return server;
    }

    if (this.codexServerDirect && this.codexServerDirect.isLive) return this.codexServerDirect;
    const server = new CodexServerManager({
      executablePath: executable,
      env,
      cwd: this.opts.workspaces.getRoots()[0] ?? process.cwd(),
    });
    server.on('crashed', () => {
      if (this.codexServerDirect === server) this.codexServerDirect = null;
      for (const session of this.live.values()) {
        if (session instanceof CodexSession && !session.survivesServerRestart) {
          session.markServerCrashed();
        }
      }
    });
    this.codexServerDirect = server;
    return server;
  }

  /**
   * The same shared `codex app-server` process a real Codex session would
   * use, for reading account-level data (rate limits) that has nothing to do
   * with any one session. Prefers an already-live held or direct server.
   */
  getCodexServerForUsage(): CodexServerManager | null {
    if (this.codexServerHeld?.isLive) return this.codexServerHeld;
    if (this.codexServerDirect?.isLive) return this.codexServerDirect;
    const adapter = this.opts.agents.get('codex');
    if (!adapter) return null;

    const cwd = this.opts.workspaces.getRoots()[0] ?? process.cwd();
    const built = adapter.buildCommand({ cwd, cols: 80, rows: 24, skipPermissions: false });
    const executable = this.resolveAgentExecutable(built.command);
    if (!executable) return null;

    const env = buildChildEnv({ cwd, overrides: built.env });
    const { useHeld } = this.resolveEngineHolderMode('codex');
    return this.getOrCreateCodexServer(executable, env, useHeld ? 'held' : 'direct');
  }

  /**
   * The same shared `opencode serve` process a real `OpencodeSession` would
   * use, for reading a session's history when it has none of its own left —
   * see `opencodeHistory` below. Same "started on first call, null when the
   * binary is not configured" contract as `getCodexServerForUsage`.
   */
  private getOpencodeServerForHistory(): OpencodeServerManager | null {
    if (this.opencodeServer?.isLive) return this.opencodeServer;
    const adapter = this.opts.agents.get('opencode');
    if (!adapter) return null;

    const cwd = this.opts.workspaces.getRoots()[0] ?? process.cwd();
    const built = adapter.buildCommand({ cwd, cols: 80, rows: 24, skipPermissions: false });
    const executable = this.resolveAgentExecutable(built.command);
    if (!executable) return null;

    const env = buildChildEnv({ cwd, overrides: built.env });
    return this.getOrCreateOpencodeServer(executable, env);
  }

  /**
   * Prior conversation for a codex thread that has no live `EventBuffer`
   * left to read — evicted after the idle grace window (`sweep()`), or lost
   * across a server restart (`this.live` starts empty on boot). This is a
   * *different* gap from `CodexSession.start()`'s own history backfill: that
   * one only fires while a resumed session is actually being created; this
   * one is for reopening a session that already exists and is not being
   * resumed by anyone right now — `routes/sessions.ts`'s `/history` route is
   * the only caller.
   *
   * codex's own on-disk rollout format is an internal, explicitly
   * "[UNSTABLE]" implementation detail (confirmed against the real,
   * installed app-server's own generated JSON schema: `Thread.path`'s doc
   * string) and an entirely different, lower-level shape than the
   * `ThreadItem`s `codexHistoryEvents` already knows how to read — so rather
   * than parse that file directly, this reads codex's history the same way
   * a live resume does, over `thread/resume`'s own RPC, via the same shared
   * process `getCodexServerForUsage` already uses for account-level reads.
   * `[]` on any failure (binary not configured, unknown thread, RPC error) —
   * same "no history, still works" contract as every other transcript
   * source in this codebase.
   */
  async codexHistory(
    threadId: string,
    opts?: { throwOnError?: boolean },
  ): Promise<AgentEvent[]> {
    const server = this.getCodexServerForUsage();
    if (!server) {
      if (opts?.throwOnError) {
        throw new Error('Codex CLI is not available on this host.');
      }
      return [];
    }
    try {
      const result = await server.sendRequest<{ thread?: { turns?: unknown } }>('thread/resume', { threadId });
      return codexHistoryEvents(result.thread?.turns ?? null);
    } catch (err) {
      if (opts?.throwOnError) throw err;
      return [];
    }
  }

  /**
   * Prior conversation for an opencode session with no live `EventBuffer`
   * left — same reasoning and same distinction from `OpencodeSession.start()`'s
   * own backfill as `codexHistory`'s doc comment above. Reads via
   * `GET /session/{id}/message` on the shared `opencode serve` process,
   * confirmed to be scoped purely by session id — unlike `/event`'s SSE
   * stream, no `directory` query param is needed to get a real answer back.
   */
  async opencodeHistory(
    sessionId: string,
    opts?: { throwOnError?: boolean },
  ): Promise<AgentEvent[]> {
    const server = this.getOpencodeServerForHistory();
    if (!server) {
      if (opts?.throwOnError) {
        throw new Error('Opencode CLI is not available on this host.');
      }
      return [];
    }
    try {
      const path = server.isV2
        ? `/api/session/${sessionId}/message`
        : `/session/${sessionId}/message`;
      const query = server.isV2 ? { order: 'asc' } : undefined;
      const raw = await server.request<unknown>(path, { method: 'GET', query });
      return opencodeHistoryEvents(raw);
    } catch (err) {
      if (opts?.throwOnError) throw err;
      return [];
    }
  }

  /**
   * Structured, but via `CodexSession` talking to a shared
   * `codex app-server` process instead of the Claude Agent SDK, a session's
   * own `agy` subprocess, or opencode's HTTP server. See `CodexSession`/
   * `CodexServerManager` for why this is its own code path.
   */
  private async startCodex(args: {
    id: string;
    title: string;
    adapter: { id: string; displayName: string };
    cwd: string;
    workspaceLabel: string;
    createdAt: number;
    executable: string;
    env: Record<string, string>;
    resumeAgentSessionId?: string;
    forkSession?: boolean;
    model?: string;
    effort?: EffortLevel | null;
    mode?: string;
    additionalDirectories?: string[];
    plannerChatId?: string | null;
    skipPermissions?: boolean;
    reuseExistingRow?: boolean;
    forceDirect?: boolean;
    directReason?: SessionHolderDirectReason;
    fallbackDirectReason?: SessionHolderDirectReason;
  }): Promise<CodexSession> {
    const { useHeld, directReason } = this.resolveEngineHolderMode(args.adapter.id, args);
    const server = this.getOrCreateCodexServer(args.executable, args.env, useHeld ? 'held' : 'direct');
    const session = new CodexSession(
      {
        id: args.id,
        title: args.title,
        agent: args.adapter.id,
        agentDisplayName: args.adapter.displayName,
        cwd: args.cwd,
        workspaceLabel: args.workspaceLabel,
        eventBufferBytes: this.opts.outputBufferBytes,
        createdAt: args.createdAt,
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.effort !== undefined ? { effort: args.effort } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.resumeAgentSessionId
          ? { resumeAgentSessionId: args.resumeAgentSessionId }
          : {}),
        ...(args.forkSession !== undefined ? { forkSession: args.forkSession } : {}),
        plannerChatId: args.plannerChatId ?? null,
        skipPermissions: args.skipPermissions === true,
        ...(useHeld
          ? {
              holder: {
                mode: 'spawn' as const,
                onTurnIdChanged: (turnId) => {
                  if (!this.opts.db.open) return;
                  updateSessionHolderState(this.opts.db, args.id, {
                    holder_init_reply_json: turnId ? JSON.stringify({ currentTurnId: turnId }) : null,
                  });
                },
              },
            }
          : {}),
      },
      server,
    );

    this.holderProcessIds.set(args.id, useHeld ? server.holderProcessId : null);
    this.holderDirectReasons.set(args.id, useHeld ? null : directReason);

    if (args.reuseExistingRow) {
      this.resetRowForReactivation(session);
    } else {
      this.insertRow(session, args.createdAt);
    }
    this.live.set(args.id, session);
    this.wire(session);
    // Pick up codex's own generated title (from `session_index.jsonl` or
    // `state_5.sqlite`) on each completed turn, and once on `session_started`
    // when resuming an existing conversation.
    session.on('event', (_seq, event) => {
      if (event.kind === 'session_started') {
        this.persist(session);
        if (args.resumeAgentSessionId) void this.refreshDerivedTitle(session);
      }
      if (event.kind === 'turn_complete') void this.refreshDerivedTitle(session);
    });

    try {
      await session.start();
    } catch (err) {
      this.cleanupFailedStart(args.id, session);
      throw new SessionError(
        `Failed to start ${args.adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        'spawn_failed',
        500,
      );
    }

    if (useHeld && server.holderProcessId) {
      this.holderProcessIds.set(args.id, server.holderProcessId);
      this.holderDirectReasons.set(args.id, null);
      if (this.opts.db.open) {
        this.opts.db
          .prepare(
            'UPDATE sessions SET holder_process_id = ?, pid = ?, holder_direct_reason = NULL WHERE id = ?',
          )
          .run(server.holderProcessId, session.pid, args.id);
      }
    }
    this.persist(session);
    this.opts.logger?.info(
      {
        sessionId: args.id,
        agent: args.adapter.id,
        transport: 'structured',
        backend: 'codex-app-server',
        mode: useHeld ? 'held' : 'direct',
        ...(useHeld && server.holderProcessId
          ? { holderProcessId: server.holderProcessId, pid: session.pid }
          : {}),
      },
      'session started',
    );
    return session;
  }

  /**
   * Pick up the agent CLI's own generated title for a conversation (Claude Code,
   * agy, or Codex).
   *
   * A session's own `spec.title` is fixed at creation and never updated —
   * but the CLI process behind a structured session writes a real,
   * content-derived title into its own transcript/annotations almost as soon
   * as the conversation starts. This keeps an *open* session's own title (its
   * `AgentPage` header, session list row, and persisted `sessions.title`) in
   * sync with that without a full directory scan on every turn.
   */
  private async refreshDerivedTitle(session: StructuredLikeSession): Promise<void> {
    const agentSessionId = session.agentSessionId;
    if (!agentSessionId) return;

    let rawTitle: string | null = null;
    try {
      if (session instanceof AgySession) {
        if (!this.opts.agyTitleFor) return;
        rawTitle = await this.opts.agyTitleFor(agentSessionId);
      } else if (session instanceof CodexSession) {
        if (!this.opts.codexTitleFor) return;
        rawTitle = await this.opts.codexTitleFor(agentSessionId);
      } else if (session instanceof StructuredSession) {
        if (!this.opts.titleFor) return;
        rawTitle = await this.opts.titleFor(session.spec.cwd, agentSessionId);
      } else {
        return;
      }
    } catch {
      return; // Best-effort: the fixed creation-time title still shows.
    }
    if (!rawTitle) return;
    const title = clampTitle(rawTitle);
    if (!title || title === session.derivedTitle) return;

    session.setDerivedTitle(title);
    this.persist(session);
  }

  get(id: string): ManagedSession | undefined {
    return this.live.get(id);
  }

  getOrThrow(id: string): ManagedSession {
    const session = this.live.get(id);
    if (!session) throw new SessionError(`No such session: ${id}`, 'not_found', 404);
    return session;
  }

  /**
   * Forget a finished session.
   *
   * Only the record: there is no process left to stop, and nothing on disk is
   * touched. A running session is refused rather than silently killed —
   * removing a row for a live process would orphan it, still running with no
   * way back to it.
   */
  forget(id: string, opts?: { trash?: boolean }): void {
    const live = this.live.get(id);
    if (live?.isAlive() || this.resumingProvider(id) !== null) {
      throw new SessionError(
        'Stop this session before removing it.',
        'session_running',
        409,
      );
    }
    this.live.delete(id);
    this.voiceModeSessions.delete(id);
    this.lastTurnEndedAt.delete(id);
    this.currentModel.delete(id);
    this.currentEffort.delete(id);
    this.pendingTurnContext.delete(id);
    this.lastTurnContext.delete(id);
    this.lastHumanPromptAtMap.delete(id);
    this.explicitSkipPermissionsBySession.delete(id);
    this.holderProcessIds.delete(id);
    this.holderDirectReasons.delete(id);
    this.reattachedHeldSessionIds.delete(id);
    this.sessionModels.delete(id);
    deleteActiveTurn(this.opts.db, 'session', id);
    deleteChatReadMark(this.opts.db, 'session', id);
    deleteSessionMcpTokens(this.opts.db, id);
    if (opts?.trash) {
      const row = readSessionRow(this.opts.db, id);
      if (row && isTrashableSessionRow(row)) {
        insertTrashedSession(this.opts.db, row);
      }
    }
    const changes = this.opts.db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes;
    if (changes === 0 && !live) {
      throw new SessionError(`No such session: ${id}`, 'not_found', 404);
    }
    this.notifyForgotten(id);
  }

  /** Restore a previously archived coding-agent session from the recycle bin. */
  restoreTrashedSession(id: string): { id: string; conversationId: string | null } | null {
    return restoreTrashedSession(this.opts.db, id);
  }

  /**
   * Remove one conversation from the list (PA-40 round 3).
   *
   * A thin wrapper around the db-level `hideChat`, kept here — rather than
   * called directly from a route — for the same reason `forget()` fires its
   * own notification instead of leaving the caller to remember to: a route
   * that hid a chat and forgot to notify would silently reintroduce this bug
   * for the next caller. Unlike `forget()`, there is no session to check for
   * "still running" — a conversation is a transcript, not a process, and
   * removing it never touches whatever session row happens to reference it.
   */
  hideChat(conversationId: string): void {
    hideChat(this.opts.db, conversationId);
    this.notifyChatHidden(conversationId);
  }

  /** Unhide a conversation, e.g. when resuming or running a new turn in it. */
  unhideChat(conversationId: string): void {
    unhideChat(this.opts.db, conversationId);
  }

  /**
   * Forget every finished session that belongs to a specific conversation id
   * (e.g. after hiding or deleting the conversation).
   */
  forgetByConversationId(conversationId: string, opts?: { trash?: boolean }): number {
    for (const [id, session] of this.live) {
      if (session.agentSessionId === conversationId && !session.isAlive()) {
        this.live.delete(id);
      }
    }
    const rows = this.opts.db
      .prepare(
        `SELECT * FROM sessions
          WHERE agent_session_id = ? AND status NOT IN ('starting', 'running')`,
      )
      .all(conversationId) as SessionRow[];
    const del = this.opts.db.prepare('DELETE FROM sessions WHERE id = ?');
    let changes = 0;
    for (const row of rows) {
      if (this.resumingProvider(row.id) !== null) continue;
      if (opts?.trash && isTrashableSessionRow(row)) {
        insertTrashedSession(this.opts.db, row);
      }
      changes += del.run(row.id).changes;
    }
    return changes;
  }

  /**
   * True if any session, of any transport or backend, is currently alive (or
   * resuming after a restart — PA-199 Rule A) with this exact `cwd`. Used to
   * refuse deleting a worktree out from under a running process — the same
   * "never disturb a running session" posture as `forget()` above, extended to
   * a directory-level action.
   */
  hasAliveSessionIn(cwd: string): boolean {
    for (const session of this.live.values()) {
      if (session.spec.cwd === cwd && session.isAlive()) return true;
    }
    return this.hasResumingSessionInProvider(cwd);
  }

  /** Forget every finished session in a directory. Running, resuming, and pinned ones are left. */
  forgetFinishedIn(cwd: string, opts?: { trash?: boolean }): number {
    const pinned = buildEffectiveSessionPins(readAllPinnedItems(this.opts.db), this.list());
    for (const [id, session] of this.live) {
      if (session.spec.cwd === cwd && !session.isAlive()) {
        if (pinned.sessions.has(id)) continue;
        this.live.delete(id);
      }
    }
    const rows = this.opts.db
      .prepare(
        `SELECT * FROM sessions
          WHERE cwd = ? AND status NOT IN ('starting', 'running')`,
      )
      .all(cwd) as SessionRow[];
    const del = this.opts.db.prepare('DELETE FROM sessions WHERE id = ?');
    let changes = 0;
    for (const row of rows) {
      if (this.resumingProvider(row.id) !== null) continue;
      if (
        isSessionPinned(pinned, {
          id: row.id,
          agentSessionId: row.agent_session_id,
          adoptTargetId: row.adopt_target_id,
        })
      ) {
        continue;
      }
      if (opts?.trash && isTrashableSessionRow(row)) {
        insertTrashedSession(this.opts.db, row);
      }
      changes += del.run(row.id).changes;
    }
    return changes;
  }

  /**
   * Forget every finished shell session, regardless of which real directory it
   * ran in. Running and pinned ones are left.
   *
   * Backs the "Shell" category's own clear action (PA-25). It cannot go
   * through `forgetFinishedIn`: that matches on the literal `cwd` column, and
   * the whole point of the category is that its rows are *not* grouped by
   * directory — a shell's `cwd` is wherever it happens to be, and there is no
   * one path that names all of them.
   *
   * The two clauses mirror `isShellSession` in `projects/index.ts`, and must
   * keep mirroring it: a row the category lists but this cannot delete is a
   * "Clear finished" that silently leaves rows behind. `adopt_target_id` (not
   * `adopted`, which is not a column) is what is true of an adopted session
   * after its process is gone — see `toSessionInfo`'s row fallback.
   */
  forgetFinishedShells(): number {
    const pinned = buildEffectiveSessionPins(readAllPinnedItems(this.opts.db), this.list());
    for (const [id, session] of this.live) {
      // The `transport` check has to come first for `spec.adopted` to narrow —
      // only a `PtySessionSpec` has that field at all.
      if (session.transport !== 'terminal' || session.isAlive()) continue;
      if (session.spec.adopted === true || session.spec.agent === 'shell') {
        if (pinned.sessions.has(id)) continue;
        this.live.delete(id);
      }
    }
    const rows = this.opts.db
      .prepare(
        `SELECT id, agent_session_id, adopt_target_id FROM sessions
          WHERE (adopt_target_id IS NOT NULL OR agent = 'shell')
            AND status NOT IN ('starting', 'running')`,
      )
      .all() as { id: string; agent_session_id: string | null; adopt_target_id: string | null }[];
    const del = this.opts.db.prepare('DELETE FROM sessions WHERE id = ?');
    let changes = 0;
    for (const row of rows) {
      if (
        isSessionPinned(pinned, {
          id: row.id,
          agentSessionId: row.agent_session_id,
          adoptTargetId: row.adopt_target_id,
        })
      ) {
        continue;
      }
      changes += del.run(row.id).changes;
    }
    return changes;
  }

  /**
   * The conversation worth showing backstory for, if any.
   *
   * A *live* session in `this.live` uses the id it *resumed from*, not the
   * id it is writing to — a forked resume writes elsewhere, and prepending
   * anything but the conversation that already existed would duplicate what
   * the live `EventBuffer` is about to replay over the same socket.
   *
   * A session no longer in `this.live` (evicted, or the process ended before
   * a server restart — see `AgySession`'s `survivesServerRestart`) has no
   * `EventBuffer` left to duplicate, live or otherwise: whatever it once held
   * is gone. Falling back to the DB row's own `agent_session_id` — the
   * conversation this session *was*, not just one it resumed from — is what
   * makes reopening an old, already-finished chat show anything at all
   * instead of looking silently empty. Confirmed live: an agy chat several
   * restarts old reported `resumedConversationId() === null` unconditionally
   * before this fallback existed, even though its own conversation was still
   * sitting on disk the whole time (`AgyTranscriptStore`) — the row was never
   * consulted at all once the session left memory.
   */
  resumedConversationId(id: string): string | null {
    const session = this.live.get(id);
    if (session) {
      return session.transport === 'structured' ? (session.spec.resumeAgentSessionId ?? null) : null;
    }
    const row = this.opts.db.prepare('SELECT agent_session_id FROM sessions WHERE id = ?').get(id) as
      | { agent_session_id: string | null }
      | undefined;
    return row?.agent_session_id ?? null;
  }

  countAlive(): number {
    let n = 0;
    for (const s of this.live.values()) if (s.isAlive()) n++;
    return n;
  }

  terminate(id: string, opts?: { skipCancelResuming?: boolean }): void {
    // PA-199 (Round 6 C2 / R6-2): check the boot gate BEFORE checking `this.live`
    // so stopping a session during `reactivate()`'s spawn window still cancels
    // boot re-activation via `failReactivation(row, 'stopped by user while resuming')`
    // AND tears down the spawning child process below.
    const cancelledResuming =
      !opts?.skipCancelResuming && this.resumingProvider(id) !== null
        ? (this.cancelResumingHandler?.(id, 'stopped by user while resuming') ?? false)
        : false;
    const session = this.live.get(id);
    if (session) {
      if (session.isAlive()) {
        session.terminate();
        // Fires unconditionally, not from the session's own `exit` event:
        // this is specifically "someone just asked to stop it", which an
        // agent finishing its own turn must not be confused with (PA-40).
        this.notifyTerminated(id);
        // PA-83: silence talk-back the instant termination is *requested*,
        // not once `session.terminate()`'s abort actually finishes
        // unwinding the SDK's run loop and fires `'exit'` — which can lag
        // well behind this call (an in-flight response keeps streaming
        // until the abort is actually observed), and is exactly the gap
        // `VoiceTtsService`'s `exited` gate does *not* cover, since that
        // only fires from `'exit'` itself. `cancel()` mutes for the rest of
        // this turn immediately; `'exit'`'s own `cleanupSession` still runs
        // later and makes the mute permanent — the two compose rather than
        // race, since neither undoes the other.
        this.voiceTts?.cancel(id);
      }
      return;
    }
    if (cancelledResuming) {
      this.voiceTts?.cancel(id);
      return;
    }
    const row = this.opts.db
      .prepare('SELECT id, status, holder_process_id FROM sessions WHERE id = ?')
      .get(id) as
      | { id: string; status: SessionStatus; holder_process_id: string | null }
      | undefined;
    if (!row) throw new SessionError(`No such session: ${id}`, 'not_found', 404);
    if (row.status === 'starting' || row.status === 'running') {
      // Repair a stale non-live row left in a non-terminal state (e.g. a
      // failed startup or interrupted transition) so Stop can always unstick
      // it instead of returning a silent no-op.
      this.opts.db
        .prepare(
          `UPDATE sessions
              SET status = 'killed', ended_at = COALESCE(ended_at, ?)
            WHERE id = ? AND status IN ('starting', 'running')`,
        )
        .run(Date.now(), id);
      deleteActiveTurn(this.opts.db, 'session', id);
      if (
        row.holder_process_id &&
        row.holder_process_id !== this.opencodeServer?.holderProcessId &&
        row.holder_process_id !== this.codexServerHeld?.holderProcessId
      ) {
        void this.opts.holder?.forgetProcess(row.holder_process_id);
      }
      this.notifyTerminated(id);
    }
    // Already finished; terminating is a no-op rather than an error.
  }

  /**
   * Clean up a session whose `start()` threw before it ever became runnable.
   *
   * Defense-in-depth: even if a session backend forgot to transition its own
   * status out of `'starting'` before throwing, we must never evict a session
   * from `this.live` while leaving its SQLite row `'starting'`/`'running'` or
   * pointing at a `holder_process_id` that a later restart could reattach.
   */
  private cleanupFailedStart(id: string, session: ManagedSession): void {
    const spawnedHolderId =
      this.holderProcessIds.get(id) ??
      ('holderProcessId' in session ? session.holderProcessId : null);
    this.persist(session);
    if (this.opts.db.open) {
      this.opts.db
        .prepare(
          `UPDATE sessions
              SET status = CASE WHEN status IN ('starting', 'running') THEN 'error' ELSE status END,
                  ended_at = COALESCE(ended_at, ?),
                  holder_process_id = NULL
            WHERE id = ?`,
        )
        .run(Date.now(), id);
    }
    if (
      spawnedHolderId &&
      !(session instanceof OpencodeSession) &&
      !(session instanceof CodexSession)
    ) {
      void this.opts.holder?.forgetProcess(spawnedHolderId);
    }
    this.live.delete(id);
    this.holderProcessIds.delete(id);
    this.holderDirectReasons.delete(id);
  }

  attach(id: string): void {
    this.attachCounts.set(id, (this.attachCounts.get(id) ?? 0) + 1);
  }

  detach(id: string): void {
    const next = (this.attachCounts.get(id) ?? 1) - 1;
    if (next <= 0) this.attachCounts.delete(id);
    else this.attachCounts.set(id, next);
  }

  attachedCount(id: string): number {
    return this.attachCounts.get(id) ?? 0;
  }

  /**
   * Sessions currently `starting` or `running`, counted in memory (PA-67).
   *
   * Feeds `HostInfo.runningSessions`, which the multi-host host rail/sheet
   * shows for hosts whose project list is not being polled. Counts `this.live`
   * rather than querying `sessions`, and mirrors `busyTreeRoots`'s liveness
   * test exactly: a row can be left `running` by a crash, but a live map
   * entry cannot, so this is the same "occupancy is derived, never leased"
   * discipline the run queue already relies on.
   */
  runningCount(): number {
    let count = 0;
    for (const session of this.live.values()) {
      if (session.status === 'running' || session.status === 'starting') count += 1;
    }
    return count;
  }

  /**
   * PA-289: live session counts split by mode (`held` = backed by `pa-holder`,
   * `direct` = spawned directly under PocketAgent).
   */
  sessionModeCounts(): { held: number; direct: number } {
    let held = 0;
    let direct = 0;
    for (const session of this.live.values()) {
      if (session.status !== 'running' && session.status !== 'starting') continue;
      if (this.getHolderProcessId(session.id) !== null) held += 1;
      else direct += 1;
    }
    return { held, direct };
  }

  /** PA-289: read the recorded holder process id (`null` = direct) for a session. */
  getHolderProcessId(id: string): string | null {
    return this.holderProcessIds.get(id) ?? null;
  }

  /** PA-290: read the recorded direct-mode reason (`null` when held or unknown). */
  getHolderDirectReason(id: string): SessionHolderDirectReason | null {
    return this.holderDirectReasons.get(id) ?? null;
  }

  /**
   * PA-289: record a session's holder process id (`null` = direct) both in
   * memory and on its SQLite session row.
   */
  setHolderProcessId(id: string, holderProcessId: string | null): void {
    this.holderProcessIds.set(id, holderProcessId);
    if (holderProcessId !== null) {
      this.holderDirectReasons.set(id, null);
    }
    this.opts.db
      .prepare('UPDATE sessions SET holder_process_id = ? WHERE id = ?')
      .run(holderProcessId, id);
  }

  /** PA-20 Phase 2: flip a session's live-listen/talk-back toggle. */
  setVoiceModeEnabled(id: string, enabled: boolean): void {
    if (enabled) this.voiceModeSessions.add(id);
    else this.voiceModeSessions.delete(id);
  }

  isVoiceModeEnabled(id: string): boolean {
    return this.voiceModeSessions.has(id);
  }

  /** Live sessions currently held in memory (no SQLite history rows). */
  listLive(): SessionInfo[] {
    const infos: SessionInfo[] = [];
    for (const session of this.live.values()) {
      infos.push(this.toInfo(session));
    }
    return infos;
  }

  /** Live sessions first, then recent history from SQLite. */
  list(limit = 50): SessionInfo[] {
    const infos: SessionInfo[] = [];
    const seen = new Set<string>();

    for (const session of this.live.values()) {
      infos.push(this.toInfo(session));
      seen.add(session.id);
    }

    const rows = this.opts.db
      .prepare('SELECT * FROM sessions ORDER BY created_at DESC LIMIT ?')
      .all(limit) as SessionRow[];

    for (const row of rows) {
      if (seen.has(row.id)) continue;
      infos.push(this.rowToInfo(row));
    }

    return infos.sort((a, b) => {
      const aAlive = a.status === 'running' || a.status === 'starting';
      const bAlive = b.status === 'running' || b.status === 'starting';
      if (aAlive !== bAlive) return aAlive ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }

  /** Sessions spawned by a specific planner chat. */
  listByPlannerChatId(plannerChatId: string): SessionInfo[] {
    const infos: SessionInfo[] = [];
    const seen = new Set<string>();
    const removedChats = readHiddenChats(this.opts.db);

    for (const session of this.live.values()) {
      if (session.plannerChatId === plannerChatId) {
        if (!session.isAlive() && (removedChats.has(session.id) || (session.agentSessionId && removedChats.has(session.agentSessionId)))) {
          continue;
        }
        infos.push(this.toInfo(session));
        seen.add(session.id);
      }
    }

    const rows = this.opts.db
      .prepare('SELECT * FROM sessions WHERE planner_chat_id = ? ORDER BY created_at DESC')
      .all(plannerChatId) as SessionRow[];

    for (const row of rows) {
      if (seen.has(row.id)) continue;
      if (removedChats.has(row.id) || (row.agent_session_id && removedChats.has(row.agent_session_id))) {
        continue;
      }
      infos.push(this.rowToInfo(row));
    }

    return infos.sort((a, b) => {
      const aAlive = a.status === 'running' || a.status === 'starting';
      const bAlive = b.status === 'running' || b.status === 'starting';
      if (aAlive !== bAlive) return aAlive ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }

  find(id: string): SessionInfo | null {
    const session = this.live.get(id);
    if (session) return this.toInfo(session);
    const row = this.opts.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined;
    return row ? this.rowToInfo(row) : null;
  }

  /**
   * True when session `id` has a per-session approval bypass — as distinct from
   * host-wide `globalSkipPermissions`, host-level `AgySession.bypassedBySettings`
   * (`~/.gemini/antigravity-cli/settings.json`), or an adapter with
   * `forcesSkipPermissions` (`pi`).
   *
   * Used by review-loop and epic-orchestration guards so `workersInheritSkipPermissions: false`
   * refuses reusing or instructing sessions that were explicitly opted into
   * per-session skip-permissions (or individually flipped into an auto-approving
   * mode, or still running bypassed from a global switch that has since been
   * turned off), without locking an active loop out of a worker it just spawned
   * under host-wide `globalSkipPermissions` or `agy`'s host settings.
   */
  hasPerSessionSkipPermissions(id: string): boolean {
    const live = this.live.get(id);
    if (live) {
      const adapter = this.opts.agents.get(live.spec.agent);
      if (adapter?.forcesSkipPermissions === true) return false;
      if (this.explicitSkipPermissionsBySession.get(id) === true) return true;
      if (!this.globalSkipPermissions) {
        if (live.isAlive() && live.spec.skipPermissions === true) return true;
        if (live instanceof AgySession && live.autoApprovedByMode) return true;
        if (
          live instanceof StructuredSession &&
          live.autoApprovedByMode &&
          (live.isAlive() || live.currentMode !== 'bypassPermissions')
        ) {
          return true;
        }
      }
      return false;
    }

    const row = this.opts.db
      .prepare('SELECT agent, explicit_skip_permissions, mode FROM sessions WHERE id = ?')
      .get(id) as
      | Pick<SessionRow, 'agent' | 'explicit_skip_permissions' | 'mode'>
      | undefined;
    if (!row) return false;
    const adapter = this.opts.agents.get(row.agent);
    if (adapter?.forcesSkipPermissions === true) return false;
    if (row.explicit_skip_permissions === 1) return true;
    if (
      !this.globalSkipPermissions &&
      row.mode &&
      row.mode !== 'bypassPermissions' &&
      isAutoApprovingAgentMode(row.mode)
    ) {
      return true;
    }
    return false;
  }

  /**
   * PA-247: O(1) metadata check for a live structured session's event buffer
   * sequence number so rich autocomplete can reuse its cached conversation tail
   * across typing pauses without replaying the entire buffer.
   */
  getStructuredEventMeta(id: string): { lastSeq: number; cwd: string; title: string } | null {
    const session = this.live.get(id);
    if (!session || session.transport !== 'structured') return null;
    return {
      lastSeq: session.buffer.getLastSeq(),
      cwd: session.spec.cwd,
      title: this.displayTitle(session),
    };
  }

  /**
   * PA-247: Read-only snapshot of buffered normalized events for a live
   * structured session, used to build rich autocomplete conversation tail
   * (never raw terminal PTY bytes).
   */
  getStructuredEvents(
    id: string,
  ): { events: AgentEvent[]; lastSeq: number; cwd: string; title: string } | null {
    const session = this.live.get(id);
    if (!session || session.transport !== 'structured') return null;
    const replay = session.buffer.replayAfter(0);
    return {
      events: replay.events.map((entry) => entry.event),
      lastSeq: replay.toSeq,
      cwd: session.spec.cwd,
      title: this.displayTitle(session),
    };
  }

  /**
   * The title actually worth showing right now.
   *
   * `spec.title` is fixed at creation and deliberately never mutated (history
   * and persistence should always show what a session was actually started
   * with — see the skip-permissions overrides above for the same reasoning).
   * A structured session's *derived* title is the one exception worth
   * preferring for display: it only ever improves on the generic fallback,
   * and the point of it existing is to be shown.
   */
  private displayTitle(session: ManagedSession): string {
    if (session.transport === 'structured' && session.derivedTitle) return session.derivedTitle;
    return session.spec.title;
  }

  toInfo(session: ManagedSession): SessionInfo {
    const resumingInfo =
      this.reattachingSessionIds.has(session.id)
        ? { reason: 'Reattaching to running session…' }
        : this.resumingProvider(session.id);
    const holderProcessId = this.getHolderProcessId(session.id);
    const holderMode: SessionHolderMode = holderProcessId !== null ? 'held' : 'direct';
    const holderDirectReason: SessionHolderDirectReason | null =
      holderProcessId !== null
        ? null
        : (this.getHolderDirectReason(session.id) ??
          this.computeDirectReason(session.spec.agent, session.transport));
    return {
      id: session.id,
      title: this.displayTitle(session),
      agent: session.spec.agent,
      agentDisplayName: session.spec.agentDisplayName,
      cwd: session.spec.cwd,
      workspaceLabel: session.spec.workspaceLabel,
      status: session.status,
      ...(resumingInfo ? { resuming: true, resumingReason: resumingInfo.reason } : {}),
      busy: session.busy,
      busySince: session.busySince,
      // Keep this in the in-memory event buffer only: terminal output and
      // normalized agent events deliberately are not persisted. A live row
      // still needs the same actionable signal as the open transcript.
      rateLimit:
        session.transport === 'structured'
          ? session.buffer.findByKind('rate_limit').at(-1) ?? null
          : null,
      cols: session.cols,
      rows: session.rows,
      pid: session.pid,
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
      createdAt: session.spec.createdAt,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      lastActivityAt: session.lastActivityAt,
      attachedClients: this.attachedCount(session.id),
      epoch: session.epoch,
      backend: session.backendId,
      transport: session.transport,
      agentSessionId: session.agentSessionId,
      durable: session.survivesServerRestart,
      adopted: session.transport === 'terminal' && session.spec.adopted === true,
      adoptTargetId: session.transport === 'terminal' ? session.spec.adoptTargetId ?? null : null,
      adoptSessionName:
        session.transport === 'terminal'
          ? session.spec.adoptSessionName ??
            (session.spec.args ? extractSessionNameFromArgs(session.spec.args) : null)
          : null,
      // `spec.skipPermissions` is the honest record of what this session was
      // created with; a structured session can additionally have the global
      // switch applied to it live after the fact (see
      // `setGlobalSkipPermissions`), which `spec` deliberately never mutates
      // to reflect. OR them so the badge stays true to what is actually
      // happening right now, not just what was chosen at creation.
      skipPermissionsEnabled:
        session.spec.skipPermissions === true ||
        (session.transport === 'structured' && session.globalBypassActive) ||
        (session instanceof AgySession && (session.bypassedBySettings || session.autoApprovedByMode)) ||
        (session instanceof StructuredSession && session.autoApprovedByMode),
      // Read off the adapter rather than persisted with the session: it is a
      // property of *how this agent runs*, not of a choice made at creation,
      // so it must follow the adapter's current configuration. Nothing is
      // stored, which also means a variant that is later reconfigured or
      // removed cannot leave a stale claim on an old row.
      plannerChatId: session.plannerChatId ?? null,
      // PA-169: disclosed on every visit while the session lives — it can
      // start work on other machines.
      fleetMcpAttached: 'fleetMcpAttached' in session && session.fleetMcpAttached === true,
      // PA-192: disclosed in the session header on every visit while the session lives.
      notesMcpAttached: 'notesMcpAttached' in session && session.notesMcpAttached === true,
      // PA-277: disclosed in the session header on every visit while the session lives.
      browserMcpAttached: 'browserMcpAttached' in session && session.browserMcpAttached === true,
      // PA-278: disclosed in the session header on every visit while the session lives.
      desktopMcpAttached: 'desktopMcpAttached' in session && session.desktopMcpAttached === true,
      // PA-289 / PA-290: recorded mode (holder process id or null = direct).
      holderProcessId,
      holderMode,
      holderDirectReason,
      providerDisclosure: this.opts.agents.get(session.spec.agent)?.providerDisclosure ?? null,
      approvalDisclosure: resolveApprovalDisclosure(this.opts.agents.get(session.spec.agent)),
      ...((session instanceof AgySession || session instanceof StructuredSession) &&
      session.backgroundCommands.length > 0
        ? { backgroundCommands: session.backgroundCommands }
        : {}),
      ...((session instanceof AgySession ||
        session instanceof StructuredSession ||
        session instanceof CodexSession) &&
      session.currentMode !== null
        ? { agentMode: session.currentMode }
        : {}),
      ...(session instanceof StructuredSession && session.additionalDirectories.length > 0
        ? { additionalDirectories: [...session.additionalDirectories] }
        : {}),
      ...(() => {
        const pendingPerms =
          session.transport === 'structured' &&
          'pendingPermissions' in session &&
          typeof session.pendingPermissions === 'function'
            ? session.pendingPermissions()
            : [];
        const actionableId = pendingPerms.find((p) => p.questions === null)?.id ?? null;
        return {
          pendingApprovalsCount: pendingPerms.length,
          ...(actionableId ? { pendingApprovalId: actionableId } : {}),
        };
      })(),
      voiceModeEnabled: this.isVoiceModeEnabled(session.id),
      lastTurnEndedAt: this.lastTurnEndedAt.get(session.id) ?? null,
      model: this.resolveSessionModelLabel(session),
    };
  }

  /**
   * PA-182: resolves the human-readable current model name for a live
   * structured session using the same precedence as `transcript.ts`'s
   * `resolveCurrentModel`, falling back to cached `agent_defaults` when the
   * session's own `models_available` has not landed yet.
   */
  private resolveSessionModelLabel(session: ManagedSession): string | null {
    if (session.transport !== 'structured') return null;
    let catalog = this.sessionModels.get(session.id) ?? [];
    if (catalog.length === 0) {
      const cached = readAgentDefaults(this.opts.db, session.spec.agent);
      if (cached?.models_json) {
        try {
          catalog = JSON.parse(cached.models_json) as ModelInfo[];
        } catch {
          catalog = [];
        }
      }
    }
    const model = this.currentModel.get(session.id) ?? session.spec.model ?? null;
    if (model) {
      const match =
        catalog.find((m) => m.value === model) ??
        catalog.find((m) => m.value !== 'default' && m.resolvedModel === model) ??
        catalog.find((m) => m.resolvedModel === model);
      return match ? match.displayName : model;
    }
    return catalog[0]?.displayName ?? null;
  }

  private rowToInfo(row: SessionRow): SessionInfo {
    return {
      id: row.id,
      title: row.title,
      agent: row.agent,
      agentDisplayName: this.opts.agents.get(row.agent)?.displayName ?? row.agent,
      cwd: row.cwd,
      workspaceLabel: this.opts.workspaces.labelFor(row.cwd),
      status: row.status,
      // History rows are dead by definition; nothing to be busy about.
      busy: false,
      busySince: null,
      rateLimit: null,
      cols: row.cols,
      rows: row.rows,
      pid: row.pid,
      exitCode: row.exit_code,
      exitSignal: row.exit_signal,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      lastActivityAt: row.last_activity_at,
      attachedClients: 0,
      // History rows have no live stream, so no epoch to resume from.
      epoch: null,
      backend: row.backend,
      transport: row.transport === 'structured' ? 'structured' : 'terminal',
      agentSessionId: row.agent_session_id,
      durable: false,
      // Was unconditionally `false` here: a history row has no live `spec` to
      // read `adopted` off of, so this used to forget that a finished shell
      // session had ever been adopted the moment it was evicted from memory
      // (`sweep()`, ~10 minutes after it ends) — it would then leak out of the
      // "Shell" virtual project into whatever `cwd` the pane happened to be
      // in, permanently, since nothing else ever deletes the row. Deriving it
      // from the persisted `adopt_target_id` instead keeps a dead adopted
      // session classified as a shell chat for as long as the row exists.
      adopted: row.adopt_target_id !== null,
      adoptTargetId: row.adopt_target_id,
      adoptSessionName: row.adopt_target_id ? extractSessionNameFromArgsJson(row.args_json) : null,
      plannerChatId: row.planner_chat_id ?? null,
      holderProcessId: row.holder_process_id ?? null,
      holderMode: row.holder_process_id ? 'held' : 'direct',
      holderDirectReason: row.holder_process_id
        ? null
        : (parseHolderDirectReason(row.holder_direct_reason) ??
          this.computeDirectReason(
            row.agent,
            row.transport === 'structured' ? 'structured' : 'terminal',
          )),
      skipPermissionsEnabled: row.skip_permissions === 1,
      providerDisclosure: this.opts.agents.get(row.agent)?.providerDisclosure ?? null,
      approvalDisclosure: resolveApprovalDisclosure(this.opts.agents.get(row.agent)),
      pendingApprovalsCount: 0,
      // History rows have no live listener — a finished session's voice mode
      // is definitionally off, and the toggle is in-memory only besides.
      voiceModeEnabled: false,
      ...(() => {
        const gate = this.resumingProvider(row.id);
        return gate ? { resuming: true, resumingReason: gate.reason } : {};
      })(),
    };
  }

  private restorationColumnsFor(session: ManagedSession): {
    model: string | null;
    effort: string | null;
    effortSet: number;
    mode: string | null;
    explicitSkipPermissions: number;
    attachFleetMcp: number;
  } {
    if (session.transport !== 'structured') {
      return {
        model: null,
        effort: null,
        effortSet: 0,
        mode: null,
        explicitSkipPermissions: session.spec.skipPermissions === true ? 1 : 0,
        attachFleetMcp: 0,
      };
    }
    const model = this.currentModel.get(session.id) ?? session.spec.model ?? null;
    const trackedEffort = this.currentEffort.get(session.id);
    const effortSet =
      trackedEffort !== undefined
        ? (trackedEffort.set ? 1 : 0)
        : 'effort' in session.spec && session.spec.effort !== undefined
          ? 1
          : 0;
    const effort =
      trackedEffort !== undefined
        ? trackedEffort.value
        : 'effort' in session.spec && session.spec.effort !== undefined
          ? (session.spec.effort ?? null)
          : null;
    const mode =
      session instanceof AgySession ||
      session instanceof StructuredSession ||
      session instanceof CodexSession
        ? (session.currentMode ?? session.spec.mode ?? null)
        : null;
    const explicitSkipPermissions =
      this.explicitSkipPermissionsBySession.get(session.id) === true ? 1 : 0;
    const attachFleetMcp =
      'fleetMcpAttached' in session && session.fleetMcpAttached === true ? 1 : 0;
    return { model, effort, effortSet, mode, explicitSkipPermissions, attachFleetMcp };
  }

  private insertRow(session: ManagedSession, createdAt: number): void {
    const restore = this.restorationColumnsFor(session);
    const holderProcessId = this.getHolderProcessId(session.id);
    const holderDirectReason =
      holderProcessId !== null
        ? null
        : (this.getHolderDirectReason(session.id) ??
          this.computeDirectReason(session.spec.agent, session.transport));
    const additionalDirsJson =
      session instanceof StructuredSession && session.additionalDirectories.length > 0
        ? JSON.stringify([...session.additionalDirectories])
        : null;
    this.opts.db
      .prepare(
        `INSERT INTO sessions
           (id, title, agent, command, args_json, cwd, env_keys_json, status, pid,
            cols, rows, exit_code, exit_signal, created_at, started_at, ended_at,
            last_activity_at, backend, external_id, transport, agent_session_id,
            skip_permissions, adopt_target_id, planner_chat_id,
            model, effort, effort_set, mode, explicit_skip_permissions, attach_fleet_mcp,
            holder_process_id, holder_direct_reason, additional_directories_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.spec.title,
        session.spec.agent,
        session.transport === 'terminal' ? session.spec.command : '',
        JSON.stringify(session.transport === 'terminal' ? session.spec.args : []),
        session.spec.cwd,
        // Names only. Values are never persisted.
        JSON.stringify(session.transport === 'terminal' ? session.spec.envOverrideKeys : []),
        session.status,
        session.pid,
        session.cols,
        session.rows,
        null,
        null,
        createdAt,
        session.startedAt,
        session.endedAt,
        session.lastActivityAt,
        session.backendId,
        session.externalId,
        session.transport,
        session.agentSessionId,
        session.spec.skipPermissions === true ||
        (session instanceof AgySession && (session.everBypassedBySettings || session.everAutoApprovedByMode)) ||
        (session instanceof StructuredSession && session.everAutoApprovedByMode)
          ? 1
          : 0,
        session.transport === 'terminal' ? session.spec.adoptTargetId ?? null : null,
        session.plannerChatId ?? null,
        restore.model,
        restore.effort,
        restore.effortSet,
        restore.mode,
        restore.explicitSkipPermissions,
        restore.attachFleetMcp,
        holderProcessId,
        holderDirectReason,
        additionalDirsJson,
      );
  }

  persist(session: ManagedSession): void {
    if (session.agentSessionId && session.isAlive()) {
      this.unhideChat(session.agentSessionId);
    }
    const restore = this.restorationColumnsFor(session);
    // PA-199: a session actively cut off by `shutdown()` with a preserved
    // active turn is recorded as `interrupted` rather than `killed`, matching
    // a SIGKILL crash. `explicit_skip_permissions` is written once at creation
    // (`insertRow`) and never overwritten here.
    const preserveAsInterrupted =
      this.shutdownInterruptedIds.has(session.id) &&
      session.transport === 'structured' &&
      !session.isAlive();
    const statusToPersist: SessionStatus = preserveAsInterrupted ? 'interrupted' : session.status;
    this.opts.db
      .prepare(
        `UPDATE sessions
            SET status = ?, pid = ?, cols = ?, rows = ?, exit_code = ?, exit_signal = ?,
                started_at = ?, ended_at = ?, last_activity_at = ?, external_id = ?,
                agent_session_id = ?, title = ?, skip_permissions = MAX(skip_permissions, ?),
                model = COALESCE(?, model),
                effort = CASE WHEN ? = 1 THEN ? ELSE effort END,
                effort_set = MAX(effort_set, ?),
                mode = COALESCE(?, mode),
                attach_fleet_mcp = MAX(attach_fleet_mcp, ?),
                holder_process_id = COALESCE(?, holder_process_id)
          WHERE id = ?`,
      )
      .run(
        statusToPersist,
        session.pid,
        session.cols,
        session.rows,
        session.exitCode,
        session.exitSignal,
        session.startedAt,
        session.endedAt,
        session.lastActivityAt,
        session.externalId,
        session.agentSessionId,
        // Written through here (not just `insertRow`) so a session evicted
        // from memory, or read back after a restart, still shows the derived
        // title once one was found rather than reverting to the generic
        // creation-time name.
        this.displayTitle(session),
        // Sticky record (PA-183 / PA-184): once a session has ever run bypassed
        // (via explicit `skipPermissions`, host `settings.json`, or an
        // auto-approving agent mode like `auto` / `accept-edits`),
        // `skip_permissions` must stay 1 in SQLite so history never makes
        // earlier bypassed turns look supervised.
        session.spec.skipPermissions === true ||
          (session instanceof AgySession && (session.everBypassedBySettings || session.everAutoApprovedByMode)) ||
          (session instanceof StructuredSession && session.everAutoApprovedByMode)
          ? 1
          : 0,
        restore.model,
        restore.effortSet,
        restore.effort,
        restore.effortSet,
        restore.mode,
        restore.attachFleetMcp,
        this.getHolderProcessId(session.id),
        session.id,
      );
  }

  /**
   * Periodic housekeeping: flush activity timestamps, emit idle hints, enforce
   * the idle timeout, and evict long-dead sessions from memory.
   */
  private sweep(now = Date.now()): void {
    const idleMs = this.opts.idleTimeoutSeconds * 1000;

    for (const [id, session] of this.live) {
      if (session.isAlive()) {
        session.pollIdleHint();
        this.persist(session);

        if (session.transport === 'terminal' && session.spec.adopted) {
          // Fire-and-forget: a tmux exec failure here must only skip this
          // round's reconciliation, never affect the session itself.
          void this.reconcileAdoptedSize(session);
        }

        if (idleMs > 0 && this.attachedCount(id) === 0) {
          const last = session.lastActivityAt ?? session.startedAt ?? now;
          if (now - last > idleMs) {
            this.opts.logger?.warn({ sessionId: id }, 'terminating idle session');
            session.terminate();
            // PA-83: same reasoning as `terminate(id)`'s own call to this —
            // an idle-timeout kill is still an explicit "stop it" the
            // instant it happens, not something to wait on `'exit'` for.
            this.voiceTts?.cancel(id);
          }
        }
        continue;
      }

      // Dead: keep the final screen readable for a while, then release memory.
      const endedAt = session.endedAt ?? 0;
      if (this.attachedCount(id) === 0 && now - endedAt > 10 * 60_000) {
        session.dispose();
        this.live.delete(id);
        this.lastTurnEndedAt.delete(id);
        this.currentModel.delete(id);
        this.currentEffort.delete(id);
        this.pendingTurnContext.delete(id);
        this.lastTurnContext.delete(id);
        this.lastHumanPromptAtMap.delete(id);
        this.explicitSkipPermissionsBySession.delete(id);
        this.holderProcessIds.delete(id);
        this.holderDirectReasons.delete(id);
        this.reattachedHeldSessionIds.delete(id);
        this.sessionModels.delete(id);
        // A dead session's voice mode is definitionally off — nothing is
        // listening for it anymore — and `rowToInfo` (used once it's out of
        // `live`) always reports `false` regardless, so this is pure
        // housekeeping against `voiceModeSessions` growing unbounded over a
        // long-lived server rather than something any reader depends on.
        this.voiceModeSessions.delete(id);
      }
    }
  }

  /**
   * Catch an adopted session's cached `cols`/`rows` back up to tmux's live
   * window size.
   *
   * Those dimensions are otherwise fixed once, at attach time
   * (`sizeToAttachAt`), and nothing revisits them afterward: a WebSocket
   * `resize` is refused for an adopted session unless the user opted into
   * "take over size" (`mayResize` in `ws/index.ts`), and a fresh `attached`
   * message is built straight from this same cached value. But tmux's own
   * `window-size=latest` policy means the *live* shared window can change
   * size at any time because of a client this session never saw — a real
   * desktop terminal resizing, or another attach entirely. Once that drift
   * happens, this session's frozen size permanently disagrees with where
   * tmux actually paints its status line: it settles one or more rows above
   * this client's true last row, with whatever was on screen before left
   * untouched underneath it.
   *
   * Safe to run unconditionally on every sweep tick: `PtySession.resize`
   * only touches the underlying PTY when the value actually changed, and
   * this never *sets* the shared window size — `AdoptionService.liveClientSize`
   * only ever reports what it already is, so a session that took over its
   * own size (which itself already changed the real shared window to match)
   * reads back the same value it already has and this is a no-op.
   *
   * That "safe" argument used to stop there, and it was reasoning about the
   * tmux server only. It is silent on the *attached browser*, which for an
   * adopted pane does not fit its own viewport but mirrors this exact size
   * (see `TerminalPage.tsx`'s `onAttached`) — so an unannounced resize here
   * left the client rendering the grid it mirrored at attach time while tmux
   * generated bytes for the new one, reintroducing on the client precisely the
   * misplaced-cursor, stale-rows-below-the-status-line corruption described
   * above. `PtySession.resize` now emits `resized` and `ws/index.ts` forwards
   * it; this must keep going through `session.resize` for that to hold.
   */
  private async reconcileAdoptedSize(session: PtySession): Promise<void> {
    const adoption = this.opts.adoption;
    const targetId = session.spec.adoptTargetId;
    if (!adoption || !targetId) return;
    try {
      const target = await adoption.resolve(targetId, true);
      if (!target) return; // Pane is gone; nothing to reconcile against.
      const expected = await adoption.liveClientSize(target);
      if (session.resize(expected.cols, expected.rows)) {
        this.persist(session);
      }
    } catch {
      // Best-effort — see the fire-and-forget call site in `sweep`.
    }
  }

  /**
   * Stop managing sessions and stop timers.
   *
   * On a durable backend we *detach* and leave the agents running — that is the
   * whole point of using tmux, and it is what lets `systemctl restart` be a
   * non-event. On the direct backend the processes are our children and cannot
   * survive, so we terminate them cleanly rather than orphaning them.
   *
   * Durability is decided **per session**, via `session.survivesServerRestart`,
   * never off `this.opts.backend` — that used to be the same thing, until
   * adoption. An adopted session always runs on `directBackend` regardless of
   * the manager's configured backend (see the `input.adopt ? this.opts
   * .directBackend : this.opts.backend` choice above), specifically so that
   * killing it only ever kills the local `tmux attach-session` client and
   * never the foreign pane. Deciding durability off the manager-wide backend
   * used to call `detachProcess()` on an adopted session too whenever the
   * manager's own backend was `tmux` (the recommended, durable production
   * config) — and `DirectProcessHandle.detach()` is a no-op that never kills
   * anything, so that local attach client was silently orphaned instead of
   * exiting. It doesn't block `process.exit()` by itself, but it does sit in
   * the systemd unit's cgroup as a leftover process, which is harmless on its
   * own but easy to mistake for the cause of a slow restart. Fixed by asking
   * each session, which already reports this correctly (`PtySession
   * .survivesServerRestart` reads its own `backend`, not the manager's).
   */
  async shutdown(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.orphanReapTimer) clearTimeout(this.orphanReapTimer);
    this.orphanReapTimer = null;
    this.flushAllSeqTimers();

    const allLive = [...this.live.values()];
    const durableSessions = allLive.filter((s) => s.survivesServerRestart);
    const transientSessions = allLive.filter((s) => !s.survivesServerRestart);

    for (const session of durableSessions) {
      // The row stays `running` with its external / holder id, so the next boot
      // can find and re-adopt / reattach it without disturbing the running agent.
      this.persist(session);
      session.detachProcess();
      session.dispose();
    }

    {
      const alive = transientSessions.filter((s) => s.isAlive());
      // PA-199: capture ONLY sessions that are genuinely mid-turn right now and
      // about to be killed by `terminate()`, so turns that finished naturally
      // earlier during `onClose` already deleted their `active_turns` row and
      // settled cleanly.
      if (this.shuttingDown) {
        for (const session of alive) {
          if (session.transport === 'structured' && isMidTurn(session)) {
            this.syncActiveTurnBackgroundCommands(session);
            const active = readActiveTurn(this.opts.db, 'session', session.id);
            if (active && this.shouldPreserveOriginOnShutdown(active.origin)) {
              this.shutdownInterruptedIds.add(session.id);
            }
          }
        }
      }
      // A short grace at shutdown: the server is going away regardless, and an
      // interactive shell ignores SIGTERM, so waiting the full 5s just delays
      // exit for every session.
      this.terminating = true;
      for (const session of alive) session.terminate(500);

      // Wait for real exits so the database records them accurately.
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && alive.some((s) => s.isAlive())) {
        await new Promise((r) => setTimeout(r, 25));
      }

      for (const session of transientSessions) {
        this.persist(session);
        session.dispose();
      }
    }

    for (const timer of this.approvalTimers.values()) clearTimeout(timer);
    this.approvalTimers.clear();
    this.opts.backend.dispose?.();
    // Every opencode/codex session above has already been detached or stopped;
    // held shared daemons detach so they survive PA restarts inside pa-holder,
    // while direct shared daemons are terminated cleanly.
    if (this.opencodeServer?.isHeld) {
      this.opencodeServer.detach();
    } else {
      this.opencodeServer?.dispose();
    }
    this.opencodeServer = null;
    this.codexServerHeld?.detach();
    this.codexServerHeld = null;
    this.codexServerDirect?.dispose();
    this.codexServerDirect = null;
    this.live.clear();
    this.attachCounts.clear();
    this.explicitSkipPermissionsBySession.clear();
  }

  /** Terminate every running session regardless of backend. Used by tests. */
  async terminateAll(): Promise<void> {
    const alive = [...this.live.values()].filter((s) => s.isAlive());
    for (const session of alive) session.terminate(500);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && alive.some((s) => s.isAlive())) {
      await new Promise((r) => setTimeout(r, 25));
    }
    for (const session of alive) this.persist(session);
  }

  /** Test seam: statuses currently held in memory. */
  debugStatuses(): Record<string, SessionStatus> {
    return Object.fromEntries([...this.live].map(([id, s]) => [id, s.status]));
  }

  /**
   * PA-50: Settings' "Coding Agents" section's explicit "Refresh" action.
   * Re-runs every structured agent's own model discovery — the same
   * `fetchInitialModels`-style call its session class already makes on
   * start — with no session created, so none of this counts against
   * `maxSessions` and nothing here is a "real" session at all. Custom Claude
   * providers (`custom-claude:*`) are excluded: they declare their own fixed
   * catalog (`staticModels`) rather than discovering one, and have their own
   * management page (`CustomClaudeProvidersSection`) already.
   *
   * Best-effort and independent per agent — `Promise.allSettled` rather than
   * `Promise.all`, since one agent's binary being missing or one CLI hanging
   * must never stop the others from reporting their own outcome.
   */
  async refreshAgentCatalogs(): Promise<void> {
    const ids = this.opts.agents
      .list()
      .filter((a) => a.transports.includes('structured') && !isCustomClaudeProviderId(a.id))
      .map((a) => a.id);
    await Promise.allSettled(ids.map((id) => this.refreshAgentCatalog(id)));
  }

  private async refreshAgentCatalog(agentId: string): Promise<void> {
    const adapter = this.opts.agents.get(agentId);
    if (!adapter) return;
    try {
      const models = await this.discoverModels(adapter);
      writeAgentDefaults(this.opts.db, agentId, { modelsJson: JSON.stringify(models) });
      recordAgentRefresh(this.opts.db, agentId, { ok: true });
    } catch (err) {
      recordAgentRefresh(this.opts.db, agentId, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Dispatch one agent's standalone model probe by `structuredKind` — see
   * `agent-probe.ts` for why `agy`/`pi`/`claude` (and any `custom-claude:*`
   * variant, though those short-circuit below) each need their own
   * throwaway process, while `codex`/`opencode` reuse the same shared daemon
   * `getOrCreateCodexServer`/`getOrCreateOpencodeServer` already hand a real
   * session — one more request on a connection that already exists, not a
   * new process. `usageProbeCwd()` (never a workspace root) for the same
   * reason `usage/probe-cwd.ts` documents: any headless CLI invocation with
   * no session of its own to inherit a real cwd from must run outside every
   * workspace, or a probe leaves a phantom chat behind for a poller to find.
   */
  private async discoverModels(adapter: AgentAdapter): Promise<ModelInfo[]> {
    // A declared catalog *is* the answer — nothing to probe, and probing
    // anyway (asking the CLI itself) would risk resurrecting the wrong
    // catalog `staticModels` exists specifically to override. See
    // `AgentAdapter.staticModels`'s doc comment.
    if (adapter.staticModels && adapter.staticModels.length > 0) return adapter.staticModels;

    const cwd = usageProbeCwd();
    const built = adapter.buildCommand({ cwd, cols: 80, rows: 24, skipPermissions: false });
    const executable = this.resolveAgentExecutable(built.command);
    if (!executable) {
      throw new Error(`${adapter.displayName} (${built.command}) was not found on PATH.`);
    }
    const runnerPath = this.opts.holder?.isAvailable() ? this.opts.holder.getRunnerEnv().path : null;
    const env = buildChildEnv({
      cwd,
      overrides: { ...(runnerPath ? { PATH: runnerPath } : {}), ...built.env },
    });

    switch (adapter.structuredKind) {
      case 'agy-cli':
        return probeAgyModels(executable, cwd, env, this.opts.holder);
      case 'pi-rpc':
        return probePiModels(executable, cwd, env, this.opts.holder);
      case 'codex-app-server': {
        const { useHeld } = this.resolveEngineHolderMode('codex');
        const server =
          (this.codexServerHeld?.isLive ? this.codexServerHeld : null) ??
          (this.codexServerDirect?.isLive ? this.codexServerDirect : null) ??
          this.getOrCreateCodexServer(executable, env, useHeld ? 'held' : 'direct');
        const res = await server.sendRequest<{ data?: unknown[] }>('model/list', {});
        return normalizeCodexModels(res.data);
      }
      case 'opencode-server': {
        const server = this.getOrCreateOpencodeServer(executable, env);
        // `requestModelCatalog` (not a raw `request('/api/model', ...)`)
        // because a freshly-spawned server's very first answer races its own
        // provider-catalog warm-up and comes back empty — see that method's
        // doc comment. Without the retry it does, a "Refresh" click against
        // a shared server nobody has used yet always won this race and
        // silently cached an empty catalog as `last_refresh_ok: true`.
        const data = await server.requestModelCatalog(cwd);
        return normalizeOpencodeModels(data);
      }
      default:
        return probeClaudeModels(executable, cwd, env, this.opts.holder);
    }
  }
}

function safeParseArgs(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : [];
  } catch {
    return [];
  }
}

function safeParseJsonObject(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function safeParseStringArray(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function safeParseControlRequests(json: string | null | undefined): PersistedControlRequest[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const out: PersistedControlRequest[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { requestId?: unknown }).requestId === 'string' &&
        typeof (item as { seq?: unknown }).seq === 'number' &&
        typeof (item as { line?: unknown }).line === 'string'
      ) {
        out.push({
          requestId: (item as { requestId: string }).requestId,
          seq: (item as { seq: number }).seq,
          line: (item as { line: string }).line,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function safeParseOpencodeServerState(
  json: string | null | undefined,
): { baseUrl: string; apiVersion: 'v1' | 'v2'; password: string | null } | null {
  const obj = safeParseJsonObject(json);
  if (!obj || typeof obj.baseUrl !== 'string' || !obj.baseUrl.startsWith('http://')) return null;
  const apiVersion = obj.apiVersion === 'v2' ? 'v2' : 'v1';
  const password = typeof obj.password === 'string' ? obj.password : null;
  return { baseUrl: obj.baseUrl, apiVersion, password };
}

function safeParseCodexServerState(json: string | null | undefined): CodexHeldServerState | null {
  const obj = safeParseJsonObject(json);
  if (!obj) return null;
  return {
    codexHome: typeof obj.codexHome === 'string' ? obj.codexHome : null,
    nextRequestId: typeof obj.nextRequestId === 'number' ? obj.nextRequestId : 1,
    outboundInFlight: Array.isArray(obj.outboundInFlight)
      ? obj.outboundInFlight.filter(
          (x): x is CodexHeldServerState['outboundInFlight'][number] =>
            Boolean(x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' && typeof (x as { method?: unknown }).method === 'string'),
        )
      : [],
    pendingServerRequests: Array.isArray(obj.pendingServerRequests)
      ? obj.pendingServerRequests.filter(
          (x): x is CodexHeldServerState['pendingServerRequests'][number] =>
            Boolean(
              x &&
                typeof x === 'object' &&
                typeof (x as { id?: unknown }).id === 'number' &&
                typeof (x as { threadId?: unknown }).threadId === 'string' &&
                typeof (x as { method?: unknown }).method === 'string',
            ),
        )
      : [],
  };
}

function safeParsePermissionRequests(json: string | null | undefined): PermissionRequestEvent[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PermissionRequestEvent =>
        Boolean(
          item &&
            typeof item === 'object' &&
            (item as { kind?: unknown }).kind === 'permission_request' &&
            typeof (item as { id?: unknown }).id === 'string',
        ),
    );
  } catch {
    return [];
  }
}

function safeParsePiHeldState(json: string | null | undefined): PiHeldState | null {
  const obj = safeParseJsonObject(json);
  if (!obj) return null;
  return {
    nextRequestId: typeof obj.nextRequestId === 'number' ? obj.nextRequestId : 1,
    messageSeq: typeof obj.messageSeq === 'number' ? obj.messageSeq : 0,
    currentModel: typeof obj.currentModel === 'string' ? obj.currentModel : null,
    currentThinkingLevel: typeof obj.currentThinkingLevel === 'string' ? obj.currentThinkingLevel : null,
    outboundInFlight: Array.isArray(obj.outboundInFlight)
      ? obj.outboundInFlight.filter(
          (x): x is PiHeldState['outboundInFlight'][number] =>
            Boolean(x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' && typeof (x as { method?: unknown }).method === 'string'),
        )
      : [],
  };
}

function safeParseAgyHeldState(json: string | null | undefined): AgyHeldState | null {
  const obj = safeParseJsonObject(json);
  if (!obj) return null;
  const agentSessionId = typeof obj.agentSessionId === 'string' ? obj.agentSessionId : null;
  if (!agentSessionId) return null;
  const reactivePhase =
    obj.reactivePhase === 'awaiting_background' ||
    obj.reactivePhase === 'awaiting_llm' ||
    obj.reactivePhase === 'running_tool' ||
    obj.reactivePhase === 'settling'
      ? obj.reactivePhase
      : 'idle';
  return {
    agentSessionId,
    nextRpcId: typeof obj.nextRpcId === 'number' ? obj.nextRpcId : 1,
    messageSeq: typeof obj.messageSeq === 'number' ? obj.messageSeq : 0,
    thoughtSeq: typeof obj.thoughtSeq === 'number' ? obj.thoughtSeq : 0,
    childSpawnedAt: typeof obj.childSpawnedAt === 'number' ? obj.childSpawnedAt : Date.now(),
    availableModels: Array.isArray(obj.availableModels)
      ? (obj.availableModels as AgyHeldState['availableModels'])
      : [],
    currentModel: typeof obj.currentModel === 'string' ? obj.currentModel : null,
    desiredModel: typeof obj.desiredModel === 'string' ? obj.desiredModel : null,
    availableModes: Array.isArray(obj.availableModes)
      ? (obj.availableModes as AgyHeldState['availableModes'])
      : [],
    currentMode: typeof obj.currentMode === 'string' ? obj.currentMode : null,
    desiredMode: typeof obj.desiredMode === 'string' ? obj.desiredMode : null,
    bypassedBySettings: obj.bypassedBySettings === true,
    everBypassedBySettings: obj.everBypassedBySettings === true,
    everAutoApprovedByMode: obj.everAutoApprovedByMode === true,
    supportsSystemPromptAppend: obj.supportsSystemPromptAppend === true,
    appliedSystemPromptAppend:
      typeof obj.appliedSystemPromptAppend === 'string' ? obj.appliedSystemPromptAppend : null,
    inFlightToolCalls: Array.isArray(obj.inFlightToolCalls)
      ? obj.inFlightToolCalls.filter(
          (x): x is AgyHeldState['inFlightToolCalls'][number] =>
            Boolean(x && typeof x === 'object' && typeof (x as { callId?: unknown }).callId === 'string'),
        )
      : [],
    reactivePhase,
    pendingTurnComplete:
      obj.pendingTurnComplete && typeof obj.pendingTurnComplete === 'object'
        ? (obj.pendingTurnComplete as AgyHeldState['pendingTurnComplete'])
        : null,
    outboundInFlight: Array.isArray(obj.outboundInFlight)
      ? obj.outboundInFlight.filter(
          (x): x is AgyHeldState['outboundInFlight'][number] =>
            Boolean(
              x &&
                typeof x === 'object' &&
                typeof (x as { id?: unknown }).id === 'number' &&
                typeof (x as { method?: unknown }).method === 'string',
            ),
        )
      : [],
  };
}

function safeParseAgyControlItems(json: string | null | undefined): AgyPersistedControlItem[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const out: AgyPersistedControlItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (
        rec.kind === 'permission' &&
        (typeof rec.rpcId === 'string' || typeof rec.rpcId === 'number')
      ) {
        out.push({
          kind: 'permission',
          rpcId: rec.rpcId,
          params: rec.params,
          seq: typeof rec.seq === 'number' ? rec.seq : 0,
        });
      } else if (
        rec.kind === 'question' &&
        typeof rec.toolCallId === 'string' &&
        rec.input &&
        typeof rec.input === 'object'
      ) {
        out.push({
          kind: 'question',
          toolCallId: rec.toolCallId,
          input: rec.input as Record<string, unknown>,
          heldQuestionTurnComplete:
            rec.heldQuestionTurnComplete && typeof rec.heldQuestionTurnComplete === 'object'
              ? (rec.heldQuestionTurnComplete as AgentEvent)
              : null,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

const VALID_HOLDER_DIRECT_REASONS = new Set<string>([
  'terminal_transport',
  'holder_not_configured',
  'holder_unreachable',
  'holder_incompatible',
  'setting_disabled',
  'engine_unsupported',
  'reattach_failed',
]);

function parseHolderDirectReason(raw: string | null | undefined): SessionHolderDirectReason | null {
  if (!raw || !VALID_HOLDER_DIRECT_REASONS.has(raw)) return null;
  return raw as SessionHolderDirectReason;
}

function extractSessionNameFromArgs(args: string[]): string | null {
  const tIdx = args.indexOf('-t');
  if (tIdx !== -1) {
    const target = args[tIdx + 1];
    if (typeof target === 'string') {
      return target.startsWith('=') ? target.slice(1) : target;
    }
  }
  return null;
}

function extractSessionNameFromArgsJson(argsJson: string): string | null {
  return extractSessionNameFromArgs(safeParseArgs(argsJson));
}

const STOCK_CLAUDE_MODEL_RE = /^(?:default|opus|sonnet|haiku|claude-[a-z0-9._-]+)(?:\[1m\])?$/i;

function parseCachedCatalog(modelsJson: string | null | undefined): ModelInfo[] {
  if (!modelsJson) return [];
  try {
    const parsed: unknown = JSON.parse(modelsJson);
    return Array.isArray(parsed) ? (parsed as ModelInfo[]) : [];
  } catch {
    return [];
  }
}

function isModelCompatibleWithAdapter(
  model: string,
  adapter: Pick<AgentAdapter, 'id' | 'staticModels'>,
  cachedCatalog: readonly ModelInfo[],
): boolean {
  if (adapter.staticModels && adapter.staticModels.length > 0) {
    return adapter.staticModels.some((m) => m.value === model || m.resolvedModel === model);
  }
  if (cachedCatalog.length > 0) {
    return cachedCatalog.some((m) => m.value === model || m.resolvedModel === model);
  }
  if (adapter.id === 'claude') {
    return STOCK_CLAUDE_MODEL_RE.test(model);
  }
  return true;
}

export function resolveStructuredStartModelAndEffort(opts: {
  adapter: Pick<AgentAdapter, 'id' | 'staticModels' | 'defaultModel'>;
  inputModel?: string;
  inputEffort?: EffortLevel | null;
  isResume: boolean;
  switchingProviderOnResume: boolean;
  targetDefaults: AgentDefaultsRow | null;
}): { model: string | undefined; effort: EffortLevel | null | undefined } {
  const { adapter, inputModel, inputEffort, isResume, switchingProviderOnResume, targetDefaults } = opts;

  if (isResume && !switchingProviderOnResume) {
    return { model: inputModel, effort: inputEffort };
  }

  const cachedCatalog = parseCachedCatalog(targetDefaults?.models_json);
  const validCachedModel =
    targetDefaults?.model && isModelCompatibleWithAdapter(targetDefaults.model, adapter, cachedCatalog)
      ? targetDefaults.model
      : null;

  if (!isResume) {
    return {
      model: inputModel ?? validCachedModel ?? undefined,
      effort: inputEffort !== undefined ? inputEffort : (targetDefaults?.effort ?? undefined),
    };
  }

  // Cross-provider resume: keep an explicit `inputModel` only when it belongs
  // to the target adapter; otherwise fall back to the target adapter's own
  // cached/configured default so the first turn never asks Anthropic for a
  // custom-provider model id (or vice versa).
  const validInputModel =
    inputModel && isModelCompatibleWithAdapter(inputModel, adapter, cachedCatalog)
      ? inputModel
      : undefined;
  const model = validInputModel ?? validCachedModel ?? adapter.defaultModel ?? undefined;

  let effort: EffortLevel | null | undefined =
    inputEffort !== undefined ? inputEffort : (targetDefaults?.effort ?? undefined);
  if (effort !== undefined && adapter.staticModels && adapter.staticModels.length > 0) {
    const matched = model
      ? adapter.staticModels.find((m) => m.value === model || m.resolvedModel === model)
      : adapter.staticModels[0];
    if (matched && !matched.supportsEffort) {
      effort = undefined;
    }
  }
  return { model, effort };
}

/**
 * Only non-shell coding sessions with an agent conversation id have an on-disk
 * transcript that can be viewed or resumed after removal. Shell panes and bare
 * terminal sessions hold their scrollback strictly in memory and are excluded
 * from the recycle bin.
 */
function isTrashableSessionRow(row: SessionRow): boolean {
  if (row.agent === 'shell' || row.adopt_target_id !== null) return false;
  return Boolean(row.agent_session_id && row.agent_session_id.length > 0);
}


