import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import {
  query,
  type AccountInfo as SdkAccountInfo,
  type AgentInfo as SdkAgentInfo,
  type EffortLevel as SdkEffortLevel,
  type McpServerStatus as SdkMcpServerStatus,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKControlGetContextUsageResponse,
  type SDKControlReloadPluginsResponse,
  type SDKControlReloadSkillsResponse,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  AskUserQuestionItem,
  type AgentEvent,
  type AgentModeInfo,
  type AskUserQuestionAnswer,
  type EffortLevel,
  type ModelInfo,
  type PermissionDecision,
  type PermissionRequestEvent,
  type PromptImage,
  type SessionStatus,
  FLEET_MCP_SERVER_NAME,
  NOTES_MCP_SERVER_NAME,
  BROWSER_MCP_SERVER_NAME,
  DESKTOP_MCP_SERVER_NAME,
  isAutoApprovingAgentMode,
} from '@pocketagent/protocol';
import { EventBuffer } from '../terminal/event-buffer.js';
import { resolveExecutable } from '../agents/registry.js';
import {
  ClaudeHolderProcess,
  type ClaudeHolderProcessCallbacks,
} from '../holder/index.js';
import {
  createBackgroundTaskState,
  normalizeModels,
  normalizeSdkMessage,
  normalizeSlashCommands,
  reconcileBackgroundTasks,
  summarizeToolUse,
  type BackgroundTaskState,
} from './normalize.js';

export type StructuredSessionHolderConfig =
  | {
      readonly mode: 'spawn';
      readonly socketPath: string;
      readonly label: string;
      readonly callbacks?: ClaudeHolderProcessCallbacks;
      readonly onSeenUuidsChanged?: (uuids: string[]) => void;
    }
  | {
      readonly mode: 'reattach';
      readonly process: ClaudeHolderProcess;
      readonly initialStartedAt?: number | null;
      readonly initialBusySince?: number | null;
      readonly initialTurnActive?: boolean;
      readonly initialBackgroundCommands?: string[];
      readonly initialSeenUuids?: string[];
      readonly fleetMcpAttached?: boolean;
      readonly notesMcpAttached?: boolean;
      readonly browserMcpAttached?: boolean;
      readonly desktopMcpAttached?: boolean;
      readonly onSeenUuidsChanged?: (uuids: string[]) => void;
    };

/**
 * PA-233: Operating permission modes exposed to the PocketAgent mode picker
 * (same `modes_available` / `mode_changed` / `SetModeMessage` control as
 * `AgySession`) and backed by the Claude Agent SDK's `setPermissionMode`.
 *
 * `bypassPermissions` is appended only when `spec.skipPermissions` or the
 * operator's global skip-permissions switch is active, because the SDK refuses
 * `bypassPermissions` unless `allowDangerouslySkipPermissions: true` was set
 * at spawn time.
 */
const CLAUDE_BASE_PERMISSION_MODES: readonly AgentModeInfo[] = [
  {
    id: 'default',
    name: 'Default',
    description: 'Ask before running tools or editing files',
  },
  {
    id: 'plan',
    name: 'Plan',
    description: 'Read-only planning without modifying files',
  },
  {
    id: 'acceptEdits',
    name: 'Accept edits',
    description: 'Auto-approve file edits in the workspace',
  },
  {
    id: 'auto',
    name: 'Auto',
    description: 'Use classifier to auto-approve safe actions',
  },
  {
    id: 'dontAsk',
    name: "Don't ask",
    description: 'Deny actions not pre-approved without prompting',
  },
];

const CLAUDE_BYPASS_PERMISSION_MODE: AgentModeInfo = {
  id: 'bypassPermissions',
  name: 'Bypass permissions',
  description: 'Bypass all tool approval checks',
};

const CLAUDE_PERMISSION_MODE_ALIASES: Readonly<Record<string, PermissionMode>> = {
  default: 'default',
  ask: 'default',
  plan: 'plan',
  acceptedits: 'acceptEdits',
  'accept-edits': 'acceptEdits',
  accept_edits: 'acceptEdits',
  auto: 'auto',
  dontask: 'dontAsk',
  'dont-ask': 'dontAsk',
  dont_ask: 'dontAsk',
  bypasspermissions: 'bypassPermissions',
  'bypass-permissions': 'bypassPermissions',
  bypass_permissions: 'bypassPermissions',
  bypass: 'bypassPermissions',
};

/** Normalize user-supplied or wire Claude permission mode names (case- and kebab-insensitive). */
export function normalizeClaudePermissionMode(raw: string | null | undefined): PermissionMode | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return CLAUDE_PERMISSION_MODE_ALIASES[key] ?? null;
}

export interface TrackedBackgroundTask {
  readonly id: string;
  readonly type: string;
  readonly description: string;
}

export interface SessionUsageTotals {
  readonly turns: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
}

/** The exact tool name the SDK's built-in interactive question uses. */
const ASK_USER_QUESTION_TOOL = 'AskUserQuestion';

/** The exact tool name the SDK calls when the agent wants to leave plan mode. */
const EXIT_PLAN_MODE_TOOL = 'ExitPlanMode';

/**
 * Parse `AskUserQuestion`'s own input into typed questions, defensively.
 *
 * The SDK hands this tool call through the same generic `canUseTool` channel
 * as every other one, with no separate message type or schema guarantee at
 * that layer — so this only trusts the shape once it has actually checked it,
 * and returns null (never throws) if a future SDK version changes it. A null
 * here just means the UI falls back to a generic approval instead of a real
 * question form; it must never crash the session.
 */
function parseAskUserQuestion(input: Record<string, unknown>): AskUserQuestionItem[] | null {
  const parsed = z.array(AskUserQuestionItem).safeParse(input.questions);
  return parsed.success ? parsed.data : null;
}

export interface StructuredSessionSpec {
  id: string;
  title: string;
  agent: string;
  agentDisplayName: string;
  cwd: string;
  env: Record<string, string>;
  workspaceLabel: string;
  eventBufferBytes: number;
  createdAt: number;
  /** Resume a prior agent conversation instead of starting fresh. */
  resumeAgentSessionId?: string;
  /**
   * Branch onto a new conversation id when resuming.
   *
   * Without this, two processes resuming the same id append to one transcript
   * and neither sees the other's turns. Forking keeps the original intact.
   */
  forkSession?: boolean;
  /** Hard ceiling on spend for one session. Undefined means no limit. */
  maxBudgetUsd?: number;
  /** Absolute path to the agent executable, when not on PATH. */
  executablePath?: string;
  /**
   * A model catalog supplied by the adapter, used instead of asking the SDK.
   * See `AgentAdapter.staticModels`: the CLI reports Anthropic's catalog even
   * when `ANTHROPIC_BASE_URL` points somewhere else, so for a third-party
   * variant its answer is actively wrong rather than merely incomplete.
   */
  staticModels?: ModelInfo[];
  /**
   * Explicit, off-by-default opt-in to the SDK's `bypassPermissions` mode.
   * Undefined/false preserves the invariant below: every tool call is routed
   * to the browser and nothing is auto-approved server-side.
   */
  skipPermissions?: boolean;
  /**
   * Model to start this session with — either an explicit per-session choice
   * or the per-agent cached default (see `AgentInfo.defaultModel`,
   * `db/index.ts`'s `agent_defaults` table). Undefined means "the agent's own
   * default". Passed via `Options.model` (`--model`) at spawn rather than a
   * post-spawn `queryHandle.setModel()` call: `setModel()` triggers Claude
   * Code CLI's live 1-token validation probe with a hardcoded 15s timeout,
   * which fails on slow/cold-loading local models behind third-party gateways.
   */
  model?: string;
  /**
   * Same idea as `model`, for effort. `null` explicitly resets to the model's
   * own default; `undefined` leaves whatever the SDK would otherwise start
   * with untouched.
   */
  effort?: EffortLevel | null;
  /**
   * PA-233: initial Claude SDK `PermissionMode` (`default`, `plan`,
   * `acceptEdits`, `auto`, `dontAsk`). `skipPermissions` takes precedence and
   * starts in `bypassPermissions`.
   */
  mode?: string;
  /**
   * PA-233: additional working directories passed to the Claude Agent SDK at
   * spawn time (`Options.additionalDirectories`). Every entry must already be
   * canonicalized and validated against workspace roots by the caller.
   */
  additionalDirectories?: string[];
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null for human/trigger sessions.
   */
  plannerChatId?: string | null;
  /**
   * PA-169: the Hub's `/mcp` and this host's token for it, handed to the SDK
   * as an `mcpServers` entry. In memory only — never persisted, never in the
   * child's environment, never written into the repository.
   */
  fleetMcp?: { url: string; token: string };
  /**
   * PA-192 (Notes 5): this backend's `/mcp` and an ephemeral read-only Notes
   * search token (`pan_…`) auto-attached when a structured Claude-family
   * session starts inside a Notes vault. In memory only — never persisted,
   * never in the child's environment, never written into the repository,
   * revoked on session exit.
   */
  notesMcp?: { url: string; token: string };
  /**
   * PA-277: this backend's loopback `/mcp/browser` and an ephemeral `pab_…`
   * token attached when a human opted in (`attachBrowserMcp: true`). In memory
   * only — never persisted, never in child `env`, never written into the repo,
   * revoked on session exit.
   */
  browserMcp?: { url: string; token: string };
  /**
   * PA-278: this backend's loopback `/mcp/desktop` and an ephemeral `pad_…`
   * token attached when a human opted in (`attachDesktopMcp: true`). In memory
   * only — never persisted, never in child `env`, never written into the repo,
   * revoked on session exit.
   */
  desktopMcp?: { url: string; token: string };
  /**
   * PA-290: optional `pa-holder` configuration for held structured Claude
   * sessions (fresh spawn through `pa-holder` or boot reattach to a live
   * process). Undefined means direct spawn, identical to pre-PA-290 behavior.
   */
  holder?: StructuredSessionHolderConfig;
}

export interface StructuredSessionEvents {
  event: [seq: number, event: AgentEvent];
  status: [status: SessionStatus];
  exit: [exitCode: number | null, exitSignal: number | null];
  /** Raised when an approval starts or stops waiting, for push notifications. */
  permission: [pending: PermissionRequestEvent[]];
  /** Raised when the backend pushes a live session title (e.g. ACP `session_info_update`). */
  title: [title: string];
  /** Raised when `busy` transitions true -> false, so RunQueue wakes immediately after background work. */
  idle: [];
  /** PA-199: raised on every `busy` transition (false -> true or true -> false) for durable active-turn tracking. */
  busy: [busy: boolean];
  /** PA-199 (Round 8 R8-N2): raised when `prompt()` starts a new SDK turn while the session was already kept busy only by background work or wake-grace (`busy === true && !turnActive`). */
  turn_started: [];
}

interface PendingPermission {
  event: PermissionRequestEvent;
  suggestions: unknown[];
  resolve: (result: PermissionResult) => void;
}

/**
 * An agent driven through the Claude Agent SDK rather than a pseudo-terminal.
 *
 * The trade against PtySession is deliberate: this gives up universality (only
 * agents with a structured mode work) and exact fidelity (we render the UI, so
 * new agent-side affordances need UI work here) in exchange for a native
 * interface — real markdown, foldable reasoning, tool cards, and approvals as
 * buttons instead of keystrokes.
 */
export class StructuredSession extends EventEmitter<StructuredSessionEvents> {
  readonly transport = 'structured' as const;
  readonly id: string;
  readonly spec: StructuredSessionSpec;
  readonly plannerChatId: string | null;
  readonly buffer: EventBuffer;
  readonly epoch: string;

  private queryHandle: Query | null = null;
  private holderProcess: ClaudeHolderProcess | null = null;
  private _detaching = false;
  private readonly seenMessageUuids = new Set<string>();
  private readonly seenDurableUuids: string[] = [];
  private abort = new AbortController();
  private inbox: SDKUserMessage[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  private readonly pending = new Map<string, PendingPermission>();
  /** See `reconcileBackgroundTasks`'s doc comment in `normalize.ts`. */
  private readonly backgroundTasks: BackgroundTaskState = createBackgroundTaskState();

  private _status: SessionStatus = 'starting';
  private _agentSessionId: string | null = null;
  private _startedAt: number | null = null;
  private _endedAt: number | null = null;
  private _lastActivityAt: number | null = null;
  private _exitCode: number | null = null;
  private _startError: string | null = null;
  /** Set when `pump()`'s `for await` loop itself threw, as opposed to a clean
      end of stream — see `finish()`'s status choice below. */
  private _pumpErrored = false;
  /**
   * True while the session holds its working tree: a turn is running, or
   * background work is still live (see `updateBusy`). This is what `busy`,
   * `busySince`, the run queue and the drain read.
   */
  private _busy = false;
  /**
   * True while a turn is running: from `prompt()`, or from a turn Claude
   * starts on its own (a background task's `<task-notification>` wakes it with
   * no prompt from us), until its `result`.
   */
  private turnActive = false;
  /**
   * The CLI's live background tasks (`background_tasks_changed`, a level
   * signal with replace semantics — the SDK's own advice for "is background
   * work running"). Per process: empty until the first change.
   */
  private liveBackgroundTasks = new Map<string, { type: string; description: string }>();
  /**
   * Armed when background work ran out with no turn active: the CLI is about
   * to wake to deliver the tasks' notifications (measured: `running` ~80 ms
   * after `background_tasks_changed []`), so settling here is the gap prod
   * session oow6hmdO4i2_ fell into. Bounded, so a wake that never comes
   * cannot hold the tree.
   */
  private wakeGraceTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * A `turn_complete` held back while background work is live, so
   * `RunExecutor` (which settles a run on the first one) and the UI do not
   * report the session done while it is not. Replaced by each later result;
   * emitted when the session really goes idle.
   */
  private heldTurnComplete: AgentEvent | null = null;
  private lastNotifiedBackgroundCommands = '';
  /**
   * How long to wait for that wake. Measured: `session_state_changed running`
   * ~80 ms after the last task ends; on a CLI without state events, the first
   * assistant output ~1 s later. Generous on purpose — overstaying only delays
   * the queue, settling early hands the tree to a second agent.
   */
  static WAKE_GRACE_MS = 10_000;
  /** See `busySince` getter. */
  private _busySince: number | null = null;
  /** True while the operator's global skip-permissions switch is applied here. */
  private _globalBypass = false;
  /** PA-233: active SDK permission mode, mirrored to `mode_changed` and `SessionInfo.agentMode`. */
  private _currentMode: PermissionMode | null = null;
  /** PA-233: sticky record matching `AgySession.everAutoApprovedByMode` for SQLite disclosure. */
  private _everAutoApprovedByMode = false;
  /** PA-233: latest observed/requested model & effort for `/status` introspection. */
  private _currentModel: string | null = null;
  private _currentEffort: EffortLevel | null = null;
  /** PA-233: cumulative turn totals observed on this live session for `/cost`. */
  private _usageTotals = {
    turns: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
  };
  /**
   * Claude Code's own generated title for this conversation, once looked up.
   * Null until `SessionManager` finds one — `spec.title` stays the honest,
   * fixed creation-time name (`Claude Code · <folder>` for a fresh chat, or
   * whatever a resume was given) and is never mutated, same reasoning as
   * `_globalBypass` above.
   */
  private _derivedTitle: string | null = null;

  constructor(spec: StructuredSessionSpec, epoch?: string) {
    super();
    this.id = spec.id;
    this.spec = spec;
    this.plannerChatId = spec.plannerChatId ?? null;
    this.buffer = new EventBuffer(spec.eventBufferBytes);
    this.epoch = epoch ?? crypto.randomBytes(8).toString('base64url');
    this._agentSessionId = spec.resumeAgentSessionId ?? null;
  }

  // ---- Shared session surface ---------------------------------------------

  get status(): SessionStatus {
    return this._status;
  }
  get pid(): number | null {
    return this.holderProcess?.pid ?? null;
  }
  /** PA-290: underlying `pa-holder` process id when held, or null when direct. */
  get holderProcessId(): string | null {
    return this.holderProcess?.holderProcessId ?? null;
  }
  /** PA-290: true when this instance was created by reattaching to an existing held process. */
  get isReattached(): boolean {
    return this.spec.holder?.mode === 'reattach';
  }
  get cols(): number {
    return 0;
  }
  get rows(): number {
    return 0;
  }
  get exitCode(): number | null {
    return this._exitCode;
  }
  get exitSignal(): number | null {
    return null;
  }
  get startedAt(): number | null {
    return this._startedAt;
  }
  get endedAt(): number | null {
    return this._endedAt;
  }
  get lastActivityAt(): number | null {
    return this._lastActivityAt;
  }
  get startError(): string | null {
    return this._startError;
  }
  get externalId(): string | null {
    return this.holderProcess?.holderProcessId ?? null;
  }
  get backendId(): string {
    return this.spec.holder ? 'pa-holder' : 'agent-sdk';
  }
  get survivesServerRestart(): boolean {
    // Held sessions survive PocketAgent restarts in `pa-holder`; direct
    // sessions die with PA and fall back to PA-199 transcript resume.
    return this.spec.holder !== undefined;
  }
  get agentSessionId(): string | null {
    return this._agentSessionId;
  }
  get busy(): boolean {
    return this._busy;
  }
  /**
   * Background tasks holding this session after its turn ended (a dev server,
   * a long build, a background sub-agent). Empty while a turn is running —
   * the same contract as `AgySession.backgroundCommands`, which the session
   * page and the drain blockers already render.
   */
  get backgroundCommands(): string[] {
    if (!this.isAlive() || this.turnActive) return [];
    return [...this.liveBackgroundTasks.values()].map(
      (t) => t.description || t.type || 'background task',
    );
  }
  /**
   * Epoch ms when `busy` last flipped false -> true; null while idle. Stable
   * for the whole turn, unlike `lastActivityAt` — see the protocol doc comment
   * for why the project list sorts on this instead.
   */
  get busySince(): number | null {
    return this._busySince;
  }
  /** True while the operator's global skip-permissions switch is applied here. */
  get globalBypassActive(): boolean {
    return this._globalBypass;
  }
  /** PA-233: active Claude SDK permission mode (`default`, `plan`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`). */
  get currentMode(): PermissionMode | null {
    return this._currentMode;
  }
  /** PA-233: true while the active permission mode auto-approves beyond `default`/`plan`/`dontAsk`. */
  get autoApprovedByMode(): boolean {
    return isAutoApprovingAgentMode(this._currentMode);
  }
  /** PA-233: sticky record — true once this session has ever entered an auto-approving permission mode. */
  get everAutoApprovedByMode(): boolean {
    return this._everAutoApprovedByMode;
  }
  /** PA-233: latest observed or explicitly set model id/alias for `/status`. */
  get currentModel(): string | null {
    return this._currentModel;
  }
  /** PA-233: latest explicitly set effort level (or null for default) for `/status`. */
  get currentEffort(): EffortLevel | null {
    return this._currentEffort;
  }
  /** PA-233: spawn-time `additionalDirectories` attached to this session. */
  get additionalDirectories(): readonly string[] {
    return this.spec.additionalDirectories ?? [];
  }
  /** PA-233: cumulative turn cost/token totals recorded on this live session for `/cost`. */
  get usageTotals(): SessionUsageTotals {
    return { ...this._usageTotals };
  }
  /** PA-233: modes advertised to the browser's mode picker (`modes_available`). */
  availableModes(): AgentModeInfo[] {
    if (this.spec.skipPermissions || this._globalBypass) {
      return [...CLAUDE_BASE_PERMISSION_MODES, CLAUDE_BYPASS_PERMISSION_MODE];
    }
    return [...CLAUDE_BASE_PERMISSION_MODES];
  }
  /** PA-233: tracked live background tasks (even while a turn is active), for `/tasks` and `/bashes`. */
  listBackgroundTasks(): TrackedBackgroundTask[] {
    if (!this.isAlive()) return [];
    return [...this.liveBackgroundTasks.entries()].map(([id, info]) => ({
      id,
      type: info.type,
      description: info.description,
    }));
  }
  /** PA-169: whether the Hub's `/mcp` was attached at spawn. */
  get fleetMcpAttached(): boolean {
    return (
      this.spec.fleetMcp !== undefined ||
      (this.spec.holder?.mode === 'reattach' && this.spec.holder.fleetMcpAttached === true)
    );
  }
  /** PA-192 (Notes 5): whether read-only Notes search `/mcp` was auto-attached at spawn. */
  get notesMcpAttached(): boolean {
    return (
      this.spec.notesMcp !== undefined ||
      (this.spec.holder?.mode === 'reattach' && this.spec.holder.notesMcpAttached === true)
    );
  }
  /** PA-277: whether the loopback Browser MCP server was attached at spawn. */
  get browserMcpAttached(): boolean {
    return (
      this.spec.browserMcp !== undefined ||
      (this.spec.holder?.mode === 'reattach' && this.spec.holder.browserMcpAttached === true)
    );
  }
  /** PA-278: whether the loopback Desktop MCP server was attached at spawn. */
  get desktopMcpAttached(): boolean {
    return (
      this.spec.desktopMcp !== undefined ||
      (this.spec.holder?.mode === 'reattach' && this.spec.holder.desktopMcpAttached === true)
    );
  }
  /** Claude Code's own generated title for this conversation, if found yet. */
  get derivedTitle(): string | null {
    return this._derivedTitle;
  }
  /** Called by `SessionManager` once it has looked one up. See `_derivedTitle`. */
  setDerivedTitle(title: string): void {
    this._derivedTitle = title;
  }

  isAlive(): boolean {
    return this._status === 'starting' || this._status === 'running';
  }

  // ---- Lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.queryHandle) throw new Error('session already started');

    // By default every tool call comes back to us; nothing is auto-approved
    // server-side. `skipPermissions` is the one explicit, per-session escape
    // hatch: the user opted in at creation time, so we hand the SDK its own
    // bypass mode instead of faking approval through `canUseTool`. Both
    // fields are required together — `bypassPermissions` alone is refused by
    // the SDK. `canUseTool` stays wired either way: the SDK simply never
    // calls it once permissions are bypassed.
    const mcpServers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> = {};
    if (this.spec.fleetMcp) {
      mcpServers[FLEET_MCP_SERVER_NAME] = {
        type: 'http',
        url: this.spec.fleetMcp.url,
        headers: { Authorization: `Bearer ${this.spec.fleetMcp.token}` },
      };
    }
    if (this.spec.notesMcp) {
      mcpServers[NOTES_MCP_SERVER_NAME] = {
        type: 'http',
        url: this.spec.notesMcp.url,
        headers: { Authorization: `Bearer ${this.spec.notesMcp.token}` },
      };
    }
    if (this.spec.browserMcp) {
      mcpServers[BROWSER_MCP_SERVER_NAME] = {
        type: 'http',
        url: this.spec.browserMcp.url,
        headers: { Authorization: `Bearer ${this.spec.browserMcp.token}` },
      };
    }
    if (this.spec.desktopMcp) {
      mcpServers[DESKTOP_MCP_SERVER_NAME] = {
        type: 'http',
        url: this.spec.desktopMcp.url,
        headers: { Authorization: `Bearer ${this.spec.desktopMcp.token}` },
      };
    }

    const requestedInitialMode = normalizeClaudePermissionMode(this.spec.mode);
    const initialPermissionMode: PermissionMode = this.spec.skipPermissions
      ? 'bypassPermissions'
      : requestedInitialMode && requestedInitialMode !== 'bypassPermissions'
        ? requestedInitialMode
        : 'default';

    // PA-290 / PA-104: always resolve `executablePath` to the official install
    // (never let the SDK default to its version-dependent binary inside
    // `node_modules`, which breaks across upgrades and Docker two-container split).
    const resolvedExecutable =
      (this.spec.executablePath
        ? resolveExecutable(this.spec.executablePath) ?? this.spec.executablePath
        : resolveExecutable('claude')) ?? undefined;

    const holderCfg = this.spec.holder;
    if (holderCfg?.mode === 'reattach') {
      for (const uuid of holderCfg.initialSeenUuids ?? []) {
        this.seenMessageUuids.add(uuid);
        this.seenDurableUuids.push(uuid);
      }
      if (this.seenDurableUuids.length > 64) {
        this.seenDurableUuids.splice(0, this.seenDurableUuids.length - 64);
      }
    }

    const options: Options = {
      cwd: this.spec.cwd,
      // `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` makes the CLI emit
      // `session_state_changed` (off by default; verified against 2.1.328),
      // which is the only signal for a turn Claude starts by itself.
      env: { ...this.spec.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
      abortController: this.abort,
      permissionMode: initialPermissionMode,
      ...(this.spec.skipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
      canUseTool: (toolName, input, opts) => this.requestPermission(toolName, input, opts),
      includePartialMessages: true,
      // Emit a single `prompt_suggestion` message after `result`; the SDK itself
      // suppresses it on turn 1, errors, plan mode, `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`,
      // and `promptSuggestionEnabled: false` in settings.json.
      promptSuggestions: true,
      ...(this.spec.resumeAgentSessionId ? { resume: this.spec.resumeAgentSessionId } : {}),
      ...(this.spec.resumeAgentSessionId && this.spec.forkSession === true
        ? { forkSession: true }
        : {}),
      ...(this.spec.model ? { model: this.spec.model } : {}),
      ...(this.spec.maxBudgetUsd !== undefined ? { maxBudgetUsd: this.spec.maxBudgetUsd } : {}),
      ...(resolvedExecutable ? { pathToClaudeCodeExecutable: resolvedExecutable } : {}),
      ...(this.spec.additionalDirectories && this.spec.additionalDirectories.length > 0
        ? { additionalDirectories: [...this.spec.additionalDirectories] }
        : {}),
      ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
      ...(holderCfg?.mode === 'spawn'
        ? {
            spawnClaudeCodeProcess: (spawnOpts) => {
              const proc = ClaudeHolderProcess.forSpawn(holderCfg.socketPath, spawnOpts, {
                label: holderCfg.label,
                ...(holderCfg.callbacks ? { callbacks: holderCfg.callbacks } : {}),
              });
              this.holderProcess = proc;
              return proc;
            },
          }
        : holderCfg?.mode === 'reattach'
          ? {
              spawnClaudeCodeProcess: () => {
                this.holderProcess = holderCfg.process;
                return holderCfg.process;
              },
            }
          : {}),
      // Claude Code's own system prompt, plus one line about this UI. Without
      // `systemPrompt` the SDK runs its minimal "You are a Claude agent, built
      // on Anthropic's Claude Agent SDK" prompt, and every way of appending
      // (this option, or `--append-system-prompt` through `extraArgs`) also
      // switches to the full `claude_code` one — measured against CLI 2.1.328.
      // So the full prompt is a deliberate choice here: it is what a person
      // running `claude` in a terminal gets, which is what this app presents.
      systemPrompt: { type: 'preset', preset: 'claude_code', append: CLAUDE_SESSION_UI_HINT },
    };

    try {
      this.queryHandle = query({ prompt: this.inputStream(), options });
      if (this.holderProcess) {
        await this.holderProcess.ready;
        if (this.holderProcess.exitCode !== null) {
          this._exitCode = this.holderProcess.exitCode;
        }
        this.holderProcess.on('exit', (code) => {
          if (code !== null) this._exitCode = code;
        });
      }
    } catch (err) {
      this.abort.abort();
      this._startError = err instanceof Error ? err.message : String(err);
      this._endedAt = Date.now();
      this.setStatus('error');
      throw err;
    }

    this._startedAt =
      holderCfg?.mode === 'reattach' && holderCfg.initialStartedAt != null
        ? holderCfg.initialStartedAt
        : Date.now();
    this._lastActivityAt = Date.now();
    this._currentModel = this.spec.model ?? null;
    this._currentEffort = this.spec.effort ?? null;
    this._currentMode = initialPermissionMode;
    if (isAutoApprovingAgentMode(initialPermissionMode)) {
      this._everAutoApprovedByMode = true;
    }

    // PA-290: seed pre-restart busy/background state before replay runs so a
    // long-running tool call with no new output yet stays busy immediately on
    // boot; replay then updates or clears it if the turn finished while detached.
    if (holderCfg?.mode === 'reattach' && !holderCfg.process.exitedBeforeAttach) {
      if (holderCfg.initialBackgroundCommands && holderCfg.initialBackgroundCommands.length > 0) {
        holderCfg.initialBackgroundCommands.forEach((desc, idx) => {
          this.liveBackgroundTasks.set(`reattach_bg_${idx}`, {
            type: 'background',
            description: desc,
          });
        });
      }
      if (holderCfg.initialTurnActive) {
        this.turnActive = true;
      }
      if (this.turnActive || this.liveBackgroundTasks.size > 0) {
        this._busy = true;
        this._busySince = holderCfg.initialBusySince ?? Date.now();
      }
    }

    this.setStatus('running');
    this.emitEvent({ kind: 'modes_available', modes: this.availableModes() });
    this.emitEvent({ kind: 'mode_changed', mode: initialPermissionMode });
    if (this.spec.model) {
      this.emitEvent({ kind: 'model_changed', model: this.spec.model });
    }
    void this.pump();
    void this.fetchInitialCommands();
    void this.fetchInitialModels();
    // On reattach, the live CLI already has its effort configured; do not re-send.
    if (this.spec.effort !== undefined && holderCfg?.mode !== 'reattach') {
      void this.setEffort(this.spec.effort);
    }
  }

  /**
   * PA-290: wait until reattach replay has been flushed and processed through
   * `pump()` + `EventBuffer` so boot state (`busy`, `busySince`, approvals,
   * background tasks, or exit-while-detached) is settled before boot continues.
   */
  async waitForReattachDrain(timeoutMs = 1_500): Promise<void> {
    await this.holderProcess?.waitForPumpDrain(timeoutMs);
  }

  /**
   * Fetch the slash-command list once at startup, for the picker.
   *
   * `commands_changed` (handled in `pump()` via `normalizeSdkMessage`) covers
   * every *later* change; this covers the list that already exists at
   * connect time, which nothing would otherwise push. Best-effort — a session
   * that cannot report its commands still works fine without a picker, so a
   * failure here must never fail startup or surface as a user-facing error.
   */
  private async fetchInitialCommands(): Promise<void> {
    const handle = this.queryHandle;
    if (!handle) return;
    try {
      const commands = await handle.supportedCommands();
      if (!this.isAlive()) return;
      this.emitEvent({ kind: 'commands_available', commands: normalizeSlashCommands(commands, 'claude') });
    } catch (err) {
      // Older CLI builds or an already-torn-down query may not support this;
      // silently do without the picker rather than emit a notice for
      // something the user never asked for. Still logged to stderr (picked
      // up by journald under the production unit) so a *newer* CLI build
      // failing for some other reason — e.g. a cwd-specific problem — leaves
      // a trace instead of looking identical to the expected old-build case.
      console.error(`[structured-session ${this.id}] fetchInitialCommands failed:`, err);
    }
  }

  /**
   * Fetch the model list once at startup, for the picker.
   *
   * Same shape as `fetchInitialCommands` and for the same reason: best-effort,
   * since an older CLI build without `supportedModels()` should lose nothing
   * beyond the picker itself. The *current* model comes from `session_started`
   * (the SDK's own `init` message), not from here — this only supplies the
   * choices.
   */
  private async fetchInitialModels(): Promise<void> {
    // An adapter-declared catalog replaces the SDK call rather than being
    // merged with it. Merging would put Anthropic's ids back into a picker for
    // an endpoint that rejects them, which is the exact failure this exists to
    // prevent.
    const declared = this.spec.staticModels;
    if (declared && declared.length > 0) {
      this.emitEvent({ kind: 'models_available', models: declared });
      return;
    }
    const handle = this.queryHandle;
    if (!handle) return;
    try {
      const models = await handle.supportedModels();
      if (!this.isAlive()) return;
      this.emitEvent({ kind: 'models_available', models: normalizeModels(models) });
    } catch (err) {
      // Older CLI builds or an already-torn-down query may not support this;
      // the composer just has no model picker — not worth a user-facing
      // notice for a control nobody explicitly asked for. But swallowing it
      // *completely* left a real failure (a session whose cwd was a linked
      // git worktree never got a model picker, and nothing anywhere recorded
      // why — 2026-08-30) indistinguishable from the benign old-CLI case, so
      // this is logged to stderr (journald, under the production unit) for
      // exactly that situation: the picker is still silently absent, but the
      // absence is now diagnosable.
      console.error(
        `[structured-session ${this.id}] fetchInitialModels failed for cwd=${this.spec.cwd}:`,
        err,
      );
    }
  }

  /**
   * Switch the model this session uses, effective on the next prompt — the
   * SDK's `setModel` only changes what a subsequent turn requests, never one
   * already streaming.
   *
   * Mirrors `applyGlobalSkipPermissions`'s shape: call straight into the live
   * `Query` handle and turn a failure into a notice instead of a thrown error,
   * since this is a user-facing convenience, not something correctness
   * depends on. `setModel` is documented as available only in streaming input
   * mode, which every structured session already uses (see `inputStream()`).
   */
  async setModel(model: string): Promise<void> {
    if (!this.queryHandle || !this.isAlive()) return;
    try {
      await this.queryHandle.setModel(model);
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    this._currentModel = model;
    this.emitEvent({ kind: 'model_changed', model });
  }

  /**
   * Switch the effort level the current model applies, effective on the next
   * prompt — same caveat as `setModel`. `null` resets to the model's own
   * default rather than pinning a specific level.
   *
   * Routed through `applyFlagSettings` rather than a dedicated `setEffort`:
   * the SDK has no such method, and effort lives in the same flag-settings
   * layer as everything else `Options`/`--settings` would configure at
   * startup. Same failure handling as `setModel` — a notice, not a throw.
   *
   * `effort` is the protocol's own `EffortLevel` (a free-form string, since
   * other structured backends use a different vocabulary than Claude's — see
   * that type's doc comment) but the SDK's own `applyFlagSettings` only
   * accepts its five known values. The cast below hands off to `catch`
   * instead of the type checker for anything else: an unrecognized string
   * reaches the real API call and comes back as a rejected promise, exactly
   * like any other failure this method already turns into a notice.
   */
  async setEffort(effort: EffortLevel | null): Promise<void> {
    if (!this.queryHandle || !this.isAlive()) return;
    try {
      if (effort === 'off' || effort === 'none') {
        await this.queryHandle.applyFlagSettings({
          effortLevel: null,
          alwaysThinkingEnabled: false,
        });
      } else if (effort === null) {
        await this.queryHandle.applyFlagSettings({
          effortLevel: null,
          alwaysThinkingEnabled: true,
        });
      } else {
        await this.queryHandle.applyFlagSettings({
          effortLevel: effort as SdkEffortLevel,
          alwaysThinkingEnabled: true,
        });
      }
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch effort: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    this._currentEffort = effort;
    this.emitEvent({ kind: 'effort_changed', effort });
  }

  /**
   * PA-233: switch the active Claude SDK permission mode live via
   * `Query.setPermissionMode` (same `SetModeMessage` / `mode_changed` surface
   * as `AgySession.setMode`). Returns `{ ok, mode, error }` so `/permissions`
   * can render concise `command_output` while the header/composer mode picker
   * stays driven by `mode_changed` and `status`.
   */
  async setMode(mode: string): Promise<{ ok: boolean; mode?: PermissionMode; error?: string }> {
    if (!this.queryHandle || !this.isAlive()) {
      return { ok: false, error: 'Session is not running.' };
    }
    const normalized = normalizeClaudePermissionMode(mode);
    if (!normalized) {
      const msg = `Unknown permission mode: ${mode}. Valid modes: ${this.availableModes()
        .map((m) => m.id)
        .join(', ')}.`;
      this.emitEvent({ kind: 'notice', level: 'warn', text: msg });
      return { ok: false, error: msg };
    }
    if (normalized === 'bypassPermissions' && !this.spec.skipPermissions && !this._globalBypass) {
      const msg =
        'Cannot switch to bypassPermissions: this session was not started with Skip Permissions enabled (and global Skip Permissions is off).';
      this.emitEvent({ kind: 'notice', level: 'warn', text: msg });
      return { ok: false, error: msg };
    }
    try {
      await this.queryHandle.setPermissionMode(normalized);
    } catch (err) {
      const msg = `Failed to switch permission mode to ${normalized}: ${err instanceof Error ? err.message : String(err)}`;
      this.emitEvent({ kind: 'notice', level: 'warn', text: msg });
      return { ok: false, error: msg };
    }
    this.applyModeState(normalized, true);
    return { ok: true, mode: normalized };
  }

  private applyModeState(mode: PermissionMode, notifyStatus: boolean): void {
    if (isAutoApprovingAgentMode(mode)) {
      this._everAutoApprovedByMode = true;
    }
    const changed = this._currentMode !== mode;
    this._currentMode = mode;
    if (changed) {
      this.emitEvent({ kind: 'mode_changed', mode });
    }
    if (notifyStatus && this._status === 'running') {
      this.emit('status', this._status);
    }
  }

  // ---- PA-233 SDK control wrappers for Claude local slash commands ---------

  async getAccountInfo(): Promise<SdkAccountInfo | null> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive() || typeof handle.accountInfo !== 'function') return null;
    return handle.accountInfo();
  }

  async getContextUsage(): Promise<SDKControlGetContextUsageResponse | null> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive() || typeof handle.getContextUsage !== 'function') return null;
    const usage = await handle.getContextUsage();
    if (
      usage &&
      typeof usage.totalTokens === 'number' &&
      Number.isFinite(usage.totalTokens) &&
      typeof usage.maxTokens === 'number' &&
      Number.isFinite(usage.maxTokens) &&
      usage.maxTokens > 0
    ) {
      this.emitEvent({
        kind: 'context_usage',
        usedTokens: Math.max(0, Math.round(usage.totalTokens)),
        contextWindow: Math.max(1, Math.round(usage.maxTokens)),
      });
    }
    return usage;
  }

  async getSupportedAgents(): Promise<SdkAgentInfo[] | null> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive() || typeof handle.supportedAgents !== 'function') return null;
    return handle.supportedAgents();
  }

  async getMcpServerStatus(): Promise<SdkMcpServerStatus[] | null> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive() || typeof handle.mcpServerStatus !== 'function') return null;
    return handle.mcpServerStatus();
  }

  async reconnectMcpServer(serverName: string): Promise<void> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive()) throw new Error('Session is not running.');
    if (typeof handle.reconnectMcpServer !== 'function') {
      throw new Error('This Claude SDK build does not support reconnectMcpServer.');
    }
    await handle.reconnectMcpServer(serverName);
  }

  async toggleMcpServer(serverName: string, enabled: boolean): Promise<void> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive()) throw new Error('Session is not running.');
    if (typeof handle.toggleMcpServer !== 'function') {
      throw new Error('This Claude SDK build does not support toggleMcpServer.');
    }
    await handle.toggleMcpServer(serverName, enabled);
  }

  async stopBackgroundTask(taskId: string): Promise<void> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive()) throw new Error('Session is not running.');
    if (typeof handle.stopTask !== 'function') {
      throw new Error('This Claude SDK build does not support stopTask.');
    }
    await handle.stopTask(taskId);
  }

  async reloadPlugins(): Promise<SDKControlReloadPluginsResponse | null> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive() || typeof handle.reloadPlugins !== 'function') return null;
    const res = await handle.reloadPlugins();
    if (this.isAlive() && res && Array.isArray(res.commands)) {
      this.emitEvent({
        kind: 'commands_available',
        commands: normalizeSlashCommands(res.commands, 'claude'),
      });
    }
    return res;
  }

  async reloadSkills(): Promise<SDKControlReloadSkillsResponse | null> {
    const handle = this.queryHandle;
    if (!handle || !this.isAlive() || typeof handle.reloadSkills !== 'function') return null;
    const res = await handle.reloadSkills();
    if (this.isAlive() && typeof handle.supportedCommands === 'function') {
      try {
        const commands = await handle.supportedCommands();
        if (this.isAlive()) {
          this.emitEvent({
            kind: 'commands_available',
            commands: normalizeSlashCommands(commands, 'claude'),
          });
        }
      } catch {
        // Best-effort picker refresh; reloaded skill list is still returned.
      }
    }
    return res;
  }

  /**
   * The SDK consumes prompts as an async iterable. This turns it into a queue
   * we can push into whenever the user sends a turn, which is what makes the
   * session multi-turn rather than one-shot.
   */
  private async *inputStream(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      if (this.inbox.length === 0) {
        if (this.closed) return;
        await new Promise<void>((resolve) => {
          this.waiter = resolve;
        });
        continue;
      }
      const next = this.inbox.shift();
      if (next) yield next;
    }
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  private recordSeenMessageUuid(uuid: string, message: unknown): void {
    this.seenMessageUuids.add(uuid);
    if (this.seenMessageUuids.size > 4096) {
      const oldest = this.seenMessageUuids.values().next().value;
      if (oldest !== undefined) this.seenMessageUuids.delete(oldest);
    }
    const type =
      message && typeof message === 'object' ? (message as { type?: unknown }).type : undefined;
    // Keep the persisted 64-entry ring for durable messages (not ephemeral
    // streaming deltas) so a long stream never evicts the last assistant/result UUID.
    if (type !== 'stream_event') {
      this.seenDurableUuids.push(uuid);
      if (this.seenDurableUuids.length > 64) {
        this.seenDurableUuids.shift();
      }
      this.spec.holder?.onSeenUuidsChanged?.([...this.seenDurableUuids]);
    }
  }

  private async pump(): Promise<void> {
    const handle = this.queryHandle;
    if (!handle) return;

    try {
      for await (const message of handle) {
        if (this._detaching) return;
        const msgUuid =
          message &&
          typeof message === 'object' &&
          typeof (message as { uuid?: unknown }).uuid === 'string'
            ? (message as { uuid: string }).uuid
            : null;
        if (msgUuid !== null && this.seenMessageUuids.has(msgUuid)) {
          this.holderProcess?.ackMessage(message);
          continue;
        }
        if (msgUuid !== null) {
          this.recordSeenMessageUuid(msgUuid, message);
        }

        this._lastActivityAt = Date.now();
        this.trackActivity(message);
        const events = reconcileBackgroundTasks(
          message,
          normalizeSdkMessageSafe(message),
          this.backgroundTasks,
        );
        for (const event of events) {
          if (event.kind === 'session_started') {
            if (event.agentSessionId) {
              this._agentSessionId = event.agentSessionId;
            }
            if (event.model) {
              this._currentModel = event.model;
            }
            const reportedMode = normalizeClaudePermissionMode(event.permissionMode);
            if (reportedMode) {
              this.applyModeState(reportedMode, false);
            }
          }
          // `/clear` (and the other conversation_reset triggers) hand the SDK
          // a fresh conversation id mid-session, without a matching
          // `session_started` — miss this and `agentSessionId` (and the
          // `session_id` `prompt()` stamps on the next turn, above) keeps
          // pointing at the conversation that no longer exists.
          if (event.kind === 'conversation_reset' && event.newConversationId) {
            this._agentSessionId = event.newConversationId;
          }
          if (event.kind === 'turn_complete') {
            this._usageTotals.turns += event.numTurns ?? 1;
            if (typeof event.costUsd === 'number' && Number.isFinite(event.costUsd)) {
              this._usageTotals.costUsd += event.costUsd;
            }
            if (typeof event.inputTokens === 'number' && Number.isFinite(event.inputTokens)) {
              this._usageTotals.inputTokens += event.inputTokens;
            }
            if (typeof event.outputTokens === 'number' && Number.isFinite(event.outputTokens)) {
              this._usageTotals.outputTokens += event.outputTokens;
            }
            if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) {
              this._usageTotals.durationMs += event.durationMs;
            }
            this.turnActive = false;
            if (this.liveBackgroundTasks.size > 0) {
              // The turn ended, the session's work did not.
              this.heldTurnComplete = event;
              this.updateBusy();
              this.emitBackgroundCommandsIfChanged();
              continue;
            }
            this.heldTurnComplete = null;
            this.setBusy(false);
          }
          this.emitEvent(event);
        }
        // PA-290: advance holder processed seq strictly AFTER EventBuffer handled this line.
        this.holderProcess?.ackMessage(message);
      }
    } catch (err) {
      if (this._detaching) return;
      if (!this.abort.signal.aborted) {
        this._pumpErrored = true;
        this.emitEvent({
          kind: 'notice',
          level: 'error',
          text: err instanceof Error ? err.message : String(err),
        });
        this._startError = err instanceof Error ? err.message : String(err);
        // The thrown error broke out of `for await` before the SDK's own
        // final `result` message could arrive, so the `turn_complete` that
        // would have cleared `busy` never gets emitted — the browser's
        // spinner would otherwise sit on "thinking" forever, indistinguishable
        // from a session that is still genuinely working. This is a best-effort
        // signal, not a claim about what actually happened server-side: the
        // agent process itself may have gone on to finish the turn (its own
        // transcript on disk is unaffected by us losing the stream), but we
        // have no way to reconcile against that here, so we report the only
        // thing we actually know — our view of this turn ended in error.
        if (this._busy) {
          this.turnActive = false;
          this.liveBackgroundTasks.clear();
          this.heldTurnComplete = null;
          this.clearWakeGrace();
          this.setBusy(false);
          this.emitEvent({
            kind: 'turn_complete',
            stopReason: null,
            isError: true,
            numTurns: null,
            durationMs: null,
            costUsd: null,
            inputTokens: null,
            outputTokens: null,
          });
        }
      }
    } finally {
      if (!this._detaching) {
        this.finish();
      }
    }
  }

  private finish(): void {
    if (!this.isAlive()) return;
    this.rejectAllPending('Session ended before this request was answered.');
    // A background sub-agent (see `reconcileBackgroundTasks`) has its real
    // `tool_result` withheld until it actually finishes. If the session ends
    // first, nothing else will ever supply that result — a tool card, or a
    // fleet-view sub-agent chip, would otherwise sit "awaiting" forever.
    for (const [toolUseId, taskId] of this.backgroundTasks.pending) {
      this.emitEvent({
        kind: 'tool_result',
        id: `bgtask_end_${taskId}`,
        toolUseId,
        content: 'Session ended before this sub-agent finished.',
        truncated: false,
        isError: true,
      });
    }
    this.backgroundTasks.pending.clear();
    this.liveBackgroundTasks.clear();
    this.clearWakeGrace();
    this.turnActive = false;
    if (this.heldTurnComplete) {
      const held = this.heldTurnComplete;
      this.heldTurnComplete = null;
      this.emitEvent(held);
    }
    this._endedAt = Date.now();
    if (this._exitCode === null && this.holderProcess && this.holderProcess.exitCode !== null) {
      this._exitCode = this.holderProcess.exitCode;
    }
    this.setBusy(false);
    // A pump-loop exception is reported as `error`, not `exited` — `exited`
    // reads as a clean stop, which contradicts the error notice already in
    // the transcript and previously left the status badge and the visible
    // error at odds with each other.
    this.setStatus(
      this.abort.signal.aborted ? 'killed' : this._pumpErrored ? 'error' : 'exited',
    );
    this.emit('exit', this._exitCode, null);
  }

  /** PA-199: append a visible notice into this live session's transcript stream. */
  emitNotice(level: 'info' | 'warn' | 'error', text: string): void {
    this.emitEvent({ kind: 'notice', level, text });
  }

  /** PA-232: emit a server-side local slash command event into the live stream and replay buffer. */
  emitLocalEvent(event: AgentEvent): void {
    this.emitEvent(event);
  }

  private emitEvent(event: AgentEvent): void {
    const entry = this.buffer.append(event);
    this.emit('event', entry.seq, entry.event);
  }

  private setStatus(status: SessionStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.emit('status', status);
  }

  /** Stamps `busySince` only on an actual false->true transition. */
  private setBusy(busy: boolean): void {
    if (this._busy === busy) return;
    this._busy = busy;
    this._busySince = busy ? Date.now() : null;
    this.emit('busy', busy);
    // A held `turn_complete` already moved the run queue past `onTurnComplete`
    // while the tree was still held; this is what wakes it once it is free.
    if (!busy) this.emit('idle');
  }

  /**
   * Busy from every live signal, and settle a held `turn_complete` once none
   * is left. Never called to *start* a turn — `prompt()` and `trackActivity`
   * set `turnActive` first.
   */
  private updateBusy(): void {
    const busy =
      this.turnActive || this.liveBackgroundTasks.size > 0 || this.wakeGraceTimer !== null;
    if (!busy && this.heldTurnComplete) {
      const held = this.heldTurnComplete;
      this.heldTurnComplete = null;
      this.emitEvent(held);
    }
    this.setBusy(busy);
  }

  /** Read the SDK's lifecycle messages that say whether the session is working. */
  private trackActivity(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const m = message as { type?: unknown; subtype?: unknown; state?: unknown; tasks?: unknown };
    if (m.type === 'system' && m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
      const next = new Map<string, { type: string; description: string }>();
      for (const t of m.tasks as Array<Record<string, unknown>>) {
        if (t && typeof t.task_id === 'string') {
          next.set(t.task_id, {
            type: typeof t.task_type === 'string' ? t.task_type : '',
            description: typeof t.description === 'string' ? t.description : '',
          });
        }
      }
      const drained = this.liveBackgroundTasks.size > 0 && next.size === 0;
      this.liveBackgroundTasks = next;
      if (drained && !this.turnActive) this.armWakeGrace();
      this.updateBusy();
      this.emitBackgroundCommandsIfChanged();
      return;
    }
    // A turn nobody prompted: Claude woke itself to deliver a background
    // task's notification. `session_state_changed` says so directly; on a CLI
    // that does not emit it, the turn's own output is the first sign.
    const selfStarted =
      (m.type === 'system' && m.subtype === 'session_state_changed' &&
        (m.state === 'running' || m.state === 'requires_action')) ||
      m.type === 'assistant' ||
      m.type === 'stream_event';
    if (selfStarted && !this.turnActive) {
      this.turnActive = true;
      this.clearWakeGrace();
      this.updateBusy();
      this.emitBackgroundCommandsIfChanged();
    }
  }

  private armWakeGrace(): void {
    this.clearWakeGrace();
    this.wakeGraceTimer = setTimeout(() => {
      this.wakeGraceTimer = null;
      this.updateBusy();
    }, StructuredSession.WAKE_GRACE_MS);
    this.wakeGraceTimer.unref?.();
  }

  private clearWakeGrace(): void {
    if (this.wakeGraceTimer) {
      clearTimeout(this.wakeGraceTimer);
      this.wakeGraceTimer = null;
    }
  }

  /** Re-announce the session when its background list changes, as `AgySession` does. */
  private emitBackgroundCommandsIfChanged(): void {
    const key = this.backgroundCommands.join('\0');
    if (key === this.lastNotifiedBackgroundCommands) return;
    this.lastNotifiedBackgroundCommands = key;
    if (this._status === 'running') this.emit('status', this._status);
  }

  // ---- Conversation --------------------------------------------------------

  /**
   * True while an SDK turn itself is running (as opposed to `busy`, which also
   * stays true while `run_in_background` tasks or the wake-grace window
   * outlive a finished turn).
   */
  get isTurnActive(): boolean {
    return this.turnActive;
  }

  /**
   * PA-199 (Round 9 R9-3): true when calling `prompt()` right now starts a
   * brand-new turn (even if `busy` is already true due to `run_in_background`
   * tasks or wake-grace).
   */
  startsNewTurnOnPrompt(): boolean {
    return !this.turnActive;
  }

  /**
   * Queue a user turn. Safe to call while the agent is still working.
   *
   * `image` rides as a leading content block alongside `text` — the SDK's own
   * `MessageParam.content` accepts an array of blocks, not just a string, so
   * this is the same request shape a multimodal turn from any Anthropic
   * client would use. `text` may be empty when `image` is set (an image-only
   * send); `ws/index.ts` is what actually guarantees at least one is present.
   */
  prompt(text: string, image?: PromptImage): boolean {
    if (!this.isAlive()) return false;
    const wasBusy = this._busy;
    const wasTurnActive = this.turnActive;
    this._lastActivityAt = Date.now();
    this.turnActive = true;
    this.clearWakeGrace();
    this.setBusy(true);
    // PA-199 (Round 8 R8-N2): when the session was kept busy solely by
    // `run_in_background` tasks or the wake-grace window (`wasBusy && !wasTurnActive`),
    // `setBusy(true)` does not emit `busy` even though this prompt starts a new
    // SDK turn. Notify `SessionManager` so `active_turns` records the new turn's
    // origin/trigger IDs instead of retaining the finished turn's provenance.
    if (wasBusy && !wasTurnActive) {
      this.emit('turn_started');
    }
    if (!wasTurnActive) {
      this.emitBackgroundCommandsIfChanged();
    }

    this.emitEvent({ kind: 'user_prompt', id: crypto.randomBytes(6).toString('hex'), text, image });

    const content = image
      ? [
          {
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
          },
          ...(text ? [{ type: 'text' as const, text }] : []),
        ]
      : text;

    this.inbox.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: this._agentSessionId ?? '',
    } as SDKUserMessage);
    this.wake();
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.queryHandle || !this.isAlive()) return;
    // With no turn running, Interrupt can only mean "stop what is holding
    // this session" — the background tasks the session page names.
    if (!this.turnActive && this.liveBackgroundTasks.size > 0) {
      const handle = this.queryHandle;
      const ids = [...this.liveBackgroundTasks.keys()];
      const results = await Promise.allSettled(ids.map((id) => handle.stopTask(id)));
      const failed = results.filter((r) => r.status === 'rejected').length;
      this.emitEvent({
        kind: 'notice',
        level: failed > 0 ? 'warn' : 'info',
        text:
          failed > 0
            ? `Stopped ${ids.length - failed} of ${ids.length} background tasks.`
            : `Stopped ${ids.length} background task${ids.length === 1 ? '' : 's'}.`,
      });
      return;
    }
    try {
      await this.queryHandle.interrupt();
      this.emitEvent({ kind: 'notice', level: 'info', text: 'Interrupted.' });
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Interrupt failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  /**
   * Apply or release the operator's server-wide skip-permissions switch.
   *
   * Unlike the per-session `spec.skipPermissions` opt-in (fixed for the life of
   * the session), this can reach a session that is already running: the SDK's
   * `setPermissionMode` takes effect on the query in flight, and turning the
   * switch on drains every approval already parked waiting for a human, so it
   * does not sit forever behind a switch that says nothing should be asked.
   * Turning the switch back off restores whatever mode this session actually
   * started with — its own opt-in, if any, otherwise back to asking.
   *
   * Called only by `SessionManager.setGlobalSkipPermissions`, which is the one
   * deliberate, operator-level override of "never answer a prompt for the
   * user" (see CLAUDE.md). It has no effect on a session that has already
   * ended, and it never touches `spec` — that stays the honest record of what
   * this session was actually created with.
   */
  async applyGlobalSkipPermissions(enabled: boolean): Promise<void> {
    this._globalBypass = enabled;
    if (!this.queryHandle || !this.isAlive()) return;

    const mode: PermissionMode = enabled || this.spec.skipPermissions ? 'bypassPermissions' : 'default';
    try {
      await this.queryHandle.setPermissionMode(mode);
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to apply the global approval switch: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    this.emitEvent({ kind: 'modes_available', modes: this.availableModes() });
    this.applyModeState(mode, true);

    if (enabled) {
      // A bare allow with no answer is exactly the bug this class of tool
      // needs *not* to hit (see `resolvePermission`) — bypassing approval
      // does not mean inventing an answer on the human's behalf, so a
      // pending question is left for them rather than drained here.
      for (const [id, pending] of [...this.pending]) {
        if (pending.event.toolName === ASK_USER_QUESTION_TOOL) continue;
        this.resolvePermission(id, 'allow');
      }
    }
  }

  // ---- Approvals -----------------------------------------------------------

  /**
   * Called by the SDK when the agent wants to use a tool that needs consent.
   *
   * Returning a promise parks the agent until a human answers. There is no
   * timeout by design — an unanswered approval must never silently become an
   * allow, and turning it into a deny would lose work the user may have simply
   * not looked at yet.
   */
  private requestPermission(
    toolName: string,
    input: Record<string, unknown>,
    opts: {
      signal: AbortSignal;
      suggestions?: unknown[];
      blockedPath?: string;
      decisionReason?: string;
      title?: string;
      displayName?: string;
    },
  ): Promise<PermissionResult> {
    const id = crypto.randomBytes(8).toString('base64url');
    const suggestions = opts.suggestions ?? [];

    const event: PermissionRequestEvent = {
      kind: 'permission_request',
      id,
      toolName,
      input,
      // Prefer the SDK's own rendered sentence so the phone shows exactly what
      // the terminal would have shown; fall back to the same summary the tool
      // cards use, which reads far better than a bare tool name. `ExitPlanMode`
      // gets its own phrasing since "Allow: Review plan?" reads like every
      // other tool call when this one is actually the plan-review moment.
      title:
        opts.title ??
        (toolName === EXIT_PLAN_MODE_TOOL
          ? 'Ready to code?'
          : `Allow: ${summarizeToolUse(toolName, input)}?`),
      displayName: opts.displayName ?? null,
      filePath: opts.blockedPath ?? extractPathSafe(input),
      reason: opts.decisionReason ?? null,
      canAllowForSession: suggestions.length > 0,
      questions: toolName === ASK_USER_QUESTION_TOOL ? parseAskUserQuestion(input) : null,
    };

    // A re-injected or self-started approval proves a turn is actively parked.
    if (!this.turnActive) {
      this.turnActive = true;
      this.clearWakeGrace();
      this.updateBusy();
    }

    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(id, { event, suggestions, resolve });
      this.emitEvent(event);
      this.emit('permission', this.pendingPermissions());

      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        this.emit('permission', this.pendingPermissions());
        resolve({ behavior: 'deny', message: 'Cancelled.' });
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Answer a pending approval. Returns false if the id is unknown or stale. */
  resolvePermission(
    id: string,
    decision: PermissionDecision,
    message?: string,
    answer?: AskUserQuestionAnswer,
  ): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    this._lastActivityAt = Date.now();

    if (decision === 'deny') {
      entry.resolve({
        behavior: 'deny',
        message: message?.trim() || 'The user declined this action.',
      });
    } else if (decision === 'allow_session' && entry.suggestions.length > 0) {
      // Adopt the SDK's own suggested rules so it stops asking for this class
      // of action — the equivalent of "don't ask again" in the terminal.
      entry.resolve({
        behavior: 'allow',
        updatedPermissions: entry.suggestions as never,
      });
    } else if (answer) {
      // `AskUserQuestion` (and anything else shaped like it) does not read a
      // bare allow as "proceed" — the tool's whole output IS the human's
      // answer. A plain `{behavior: 'allow'}` here runs the call with nothing
      // to report, which the agent sees as a failed tool call and falls back
      // to asking the same question again in plain text. Handing back the
      // original input plus the chosen answer as `updatedInput` is what the
      // SDK actually reads as the tool's result.
      entry.resolve({
        behavior: 'allow',
        updatedInput: {
          ...entry.event.input,
          answers: answer.answers,
          ...(answer.response !== undefined ? { response: answer.response } : {}),
        },
      });
    } else {
      entry.resolve({ behavior: 'allow' });
    }

    this.emitEvent({
      kind: 'permission_resolved',
      id,
      decision,
      message: message?.trim() || null,
    });
    this.emit('permission', this.pendingPermissions());
    return true;
  }

  pendingPermissions(): PermissionRequestEvent[] {
    return [...this.pending.values()].map((p) => p.event);
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending) {
      entry.resolve({ behavior: 'deny', message: reason });
      this.pending.delete(id);
    }
    this.emit('permission', []);
  }

  // ---- Teardown ------------------------------------------------------------

  terminate(graceMs = 2_000): void {
    if (!this.isAlive()) return;
    this.rejectAllPending('Session terminated.');
    this.closed = true;
    this.wake();
    if (this.holderProcess && !this._detaching) {
      const hp = this.holderProcess;
      hp.setDetachOnClose(false);
      hp.kill('SIGTERM');
      const killTimer = setTimeout(() => {
        if (hp.exitCode === null && hp.signalCode === null && !hp.detached) {
          hp.kill('SIGKILL');
        }
      }, Math.max(250, graceMs));
      killTimer.unref?.();
    }
    this.abort.abort();
    // `finish()` returns early once the status is `killed`, so release what
    // background work was holding here: a held `turn_complete` would otherwise
    // never reach the run waiting on it.
    this.liveBackgroundTasks.clear();
    this.clearWakeGrace();
    this.turnActive = false;
    this.updateBusy();
    this.setStatus('killed');
  }

  detachProcess(): void {
    if (!this.spec.holder) {
      this.terminate();
      return;
    }
    if (!this.isAlive() || this._detaching) return;
    this._detaching = true;
    this.clearWakeGrace();
    this.closed = true;
    this.wake();
    this.holderProcess?.setDetachOnClose(true);
    this.holderProcess?.detach();
    this.abort.abort();
  }

  dispose(): void {
    this.closed = true;
    this.wake();
    this.removeAllListeners();
  }

  /** No-op: idle hints are a terminal-only heuristic. */
  pollIdleHint(): void {}
}

function extractPathSafe(input: Record<string, unknown>): string | null {
  for (const key of ['file_path', 'filePath', 'path']) {
    const value = input[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

/** Never let one malformed SDK payload kill the pump loop. */
/**
 * What a Claude session is told about the PocketAgent chat it is talking to.
 * Without it, Claude says it "can't show images in this chat" and draws ASCII
 * art instead (prod session 7qozmxo4XJdQ), although `session-image-refs.ts`
 * renders a local image reference inline. The working-directory clause is
 * load-bearing: `GET /api/sessions/:id/file` serves only files inside the
 * session's cwd, so an image saved to `/tmp` would not render.
 */
export const CLAUDE_SESSION_UI_HINT =
  'You are being used through PocketAgent, a web UI that renders your replies as Markdown. ' +
  'Images can be shown inline: save the image file (PNG, JPEG, GIF, WebP or SVG) inside the ' +
  'working directory (for scratch files, `.pocketagent/` is gitignored) and reference it in your ' +
  'reply as `![caption](relative/or/absolute/path.png)`. Files outside the working directory ' +
  'will not render. Images you open with the Read tool are also shown to the user.';

function normalizeSdkMessageSafe(message: unknown): AgentEvent[] {
  try {
    return normalizeSdkMessage(message);
  } catch {
    return [];
  }
}

