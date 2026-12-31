import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import {
  SPOKEN_SUMMARY_INSTRUCTION,
  appendSpokenSummaryInstruction,
  isAutoApprovingAgentMode,
  type AgentEvent,
  type AgentModeInfo,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type ModelInfo,
  type PermissionDecision,
  type PermissionRequestEvent,
  type PromptImage,
  type SessionStatus,
} from '@pocketagent/protocol';
import { EventBuffer } from '../terminal/event-buffer.js';
import { JsonRpcHolderProcess } from '../holder/index.js';
import { formatAgySettingsAutoApproveNotice, readAgySettingsAutoApprove } from '../agents/agy.js';
import {
  extractAgyPath,
  isAgyQuotaError,
  normalizeAgyAcpModels,
  normalizeAgyAcpModes,
  normalizeAgyAcpUpdate,
  summarizeAgyTool,
} from './normalize.js';
import type { StructuredSessionEvents } from './structured-session.js';
import { agyOwesReaction, defaultAgyBrainDir } from './agy-wake-state.js';

export interface AgyOutboundRequest {
  id: number;
  method: string;
  startedAt: number;
  interrupted?: boolean;
}

export interface AgyPersistedPermission {
  kind: 'permission';
  rpcId: string | number;
  params: unknown;
  seq: number;
}

export interface AgyPersistedQuestion {
  kind: 'question';
  toolCallId: string;
  input: Record<string, unknown>;
  heldQuestionTurnComplete: AgentEvent | null;
}

export type AgyPersistedControlItem = AgyPersistedPermission | AgyPersistedQuestion;

export interface AgyHeldState {
  agentSessionId: string | null;
  nextRpcId: number;
  messageSeq: number;
  thoughtSeq: number;
  childSpawnedAt: number;
  availableModels: ModelInfo[];
  currentModel: string | null;
  desiredModel: string | null;
  availableModes: AgentModeInfo[];
  currentMode: string | null;
  desiredMode: string | null;
  bypassedBySettings: boolean;
  everBypassedBySettings: boolean;
  everAutoApprovedByMode: boolean;
  supportsSystemPromptAppend: boolean;
  appliedSystemPromptAppend: string | null;
  inFlightToolCalls: Array<{
    callId: string;
    kind: string | null;
    name: string | null;
    title: string | null;
  }>;
  reactivePhase: ReactivePhase;
  pendingTurnComplete: PendingTurnComplete | null;
  outboundInFlight: AgyOutboundRequest[];
}

export type AgyHolderOptions =
  | {
      mode: 'spawn';
      socketPath: string;
      label: string;
      onSpawned?: (info: { holderProcessId: string; pid: number }) => void;
      onStateChanged?: (state: AgyHeldState) => void;
      onPendingControlItemsChanged?: (items: AgyPersistedControlItem[]) => void;
      onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
      onProcessExited?: (holderProcessId: string) => void;
    }
  | {
      mode: 'reattach';
      socketPath: string;
      holderProcessId: string;
      fromSeq: number;
      savedState: AgyHeldState;
      persistedControlItems: AgyPersistedControlItem[];
      initialStartedAt: number | null;
      initialBusySince: number | null;
      onSpawned?: (info: { holderProcessId: string; pid: number }) => void;
      onStateChanged?: (state: AgyHeldState) => void;
      onPendingControlItemsChanged?: (items: AgyPersistedControlItem[]) => void;
      onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
      onProcessExited?: (holderProcessId: string) => void;
    };

export interface AgySessionSpec {
  id: string;
  title: string;
  agent: string;
  agentDisplayName: string;
  cwd: string;
  env: Record<string, string>;
  workspaceLabel: string;
  eventBufferBytes: number;
  createdAt: number;
  /** agy's own conversation UUID, to continue via ACP `session/resume`. */
  resumeAgentSessionId?: string;
  /** Absolute path to the `agy` executable, when not on PATH. */
  executablePath?: string;
  /** Initial model to switch to right after handshake, or absent for default. */
  model?: string;
  /** Initial operating mode (`default`, `plan`, `accept-edits`, `auto`) to apply right after handshake. */
  mode?: string;
  /**
   * Explicit, off-by-default opt-in to `--dangerously-skip-permissions`.
   * Controls the CLI flag ONLY. When false/absent, `agy acp` is spawned
   * without `--dangerously-skip-permissions`.
   */
  skipPermissions?: boolean;
  /**
   * True when host-level `~/.gemini/antigravity-cli/settings.json` sets a
   * non-supervised `toolPermission` value while `skipPermissions` was false.
   * Kept separate from `skipPermissions` so disclosure (`skipPermissionsEnabled`
   * and persisted `skip_permissions`) is honest WITHOUT escalating agy's argv
   * to `--dangerously-skip-permissions` (which would strip sandbox bounds from
   * `proceed-in-sandbox`, etc.).
   */
  bypassedBySettings?: boolean;
  /**
   * Optional warning notice emitted at session start when agy's host-level
   * `settings.json` sets a non-supervised `toolPermission` value.
   */
  settingsAutoApproveNotice?: string;
  /**
   * Optional bound (ms) for the ACP `initialize` + `session/new|resume`
   * handshake. Defaults to 15_000ms.
   */
  handshakeTimeoutMs?: number;
  /**
   * How long (ms) to wait after a reactive `usage_update` (with no in-flight
   * tools or parked permissions) before concluding no `tool_call` follows and
   * settling the reactive turn. Live `agy acp` emits `tool_call` 2–15ms after
   * `usage_update`; defaults to 750ms.
   */
  reactiveSettleMs?: number;
  /**
   * Fallback quiet window (ms) after reactive `agent_message_chunk` output
   * when an older/fixture `agy` build does not emit `usage_update`. Defaults
   * to 2_500ms.
   */
  reactiveFallbackFlushMs?: number;
  /**
   * Safety watchdog (ms) while waiting in `awaiting_llm` after a reactive tool
   * finishes with zero ACP updates at all. Reset on every `session/update` and
   * never armed while a tool or permission is active. Defaults to 120_000ms.
   */
  reactiveLlmWatchdogMs?: number;
  /**
   * How often (ms) to re-ask agy's on-disk state while it still owes a
   * reactive step (see `agy-wake-state.ts`). Defaults to 500ms. The total wait
   * is bounded by `reactiveLlmWatchdogMs`.
   */
  reactiveOwedPollMs?: number;
  /**
   * agy's `brain` directory, for `agyOwesReaction`. Defaults to
   * `$HOME/.gemini/antigravity-cli/brain` using the child's own HOME.
   */
  agyBrainDir?: string;
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null for human/trigger sessions.
   */
  plannerChatId?: string | null;
  /**
   * PA-185: resolves whether the next turn should request a spoken `<speak>`
   * summary via ACP `_meta.antigravity.systemPrompt.append` instead of
   * appending `SPOKEN_SUMMARY_INSTRUCTION` to the prompt text. Evaluated live
   * at handshake and right before each `session/prompt` so mid-session voice
   * toggles and `voiceSpokenSummaryEnabled` setting changes take effect on the
   * next turn (including prompts delivered later via `PromptQueueService`).
   */
  shouldAppendSpokenSummary?: () => boolean;
  /** PA-291: Optional `pa-holder` lifecycle options for held `agy acp` sessions. */
  holder?: AgyHolderOptions;
}

interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

interface PendingAcpPermission {
  event: PermissionRequestEvent;
  /** The ACP request to answer; null for an `ask_question` (see `raiseQuestion`). */
  rpcId: string | number | null;
  options: AcpPermissionOption[];
  /** Set for an agy `ask_question`, which is answered by the next prompt, not an RPC reply. */
  question?: { toolCallId: string; items: AskUserQuestionItem[] };
}

/**
 * agy's `ask_question` input → the `AskUserQuestion` shape the question card
 * renders. Defensive: null (no card, agy's own text stays visible) for any
 * shape this was not measured against.
 */
function parseAgyQuestions(input: Record<string, unknown>): AskUserQuestionItem[] | null {
  if (!Array.isArray(input.questions) || input.questions.length === 0) return null;
  const items: AskUserQuestionItem[] = [];
  const total = input.questions.length;
  for (const raw of input.questions) {
    if (!isRecord(raw) || typeof raw.question !== 'string' || !raw.question.trim()) return null;
    const options = Array.isArray(raw.options) ? raw.options : [];
    if (!options.every((o) => typeof o === 'string')) return null;
    items.push({
      question: raw.question,
      // agy has no header; the card shows one as a chip above each question.
      header: total > 1 ? `Question ${items.length + 1} of ${total}` : 'Question',
      options: (options as string[]).map((label) => ({ label, description: '' })),
      multiSelect: raw.is_multi_select === true,
    });
  }
  return items;
}

/**
 * The plain text agy itself streams for an `ask_question` right after the call
 * (measured, agy acp 1.5.20): per question, "\n<question>\n" then one
 * "- [n] <option>\n" line per option. Matched exactly so only that echo is
 * hidden behind the card; anything else the model writes is shown.
 */
function renderAgyQuestionEcho(items: AskUserQuestionItem[]): string {
  return items
    .map((q) => `\n${q.question}\n${q.options.map((o, i) => `- [${i + 1}] ${o.label}\n`).join('')}`)
    .join('');
}

/** A card's answer, as the next prompt agy reads as the `ask_question` result. */
function formatAgyQuestionAnswer(
  items: AskUserQuestionItem[],
  decision: PermissionDecision,
  message?: string,
  answer?: AskUserQuestionAnswer,
): string {
  if (decision === 'deny') {
    const why = message?.trim();
    return why ? `I'd rather not answer that: ${why}` : "I'd rather not answer that. Carry on with your best judgement.";
  }
  const lines: string[] = [];
  for (const q of items) {
    const a = answer?.answers[q.question];
    if (a) lines.push(`${q.question}\n→ ${a}`);
  }
  const response = answer?.response?.trim();
  if (response) lines.push(response);
  return lines.length > 0 ? lines.join('\n\n') : 'Go ahead with your recommended option.';
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface QueuedPrompt {
  text: string;
  image?: PromptImage;
}

interface ActiveTurn {
  readonly prompt: QueuedPrompt;
  readonly attempt: number;
  readonly startedAt: number;
  interrupted: boolean;
}

type ReactivePhase =
  | 'idle'
  | 'awaiting_background'
  | 'awaiting_llm'
  | 'running_tool'
  | 'settling';

interface PendingTurnComplete {
  readonly stopReason: string;
  readonly startedAt: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

const BACKGROUND_CAPABLE_TOOL_NAMES = new Set([
  'run_command',
  'schedule',
  'invoke_subagent',
  'run_workflow',
]);

/**
 * Tools in `agy` that can genuinely run in the background and outlive
 * `session/prompt`'s `end_turn` before waking the agent reactively.
 *
 * When `agy acp` provides a tool `name`, only the known background-capable
 * tools qualify — even if ACP classifies a synchronous tool (such as
 * `call_mcp_tool` / `MCP Tool <name>`) under `kind: "execute"`. When `name`
 * is omitted, fall back to `kind === 'execute'` only when the title does not
 * identify a synchronous MCP tool (`MCP Tool …`). Synchronous tools are
 * pruned at `end_turn` (and on idle reattach) so a missing terminal
 * `tool_call_update` can never strand `busy === true`.
 */
export function isBackgroundCapableToolCall(
  kind: string | null,
  name: string | null,
  title: string | null = null,
): boolean {
  const trimmedName = name?.trim() ?? '';
  if (trimmedName) {
    return BACKGROUND_CAPABLE_TOOL_NAMES.has(trimmedName);
  }
  if (kind !== 'execute') return false;
  if (title !== null && /^MCP Tool\b/i.test(title.trim())) {
    return false;
  }
  return true;
}

/**
 * An agent driven by Google's `agy` CLI over its Agent Client Protocol stdio
 * server (`agy acp`): **one long-lived process per session**, speaking
 * newline-delimited JSON-RPC 2.0 over stdin/stdout.
 *
 * Compared to the old headless `--input-format stream-json` driver, ACP gives
 * PocketAgent:
 *  - A real, synchronous approval gate (`session/request_permission`), parked
 *    with no timeout until a human responds in the browser.
 *  - Automatic AI-generated session titles (`session_info_update`, plus
 *    on-disk `annotations/<id>.pbtxt` and `conversation_summaries.db`).
 *  - Live model switching (`session/set_model`), model catalog (`session/new`),
 *    slash command discovery (`available_commands_update`), and per-turn token
 *    usage directly in `session/prompt` responses — eliminating the extra
 *    `agy models` and `agy -p /help` probe subprocesses and `makeStatsPerTurn`.
 *  - Background `run_command` survival across turns because the `agy acp`
 *    process stays alive; reactive `session/update` notifications pushed after
 *    `end_turn` continue streaming to the client while idle.
 *
 * Note on global skip-permissions: `agy acp` exposes `default`, `accept-edits`,
 * `auto`, and `plan` modes, but no live "bypass all" mode — `--dangerously-skip-permissions`
 * is spawn-time only. `applyGlobalSkipPermissions` is therefore a no-op (same
 * posture as terminal sessions); new sessions inherit the global switch at
 * creation via `SessionManager.create`.
 */
export class AgySession extends EventEmitter<StructuredSessionEvents> {
  readonly transport = 'structured' as const;
  readonly id: string;
  readonly spec: AgySessionSpec;
  readonly plannerChatId: string | null;
  readonly buffer: EventBuffer;
  readonly epoch: string;

  private child: ChildProcessWithoutNullStreams | null = null;
  private holderProc: JsonRpcHolderProcess | null = null;
  private _holderProcessId: string | null = null;
  private _pid: number | null = null;
  private detachedForShutdown = false;
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<number, PendingRpc>();
  private readonly outboundInFlight = new Map<number, AgyOutboundRequest>();
  private readonly recoveredOutboundInFlight = new Map<number, AgyOutboundRequest>();
  private reattachedPromptRpcId: number | null = null;
  private reattachedPromptDone: Promise<void> | null = null;
  private resolveReattachedPrompt: (() => void) | null = null;
  private readonly pending = new Map<string, PendingAcpPermission>();
  private readonly persistedControlItems = new Map<string, AgyPersistedControlItem>();
  private readonly deliveredPermissionRpcIds = new Set<string>();
  /**
   * The text agy streams for an `ask_question` (`renderAgyQuestionEcho`), still
   * being matched chunk by chunk so it can be hidden behind the question card.
   */
  private questionEcho: { expected: string; consumed: string } | null = null;
  /**
   * A `turn_complete` that arrived while a question waited for its answer. The
   * turn is not over in any sense a run cares about — agy is waiting on a
   * person, as Claude is inside `AskUserQuestion` — so it is held and dropped
   * when the answer's own turn starts, or released if the question is cleared
   * any other way (interrupt, exit).
   */
  private heldQuestionTurnComplete: AgentEvent | null = null;
  private stderrTail = '';

  private readonly queue: QueuedPrompt[] = [];
  private draining = false;
  private closed = false;
  private activeTurn: ActiveTurn | null = null;
  private cancelPendingRetry: (() => void) | null = null;
  /**
   * Tool calls started via `tool_call` that have not yet reached a terminal
   * `tool_call_update` (`completed` / `failed` / `cancelled`), mapped to their
   * ACP `kind` (`execute`, `edit`, `read`, …), tool `name`, and human-readable
   * `title`. Because `agy acp` resolves `session/prompt` with `end_turn` while
   * a background task (`run_command`, `schedule`, `invoke_subagent`,
   * `run_workflow`) is still running, keeping background-capable calls across
   * `end_turn` keeps `busy` honest, defers `turn_complete` until reactive work
   * actually finishes, and lets the UI and drain-state blockers name which
   * background command is holding the checkout so a human can interrupt it
   * knowingly. Synchronous non-background calls are pruned at `end_turn`, and
   * all entries are cleared on turn error/retry so a missing terminal update
   * can never strand `busy === true`.
   */
  private readonly inFlightToolCalls = new Map<
    string,
    { kind: string | null; name: string | null; title: string | null }
  >();
  private lastNotifiedBackgroundCommands = '';
  private reactivePhase: ReactivePhase = 'idle';
  private reactiveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTurnComplete: PendingTurnComplete | null = null;
  /** When the current child was spawned; older unread agy messages are not wakes. */
  private childSpawnedAt = 0;
  /**
   * When settling first found agy still owing a reactive step with no ACP frame
   * since; reset by every `session/update`. Bounds how long the on-disk answer
   * is believed, so a wake agy never consumes cannot hold the tree forever.
   */
  private reactionOwedSince: number | null = null;
  private _bypassedBySettings = false;
  /**
   * Sticky latch: once this session has ever run bypassed via `settings.json`,
   * stays `true` for the session's lifetime so persisted `sessions.skip_permissions`
   * never flips back from `1 -> 0` if the operator changes `toolPermission`
   * mid-session (PA-183).
   */
  private _everBypassedBySettings = false;

  private _availableModels: ModelInfo[] = [];
  private _currentModel: string | null = null;
  private _desiredModel: string | null = null;
  private _availableModes: AgentModeInfo[] = [];
  private _desiredMode: string | null = null;
  private _currentMode: string | null = null;
  /**
   * Sticky latch (PA-184): once this session has ever entered an
   * auto-approving mode (`auto`, `accept-edits`, or any mode outside
   * `default`/`plan`), stays `true` so persisted `sessions.skip_permissions`
   * never reverts `1 -> 0` if the user later switches back to `default`/`plan`.
   */
  private _everAutoApprovedByMode = false;
  /**
   * PA-185: true when `initialize` advertised
   * `agentCapabilities._meta.antigravity.systemPrompt.append: true`.
   */
  private _supportsSystemPromptAppend = false;
  /**
   * The `systemPrompt.append` string currently applied to the active ACP
   * session handle, or `null` when none is applied. Reconciled against
   * `desiredSystemPromptAppend()` right before each `session/prompt`.
   */
  private appliedSystemPromptAppend: string | null = null;
  private _status: SessionStatus = 'starting';
  private _agentSessionId: string | null = null;
  private _startedAt: number | null = null;
  private _endedAt: number | null = null;
  private _lastActivityAt: number | null = null;
  private _exitCode: number | null = null;
  private _exitSignal: number | null = null;
  private _startError: string | null = null;
  private _busy = false;
  private _busySince: number | null = null;
  private _derivedTitle: string | null = null;
  private reattachingExited = false;

  /**
   * Streamed prose and reasoning accumulators. The web client's `dropStreaming`
   * discards unfinalized `text_delta`/`thinking_delta` blocks when a turn ends
   * or a new block starts, so we flush these into finalized `text`/`thinking`
   * events before each `tool_call` and before `turn_complete`.
   */
  private streamedText = '';
  private streamedThought = '';
  private messageSeq = 0;
  private thoughtSeq = 0;

  // `agy acp`'s initial `session/new` / `session/resume` boots its language
  // server and blocks on remote CodeAssist/config/experiment fetches (where
  // `fetchAdminControls` alone carries a 10s internal deadline). 45s gives
  // transient upstream slowness room to settle or time out internally instead
  // of killing a healthy startup at 15s.
  private static readonly DEFAULT_HANDSHAKE_TIMEOUT_MS = 45_000;
  private static readonly DEFAULT_REACTIVE_SETTLE_MS = 750;
  private static readonly DEFAULT_REACTIVE_FALLBACK_FLUSH_MS = 2_500;
  private static readonly DEFAULT_REACTIVE_LLM_WATCHDOG_MS = 120_000;
  private static readonly DEFAULT_REACTIVE_OWED_POLL_MS = 500;
  private static readonly MAX_TURN_RETRIES = 2;
  private static readonly RETRY_BACKOFF_MS = [1000, 3000];
  private static readonly TRANSIENT_ERROR_PATTERN =
    /\btimed?\s*out\b|deadline exceeded|context canceled|context cancelled|econnreset|etimedout|eai_again|enotfound|econnrefused|socket hang up|network error|connection reset|\bunavailable\b|stream (?:was )?interrupted/i;

  constructor(spec: AgySessionSpec, epoch?: string) {
    super();
    this.id = spec.id;
    this.spec = spec;
    this.plannerChatId = spec.plannerChatId ?? null;
    this.buffer = new EventBuffer(spec.eventBufferBytes);
    this.epoch = epoch ?? crypto.randomBytes(8).toString('base64url');
    this._agentSessionId = spec.resumeAgentSessionId ?? null;
    this._desiredModel = spec.model ?? null;
    this._desiredMode = spec.mode ?? null;
    this._bypassedBySettings = spec.bypassedBySettings === true;
    this._everBypassedBySettings = this._bypassedBySettings;
  }

  // ---- Shared session surface ---------------------------------------------

  get status(): SessionStatus {
    return this._status;
  }
  get pid(): number | null {
    return this._pid ?? this.holderProc?.pid ?? this.child?.pid ?? null;
  }
  get holderProcessId(): string | null {
    return this._holderProcessId ?? this.holderProc?.holderProcessId ?? null;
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
    return this._exitSignal;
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
    return null;
  }
  get backendId(): string {
    return 'agy-cli';
  }
  get survivesServerRestart(): boolean {
    return Boolean(this.spec.holder);
  }
  get agentSessionId(): string | null {
    return this._agentSessionId;
  }
  get busy(): boolean {
    return this._busy;
  }
  /**
   * PA-199 (Round 9 R9-3): true when calling `prompt()` right now starts a
   * brand-new agy turn rather than joining an active prompt turn or answering
   * a parked `ask_question` (even if `busy` is already true due to
   * `awaiting_background` / reactive post-background work).
   */
  startsNewTurnOnPrompt(): boolean {
    return this.activeTurn === null && !this.draining && !this.hasPendingQuestion();
  }
  get busySince(): number | null {
    return this._busySince;
  }
  /** `--dangerously-skip-permissions` is spawn-time only in `agy acp`. */
  get globalBypassActive(): boolean {
    return false;
  }
  /** True when host `settings.json` may currently auto-approve commands without `--dangerously-skip-permissions`. */
  get bypassedBySettings(): boolean {
    return this._bypassedBySettings;
  }
  /** Sticky: true if this session has ever run bypassed via host `settings.json`. */
  get everBypassedBySettings(): boolean {
    return this._everBypassedBySettings;
  }
  /** Available models advertised by `agy acp` `session/new` / `session/resume`. */
  get availableModels(): readonly ModelInfo[] {
    return this._availableModels;
  }
  /** Active ACP model id, or null before handshake. */
  get currentModel(): string | null {
    return this._currentModel ?? this._desiredModel;
  }
  /** Available ACP operating modes (`default`, `plan`, `accept-edits`, `auto`). */
  get availableModes(): readonly AgentModeInfo[] {
    return this._availableModes;
  }
  /** Active ACP operating mode (`default`, `plan`, `accept-edits`, `auto`), or null before handshake. */
  get currentMode(): string | null {
    return this._currentMode;
  }
  /** True when the currently active ACP mode auto-approves beyond `default` (fails closed). */
  get autoApprovedByMode(): boolean {
    return isAutoApprovingAgentMode(this._currentMode);
  }
  /** Sticky: true if this session has ever run in an auto-approving ACP mode. */
  get everAutoApprovedByMode(): boolean {
    return this._everAutoApprovedByMode;
  }
  /** True when the running `agy acp` process advertised `_meta.antigravity.systemPrompt.append: true` (PA-185). */
  get supportsSystemPromptAppend(): boolean {
    return this._supportsSystemPromptAppend;
  }
  /**
   * Titles of in-flight background-capable tool calls keeping this session
   * busy after a turn's `session/prompt` resolved (e.g. a dev server, long
   * build/test command, timer, or subagent running in the background).
   * Empty while a prompt turn is active or when idle.
   */
  get backgroundCommands(): string[] {
    if (this.closed || this.activeTurn !== null) return [];
    const titles: string[] = [];
    for (const entry of this.inFlightToolCalls.values()) {
      if (isBackgroundCapableToolCall(entry.kind, entry.name, entry.title)) {
        titles.push(entry.title ?? entry.name ?? 'background command');
      }
    }
    return titles;
  }
  get derivedTitle(): string | null {
    return this._derivedTitle;
  }
  setDerivedTitle(title: string): void {
    this._derivedTitle = title;
  }

  isAlive(): boolean {
    return this._status === 'starting' || this._status === 'running';
  }

  // ---- Lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.spec.holder?.mode === 'reattach') {
      try {
        await this.startReattached(this.spec.holder);
      } catch (err) {
        if (!this.closed) {
          this.closed = true;
          this._startError = err instanceof Error ? err.message : String(err);
          this._endedAt = Date.now();
          this.setStatus('error');
        }
        throw err;
      }
      return;
    }
    this._startedAt = Date.now();
    this._lastActivityAt = this._startedAt;
    try {
      await this.spawnAndHandshake();
    } catch (err) {
      if (!this.closed) {
        this.closed = true;
        this._startError = err instanceof Error ? err.message : String(err);
        this._endedAt = Date.now();
        this.setStatus('error');
      }
      throw err;
    }
    if (!this.closed) {
      this.setStatus('running');
      if (this.spec.settingsAutoApproveNotice) {
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: this.spec.settingsAutoApproveNotice,
        });
      }
    }
  }

  private hasLiveProcess(): boolean {
    return this.holderProc !== null || this.child !== null;
  }

  private snapshotHeldState(): AgyHeldState {
    return {
      agentSessionId: this._agentSessionId,
      nextRpcId: this.nextRpcId,
      messageSeq: this.messageSeq,
      thoughtSeq: this.thoughtSeq,
      childSpawnedAt: this.childSpawnedAt,
      availableModels: [...this._availableModels],
      currentModel: this._currentModel,
      desiredModel: this._desiredModel,
      availableModes: [...this._availableModes],
      currentMode: this._currentMode,
      desiredMode: this._desiredMode,
      bypassedBySettings: this._bypassedBySettings,
      everBypassedBySettings: this._everBypassedBySettings,
      everAutoApprovedByMode: this._everAutoApprovedByMode,
      supportsSystemPromptAppend: this._supportsSystemPromptAppend,
      appliedSystemPromptAppend: this.appliedSystemPromptAppend,
      inFlightToolCalls: [...this.inFlightToolCalls.entries()].map(([callId, entry]) => ({
        callId,
        kind: entry.kind,
        name: entry.name,
        title: entry.title,
      })),
      reactivePhase: this.reactivePhase,
      pendingTurnComplete: this.pendingTurnComplete,
      outboundInFlight: [
        ...this.recoveredOutboundInFlight.values(),
        ...this.outboundInFlight.values(),
      ],
    };
  }

  private notifyHeldStateChanged(): void {
    if (!this.spec.holder) return;
    this.spec.holder.onStateChanged?.(this.snapshotHeldState());
  }

  private notifyPendingControlItemsChanged(): void {
    if (!this.spec.holder) return;
    this.spec.holder.onPendingControlItemsChanged?.([...this.persistedControlItems.values()]);
  }

  /**
   * PA-291: Reattach to an already-initialized held `agy acp` process owned by
   * `pa-holder`. Restores session id, model, mode, PA-183/PA-184 latches and
   * background/wake state, PA-185 systemPrompt.append state, in-flight outbound
   * RPC ids, and unanswered permissions/questions from SQLite — never sending
   * a new `initialize` or `session/new` — then replays buffered stdout after
   * `fromSeq` through the normal JSON-RPC parser.
   */
  private async startReattached(
    holderOpts: Extract<AgyHolderOptions, { mode: 'reattach' }>,
  ): Promise<void> {
    const saved = holderOpts.savedState;
    this._agentSessionId = saved.agentSessionId ?? this._agentSessionId;
    this._availableModels = [...saved.availableModels];
    this._currentModel = saved.currentModel ?? this.spec.model ?? null;
    this._desiredModel = saved.desiredModel ?? this._currentModel;
    this._availableModes = [...saved.availableModes];
    this._currentMode = saved.currentMode ?? this.spec.mode ?? null;
    this._desiredMode = saved.desiredMode ?? this._currentMode;
    this._bypassedBySettings = saved.bypassedBySettings;
    this._everBypassedBySettings = saved.everBypassedBySettings;
    this._everAutoApprovedByMode = saved.everAutoApprovedByMode;
    this._supportsSystemPromptAppend = saved.supportsSystemPromptAppend;
    this.appliedSystemPromptAppend = saved.appliedSystemPromptAppend;
    this.childSpawnedAt = saved.childSpawnedAt || Date.now();
    this.messageSeq = (saved.messageSeq ?? 0) + 10;
    this.thoughtSeq = (saved.thoughtSeq ?? 0) + 10;
    this.reactivePhase = saved.reactivePhase ?? 'idle';
    this.pendingTurnComplete = saved.pendingTurnComplete ?? null;

    this.inFlightToolCalls.clear();
    for (const entry of saved.inFlightToolCalls ?? []) {
      this.inFlightToolCalls.set(entry.callId, {
        kind: entry.kind,
        name: entry.name,
        title: entry.title,
      });
    }

    let maxRpcId = saved.nextRpcId ?? 1;
    let inFlightPrompt: AgyOutboundRequest | null = null;
    for (const req of saved.outboundInFlight ?? []) {
      this.recoveredOutboundInFlight.set(req.id, req);
      maxRpcId = Math.max(maxRpcId, req.id + 1);
      if (req.method === 'session/prompt') {
        inFlightPrompt = req;
      }
    }
    this.nextRpcId = maxRpcId + 100;

    if (inFlightPrompt) {
      this.reattachedPromptRpcId = inFlightPrompt.id;
      this.activeTurn = {
        prompt: { text: '' },
        attempt: 0,
        startedAt: inFlightPrompt.startedAt,
        interrupted: Boolean(inFlightPrompt.interrupted),
      };
      this.reattachedPromptDone = new Promise<void>((resolve) => {
        this.resolveReattachedPrompt = resolve;
      });
    }

    const holderProc = await JsonRpcHolderProcess.attach(
      holderOpts.socketPath,
      holderOpts.holderProcessId,
      holderOpts.fromSeq,
      {
        onStdoutLine: (line, seq) => this.handleLine(holderProc, line, seq),
        onStderrText: (text) => {
          this.stderrTail = (this.stderrTail + text).slice(-4000);
        },
        onProcessedSeqChanged: (seq, flushOpts) =>
          holderOpts.onProcessedSeqChanged?.(seq, flushOpts),
        onExit: (code, signal) => {
          this.onProcessClose(holderProc, code, signal, null);
          if (!this.detachedForShutdown) {
            holderOpts.onProcessExited?.(holderProc.holderProcessId);
          }
        },
        onError: (err) => {
          this.onProcessClose(holderProc, null, null, `agy holder connection failed: ${err.message}`);
        },
      },
    );

    this.holderProc = holderProc;
    this._holderProcessId = holderProc.holderProcessId;
    this._pid = holderProc.pid;
    this._startedAt = holderOpts.initialStartedAt ?? Date.now();
    this._lastActivityAt = Date.now();
    this.setStatus('running');

    if (this._availableModels.length > 0) {
      this.emitEvent({ kind: 'models_available', models: this._availableModels });
    }
    if (this._availableModes.length > 0) {
      this.emitEvent({ kind: 'modes_available', modes: this._availableModes });
    }
    if (this._currentModel) {
      this.emitEvent({ kind: 'model_changed', model: this._currentModel });
    }
    if (this._currentMode) {
      this.emitEvent({ kind: 'mode_changed', mode: this._currentMode });
    }
    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this._agentSessionId,
      model: this._currentModel,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: this.spec.skipPermissions
        ? 'always-proceed'
        : (this._currentMode ?? 'default'),
    });

    if (!holderProc.exitedBeforeAttach) {
      for (const item of holderOpts.persistedControlItems) {
        if (item.kind === 'permission') {
          this.handlePermissionRequest(item.rpcId, item.params, item.seq);
        } else if (item.kind === 'question') {
          this.heldQuestionTurnComplete = item.heldQuestionTurnComplete;
          this.raiseQuestion(item.toolCallId, item.input, { suppressEcho: false });
        }
      }
    } else if (holderOpts.persistedControlItems.length > 0) {
      this.persistedControlItems.clear();
      this.notifyPendingControlItemsChanged();
    }

    // Preserve pre-restart busySince if we are already busy before replay.
    const initiallyBusy =
      !holderProc.exitedBeforeAttach &&
      (this.activeTurn !== null ||
        this.inFlightToolCalls.size > 0 ||
        this.pending.size > 0 ||
        this.reactivePhase !== 'idle');
    if (initiallyBusy) {
      this._busy = true;
      this._busySince = holderOpts.initialBusySince ?? Date.now();
      this.emit('busy', true);
    }

    this.reattachingExited = holderProc.exitedBeforeAttach;
    try {
      await holderProc.drainReplay();
    } finally {
      this.reattachingExited = false;
    }

    // If the held `agy` process had already exited before we attached (or
    // exited during replay), transition this session to its terminal exit
    // status after draining buffered output rather than resurrecting a dead
    // process as a live `running` session — matching `PiSession`/`StructuredSession`.
    if ((holderProc.exitedBeforeAttach || holderProc.exited) && !this.closed) {
      this.closed = true;
      this._exitCode = holderProc.exitCode;
      this._exitSignal = holderProc.signalCode ? 1 : null;
      this._endedAt = Date.now();
      this.setBusy(false);
      if (holderProc.signalCode) {
        this.setStatus('killed');
      } else if (holderProc.exitCode === 0) {
        this.setStatus('exited');
      } else {
        this.setStatus('error');
      }
      this.emit('exit', this._exitCode, this._exitSignal);
      return;
    }

    if (this.isAlive() && !this.closed) {
      if (!this.activeTurn) {
        for (const [callId, entry] of [...this.inFlightToolCalls]) {
          if (!isBackgroundCapableToolCall(entry.kind, entry.name, entry.title)) {
            this.inFlightToolCalls.delete(callId);
          }
        }
      }
      this.emitBackgroundCommandsIfChanged();
      if (
        !this.activeTurn &&
        this.inFlightToolCalls.size === 0 &&
        this.pending.size === 0 &&
        (this.reactivePhase !== 'idle' || this.pendingTurnComplete !== null)
      ) {
        this.trySettleReactiveTurn();
      } else {
        this.updateBusy();
      }
      this.notifyHeldStateChanged();
    }
  }

  /**
   * Spawn `agy acp`, perform the bounded ACP `initialize` handshake, and open
   * or resume the session. Kills the spawned child and throws if the process
   * cannot start, hangs past `handshakeTimeoutMs`, or fails handshake.
   */
  private async spawnAndHandshake(isRespawn = false): Promise<void> {
    if (this.holderProc) {
      this.killProcessNow(this.holderProc);
    }
    if (this.child) {
      this.killProcessNow(this.child);
    }

    if (isRespawn && !this.spec.skipPermissions) {
      const check = readAgySettingsAutoApprove({ homeDir: this.spec.env.HOME });
      const prev = this._bypassedBySettings;
      this._bypassedBySettings = check.autoApproves;
      if (check.autoApproves) {
        this._everBypassedBySettings = true;
      }
      if (check.autoApproves && !prev) {
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: formatAgySettingsAutoApproveNotice(check),
        });
      }
      if (this._bypassedBySettings !== prev && this._status === 'running') {
        this.emit('status', this._status);
      }
    }

    const args = ['acp', '--add-dir', this.spec.cwd];
    if (this.spec.skipPermissions) {
      args.push('--dangerously-skip-permissions');
    }

    const bin = this.spec.executablePath ?? 'agy';
    this.stderrTail = '';
    let activeProcess: ChildProcessWithoutNullStreams | JsonRpcHolderProcess;

    if (this.spec.holder) {
      const holderOpts = this.spec.holder;
      const label = holderOpts.mode === 'spawn' ? holderOpts.label : `pa:session:${this.id}`;
      const spawnedProc = await JsonRpcHolderProcess.spawn(
        holderOpts.socketPath,
        {
          argv: [bin, ...args],
          env: this.spec.env,
          cwd: this.spec.cwd,
          label,
        },
        {
          onStdoutLine: (line, seq) => this.handleLine(spawnedProc, line, seq),
          onStderrText: (text) => {
            this.stderrTail = (this.stderrTail + text).slice(-4000);
          },
          onProcessedSeqChanged: (seq, flushOpts) =>
            holderOpts.onProcessedSeqChanged?.(seq, flushOpts),
          onExit: (code, signal) => {
            this.onProcessClose(spawnedProc, code, signal, null);
            if (!this.detachedForShutdown) {
              holderOpts.onProcessExited?.(spawnedProc.holderProcessId);
            }
          },
          onError: (err) =>
            this.onProcessClose(spawnedProc, null, null, `agy failed to start: ${err.message}`),
        },
      );
      this.holderProc = spawnedProc;
      this._holderProcessId = spawnedProc.holderProcessId;
      this._pid = spawnedProc.pid;
      this.childSpawnedAt = Date.now();
      activeProcess = spawnedProc;
      holderOpts.onSpawned?.({
        holderProcessId: spawnedProc.holderProcessId,
        pid: spawnedProc.pid,
      });
    } else {
      const child = spawn(bin, args, { cwd: this.spec.cwd, env: this.spec.env });
      this.child = child;
      this._pid = child.pid ?? null;
      this.childSpawnedAt = Date.now();
      activeProcess = child;

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => this.handleLine(child, line, 0));
      child.stderr.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
      });
      child.on('error', (err) => this.onProcessClose(child, null, null, `agy failed to start: ${err.message}`));
      child.on('close', (code, signal) => this.onProcessClose(child, code, signal, null));
    }

    const handshakeTimeoutMs =
      this.spec.handshakeTimeoutMs ?? AgySession.DEFAULT_HANDSHAKE_TIMEOUT_MS;

    let sessionRes: Record<string, unknown> | null;
    let desiredAppend: string | null = null;
    try {
      const initRes = await this.rpcWithTimeout(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'pocketagent', version: '1.0.0' },
        },
        handshakeTimeoutMs,
      );
      this._supportsSystemPromptAppend = hasAgySystemPromptAppendCapability(initRes);
      desiredAppend = this.desiredSystemPromptAppend();

      const isResume = this._agentSessionId !== null;
      const openParams: Record<string, unknown> = isResume
        ? { sessionId: this._agentSessionId, cwd: this.spec.cwd, mcpServers: [] }
        : { cwd: this.spec.cwd, mcpServers: [] };
      if (desiredAppend !== null) {
        openParams._meta = buildSystemPromptAppendMeta(desiredAppend);
      }

      sessionRes = (await this.rpcWithTimeout(
        isResume ? 'session/resume' : 'session/new',
        openParams,
        handshakeTimeoutMs,
      )) as Record<string, unknown> | null;
    } catch (err) {
      this.killProcessNow(activeProcess);
      throw err;
    }
    this.appliedSystemPromptAppend = desiredAppend;

    const sessionId =
      isRecord(sessionRes) && typeof sessionRes.sessionId === 'string'
        ? sessionRes.sessionId
        : this._agentSessionId;
    if (sessionId) {
      this._agentSessionId = sessionId;
    }

    const models = isRecord(sessionRes) ? normalizeAgyAcpModels(sessionRes.models) : [];
    if (models.length > 0) {
      this._availableModels = models;
      this.emitEvent({ kind: 'models_available', models });
    }

    const modes = isRecord(sessionRes) ? normalizeAgyAcpModes(sessionRes.modes) : [];
    if (modes.length > 0) {
      this._availableModes = modes;
      this.emitEvent({ kind: 'modes_available', modes });
    }

    const currentModelId =
      isRecord(sessionRes) && isRecord(sessionRes.models) && typeof sessionRes.models.currentModelId === 'string'
        ? sessionRes.models.currentModelId
        : null;
    if (currentModelId) {
      this._currentModel = currentModelId;
    }
    const currentModeId =
      isRecord(sessionRes) && isRecord(sessionRes.modes) && typeof sessionRes.modes.currentModeId === 'string'
        ? sessionRes.modes.currentModeId
        : null;

    if (this._desiredModel && this._agentSessionId && this._desiredModel !== currentModelId) {
      try {
        await this.rpc('session/set_model', {
          sessionId: this._agentSessionId,
          modelId: this._desiredModel,
        });
        this._currentModel = this._desiredModel;
        this.emitEvent({ kind: 'model_changed', model: this._desiredModel });
      } catch (err) {
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: `Failed to set initial model (${this._desiredModel}): ${errText(err)}`,
        });
      }
    } else if (this._desiredModel) {
      this._currentModel = this._desiredModel;
      this.emitEvent({ kind: 'model_changed', model: this._desiredModel });
    }

    if (this._desiredMode && this._agentSessionId && this._desiredMode !== currentModeId) {
      try {
        await this.rpcWithTimeout(
          'session/set_mode',
          {
            sessionId: this._agentSessionId,
            modeId: this._desiredMode,
          },
          handshakeTimeoutMs,
        );
        this.applyModeState(this._desiredMode, false);
      } catch (err) {
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: `Failed to set initial mode (${this._desiredMode}): ${errText(err)}`,
        });
        this._desiredMode = currentModeId;
        if (currentModeId) {
          this.applyModeState(currentModeId, isRespawn);
        }
      }
    } else if (currentModeId) {
      this.applyModeState(currentModeId, false);
    }

    this.notifyHeldStateChanged();

    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this._agentSessionId,
      model: this._desiredModel ?? currentModelId,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: this.spec.skipPermissions
        ? 'always-proceed'
        : (this._currentMode ?? currentModeId ?? 'default'),
    });
  }

  private desiredSystemPromptAppend(): string | null {
    if (!this._supportsSystemPromptAppend) return null;
    return this.spec.shouldAppendSpokenSummary?.() ? SPOKEN_SUMMARY_INSTRUCTION : null;
  }

  /**
   * Re-apply `_meta.antigravity.systemPrompt.append` on the existing `agy acp`
   * process between turns (PA-185).
   *
   * Verified live against `agy acp` v1.5.14:
   * - OFF → ON: same-process `session/resume` with `_meta` (~3 ms, no
   *   `session/close`) activates the append immediately and preserves running
   *   background `run_command` processes.
   * - ON → OFF: same-process `session/resume` without `session/close` leaves
   *   the prior append active (even with `append: ""`), so clearing requires
   *   `session/close` + `session/resume` omitting `_meta` (~3–4 ms, no process
   *   respawn, no server-restart `SYSTEM_MESSAGE` in `transcript.jsonl`). The
   *   caller must only pass `closeFirst = true` when `inFlightToolCalls.size === 0`
   *   so background commands are never terminated.
   */
  private async reopenSessionForSystemPrompt(
    append: string | null,
    closeFirst: boolean,
  ): Promise<void> {
    if (!this.hasLiveProcess() || !this._agentSessionId) return;
    const handshakeTimeoutMs =
      this.spec.handshakeTimeoutMs ?? AgySession.DEFAULT_HANDSHAKE_TIMEOUT_MS;

    if (closeFirst) {
      await this.rpcWithTimeout(
        'session/close',
        { sessionId: this._agentSessionId },
        handshakeTimeoutMs,
      );
    }

    const resumeParams: Record<string, unknown> = {
      sessionId: this._agentSessionId,
      cwd: this.spec.cwd,
      mcpServers: [],
    };
    if (append !== null) {
      resumeParams._meta = buildSystemPromptAppendMeta(append);
    }

    const resumeRes = (await this.rpcWithTimeout(
      'session/resume',
      resumeParams,
      handshakeTimeoutMs,
    )) as Record<string, unknown> | null;
    this.appliedSystemPromptAppend = append;
    this.notifyHeldStateChanged();

    const currentModelId =
      isRecord(resumeRes) && isRecord(resumeRes.models) && typeof resumeRes.models.currentModelId === 'string'
        ? resumeRes.models.currentModelId
        : null;
    if (currentModelId) {
      this._currentModel = currentModelId;
    }
    if (this._desiredModel && this._agentSessionId && this._desiredModel !== currentModelId) {
      try {
        await this.rpcWithTimeout(
          'session/set_model',
          { sessionId: this._agentSessionId, modelId: this._desiredModel },
          handshakeTimeoutMs,
        );
        this._currentModel = this._desiredModel;
      } catch (err) {
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: `Failed to restore model (${this._desiredModel}): ${errText(err)}`,
        });
      }
    }

    const currentModeId =
      isRecord(resumeRes) && isRecord(resumeRes.modes) && typeof resumeRes.modes.currentModeId === 'string'
        ? resumeRes.modes.currentModeId
        : null;
    if (this._desiredMode && this._agentSessionId && this._desiredMode !== currentModeId) {
      try {
        await this.rpcWithTimeout(
          'session/set_mode',
          { sessionId: this._agentSessionId, modeId: this._desiredMode },
          handshakeTimeoutMs,
        );
      } catch (err) {
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: `Failed to restore mode (${this._desiredMode}): ${errText(err)}`,
        });
      }
    }
  }

  /**
   * Commit a confirmed mode transition, latching `_everAutoApprovedByMode`
   * when the mode auto-approves beyond `default` and deduplicating against
   * `current_mode_update` notifications that race with `session/set_mode`.
   */
  private applyModeState(mode: string, notifyStatus: boolean): void {
    const trimmed = mode.trim();
    if (!trimmed) return;
    if (isAutoApprovingAgentMode(trimmed)) {
      this._everAutoApprovedByMode = true;
    }
    if (this._currentMode === trimmed) return;
    this._currentMode = trimmed;
    this._desiredMode = trimmed;
    this.notifyHeldStateChanged();
    this.emitEvent({ kind: 'mode_changed', mode: trimmed });
    if (notifyStatus && this._status === 'running') {
      this.emit('status', this._status);
    }
  }

  /**
   * Switch the active operating mode live via ACP `session/set_mode` — no
   * process recycle needed, so any background tasks remain untouched.
   */
  async setModeWithResult(
    mode: string,
  ): Promise<{ ok: true; mode: string } | { ok: false; error: string }> {
    if (!this.isAlive()) {
      return { ok: false, error: 'Session is not running.' };
    }
    const trimmed = mode.trim();
    if (!trimmed) {
      return { ok: false, error: 'Mode name is required.' };
    }
    if (
      this._availableModes.length > 0 &&
      !this._availableModes.some((m) => m.id === trimmed)
    ) {
      return { ok: false, error: `Unknown agy mode: ${trimmed}` };
    }
    if (this.hasLiveProcess() && this._agentSessionId) {
      try {
        await this.rpc('session/set_mode', {
          sessionId: this._agentSessionId,
          modeId: trimmed,
        });
      } catch (err) {
        return { ok: false, error: `Failed to switch mode to ${trimmed}: ${errText(err)}` };
      }
    }
    this.applyModeState(trimmed, true);
    return { ok: true, mode: trimmed };
  }

  async setMode(mode: string): Promise<void> {
    if (!this.isAlive()) return;
    if (!mode.trim()) return;
    const result = await this.setModeWithResult(mode);
    if (!result.ok) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: result.error,
      });
    }
  }

  /**
   * Switch the active model live via ACP `session/set_model` — no process
   * recycle needed, so any background tasks remain untouched.
   */
  async setModelWithResult(
    model: string,
  ): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
    if (!this.isAlive()) {
      return { ok: false, error: 'Session is not running.' };
    }
    const trimmed = model.trim();
    if (!trimmed) {
      return { ok: false, error: 'Model id is required.' };
    }
    this._desiredModel = trimmed;
    if (this.hasLiveProcess() && this._agentSessionId) {
      try {
        await this.rpc('session/set_model', {
          sessionId: this._agentSessionId,
          modelId: trimmed,
        });
      } catch (err) {
        return { ok: false, error: `Failed to switch model to ${trimmed}: ${errText(err)}` };
      }
    }
    this._currentModel = trimmed;
    this.notifyHeldStateChanged();
    this.emitEvent({ kind: 'model_changed', model: trimmed });
    return { ok: true, model: trimmed };
  }

  async setModel(model: string): Promise<void> {
    if (!this.isAlive()) return;
    const result = await this.setModelWithResult(model);
    if (!result.ok) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: result.error,
      });
    }
  }

  /**
   * No-op: `agy acp` has no live "bypass all" mode — `--dangerously-skip-permissions`
   * is a spawn-time flag only (same posture as terminal sessions).
   */
  applyGlobalSkipPermissions(_enabled: boolean): Promise<void> {
    return Promise.resolve();
  }

  private emitBackgroundCommandsIfChanged(): void {
    const key = this.backgroundCommands.join('\0');
    if (key === this.lastNotifiedBackgroundCommands) return;
    this.lastNotifiedBackgroundCommands = key;
    if (!this.closed && this._status === 'running') {
      this.emit('status', this._status);
    }
  }

  private setStatus(status: SessionStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.emit('status', status);
  }

  private setBusy(busy: boolean): void {
    if (this._busy === busy) return;
    this._busy = busy;
    this._busySince = busy ? Date.now() : null;
    this.emit('busy', busy);
    if (!busy) {
      this.emit('idle');
    }
  }

  /** PA-199: append a visible notice into this live session's transcript stream. */
  emitNotice(level: 'info' | 'warn' | 'error', text: string): void {
    this.emitEvent({ kind: 'notice', level, text });
  }

  /** PA-232: emit a server-side local slash command event into the live stream and replay buffer. */
  emitLocalEvent(event: AgentEvent): void {
    this.emitEvent(event);
  }

  /**
   * Recompute `busy` from every active signal: a draining prompt queue, an
   * active prompt RPC, an in-flight background tool call, a parked permission
   * request, or a reactive post-background wakeup still running/settling.
   */
  private updateBusy(): void {
    const busy =
      !this.closed &&
      (this.draining ||
        this.activeTurn !== null ||
        this.inFlightToolCalls.size > 0 ||
        this.pending.size > 0 ||
        this.reactivePhase !== 'idle' ||
        this.reactiveTimer !== null);
    this.setBusy(busy);
  }

  private killProcessNow(proc: ChildProcessWithoutNullStreams | JsonRpcHolderProcess): void {
    if (proc instanceof JsonRpcHolderProcess) {
      if (this.holderProc === proc) {
        this.holderProc = null;
      }
      try {
        proc.endStdin();
      } catch {
        /* already gone */
      }
      try {
        proc.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      const killer = setTimeout(() => {
        try {
          if (!proc.exited) proc.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 1000);
      killer.unref?.();
      return;
    }

    if (this.child === proc) {
      this.child = null;
    }
    try {
      proc.stdin.end();
    } catch {
      /* already gone */
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    const killer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, 1000);
    killer.unref?.();
  }

  private emitEvent(event: AgentEvent): void {
    if (event.kind === 'turn_complete' && this.hasPendingQuestion()) {
      this.heldQuestionTurnComplete = event;
      this.syncPersistedQuestionTurnComplete();
      return;
    }
    const entry = this.buffer.append(event);
    this.emit('event', entry.seq, entry.event);
  }

  private syncPersistedQuestionTurnComplete(): void {
    if (!this.spec.holder) return;
    let changed = false;
    for (const [key, item] of this.persistedControlItems) {
      if (item.kind === 'question') {
        this.persistedControlItems.set(key, {
          ...item,
          heldQuestionTurnComplete: this.heldQuestionTurnComplete,
        });
        changed = true;
      }
    }
    if (changed) this.notifyPendingControlItemsChanged();
  }

  // ---- JSON-RPC transport ---------------------------------------------------

  private writeJson(payload: unknown): void {
    if (this.holderProc) {
      this.holderProc.writeLine(JSON.stringify(payload));
      return;
    }
    if (!this.child) throw new Error('agy ACP process is not running');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private rpc(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.hasLiveProcess()) {
        reject(new Error('agy ACP process is not running'));
        return;
      }
      const id = this.nextRpcId++;
      this.pendingRpc.set(id, { method, resolve, reject });
      if (this.holderProc) {
        this.outboundInFlight.set(id, { id, method, startedAt: Date.now() });
        this.notifyHeldStateChanged();
      }
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pendingRpc.delete(id);
        if (this.outboundInFlight.delete(id)) this.notifyHeldStateChanged();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rpcWithTimeout(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.hasLiveProcess()) {
        reject(new Error('agy ACP process is not running'));
        return;
      }
      const id = this.nextRpcId++;
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) {
          if (this.outboundInFlight.delete(id)) this.notifyHeldStateChanged();
          reject(new Error(`Timed out waiting for agy ACP ${method} after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      if (this.holderProc) {
        this.outboundInFlight.set(id, { id, method, startedAt: Date.now() });
        this.notifyHeldStateChanged();
      }
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        if (this.outboundInFlight.delete(id)) this.notifyHeldStateChanged();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleLine(
    proc: ChildProcessWithoutNullStreams | JsonRpcHolderProcess,
    line: string,
    seq: number,
  ): boolean {
    if (this.closed) return false;
    if (proc instanceof JsonRpcHolderProcess) {
      if (proc !== this.holderProc) return false;
    } else if (proc !== this.child) {
      return false;
    }
    const trimmed = line.trim();
    if (!trimmed) return false;
    this._lastActivityAt = Date.now();

    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return false; // Never let one malformed line take down the session.
    }
    if (!isRecord(msg)) return false;

    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : null;

    // 1. Server-initiated JSON-RPC request (e.g. `session/request_permission`).
    if (hasId && method !== null) {
      const rpcId = typeof msg.id === 'number' || typeof msg.id === 'string' ? msg.id : String(msg.id);
      if (method === 'session/request_permission') {
        this.handlePermissionRequest(rpcId, msg.params, seq);
      } else {
        try {
          this.writeJson({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32601, message: `Unsupported client method: ${method}` },
          });
        } catch {
          /* pipe already closed */
        }
      }
      return true;
    }

    // 2. Response to one of our JSON-RPC requests.
    if (hasId && typeof msg.id === 'number') {
      const hadOutbound = this.outboundInFlight.delete(msg.id);
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        this.pendingRpc.delete(msg.id);
        if (hadOutbound) this.notifyHeldStateChanged();
        if (isRecord(msg.error)) {
          const errMsg =
            typeof msg.error.message === 'string' && msg.error.message.trim()
              ? msg.error.message.trim()
              : `ACP ${pending.method} error`;
          pending.reject(new Error(errMsg));
        } else {
          pending.resolve(msg.result);
        }
        return true;
      }

      // PA-291: Match a late reply to an outbound request that was in flight
      // across a PocketAgent restart (never re-sent).
      const recovered = this.recoveredOutboundInFlight.get(msg.id);
      if (recovered) {
        this.recoveredOutboundInFlight.delete(msg.id);
        this.notifyHeldStateChanged();
        if (recovered.method === 'session/prompt' && this.reattachedPromptRpcId === msg.id) {
          this.handleReattachedPromptReply(recovered, msg);
        } else if (isRecord(msg.error)) {
          const errMsg =
            typeof msg.error.message === 'string' && msg.error.message.trim()
              ? msg.error.message.trim()
              : `ACP ${recovered.method} error`;
          this.emitEvent({
            kind: 'notice',
            level: 'warn',
            text: `Previous ${recovered.method} request failed: ${errMsg}`,
          });
        }
        return true;
      }
      if (hadOutbound) this.notifyHeldStateChanged();
      return false;
    }

    // 3. Server notification (e.g. `session/update`).
    if (method === 'session/update' && isRecord(msg.params)) {
      const update = msg.params.update;
      this.handleSessionUpdate(update);
      const kind = isRecord(update) && typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
      return kind === 'tool_call' || kind === 'tool_call_update' || kind === 'current_mode_update';
    }
    return false;
  }

  private handleReattachedPromptReply(
    recovered: AgyOutboundRequest,
    msg: Record<string, unknown>,
  ): void {
    const turn = this.activeTurn ?? {
      prompt: { text: '' },
      attempt: 0,
      startedAt: recovered.startedAt,
      interrupted: Boolean(recovered.interrupted),
    };
    this.reattachedPromptRpcId = null;
    const resolveDone = this.resolveReattachedPrompt;
    this.resolveReattachedPrompt = null;
    this.reattachedPromptDone = null;

    if (isRecord(msg.error)) {
      const errMsg =
        typeof msg.error.message === 'string' && msg.error.message.trim()
          ? msg.error.message.trim()
          : 'ACP session/prompt error';
      if (this.activeTurn === turn) this.activeTurn = null;
      this.inFlightToolCalls.clear();
      this.clearReactiveTimer();
      this.reactivePhase = 'idle';
      this.pendingTurnComplete = null;
      this.emitBackgroundCommandsIfChanged();
      this.flushStreamedThought();
      this.flushStreamedText();
      if (isAgyQuotaError(errMsg)) {
        this.emitEvent({
          kind: 'rate_limit',
          provider: 'agy',
          resetsAt: null,
          limitType: null,
          resetsAtLabel: null,
        });
      }
      if (!turn.interrupted) {
        this.emitEvent({ kind: 'notice', level: 'error', text: errMsg });
      }
      this.emitEvent({
        kind: 'turn_complete',
        stopReason: turn.interrupted ? 'cancelled' : 'ERROR',
        isError: !turn.interrupted,
        numTurns: null,
        durationMs: Date.now() - turn.startedAt,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        completedAt: Date.now(),
      });
      this.updateBusy();
      this.notifyHeldStateChanged();
      resolveDone?.();
      return;
    }

    this.completePromptTurn(turn, (msg.result ?? null) as Record<string, unknown> | null);
    this.updateBusy();
    this.notifyHeldStateChanged();
    resolveDone?.();
  }

  private handleSessionUpdate(update: unknown): void {
    if (!isRecord(update)) return;
    let askedQuestion: { callId: string; rawInput: Record<string, unknown> } | null = null;
    // Any frame is evidence agy is working; restart the owed-reaction bound.
    this.reactionOwedSince = null;
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    if (kind === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (title && title !== this._derivedTitle) {
        this._derivedTitle = title;
        this.emit('title', title);
      }
      return;
    }

    if (kind === 'current_mode_update') {
      const events = normalizeAgyAcpUpdate(update);
      for (const ev of events) {
        if (ev.kind === 'mode_changed') {
          this.applyModeState(ev.mode, true);
        }
      }
      return;
    }

    // Track in-flight tool calls and reactive post-background turns so `busy`
    // stays honest across both background execution and subsequent multi-step
    // reactive LLM inference gaps, and the UI / drain blockers can name which
    // background command is holding the session.
    if (kind === 'tool_call') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      const callKind = typeof update.kind === 'string' ? update.kind : null;
      const rawTitle =
        typeof update.title === 'string' && update.title.trim() ? update.title.trim() : null;
      const toolName = typeof update.name === 'string' && update.name ? update.name : null;
      const rawInput = isRecord(update.rawInput)
        ? update.rawInput
        : isRecord(update.args)
          ? update.args
          : {};
      const callTitle = rawTitle ?? (toolName ? summarizeAgyTool(toolName, rawInput) : null);
      if (callId) {
        this.inFlightToolCalls.set(callId, { kind: callKind, name: toolName, title: callTitle });
        this.notifyHeldStateChanged();
      }
      this.flushStreamedThought();
      this.flushStreamedText();
      if (!this.activeTurn) {
        this.clearReactiveTimer();
        this.reactivePhase = 'running_tool';
        this.emitBackgroundCommandsIfChanged();
      }
      this.updateBusy();
      // Raised after this update's own `tool_use` is out (below), the order a
      // Claude `AskUserQuestion` arrives in.
      if (toolName === 'ask_question' && callId) askedQuestion = { callId, rawInput };
    } else if (kind === 'tool_call_update') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      const status = typeof update.status === 'string' ? update.status : '';
      if (callId) {
        if (
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled' ||
          status === 'canceled' ||
          status === 'error'
        ) {
          this.inFlightToolCalls.delete(callId);
          this.notifyHeldStateChanged();
          if (!this.activeTurn) {
            this.emitBackgroundCommandsIfChanged();
            if (this.inFlightToolCalls.size > 0 || this.pending.size > 0) {
              this.clearReactiveTimer();
              if (this.reactivePhase === 'idle' || this.reactivePhase === 'settling') {
                this.reactivePhase = 'running_tool';
              }
            } else {
              // The background task or reactive tool just finished: `agy` now
              // invokes the LLM reactively, which can take 3-30+ seconds before
              // its first chunk or next tool_call. Never drop `busy` on a 500ms
              // timer here.
              this.enterAwaitingLlm();
            }
          }
          this.updateBusy();
        } else {
          const existing = this.inFlightToolCalls.get(callId);
          const nextTitle =
            typeof update.title === 'string' && update.title.trim() ? update.title.trim() : null;
          const nextName =
            typeof update.name === 'string' && update.name.trim() ? update.name.trim() : null;
          const nextKind =
            typeof update.kind === 'string' && update.kind.trim() ? update.kind.trim() : null;
          if (existing) {
            let changed = false;
            if (nextTitle && !existing.title) {
              existing.title = nextTitle;
              changed = true;
            }
            if (nextName && !existing.name) {
              existing.name = nextName;
              changed = true;
            }
            if (nextKind && !existing.kind) {
              existing.kind = nextKind;
              changed = true;
            }
            if (changed) {
              this.notifyHeldStateChanged();
              if (!this.activeTurn) this.emitBackgroundCommandsIfChanged();
            }
          }
        }
      }
    }

    const messageId = `agy_msg_${this.id}_${this.messageSeq}`;
    const thoughtId = `agy_thought_${this.id}_${this.thoughtSeq}`;

    let events: AgentEvent[];
    try {
      events = normalizeAgyAcpUpdate(update, { messageId, thoughtId });
    } catch {
      if (askedQuestion) this.raiseQuestion(askedQuestion.callId, askedQuestion.rawInput);
      return;
    }

    for (let event of events) {
      if (event.kind === 'text_delta' && this.questionEcho) {
        const echo = this.questionEcho;
        const next = echo.consumed + event.text;
        if (echo.expected.startsWith(next)) {
          echo.consumed = next;
          if (next === echo.expected) this.questionEcho = null;
          continue;
        }
        // Not the echo after all: show everything that was held back.
        this.questionEcho = null;
        event = { ...event, text: next };
      }
      if (event.kind === 'thinking_delta') {
        this.streamedThought += event.text;
        if (!this.activeTurn && this.inFlightToolCalls.size === 0 && this.pending.size === 0) {
          this.enterAwaitingLlm();
        }
      } else if (event.kind === 'text_delta') {
        this.flushStreamedThought();
        this.streamedText += event.text;
        if (!this.activeTurn && this.inFlightToolCalls.size === 0 && this.pending.size === 0) {
          // Fallback settle window for older/fixture agy builds that omit
          // `usage_update`; superseded by `reactiveSettleMs` once `usage_update`
          // arrives at the end of the LLM step.
          this.scheduleReactiveSettle(
            this.spec.reactiveFallbackFlushMs ?? AgySession.DEFAULT_REACTIVE_FALLBACK_FLUSH_MS,
          );
        }
      } else if (event.kind === 'context_usage') {
        // Verified live against agy acp v1.5.14: `usage_update` is emitted once
        // at the end of every LLM step, 2–15ms before any `tool_call` from that
        // step (or with nothing after it on a final reply). Ignore unrelated
        // `usage_update` frames when completely idle (e.g. from `session/set_mode`).
        if (
          !this.activeTurn &&
          this.reactivePhase !== 'idle' &&
          this.inFlightToolCalls.size === 0 &&
          this.pending.size === 0
        ) {
          this.scheduleReactiveSettle(
            this.spec.reactiveSettleMs ?? AgySession.DEFAULT_REACTIVE_SETTLE_MS,
          );
        }
      }
      this.emitEvent(event);
    }
    if (askedQuestion) this.raiseQuestion(askedQuestion.callId, askedQuestion.rawInput);
  }

  private enterAwaitingLlm(): void {
    this.clearReactiveTimer();
    this.reactivePhase = 'awaiting_llm';
    const watchdogMs =
      this.spec.reactiveLlmWatchdogMs ?? AgySession.DEFAULT_REACTIVE_LLM_WATCHDOG_MS;
    this.reactiveTimer = setTimeout(() => {
      this.reactiveTimer = null;
      if (!this.activeTurn && !this.closed && this.inFlightToolCalls.size === 0 && this.pending.size === 0) {
        this.finishReactiveTurn();
      } else {
        this.updateBusy();
      }
    }, watchdogMs);
    this.reactiveTimer.unref?.();
    this.updateBusy();
  }

  private scheduleReactiveSettle(delayMs: number): void {
    this.clearReactiveTimer();
    this.reactivePhase = 'settling';
    this.reactiveTimer = setTimeout(() => {
      this.reactiveTimer = null;
      this.trySettleReactiveTurn();
    }, delayMs);
    this.reactiveTimer.unref?.();
    this.updateBusy();
  }

  /**
   * The quiet window after a reactive step ended has elapsed. A quiet window is
   * not proof the reactive turn is over: if a background task finished while a
   * step was still generating, agy ends that stale step and only then starts
   * the step that reacts to the completion, which can take longer than the
   * window to emit anything (prod, 2026-11-30 — see `agy-wake-state.ts`). So
   * ask agy's own state first, and keep polling while it says a step is owed,
   * up to the same bound the silent-LLM watchdog uses.
   */
  private trySettleReactiveTurn(): void {
    if (this.activeTurn || this.closed || this.inFlightToolCalls.size > 0 || this.pending.size > 0) {
      this.updateBusy();
      return;
    }
    if (this.agyOwesReaction(true)) {
      const now = Date.now();
      this.reactionOwedSince ??= now;
      const boundMs = this.spec.reactiveLlmWatchdogMs ?? AgySession.DEFAULT_REACTIVE_LLM_WATCHDOG_MS;
      if (now - this.reactionOwedSince < boundMs) {
        this.reactivePhase = 'awaiting_llm';
        this.reactiveTimer = setTimeout(() => {
          this.reactiveTimer = null;
          this.trySettleReactiveTurn();
        }, this.spec.reactiveOwedPollMs ?? AgySession.DEFAULT_REACTIVE_OWED_POLL_MS);
        this.reactiveTimer.unref?.();
        this.updateBusy();
        return;
      }
    }
    this.finishReactiveTurn();
  }

  private agyOwesReaction(checkTranscript: boolean): boolean {
    const conversationId = this._agentSessionId;
    if (!conversationId) return false;
    return agyOwesReaction({
      brainDir: this.spec.agyBrainDir ?? defaultAgyBrainDir(this.spec.env.HOME),
      conversationId,
      sinceMs: this.childSpawnedAt,
      checkTranscript,
    });
  }

  private finishReactiveTurn(): void {
    this.clearReactiveTimer();
    this.reactivePhase = 'idle';
    this.flushStreamedThought();
    this.flushStreamedText();
    this.emitPendingTurnComplete();
    this.updateBusy();
    this.notifyHeldStateChanged();
  }

  private emitPendingTurnComplete(override?: { stopReason: string; isError: boolean }): void {
    const pending = this.pendingTurnComplete;
    if (!pending) return;
    this.pendingTurnComplete = null;
    this.emitEvent({
      kind: 'turn_complete',
      stopReason: override?.stopReason ?? pending.stopReason,
      isError: override?.isError ?? false,
      numTurns: 1,
      durationMs: Date.now() - pending.startedAt,
      costUsd: null,
      inputTokens: pending.inputTokens,
      outputTokens: pending.outputTokens,
      ...(pending.cacheReadTokens !== null ? { cacheReadTokens: pending.cacheReadTokens } : {}),
      ...(pending.cacheWriteTokens !== null ? { cacheWriteTokens: pending.cacheWriteTokens } : {}),
      completedAt: Date.now(),
    });
  }

  private clearReactiveTimer(): void {
    if (this.reactiveTimer) {
      clearTimeout(this.reactiveTimer);
      this.reactiveTimer = null;
    }
  }

  private flushStreamedThought(): void {
    if (!this.streamedThought) return;
    const text = this.streamedThought;
    const id = `agy_thought_${this.id}_${this.thoughtSeq++}`;
    this.streamedThought = '';
    this.emitEvent({ kind: 'thinking', id, text });
  }

  private flushStreamedText(): void {
    if (!this.streamedText) return;
    const text = this.streamedText;
    const id = `agy_msg_${this.id}_${this.messageSeq++}`;
    this.streamedText = '';
    this.emitEvent({ kind: 'text', id, text });
  }

  private onProcessClose(
    proc: ChildProcessWithoutNullStreams | JsonRpcHolderProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    startError: string | null,
  ): void {
    if (this.detachedForShutdown) return;
    if (proc instanceof JsonRpcHolderProcess) {
      if (proc !== this.holderProc) return;
      this.holderProc = null;
    } else {
      if (proc !== this.child) return;
      this.child = null;
    }
    this.appliedSystemPromptAppend = null;
    this.clearReactiveTimer();
    this.reactivePhase = 'idle';
    this.inFlightToolCalls.clear();
    this.outboundInFlight.clear();
    this.recoveredOutboundInFlight.clear();
    this.reattachedPromptRpcId = null;
    const resolveReattached = this.resolveReattachedPrompt;
    this.resolveReattachedPrompt = null;
    this.reattachedPromptDone = null;
    resolveReattached?.();
    this.emitBackgroundCommandsIfChanged();

    // Clear any parked permission sheets so the browser never keeps stale approvals.
    this.clearPendingPermissions();
    if (!this.activeTurn && !this.closed) {
      this.flushStreamedThought();
      this.flushStreamedText();
      this.emitPendingTurnComplete({ stopReason: 'ERROR', isError: true });
    } else {
      this.pendingTurnComplete = null;
    }
    this.updateBusy();

    const reason =
      startError ??
      (this.stderrTail.trim() ||
        (signal ? `agy exited on signal ${signal}` : `agy exited with code ${code ?? 'unknown'}`));

    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id);
      pending.reject(new Error(reason));
    }

    if (!this.activeTurn && !this.closed && !this.reattachingExited && this._status === 'running') {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text:
          startError ??
          'agy stopped between turns, so any background task it was still running has ended. The next prompt resumes the conversation.',
      });
    }
  }

  // ---- Conversation ---------------------------------------------------------

  /** Queue a user turn. Safe to call while a previous turn is still running. */
  prompt(text: string, image?: PromptImage): boolean {
    if (!this.isAlive()) return false;
    const wasBusy = this._busy;
    const startsNewTurn = this.startsNewTurnOnPrompt();
    this._lastActivityAt = Date.now();
    // agy reads the next prompt as the answer to a pending `ask_question`, so
    // a message typed into the chat answers it as surely as the card does.
    // The turn that asked is continued by this one, not finished: drop its
    // held `turn_complete` (and any deferred one) rather than settle a run on it.
    if (this.hasPendingQuestion()) {
      for (const [id, entry] of [...this.pending]) {
        if (!entry.question) continue;
        this.pending.delete(id);
        this.persistedControlItems.delete(`q:${entry.question.toolCallId}`);
        this.emitEvent({ kind: 'permission_resolved', id, decision: 'allow', message: null });
      }
      this.notifyPendingControlItemsChanged();
      this.questionEcho = null;
      this.heldQuestionTurnComplete = null;
      this.pendingTurnComplete = null;
      this.emit('permission', this.pendingPermissions());
    }
    this.setBusy(true);

    this.clearReactiveTimer();
    this.reactivePhase = 'idle';
    this.flushStreamedThought();
    this.flushStreamedText();
    this.emitPendingTurnComplete();
    // PA-199 (Round 9 R9-3): when agy was kept busy solely by background
    // commands / reactive phases after `end_turn` (`wasBusy && startsNewTurn`),
    // `setBusy(true)` does not fire `busy: false -> true`, even though this
    // prompt starts a brand-new turn. Emit `turn_started` AFTER settling the
    // prior turn's pending `turn_complete` so `SessionManager` records the new
    // turn's origin and clears finished trigger IDs.
    if (wasBusy && startsNewTurn) {
      this.emit('turn_started');
    }

    this.emitEvent({
      kind: 'user_prompt',
      id: crypto.randomBytes(6).toString('hex'),
      text,
      ...(image ? { image } : {}),
    });
    this.queue.push({ text, ...(image ? { image } : {}) });
    void this.drain();
    return true;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      // Wait for an in-flight pre-restart `session/prompt` to finish before
      // sending a newly queued prompt so two `session/prompt` RPCs never overlap.
      if (this.reattachedPromptDone) {
        await this.reattachedPromptDone;
      }
      while (!this.closed && this.queue.length > 0) {
        const next = this.queue.shift();
        if (!next) continue;
        await this.runTurn(next, 0);
      }
    } finally {
      this.draining = false;
      this.updateBusy();
    }
  }

  private async runTurn(prompt: QueuedPrompt, attempt: number): Promise<void> {
    if (this.closed) return;

    const emitStartFailure = (err: unknown): void => {
      this.emitEvent({ kind: 'notice', level: 'error', text: `Failed to run agy: ${errText(err)}` });
      this.emitEvent({
        kind: 'turn_complete',
        stopReason: 'ERROR',
        isError: true,
        numTurns: null,
        durationMs: null,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        completedAt: Date.now(),
      });
    };

    // Respawn and resume if the child died between turns (or has no session id).
    if (!this.hasLiveProcess() || !this._agentSessionId) {
      if (this.holderProc) this.killProcessNow(this.holderProc);
      if (this.child) this.killProcessNow(this.child);
      try {
        await this.spawnAndHandshake(true);
      } catch (err) {
        emitStartFailure(err);
        return;
      }
    }

    // PA-185: reconcile `_meta.antigravity.systemPrompt.append` between turns
    // whenever voice mode or `voiceSpokenSummaryEnabled` changed since the
    // session handle was opened. Older `agy` binaries that do not advertise
    // the capability fall back to idempotent per-prompt injection.
    let fallbackPromptAppend = false;
    if (this._supportsSystemPromptAppend && this.hasLiveProcess() && this._agentSessionId) {
      const desired = this.desiredSystemPromptAppend();
      if (desired !== this.appliedSystemPromptAppend) {
        if (desired !== null) {
          try {
            await this.reopenSessionForSystemPrompt(desired, false);
          } catch {
            if (this.inFlightToolCalls.size === 0 && !this.closed) {
              try {
                if (this.holderProc) this.killProcessNow(this.holderProc);
                if (this.child) this.killProcessNow(this.child);
                await this.spawnAndHandshake(true);
              } catch (err) {
                emitStartFailure(err);
                return;
              }
            } else {
              fallbackPromptAppend = true;
            }
          }
        } else if (this.inFlightToolCalls.size === 0) {
          try {
            await this.reopenSessionForSystemPrompt(null, true);
          } catch {
            if (!this.closed) {
              try {
                if (this.holderProc) this.killProcessNow(this.holderProc);
                if (this.child) this.killProcessNow(this.child);
                await this.spawnAndHandshake(true);
              } catch (err) {
                emitStartFailure(err);
                return;
              }
            }
          }
        }
        // When `desired === null` and `inFlightToolCalls.size > 0`, defer
        // `session/close` + `session/resume` until the background command
        // drains so we never terminate it. `VoiceTtsService` is already off
        // and `Transcript.tsx` strips `<speak>` unconditionally.
      }
    } else if (!this._supportsSystemPromptAppend && this.spec.shouldAppendSpokenSummary?.()) {
      fallbackPromptAppend = true;
    }

    if (this.closed) return;

    const turn: ActiveTurn = {
      prompt,
      attempt,
      startedAt: Date.now(),
      interrupted: false,
    };
    this.activeTurn = turn;
    this.emitBackgroundCommandsIfChanged();

    const contentBlocks: unknown[] = [];
    if (prompt.image) {
      contentBlocks.push({
        type: 'image',
        data: prompt.image.data,
        mimeType: prompt.image.mediaType,
      });
    }
    const textToSend = fallbackPromptAppend
      ? appendSpokenSummaryInstruction(prompt.text)
      : prompt.text;
    if (textToSend || contentBlocks.length === 0) {
      contentBlocks.push({ type: 'text', text: textToSend });
    }

    try {
      const res = (await this.rpc('session/prompt', {
        sessionId: this._agentSessionId,
        prompt: contentBlocks,
      })) as Record<string, unknown> | null;

      this.completePromptTurn(turn, res);
      this.notifyHeldStateChanged();
    } catch (err) {
      if (this.activeTurn === turn) this.activeTurn = null;
      // Clear any in-flight tool calls and reactive state on error/retry so
      // stale ids from a failed attempt can never strand `busy === true`.
      this.inFlightToolCalls.clear();
      this.clearReactiveTimer();
      this.reactivePhase = 'idle';
      this.pendingTurnComplete = null;
      this.emitBackgroundCommandsIfChanged();
      if (this.closed) return;

      const errorText = errText(err);
      const isRetryable =
        !turn.interrupted &&
        attempt < AgySession.MAX_TURN_RETRIES &&
        AgySession.TRANSIENT_ERROR_PATTERN.test(errorText);

      if (isRetryable) {
        // Discard partial output from the failed attempt before retrying.
        this.streamedThought = '';
        this.streamedText = '';
        const backoffMs =
          AgySession.RETRY_BACKOFF_MS[Math.min(attempt, AgySession.RETRY_BACKOFF_MS.length - 1)] ?? 1000;
        this.emitEvent({
          kind: 'notice',
          level: 'warn',
          text: `agy hit a transient error (${errorText}) — retrying (${attempt + 1}/${AgySession.MAX_TURN_RETRIES})…`,
        });
        const continued = await this.waitRetryBackoff(backoffMs);
        if (continued && !this.closed) {
          await this.runTurn(prompt, attempt + 1);
        }
        return;
      }

      this.flushStreamedThought();
      this.flushStreamedText();

      if (isAgyQuotaError(errorText)) {
        this.emitEvent({
          kind: 'rate_limit',
          provider: 'agy',
          resetsAt: null,
          limitType: null,
          resetsAtLabel: null,
        });
      }
      if (!turn.interrupted) {
        this.emitEvent({ kind: 'notice', level: 'error', text: errorText });
      }
      this.emitEvent({
        kind: 'turn_complete',
        stopReason: turn.interrupted ? 'cancelled' : 'ERROR',
        isError: !turn.interrupted,
        numTurns: null,
        durationMs: Date.now() - turn.startedAt,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        completedAt: Date.now(),
      });
    }
  }

  private completePromptTurn(turn: ActiveTurn, res: Record<string, unknown> | null): void {
    if (this.activeTurn === turn) this.activeTurn = null;
    // Only background-capable tool calls (`run_command`, `schedule`,
    // `invoke_subagent`, `run_workflow`) can genuinely outlive `end_turn`;
    // prune synchronous read/edit/search tools so a missing terminal update
    // can never strand `busy`.
    for (const [callId, entry] of [...this.inFlightToolCalls]) {
      if (!isBackgroundCapableToolCall(entry.kind, entry.name, entry.title)) {
        this.inFlightToolCalls.delete(callId);
      }
    }
    this.emitBackgroundCommandsIfChanged();
    this.flushStreamedThought();
    this.flushStreamedText();

    const stopReason =
      isRecord(res) && typeof res.stopReason === 'string' ? res.stopReason : 'end_turn';
    const usage = isRecord(res) && isRecord(res.usage) ? res.usage : null;
    const inputTokens = usage && typeof usage.inputTokens === 'number' ? usage.inputTokens : null;
    const outputTokens = usage && typeof usage.outputTokens === 'number' ? usage.outputTokens : null;
    const cacheReadTokens =
      usage && typeof usage.cachedReadTokens === 'number' && usage.cachedReadTokens > 0
        ? usage.cachedReadTokens
        : null;
    const cacheWriteTokens =
      usage && typeof usage.cachedWriteTokens === 'number' && usage.cachedWriteTokens > 0
        ? usage.cachedWriteTokens
        : null;

    // A background task that finished while this turn was still generating
    // leaves an unread wake in agy's mailbox: agy will run a reactive step
    // right after `end_turn`, in this tree, so the turn is not over either.
    const wakeOwed =
      stopReason !== 'cancelled' && this.inFlightToolCalls.size === 0 && this.agyOwesReaction(false);
    if ((this.inFlightToolCalls.size > 0 || wakeOwed) && stopReason !== 'cancelled') {
      this.clearReactiveTimer();
      this.reactivePhase = 'awaiting_background';
      this.pendingTurnComplete = {
        stopReason,
        startedAt: turn.startedAt,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      };
      if (this.inFlightToolCalls.size === 0) this.enterAwaitingLlm();
    } else {
      this.clearReactiveTimer();
      this.reactivePhase = 'idle';
      this.pendingTurnComplete = null;
      this.emitEvent({
        kind: 'turn_complete',
        stopReason,
        isError: false,
        numTurns: 1,
        durationMs: Date.now() - turn.startedAt,
        costUsd: null,
        inputTokens,
        outputTokens,
        ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== null ? { cacheWriteTokens } : {}),
        completedAt: Date.now(),
      });
    }
  }

  private waitRetryBackoff(backoffMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.cancelPendingRetry = null;
        resolve(true);
      }, backoffMs);
      timer.unref?.();
      this.cancelPendingRetry = () => {
        clearTimeout(timer);
        this.cancelPendingRetry = null;
        resolve(false);
      };
    });
  }

  async interrupt(): Promise<void> {
    if (this.cancelPendingRetry) {
      this.cancelPendingRetry();
      this.emitEvent({ kind: 'notice', level: 'info', text: 'Interrupted.' });
      return;
    }
    if (!this.hasLiveProcess() || !this._agentSessionId || (!this.activeTurn && !this._busy)) return;
    if (this.activeTurn) {
      this.activeTurn.interrupted = true;
    }

    // Cancel any parked permission requests and close their transcript cards cleanly.
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      if (entry.rpcId !== null) {
        this.persistedControlItems.delete(`p:${String(entry.rpcId)}`);
        try {
          this.writeJson({
            jsonrpc: '2.0',
            id: entry.rpcId,
            result: { outcome: { outcome: 'cancelled' } },
          });
        } catch {
          /* pipe already closed */
        }
      } else if (entry.question) {
        this.persistedControlItems.delete(`q:${entry.question.toolCallId}`);
      }
      this.emitEvent({
        kind: 'permission_resolved',
        id,
        decision: 'deny',
        message: 'Interrupted.',
      });
    }
    this.notifyPendingControlItemsChanged();
    this.emit('permission', this.pendingPermissions());
    this.questionEcho = null;
    this.releaseHeldQuestionTurnComplete();

    try {
      this.writeJson({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: this._agentSessionId },
      });
    } catch {
      /* pipe already closed */
    }
    this.inFlightToolCalls.clear();
    this.clearReactiveTimer();
    this.reactivePhase = 'idle';
    this.emitBackgroundCommandsIfChanged();
    if (!this.activeTurn) {
      this.flushStreamedThought();
      this.flushStreamedText();
      this.emitPendingTurnComplete({ stopReason: 'cancelled', isError: false });
    }
    this.updateBusy();
    this.emitEvent({ kind: 'notice', level: 'info', text: 'Interrupted.' });
  }

  // ---- Approvals ------------------------------------------------------------

  /**
   * Handle an incoming ACP `session/request_permission` request.
   *
   * Parks indefinitely until a human answers via `resolvePermission` — there is
   * no timeout by design, preserving PocketAgent's core invariant.
   */
  private handlePermissionRequest(rpcId: string | number, params: unknown, seq = 0): void {
    const rpcKey = String(rpcId);
    if (this.deliveredPermissionRpcIds.has(rpcKey)) {
      // Already re-injected on reattach; never double-raise the same approval.
      return;
    }
    this.deliveredPermissionRpcIds.add(rpcKey);

    const p = isRecord(params) ? params : {};
    const toolCall = isRecord(p.toolCall) ? p.toolCall : {};
    const toolName = typeof toolCall.name === 'string' && toolCall.name ? toolCall.name : 'tool';
    const input = isRecord(toolCall.rawInput)
      ? toolCall.rawInput
      : isRecord(toolCall.args)
        ? toolCall.args
        : {};

    let filePath = extractAgyPath(input);
    if (!filePath && Array.isArray(toolCall.locations)) {
      for (const loc of toolCall.locations) {
        if (isRecord(loc) && typeof loc.path === 'string' && loc.path) {
          filePath = loc.path;
          break;
        }
      }
    }

    const rawOptions = Array.isArray(p.options) ? p.options : [];
    const options: AcpPermissionOption[] = [];
    for (const raw of rawOptions) {
      if (isRecord(raw) && typeof raw.optionId === 'string' && raw.optionId) {
        options.push({
          optionId: raw.optionId,
          ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
          ...(typeof raw.kind === 'string' ? { kind: raw.kind } : {}),
        });
      }
    }

    const toolTitle = typeof toolCall.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : null;
    const id = crypto.randomBytes(8).toString('base64url');
    const event: PermissionRequestEvent = {
      kind: 'permission_request',
      id,
      toolName,
      input,
      title: toolTitle ? `Allow: ${toolTitle}?` : `Allow: ${summarizeAgyTool(toolName, input)}?`,
      displayName: null,
      filePath,
      reason: null,
      canAllowForSession: options.some((o) => o.kind === 'allow_always'),
      questions: null,
    };

    this.pending.set(id, { event, rpcId, options });
    this.persistedControlItems.set(`p:${rpcKey}`, {
      kind: 'permission',
      rpcId,
      params,
      seq,
    });
    this.notifyPendingControlItemsChanged();
    if (!this.activeTurn) {
      // Never arm or expire a reactive timer while parked on a human approval.
      this.clearReactiveTimer();
      if (this.reactivePhase === 'idle' || this.reactivePhase === 'settling') {
        this.reactivePhase = 'running_tool';
      }
    }
    this.updateBusy();
    this.emitEvent(event);
    this.emit('permission', this.pendingPermissions());
  }

  pendingPermissions(): PermissionRequestEvent[] {
    return [...this.pending.values()].map((entry) => entry.event);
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
    if (entry.question) {
      // An agy question has no RPC to answer: the answer is the next prompt,
      // shown in the transcript as the person's own message.
      return this.prompt(formatAgyQuestionAnswer(entry.question.items, decision, message, answer));
    }
    this.pending.delete(id);
    if (entry.rpcId !== null) {
      this.persistedControlItems.delete(`p:${String(entry.rpcId)}`);
      this.notifyPendingControlItemsChanged();
    }
    this._lastActivityAt = Date.now();
    if (
      !this.activeTurn &&
      this.pending.size === 0 &&
      this.inFlightToolCalls.size === 0 &&
      this.reactivePhase !== 'idle'
    ) {
      this.enterAwaitingLlm();
    } else {
      this.updateBusy();
    }

    const outcome = selectAcpPermissionOutcome(entry.options, decision);
    try {
      this.writeJson({
        jsonrpc: '2.0',
        id: entry.rpcId as string | number,
        result: { outcome },
      });
    } catch {
      /* child already exited */
    }

    this.emitEvent({
      kind: 'permission_resolved',
      id,
      decision,
      message: message ?? null,
    });
    this.emit('permission', this.pendingPermissions());
    return true;
  }

  private clearPendingPermissions(): void {
    if (this.pending.size === 0 && this.persistedControlItems.size === 0) return;
    this.pending.clear();
    if (this.persistedControlItems.size > 0) {
      this.persistedControlItems.clear();
      this.notifyPendingControlItemsChanged();
    }
    this.questionEcho = null;
    this.emit('permission', []);
    this.releaseHeldQuestionTurnComplete();
  }

  private hasPendingQuestion(): boolean {
    for (const entry of this.pending.values()) if (entry.question) return true;
    return false;
  }

  private releaseHeldQuestionTurnComplete(): void {
    const held = this.heldQuestionTurnComplete;
    if (!held || this.hasPendingQuestion()) return;
    this.heldQuestionTurnComplete = null;
    this.emitEvent(held);
  }

  /**
   * agy's `ask_question` has no interactive channel over ACP (measured, agy
   * acp 1.5.20, with and without --dangerously-skip-permissions, and with
   * elicitation advertised): the call is left `pending`, the questions are
   * streamed as plain text, and `session/prompt` ends. The next prompt is the
   * answer — agy then marks the call completed and carries on. So the question
   * is raised here as the same `permission_request` with `questions` that
   * Claude's `AskUserQuestion` produces: the existing question card, the amber
   * status dot, the "needs you" push and `awaiting_approval` for MCP all follow
   * unchanged, and the session holds its tree while it waits, with no timeout.
   */
  private raiseQuestion(
    toolCallId: string,
    input: Record<string, unknown>,
    opts: { suppressEcho?: boolean } = {},
  ): void {
    const items = parseAgyQuestions(input);
    if (!items) return;
    for (const entry of this.pending.values()) {
      if (entry.question?.toolCallId === toolCallId) return;
    }
    const id = crypto.randomBytes(8).toString('base64url');
    const event: PermissionRequestEvent = {
      kind: 'permission_request',
      id,
      toolName: 'ask_question',
      input,
      title:
        items.length > 1
          ? `${this.spec.agentDisplayName} has ${items.length} questions`
          : items[0]!.question,
      displayName: null,
      filePath: null,
      reason: null,
      canAllowForSession: false,
      questions: items,
    };
    this.pending.set(id, { event, rpcId: null, options: [], question: { toolCallId, items } });
    this.persistedControlItems.set(`q:${toolCallId}`, {
      kind: 'question',
      toolCallId,
      input,
      heldQuestionTurnComplete: this.heldQuestionTurnComplete,
    });
    this.notifyPendingControlItemsChanged();
    if (opts.suppressEcho !== false) {
      this.questionEcho = { expected: renderAgyQuestionEcho(items), consumed: '' };
    }
    if (!this.activeTurn) this.clearReactiveTimer();
    this.updateBusy();
    this.emitEvent(event);
    this.emit('permission', this.pendingPermissions());
  }

  // ---- Teardown -------------------------------------------------------------

  terminate(graceMs?: number): void {
    if (!this.isAlive()) return;
    this.closed = true;
    this.queue.length = 0;
    this.inFlightToolCalls.clear();
    this.clearReactiveTimer();
    this.reactivePhase = 'idle';
    this.pendingTurnComplete = null;
    this.clearPendingPermissions();
    this.updateBusy();
    this._endedAt = Date.now();
    this.setStatus('killed');

    if (this.cancelPendingRetry) {
      this.cancelPendingRetry();
    }

    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id);
      pending.reject(new Error('Session terminated'));
    }

    const effectiveGrace = graceMs && graceMs > 0 ? graceMs : 1500;
    const holderProc = this.holderProc;
    if (holderProc) {
      if (this._agentSessionId) {
        try {
          holderProc.writeLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id: this.nextRpcId++,
              method: 'session/close',
              params: { sessionId: this._agentSessionId },
            }),
          );
        } catch {
          /* already gone */
        }
      }
      try {
        holderProc.endStdin();
      } catch {
        /* already gone */
      }
      if (this.activeTurn) {
        holderProc.kill('SIGTERM');
        const killer = setTimeout(() => {
          if (this.holderProc === holderProc && !holderProc.exited) holderProc.kill('SIGKILL');
        }, effectiveGrace);
        killer.unref?.();
      } else {
        const termTimer = setTimeout(() => {
          if (this.holderProc === holderProc && !holderProc.exited) {
            holderProc.kill('SIGTERM');
            const killer = setTimeout(() => {
              if (this.holderProc === holderProc && !holderProc.exited) holderProc.kill('SIGKILL');
            }, effectiveGrace);
            killer.unref?.();
          }
        }, effectiveGrace);
        termTimer.unref?.();
      }
      return;
    }

    const child = this.child;
    if (!child) return;

    // Best-effort ACP `session/close` before closing stdin.
    if (this._agentSessionId) {
      try {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: this.nextRpcId++,
            method: 'session/close',
            params: { sessionId: this._agentSessionId },
          })}\n`,
        );
      } catch {
        /* already gone */
      }
    }

    try {
      child.stdin.end();
    } catch {
      /* already gone */
    }

    if (this.activeTurn) {
      child.kill('SIGTERM');
      const killer = setTimeout(() => {
        if (this.child === child) child.kill('SIGKILL');
      }, effectiveGrace);
      killer.unref?.();
    } else {
      const termTimer = setTimeout(() => {
        if (this.child === child) {
          child.kill('SIGTERM');
          const killer = setTimeout(() => {
            if (this.child === child) child.kill('SIGKILL');
          }, effectiveGrace);
          killer.unref?.();
        }
      }, effectiveGrace);
      termTimer.unref?.();
    }
  }

  detachProcess(): void {
    if (this.holderProc) {
      this.detachedForShutdown = true;
      this.closed = true;
      this.queue.length = 0;
      this.clearReactiveTimer();
      this.notifyHeldStateChanged();
      const proc = this.holderProc;
      this.holderProc = null;
      proc.detach();
      return;
    }
    this.terminate();
  }

  dispose(): void {
    this.closed = true;
    this.queue.length = 0;
    this.clearReactiveTimer();
    this.reactivePhase = 'idle';
    this.pendingTurnComplete = null;
    if (this.detachedForShutdown) {
      // PA-291: Detaching for server restart must preserve persisted pending
      // control items (permissions & ask_question) in SQLite so the next
      // PocketAgent process re-raises them on the same held agy process.
      this.pending.clear();
      this.questionEcho = null;
      this.heldQuestionTurnComplete = null;
    } else {
      this.clearPendingPermissions();
    }
    this.removeAllListeners();
  }

  /** No-op: idle hints are a terminal-only heuristic. */
  pollIdleHint(): void {}
}

function selectAcpPermissionOutcome(
  options: AcpPermissionOption[],
  decision: PermissionDecision,
): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  if (decision === 'deny') {
    const opt =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => o.kind?.startsWith('reject')) ??
      options.find((o) => o.optionId === 'deny');
    return opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' };
  }

  if (decision === 'allow_session') {
    const opt =
      options.find((o) => o.kind === 'allow_always') ??
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => o.kind?.startsWith('allow')) ??
      options.find((o) => o.optionId === 'allow');
    return opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' };
  }

  const opt =
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind?.startsWith('allow')) ??
    options.find((o) => o.optionId === 'allow');
  return opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' };
}

function hasAgySystemPromptAppendCapability(initRes: unknown): boolean {
  if (!isRecord(initRes)) return false;
  const caps = initRes.agentCapabilities;
  if (!isRecord(caps)) return false;
  const meta = caps._meta;
  if (!isRecord(meta)) return false;
  const antigravity = meta.antigravity;
  if (!isRecord(antigravity)) return false;
  const systemPrompt = antigravity.systemPrompt;
  if (!isRecord(systemPrompt)) return false;
  return systemPrompt.append === true;
}

function buildSystemPromptAppendMeta(append: string): Record<string, unknown> {
  return { antigravity: { systemPrompt: { append } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
