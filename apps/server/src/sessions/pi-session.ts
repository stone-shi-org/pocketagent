import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  PI_TERMINAL_ONLY_COMMANDS,
  parseSlashCommandInvocation,
  type AgentEvent,
  type EffortLevel,
  type ModelInfo,
  type PermissionRequestEvent,
  type SessionStatus,
  type TerminalOnlySlashCommand,
} from '@pocketagent/protocol';
import { AttachmentError, prepareSessionExportPath } from '../attachments/index.js';
import { EventBuffer } from '../terminal/event-buffer.js';
import { JsonRpcHolderProcess } from '../holder/index.js';
import {
  normalizePiEvent,
  normalizePiModels,
  normalizePiModelValue,
  normalizeSlashCommands,
  piHistoryEvents,
} from './normalize.js';
import type { StructuredSessionEvents } from './structured-session.js';

export interface PiOutboundRequest {
  id: string;
  method: string;
  sentAt: number;
}

export interface PiHeldState {
  nextRequestId: number;
  messageSeq: number;
  currentModel: string | null;
  currentThinkingLevel: string | null;
  outboundInFlight: PiOutboundRequest[];
}

export type PiHolderOptions =
  | {
      mode: 'spawn';
      socketPath: string;
      label: string;
      onSpawned?: (info: { holderProcessId: string; pid: number }) => void;
      onStateChanged?: (state: PiHeldState) => void;
      onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
    }
  | {
      mode: 'reattach';
      socketPath: string;
      holderProcessId: string;
      fromSeq: number;
      savedState: PiHeldState | null;
      initialStartedAt: number | null;
      initialBusySince: number | null;
      initialBusy: boolean;
      onStateChanged?: (state: PiHeldState) => void;
      onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
    };

const PI_READ_ONLY_COMMANDS = new Set<string>([
  'get_state',
  'get_messages',
  'get_commands',
  'get_available_models',
  'get_session_stats',
  'get_available_thinking_levels',
  'get_last_assistant_text',
]);

/** Documented pi thinking/reasoning levels (docs/rpc-commands.md). */
export const PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export interface PiSessionState {
  model: string | null;
  modelDisplayName: string | null;
  thinkingLevel: string | null;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode: string | null;
  followUpMode: string | null;
  sessionFile: string | null;
  sessionId: string | null;
  sessionName: string | null;
  autoCompactionEnabled: boolean | null;
  messageCount: number | null;
  pendingMessageCount: number | null;
}

export interface PiSessionStats {
  sessionFile: string | null;
  sessionId: string | null;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  contextUsage: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  } | null;
}

export type PiSetModelResult =
  | { ok: true; model: string }
  | { ok: false; error: string };

export type PiSetThinkingLevelResult =
  | { ok: true; level: string; requested: string; clamped: boolean }
  | { ok: false; error: string; availableLevels?: string[] };

export type PiCompactResult =
  | {
      ok: true;
      summary: string | null;
      tokensBefore: number | null;
      estimatedTokensAfter: number | null;
    }
  | { ok: false; error: string };

export type PiNewSessionResult =
  | { ok: true; sessionId: string; sessionFile: string | null }
  | { ok: false; cancelled?: boolean; error: string };

export type PiExportHtmlResult =
  | { ok: true; absPath: string; relPath: string; filename: string; size: number }
  | { ok: false; error: string };

export type PiLastAssistantTextResult =
  | { ok: true; text: string | null }
  | { ok: false; error: string };

export interface PiSessionSpec {
  id: string;
  title: string;
  agent: string;
  agentDisplayName: string;
  cwd: string;
  env: Record<string, string>;
  workspaceLabel: string;
  eventBufferBytes: number;
  createdAt: number;
  /** pi's own session id (a UUID pi assigns, or `--session-id` mints), to resume via `--session-id`. */
  resumeAgentSessionId?: string;
  /** Absolute path to the `pi` executable, when not on PATH. */
  executablePath?: string;
  /**
   * Model to switch to right after spawn, before any prompt is queued —
   * either an explicit per-session choice or the per-agent cached default
   * (see `SessionManager.create`'s shared `cachedDefaults` resolution).
   * Undefined means "whatever pi starts with", same as before this field
   * existed. Applied in `start()` via `setModel`, which supersedes
   * `reportCurrentModelAndEffort`'s own report for the same reason given on
   * that method's doc comment.
   */
  model?: string;
  /**
   * Same idea as `model`, for effort. Unlike `StructuredSessionSpec.effort`,
   * `null` here is not "reset to the model's own default" — pi has no such
   * reset (see `setEffort`'s doc comment) — so a `null` passed through here
   * produces the same "pick an explicit level instead" notice a live `null`
   * request would.
   */
  effort?: EffortLevel | null;
  /**
   * Always `true` — see `agents/pi.ts` for why. pi has no approval concept
   * anywhere, in any mode, by explicit design ("does not include a built-in
   * sandbox"), so unlike `OpencodeSessionSpec`/`CodexSessionSpec` this is not
   * a choice PocketAgent is making on the user's behalf.
   */
  skipPermissions: true;
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null for human/trigger sessions.
   */
  plannerChatId?: string | null;
  /** PA-291: Optional `pa-holder` lifecycle options for held pi RPC sessions. */
  holder?: PiHolderOptions;
}

interface CommandResponse {
  success: boolean;
  data?: unknown;
  error?: string;
}

/**
 * An agent driven through `pi --mode rpc`'s JSON protocol over stdin/stdout.
 *
 * `pi`'s RPC mode is a persistent per-session process, the same shape as
 * `StructuredSession` and `AgySession` (one process, fed prompts for the
 * session's whole life) rather than `OpencodeSession`/`CodexSession` (one
 * process shared across many sessions). There is no daemon to share, so this
 * class owns its child directly.
 *
 * Framing is newline-delimited JSON, split on bare `\n` only — pi's own RPC
 * docs call out that U+2028/U+2029 are valid inside JSON strings and a
 * generic line reader (including Node's `readline`) would wrongly split on
 * them, so this reads `stdout` manually instead of using `readline`.
 */
export class PiSession extends EventEmitter<StructuredSessionEvents> {
  readonly transport = 'structured' as const;
  readonly id: string;
  readonly spec: PiSessionSpec;
  readonly plannerChatId: string | null;
  readonly buffer: EventBuffer;
  readonly epoch: string;

  /** Generated once at construction — `--session-id` both creates (fresh) and attaches (resume) by that same id. Updated if `new_session` RPC starts a fresh pi session in-place. */
  private piSessionId: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private holderProc: JsonRpcHolderProcess | null = null;
  private _holderProcessId: string | null = null;
  private _pid: number | null = null;
  private stdoutBuffer = '';
  private nextRequestId = 1;
  private readonly pending = new Map<string, (response: CommandResponse) => void>();
  private readonly outboundInFlight = new Map<string, PiOutboundRequest>();
  private readonly recoveredOutboundInFlight = new Map<string, PiOutboundRequest>();
  private messageSeq = 0;
  private lastAssistant: { input: number | null; output: number | null; cost: number | null; stopReason: string | null } | null = null;
  /** Lowercased names/aliases returned by pi's `get_commands` (extensions, prompt templates, skills). */
  private readonly knownCommands = new Set<string>();
  private _availableModels: ModelInfo[] = [];
  private _currentModel: string | null = null;
  private _currentThinkingLevel: string | null = null;

  private _status: SessionStatus = 'starting';
  private _startedAt: number | null = null;
  private _endedAt: number | null = null;
  private _lastActivityAt: number | null = null;
  private _exitCode: number | null = null;
  private _exitSignal: number | null = null;
  private _startError: string | null = null;
  private _busy = false;
  /** See `busySince` getter. */
  private _busySince: number | null = null;

  constructor(spec: PiSessionSpec, epoch?: string) {
    super();
    this.id = spec.id;
    this.spec = spec;
    this.plannerChatId = spec.plannerChatId ?? null;
    this.buffer = new EventBuffer(spec.eventBufferBytes);
    this.epoch = epoch ?? crypto.randomBytes(8).toString('base64url');
    this.piSessionId = spec.resumeAgentSessionId ?? crypto.randomUUID();
  }

  // ---- Shared session surface ---------------------------------------------

  get status(): SessionStatus {
    return this._status;
  }
  // Unlike the other three structured engines, this one owns one real,
  // persistent process for the session's whole life, so — like `PtySession`
  // — it has an honest pid/exit status to report instead of a fixed `null`.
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
    return 'pi-rpc';
  }
  get survivesServerRestart(): boolean {
    return Boolean(this.spec.holder);
  }
  get agentSessionId(): string | null {
    return this.piSessionId;
  }
  get availableModels(): readonly ModelInfo[] {
    return this._availableModels;
  }
  get currentModel(): string | null {
    return this._currentModel;
  }
  get currentThinkingLevel(): string | null {
    return this._currentThinkingLevel;
  }
  get busy(): boolean {
    return this._busy;
  }
  /** PA-199 (Round 9 R9-3): pi starts a new turn on `prompt()` iff idle. */
  startsNewTurnOnPrompt(): boolean {
    return !this._busy;
  }
  /** See `StructuredSession.busySince`'s doc comment. */
  get busySince(): number | null {
    return this._busySince;
  }
  /** No bypass concept here: every session is already maximally (and permanently) bypassed. */
  get globalBypassActive(): boolean {
    return false;
  }
  /** No transcript store this server knows how to read; the fixed creation-time title stands. */
  get derivedTitle(): string | null {
    return null;
  }
  setDerivedTitle(_title: string): void {
    // No-op: see `derivedTitle`.
  }

  isAlive(): boolean {
    return this._status === 'starting' || this._status === 'running';
  }

  // ---- Lifecycle -------------------------------------------------------------

  async start(): Promise<void> {
    if (this.spec.holder?.mode === 'reattach') {
      await this.startReattached(this.spec.holder);
      return;
    }
    if (this.spec.holder?.mode === 'spawn') {
      await this.startHeldSpawn(this.spec.holder);
      return;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        this.spec.executablePath ?? 'pi',
        ['--mode', 'rpc', '--session-id', this.piSessionId],
        { cwd: this.spec.cwd, env: this.spec.env },
      );
    } catch (err) {
      this._startError = err instanceof Error ? err.message : String(err);
      this._endedAt = Date.now();
      this.setStatus('error');
      throw err;
    }

    // pi's RPC mode has no readiness handshake — the documented client
    // pattern just spawns and starts sending commands. This only waits long
    // enough to catch an immediate spawn failure (e.g. ENOENT), which Node
    // reports asynchronously via `error` rather than by throwing.
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onError = (err: Error): void => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        child.once('error', onError);
        setImmediate(() => {
          if (settled) return;
          settled = true;
          child.off('error', onError);
          resolve();
        });
      });
    } catch (err) {
      this._startError = err instanceof Error ? err.message : String(err);
      this._endedAt = Date.now();
      this.setStatus('error');
      throw err;
    }

    this.child = child;
    this._pid = child.pid ?? null;
    child.stdout.on('data', (chunk: Buffer) => this.handleChunk(chunk));
    let stderrTail = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });
    child.on('exit', (code, signal) => {
      this.child = null;
      this.handleProcessExit(code, signal, stderrTail);
    });

    await this.finishFreshStart();
  }

  private async startHeldSpawn(
    holderOpts: Extract<PiHolderOptions, { mode: 'spawn' }>,
  ): Promise<void> {
    let stderrTail = '';
    let holderProc: JsonRpcHolderProcess;
    try {
      holderProc = await JsonRpcHolderProcess.spawn(
        holderOpts.socketPath,
        {
          argv: [this.spec.executablePath ?? 'pi', '--mode', 'rpc', '--session-id', this.piSessionId],
          env: this.spec.env,
          cwd: this.spec.cwd,
          label: holderOpts.label,
        },
        {
          onStdoutLine: (line) => this.handleLine(line),
          onStderrText: (text) => {
            stderrTail = (stderrTail + text).slice(-4000);
          },
          onProcessedSeqChanged: (seq, flushOpts) =>
            holderOpts.onProcessedSeqChanged?.(seq, flushOpts),
          onExit: (code, signal) => {
            this.holderProc = null;
            this.handleProcessExit(code, signal, stderrTail);
          },
          onError: (err) => {
            this.holderProc = null;
            this.handleProcessExit(1, null, err.message);
          },
        },
      );
    } catch (err) {
      this._startError = err instanceof Error ? err.message : String(err);
      this._endedAt = Date.now();
      this.setStatus('error');
      throw err;
    }

    this.holderProc = holderProc;
    this._holderProcessId = holderProc.holderProcessId;
    this._pid = holderProc.pid;
    holderOpts.onSpawned?.({
      holderProcessId: holderProc.holderProcessId,
      pid: holderProc.pid,
    });
    this.notifyHeldStateChanged();

    await this.finishFreshStart();
  }

  private async startReattached(
    holderOpts: Extract<PiHolderOptions, { mode: 'reattach' }>,
  ): Promise<void> {
    const saved = holderOpts.savedState;
    let maxIdNum = saved?.nextRequestId ?? 1;
    for (const req of saved?.outboundInFlight ?? []) {
      this.recoveredOutboundInFlight.set(req.id, req);
      const m = /^pa_(\d+)$/.exec(req.id);
      if (m) maxIdNum = Math.max(maxIdNum, Number(m[1]) + 1);
    }
    this.nextRequestId = maxIdNum + 100;
    this.messageSeq = (saved?.messageSeq ?? 0) + 10;
    this._currentModel = saved?.currentModel ?? this.spec.model ?? null;
    this._currentThinkingLevel = saved?.currentThinkingLevel ?? (this.spec.effort ?? null);

    let stderrTail = '';
    const holderProc = await JsonRpcHolderProcess.attach(
      holderOpts.socketPath,
      holderOpts.holderProcessId,
      holderOpts.fromSeq,
      {
        onStdoutLine: (line) => this.handleLine(line),
        onStderrText: (text) => {
          stderrTail = (stderrTail + text).slice(-4000);
        },
        onProcessedSeqChanged: (seq, flushOpts) =>
          holderOpts.onProcessedSeqChanged?.(seq, flushOpts),
        onExit: (code, signal) => {
          this.holderProc = null;
          this.handleProcessExit(code, signal, stderrTail);
        },
        onError: (err) => {
          this.holderProc = null;
          this.handleProcessExit(1, null, err.message);
        },
      },
    );

    this.holderProc = holderProc;
    this._holderProcessId = holderProc.holderProcessId;
    this._pid = holderProc.pid;
    this._startedAt = holderOpts.initialStartedAt ?? Date.now();
    this._lastActivityAt = Date.now();
    this.setStatus('running');

    if (holderOpts.initialBusy && !holderProc.exitedBeforeAttach) {
      this._busy = true;
      this._busySince = holderOpts.initialBusySince ?? Date.now();
      this.emit('busy', true);
    }

    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this.piSessionId,
      model: this._currentModel,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: null,
    });
    if (this._currentModel) {
      this.emitEvent({ kind: 'model_changed', model: this._currentModel });
    }
    if (this._currentThinkingLevel) {
      this.emitEvent({ kind: 'effort_changed', effort: this._currentThinkingLevel });
    }

    await holderProc.drainReplay();
    this.notifyHeldStateChanged();

    if (this.isAlive()) {
      void this.fetchInitialCommands();
      void this.fetchInitialModels();
      void this.reconcileStateAfterReattach();
    }
  }

  private async reconcileStateAfterReattach(): Promise<void> {
    const state = await this.getState();
    if (!state.ok || !this.isAlive()) return;
    if (state.state.model && state.state.model !== this._currentModel) {
      this._currentModel = state.state.model;
      this.emitEvent({ kind: 'model_changed', model: state.state.model });
    }
    if (state.state.thinkingLevel && state.state.thinkingLevel !== this._currentThinkingLevel) {
      this._currentThinkingLevel = state.state.thinkingLevel;
      this.emitEvent({ kind: 'effort_changed', effort: state.state.thinkingLevel });
    }
    // If pi reports it is no longer streaming and we started busy from a stale
    // active_turns row whose turn_end was already processed before crash, clear busy.
    if (!state.state.isStreaming && this._busy) {
      this.setBusy(false);
    }
    this.notifyHeldStateChanged();
  }

  private async finishFreshStart(): Promise<void> {
    this._startedAt = Date.now();
    this._lastActivityAt = this._startedAt;
    this.setStatus('running');

    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this.piSessionId,
      model: null,
      cwd: this.spec.cwd,
      tools: [],
      // Always bypassed — see `agents/pi.ts` — but "default" reads more
      // honestly here than "bypassPermissions": pi never had a permission
      // mode to bypass in the first place.
      permissionMode: null,
    });

    if (this.spec.resumeAgentSessionId) {
      await this.fetchHistory();
    }

    void this.fetchInitialCommands();
    void this.fetchInitialModels();

    // Sequenced (not each fired independently) so `reportCurrentModelAndEffort`
    // — which round-trips its own RPC — cannot resolve in between an override
    // and its own `model_changed`/`effort_changed` and clobber the UI back to
    // whatever pi actually started with. Awaiting `get_state` last means it
    // always observes the *post-override* truth when an override ran, so it
    // is never skipped outright: a request for only one of model/effort still
    // needs the other axis reported from somewhere.
    void (async () => {
      if (this.spec.model) await this.setModel(this.spec.model);
      if (this.spec.effort !== undefined) await this.setEffort(this.spec.effort);
      if (!this.spec.model || this.spec.effort === undefined) {
        await this.reportCurrentModelAndEffort();
      }
    })();
  }

  private handleProcessExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): void {
    const failure: CommandResponse = { success: false, error: 'pi exited before this command completed.' };
    for (const resolve of this.pending.values()) resolve(failure);
    this.pending.clear();
    this.outboundInFlight.clear();
    this.recoveredOutboundInFlight.clear();
    if (!this.isAlive()) return; // Already ended via terminate().
    this._exitCode = code;
    this._exitSignal = signal ? 1 : null;
    this._endedAt = Date.now();
    this.setBusy(false);
    if (signal) {
      this.setStatus('killed');
    } else if (code === 0) {
      this.setStatus('exited');
    } else {
      this._startError = stderrTail.trim() || `pi exited with code ${code}`;
      this.emitEvent({ kind: 'notice', level: 'error', text: this._startError });
      this.setStatus('error');
    }
    this.emit('exit', this._exitCode, this._exitSignal);
  }

  private snapshotHeldState(): PiHeldState {
    return {
      nextRequestId: this.nextRequestId,
      messageSeq: this.messageSeq,
      currentModel: this._currentModel,
      currentThinkingLevel: this._currentThinkingLevel,
      outboundInFlight: [
        ...this.recoveredOutboundInFlight.values(),
        ...this.outboundInFlight.values(),
      ],
    };
  }

  private notifyHeldStateChanged(): void {
    this.spec.holder?.onStateChanged?.(this.snapshotHeldState());
  }

  /**
   * Backfill this resumed session's own prior conversation into its buffer,
   * via pi's own `get_messages` RPC (docs/rpc.md: "Get all messages in the
   * conversation") — see normalize.ts's `piHistoryEvents` doc comment for the
   * shape and what it does and does not reconstruct. Awaited — unlike
   * `fetchInitialCommands`/`fetchInitialModels`/`reportCurrentModelAndEffort`
   * below — so every history event lands in the buffer, in order, before this
   * session is usable: the WebSocket layer replays the buffer in append
   * order, and a live turn's own events must never interleave with
   * backfilled ones.
   */
  private async fetchHistory(): Promise<void> {
    const res = await this.sendCommand('get_messages');
    if (!res.success || !isRecord(res.data)) return;
    try {
      for (const event of piHistoryEvents(res.data.messages)) this.emitEvent(event);
    } catch {
      // A resumed session without its backstory still works.
    }
  }

  /**
   * Learn pi's command list for the picker via its own `get_commands` RPC
   * (docs/rpc.md: "Get available commands (extension commands, prompt
   * templates, and skills). These can be invoked via the `prompt` command by
   * prefixing with `/`.") — a genuine side-channel query, not a prompt, so
   * unlike `AgySession`'s `/help` probe this has no conversation-visible
   * shape to suppress in the first place. Best-effort: a failure here just
   * means no picker, never a broken session.
   *
   * `get_commands` intentionally excludes pi's built-in TUI commands because
   * sending them via `prompt` would treat them as plain chat text. PA-236
   * exposes RPC-backed built-ins (`/model`, `/thinking`, `/compact`, `/new`,
   * `/session`, `/stats`, `/export`, `/copy`) through PocketAgent's shared
   * local-command registry and marks TUI-only ones (`/settings`, `/hotkeys`,
   * `/theme`, …) in `TERMINAL_ONLY_COMMANDS_BY_AGENT.pi`.
   */
  private async fetchInitialCommands(): Promise<void> {
    const res = await this.sendCommand('get_commands');
    if (!res.success || !isRecord(res.data)) return;
    const commands = normalizeSlashCommands(res.data.commands, 'pi');
    this.knownCommands.clear();
    for (const cmd of commands) {
      this.knownCommands.add(cmd.name.toLowerCase());
      for (const alias of cmd.aliases) this.knownCommands.add(alias.toLowerCase());
    }
    this.emitEvent({ kind: 'commands_available', commands });
  }

  /** Fetch the model catalog for the picker, via pi's own `get_available_models` RPC (docs/rpc.md). Best-effort, same discipline as `fetchInitialCommands`. */
  private async fetchInitialModels(): Promise<void> {
    const res = await this.sendCommand('get_available_models');
    if (!res.success || !isRecord(res.data)) return;
    const models = normalizePiModels(res.data.models);
    this._availableModels = models;
    if (models.length > 0) this.emitEvent({ kind: 'models_available', models });
  }

  /**
   * Report the model/effort pi actually started with, via `get_state`
   * (docs/rpc.md) — unlike the other three structured sessions, this is not
   * folded into `session_started`: that event already fired synchronously in
   * `start()` before this RPC round trip could resolve, and every other field
   * on it comes from the spawn args, not a query. Reusing `model_changed`/
   * `effort_changed` to report it is not quite literal ("changed" from what?)
   * but is exactly the update the composer needs to apply, and both events
   * are already REPLACE-semantics in the UI reducer either way.
   */
  private async reportCurrentModelAndEffort(): Promise<void> {
    const res = await this.sendCommand('get_state');
    if (!res.success || !isRecord(res.data)) return;
    const model = normalizePiModelValue(res.data.model);
    if (model) {
      this._currentModel = model;
      this.emitEvent({ kind: 'model_changed', model });
    }
    if (typeof res.data.thinkingLevel === 'string' && res.data.thinkingLevel) {
      this._currentThinkingLevel = res.data.thinkingLevel;
      this.emitEvent({ kind: 'effort_changed', effort: res.data.thinkingLevel });
    }
  }

  /**
   * Switch the model this session uses, via pi's own `set_model` RPC
   * (docs/rpc.md: `{type: 'set_model', provider, modelId}`, confirmed live
   * v0.84.1 and v1.8.0). Returns a structured result for PA-236's `/model`
   * local command while `setModel` preserves the `Promise<void>` session
   * surface expected by WebSocket `model` frames.
   */
  async setModelWithResult(model: string): Promise<PiSetModelResult> {
    if (!this.isAlive()) {
      return { ok: false, error: 'pi session is not running.' };
    }
    const slash = model.indexOf('/');
    if (slash < 0) {
      const error = `expected "provider/id", got "${model}".`;
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch model: ${error}`,
      });
      return { ok: false, error };
    }
    const res = await this.sendCommand('set_model', {
      provider: model.slice(0, slash),
      modelId: model.slice(slash + 1),
    });
    if (!res.success) {
      const error = res.error ?? 'unknown error';
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch model: ${error}`,
      });
      return { ok: false, error };
    }
    this._currentModel = model;
    this.notifyHeldStateChanged();
    this.emitEvent({ kind: 'model_changed', model });
    return { ok: true, model };
  }

  async setModel(model: string): Promise<void> {
    await this.setModelWithResult(model);
  }

  /**
   * Switch the reasoning/thinking level, via pi's own `set_thinking_level`
   * RPC (docs/rpc.md, confirmed live v0.84.1 and v1.8.0). `null` (the
   * composer's "Default" option) has nothing to map onto: pi's levels are
   * `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`,
   * and there is no documented "clear the override" call — `"off"` is a real,
   * distinct level (no reasoning at all), not a synonym for "whatever the model
   * defaults to". Rather than silently guess one, this reports that there is
   * nothing to do, the same way a real RPC failure would be reported.
   */
  async setEffort(effort: string | null): Promise<void> {
    if (!this.isAlive()) return;
    if (effort === null) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: 'pi has no "reset to default" effort — pick an explicit level instead.',
      });
      return;
    }
    const res = await this.sendCommand('set_thinking_level', { level: effort });
    if (!res.success) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch effort: ${res.error ?? 'unknown error'}`,
      });
      return;
    }
    this._currentThinkingLevel = effort;
    this.notifyHeldStateChanged();
    this.emitEvent({ kind: 'effort_changed', effort });
  }

  // ---- PA-236: RPC-backed built-in local commands ---------------------------

  /** Query pi's `get_state` RPC (docs/rpc-commands.md). */
  async getState(): Promise<{ ok: true; state: PiSessionState } | { ok: false; error: string }> {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    const res = await this.sendCommand('get_state');
    if (!res.success || !isRecord(res.data)) {
      return { ok: false, error: res.error ?? 'Failed to read pi session state.' };
    }
    const d = res.data;
    const rawModel = isRecord(d.model) ? d.model : null;
    const model = normalizePiModelValue(rawModel);
    const modelDisplayName =
      rawModel && typeof rawModel.name === 'string' && rawModel.name.trim()
        ? rawModel.name.trim()
        : null;
    const thinkingLevel =
      typeof d.thinkingLevel === 'string' && d.thinkingLevel ? d.thinkingLevel : null;
    if (model) this._currentModel = model;
    if (thinkingLevel) this._currentThinkingLevel = thinkingLevel;
    return {
      ok: true,
      state: {
        model,
        modelDisplayName,
        thinkingLevel,
        isStreaming: d.isStreaming === true,
        isCompacting: d.isCompacting === true,
        steeringMode: typeof d.steeringMode === 'string' ? d.steeringMode : null,
        followUpMode: typeof d.followUpMode === 'string' ? d.followUpMode : null,
        sessionFile: typeof d.sessionFile === 'string' ? d.sessionFile : null,
        sessionId: typeof d.sessionId === 'string' ? d.sessionId : null,
        sessionName:
          typeof d.sessionName === 'string' && d.sessionName.trim() ? d.sessionName.trim() : null,
        autoCompactionEnabled:
          typeof d.autoCompactionEnabled === 'boolean' ? d.autoCompactionEnabled : null,
        messageCount: typeof d.messageCount === 'number' ? d.messageCount : null,
        pendingMessageCount:
          typeof d.pendingMessageCount === 'number' ? d.pendingMessageCount : null,
      },
    };
  }

  /** Query pi's `get_session_stats` RPC (docs/rpc-commands.md). */
  async getSessionStats(): Promise<
    { ok: true; stats: PiSessionStats } | { ok: false; error: string }
  > {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    const res = await this.sendCommand('get_session_stats');
    if (!res.success || !isRecord(res.data)) {
      return { ok: false, error: res.error ?? 'Failed to read pi session statistics.' };
    }
    const d = res.data;
    const tokensRaw = isRecord(d.tokens) ? d.tokens : {};
    const ctxRaw = isRecord(d.contextUsage) ? d.contextUsage : null;
    return {
      ok: true,
      stats: {
        sessionFile: typeof d.sessionFile === 'string' ? d.sessionFile : null,
        sessionId: typeof d.sessionId === 'string' ? d.sessionId : null,
        userMessages: numOrZero(d.userMessages),
        assistantMessages: numOrZero(d.assistantMessages),
        toolCalls: numOrZero(d.toolCalls),
        toolResults: numOrZero(d.toolResults),
        totalMessages: numOrZero(d.totalMessages),
        tokens: {
          input: numOrZero(tokensRaw.input),
          output: numOrZero(tokensRaw.output),
          cacheRead: numOrZero(tokensRaw.cacheRead),
          cacheWrite: numOrZero(tokensRaw.cacheWrite),
          total: numOrZero(tokensRaw.total),
        },
        cost: numOrZero(d.cost),
        contextUsage:
          ctxRaw && typeof ctxRaw.contextWindow === 'number'
            ? {
                tokens: typeof ctxRaw.tokens === 'number' ? ctxRaw.tokens : null,
                contextWindow: ctxRaw.contextWindow,
                percent: typeof ctxRaw.percent === 'number' ? ctxRaw.percent : null,
              }
            : null,
      },
    };
  }

  /** Query pi's `get_available_thinking_levels` RPC (docs/rpc-commands.md). */
  async getAvailableThinkingLevels(): Promise<string[] | null> {
    if (!this.isAlive()) return null;
    const res = await this.sendCommand('get_available_thinking_levels');
    if (!res.success || !isRecord(res.data) || !Array.isArray(res.data.levels)) {
      return null;
    }
    const levels = res.data.levels.filter((l): l is string => typeof l === 'string' && l.length > 0);
    return levels.length > 0 ? levels : null;
  }

  /**
   * Validate and set pi's thinking level via `set_thinking_level` (PA-236).
   *
   * Live probing against pi v1.8.0 showed `set_thinking_level` returns
   * `success: true` even for unknown strings or levels unsupported by the
   * current model (silently clamping instead). We validate against
   * `get_available_thinking_levels` (or the documented level list) and read
   * back `get_state` so the user gets an honest answer.
   */
  async setThinkingLevel(rawLevel: string): Promise<PiSetThinkingLevelResult> {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    const requested = rawLevel.trim().toLowerCase();
    if (!requested) {
      return { ok: false, error: 'Thinking level is required.' };
    }
    const available = await this.getAvailableThinkingLevels();
    const allowed = available ?? [...PI_THINKING_LEVELS];
    if (!allowed.includes(requested)) {
      return {
        ok: false,
        error: `Unsupported thinking level "${requested}". Available for current model: ${allowed.join(', ')}.`,
        availableLevels: allowed,
      };
    }
    const res = await this.sendCommand('set_thinking_level', { level: requested });
    if (!res.success) {
      return {
        ok: false,
        error: res.error ?? 'Failed to switch thinking level.',
        availableLevels: allowed,
      };
    }
    const state = await this.getState();
    const effective =
      state.ok && state.state.thinkingLevel ? state.state.thinkingLevel : requested;
    this._currentThinkingLevel = effective;
    this.emitEvent({ kind: 'effort_changed', effort: effective });
    return {
      ok: true,
      level: effective,
      requested,
      clamped: effective !== requested,
    };
  }

  /** Trigger manual compaction via pi's `compact` RPC (docs/rpc-commands.md). */
  async compactSession(customInstructions = ''): Promise<PiCompactResult> {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    const trimmed = customInstructions.trim();
    const res = await this.sendCommand(
      'compact',
      trimmed ? { customInstructions: trimmed } : {},
    );
    if (!res.success) {
      return { ok: false, error: res.error ?? 'Compaction failed.' };
    }
    const data = isRecord(res.data) ? res.data : {};
    return {
      ok: true,
      summary: typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : null,
      tokensBefore: typeof data.tokensBefore === 'number' ? data.tokensBefore : null,
      estimatedTokensAfter:
        typeof data.estimatedTokensAfter === 'number' ? data.estimatedTokensAfter : null,
    };
  }

  /**
   * Start a fresh session inside the running pi RPC process via `new_session`
   * (docs/rpc-commands.md), refreshing `piSessionId` from `get_state` and
   * emitting `session_started` so `SessionManager` persists the new id.
   *
   * Note: in the PocketAgent web UI, `/new` starts a brand-new PocketAgent
   * session (`POST /api/sessions`) so the previous chat stays intact in the
   * sidebar; this method backs raw WS/server `/new` invocations and tests.
   */
  async newSession(): Promise<PiNewSessionResult> {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    const res = await this.sendCommand('new_session');
    if (!res.success) {
      return { ok: false, error: res.error ?? 'Failed to start a new pi session.' };
    }
    if (isRecord(res.data) && res.data.cancelled === true) {
      return {
        ok: false,
        cancelled: true,
        error: 'Starting a new session was cancelled by a pi extension.',
      };
    }
    const state = await this.getState();
    if (state.ok && state.state.sessionId) {
      this.piSessionId = state.state.sessionId;
    }
    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this.piSessionId,
      model: this._currentModel,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: null,
    });
    return {
      ok: true,
      sessionId: this.piSessionId,
      sessionFile: state.ok ? state.state.sessionFile : null,
    };
  }

  /**
   * Export the current pi session as HTML via `export_html` RPC into
   * `<cwd>/.pocketagent/attachments/` (PA-236).
   */
  async exportHtml(filenameArg = ''): Promise<PiExportHtmlResult> {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    let dest: { absPath: string; relPath: string; filename: string; realDir: string };
    try {
      dest = prepareSessionExportPath(this.spec.cwd, filenameArg);
    } catch (err) {
      if (err instanceof AttachmentError) {
        return { ok: false, error: err.message };
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not prepare export destination.',
      };
    }

    const res = await this.sendCommand('export_html', { outputPath: dest.absPath });
    if (!res.success) {
      return { ok: false, error: res.error ?? 'HTML export failed.' };
    }

    // Verify pi actually wrote a regular file inside the prepared attachments directory.
    try {
      const stat = fs.lstatSync(dest.absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, error: 'Exported file is not a regular file.' };
      }
      const realFile = fs.realpathSync(dest.absPath);
      if (path.dirname(realFile) !== dest.realDir) {
        return { ok: false, error: 'Exported file landed outside the attachments directory.' };
      }
      return {
        ok: true,
        absPath: realFile,
        relPath: dest.relPath,
        filename: dest.filename,
        size: stat.size,
      };
    } catch {
      return { ok: false, error: 'pi reported export success, but the HTML file was not written.' };
    }
  }

  /** Fetch the last assistant reply text via pi's `get_last_assistant_text` RPC (docs/rpc-commands.md). */
  async getLastAssistantText(): Promise<PiLastAssistantTextResult> {
    if (!this.isAlive()) return { ok: false, error: 'pi session is not running.' };
    const res = await this.sendCommand('get_last_assistant_text');
    if (!res.success) {
      return { ok: false, error: res.error ?? 'Failed to read last assistant message.' };
    }
    const text =
      isRecord(res.data) && typeof res.data.text === 'string' && res.data.text.length > 0
        ? res.data.text
        : null;
    return { ok: true, text };
  }

  private handleChunk(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf('\n')) >= 0) {
      let line = this.stdoutBuffer.slice(0, idx);
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.handleLine(line);
    }
  }

  private handleLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return false; // Never let one malformed line take down the session.
    }
    if (!isRecord(message)) return false;
    this._lastActivityAt = Date.now();

    if (message.type === 'response' && typeof message.id === 'string') {
      const hadOutbound = this.outboundInFlight.delete(message.id);
      const resolve = this.pending.get(message.id);
      if (resolve) {
        this.pending.delete(message.id);
        if (hadOutbound) this.notifyHeldStateChanged();
        resolve(message as unknown as CommandResponse);
        return hadOutbound;
      }
      // PA-291: Match a late reply to an outbound request sent before PA restarted.
      const recovered = this.recoveredOutboundInFlight.get(message.id);
      if (recovered) {
        this.recoveredOutboundInFlight.delete(message.id);
        this.notifyHeldStateChanged();
        const resp = message as unknown as CommandResponse;
        if (recovered.method === 'prompt' && !resp.success) {
          this.setBusy(false);
          this.emitEvent({
            kind: 'notice',
            level: 'error',
            text: `Failed to send the prompt: ${resp.error ?? 'unknown error'}`,
          });
        }
        return true;
      }
      if (hadOutbound) this.notifyHeldStateChanged();
      return false;
    }

    if (message.type === 'message_start') this.messageSeq++;
    if (message.type === 'message_end') this.captureAssistantUsage(message);

    let immediateFlush = false;
    for (const event of normalizePiEventSafe(message, this.messageSeq)) {
      if (event.kind === 'turn_complete') {
        immediateFlush = true;
        this.setBusy(false);
        this.emitEvent(this.lastAssistant ? { ...event, ...this.usageFields() } : event);
        this.lastAssistant = null;
        this.notifyHeldStateChanged();
        continue;
      }
      this.emitEvent(event);
    }
    return immediateFlush;
  }

  private captureAssistantUsage(message: Record<string, unknown>): void {
    const inner = message.message;
    if (!isRecord(inner) || inner.role !== 'assistant') return;
    const usage = isRecord(inner.usage) ? inner.usage : {};
    const cost = isRecord(usage.cost) ? usage.cost : {};
    this.lastAssistant = {
      input: typeof usage.input === 'number' ? usage.input : null,
      output: typeof usage.output === 'number' ? usage.output : null,
      cost: typeof cost.total === 'number' ? cost.total : null,
      stopReason: typeof inner.stopReason === 'string' ? inner.stopReason : null,
    };
  }

  private usageFields(): { costUsd: number | null; inputTokens: number | null; outputTokens: number | null; isError: boolean; stopReason: string | null } {
    const a = this.lastAssistant;
    const stopReason = a?.stopReason ?? null;
    return {
      costUsd: a?.cost ?? null,
      inputTokens: a?.input ?? null,
      outputTokens: a?.output ?? null,
      isError: stopReason === 'error' || stopReason === 'aborted',
      stopReason,
    };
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
    if (!busy) this.emit('idle');
  }

  private sendCommand(type: string, params: Record<string, unknown> = {}): Promise<CommandResponse> {
    const id = `pa_${this.nextRequestId++}`;
    return new Promise((resolve) => {
      if (this.holderProc) {
        this.outboundInFlight.set(id, { id, method: type, sentAt: Date.now() });
        if (!PI_READ_ONLY_COMMANDS.has(type)) {
          this.notifyHeldStateChanged();
        }
        this.pending.set(id, resolve);
        try {
          this.holderProc.writeLine(JSON.stringify({ id, type, ...params }));
        } catch {
          this.pending.delete(id);
          this.outboundInFlight.delete(id);
          this.notifyHeldStateChanged();
          resolve({ success: false, error: 'pi is not running.' });
        }
        return;
      }
      if (!this.child) {
        resolve({ success: false, error: 'pi is not running.' });
        return;
      }
      this.pending.set(id, resolve);
      this.child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n');
    });
  }

  // ---- Conversation ------------------------------------------------------------

  prompt(text: string): boolean {
    if (!this.isAlive()) return false;
    this._lastActivityAt = Date.now();

    // PA-236: Defense-in-depth guard so pi built-in commands (RPC-backed or
    // terminal-only) NEVER reach pi's `prompt` RPC as plain chat text even
    // when `PiSession.prompt()` is called directly outside `ws/index.ts`'s
    // `ServerLocalCommandRegistry` intercept. Commands advertised by
    // `get_commands` (extensions, prompt templates, skills) still pass through.
    const parsed = parseSlashCommandInvocation(text);
    if (parsed && !this.knownCommands.has(parsed.name)) {
      if (this.dispatchDirectBuiltinCommand(parsed.name, parsed.args)) {
        return true;
      }
      const termOnly = findPiTerminalOnlyCommand(parsed.name);
      if (termOnly) {
        const reason = termOnly.reason ? ` (${termOnly.reason})` : '';
        this.emitEvent({
          kind: 'notice',
          level: 'info',
          text: `/${termOnly.name} is only available in pi’s interactive terminal UI${reason}.`,
        });
        return true;
      }
    }

    this.setBusy(true);
    this.emitEvent({ kind: 'user_prompt', id: crypto.randomBytes(6).toString('hex'), text });

    void this.sendCommand('prompt', { message: text }).then((res) => {
      if (!res.success) {
        this.setBusy(false);
        this.emitEvent({
          kind: 'notice',
          level: 'error',
          text: `Failed to send the prompt: ${res.error ?? 'unknown error'}`,
        });
      }
    });
    return true;
  }

  /**
   * Direct-prompt defense-in-depth dispatcher for PA-236's RPC-backed pi
   * built-in slash commands (`/model`, `/thinking`, `/compact`, `/new`,
   * `/session`, `/stats`, `/export`, `/copy`).
   */
  private dispatchDirectBuiltinCommand(name: string, args: string): boolean {
    const emitOutput = (text: string): void => {
      this.emitEvent({
        kind: 'command_output',
        id: `pi_cmd_${crypto.randomBytes(6).toString('hex')}`,
        text,
      });
    };
    switch (name) {
      case 'model':
      case 'models': {
        const arg = args.trim();
        if (arg) {
          const exact = this._availableModels.find(
            (m) =>
              m.value.toLowerCase() === arg.toLowerCase() ||
              m.displayName.toLowerCase() === arg.toLowerCase(),
          );
          const target = exact?.value ?? (arg.includes('/') ? arg : null);
          if (target) {
            void this.setModelWithResult(target).then((res) => {
              if (res.ok) emitOutput(`Switched model to \`${res.model}\`.`);
            });
            return true;
          }
        }
        emitOutput(
          this._currentModel
            ? `Current model: \`${this._currentModel}\`. Run \`/model <provider/model>\` or use PocketAgent’s model picker.`
            : 'Run `/model <provider/model>` or use PocketAgent’s model picker.',
        );
        return true;
      }
      case 'thinking': {
        const arg = args.trim();
        if (!arg) {
          void Promise.all([this.getState(), this.getAvailableThinkingLevels()]).then(
            ([state, levels]) => {
              const current = state.ok ? state.state.thinkingLevel ?? 'unknown' : 'unknown';
              const list = (levels ?? [...PI_THINKING_LEVELS]).map((l) => `\`${l}\``).join(', ');
              emitOutput(
                `Current thinking level: \`${current}\`.\nAvailable levels: ${list}.\nRun \`/thinking <level>\` to switch.`,
              );
            },
          );
        } else {
          void this.setThinkingLevel(arg).then((res) => {
            if (!res.ok) {
              this.emitEvent({ kind: 'notice', level: 'warn', text: `/thinking failed: ${res.error}` });
            } else {
              emitOutput(`Thinking level set to \`${res.level}\`.`);
            }
          });
        }
        return true;
      }
      case 'compact':
        void this.compactSession(args).then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/compact failed: ${res.error}` });
          } else {
            emitOutput('Compacted pi session context.');
          }
        });
        return true;
      case 'new':
        void this.newSession().then((res) => {
          if (!res.ok) {
            this.emitEvent({
              kind: 'notice',
              level: res.cancelled ? 'info' : 'error',
              text: res.cancelled ? res.error : `/new failed: ${res.error}`,
            });
          } else {
            emitOutput(`Started a new pi session (\`${res.sessionId}\`).`);
          }
        });
        return true;
      case 'session':
        void this.getState().then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/session failed: ${res.error}` });
          } else {
            emitOutput(
              `Session \`${res.state.sessionId ?? this.piSessionId}\` — model \`${res.state.model ?? 'none'}\`, thinking \`${res.state.thinkingLevel ?? 'off'}\`, messages: ${res.state.messageCount ?? 0}.`,
            );
          }
        });
        return true;
      case 'stats':
        void this.getSessionStats().then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/stats failed: ${res.error}` });
          } else {
            emitOutput(
              `Messages: ${res.stats.totalMessages} · Tokens: ${res.stats.tokens.total.toLocaleString()} · Cost: $${res.stats.cost.toFixed(4)}`,
            );
          }
        });
        return true;
      case 'export':
        void this.exportHtml(args).then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/export failed: ${res.error}` });
          } else {
            emitOutput(`Exported HTML transcript to \`${res.relPath}\`.`);
          }
        });
        return true;
      case 'copy':
        void this.getLastAssistantText().then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/copy failed: ${res.error}` });
          } else if (!res.text) {
            emitOutput('No assistant reply available to copy yet.');
          } else {
            emitOutput(res.text);
          }
        });
        return true;
      default:
        return false;
    }
  }

  async interrupt(): Promise<void> {
    const res = await this.sendCommand('abort');
    if (res.success) {
      this.emitEvent({ kind: 'notice', level: 'info', text: 'Interrupted.' });
    } else {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Interrupt failed: ${res.error ?? 'unknown error'}`,
      });
    }
  }

  /** No-op: there has never been anything pending to drain — see `pendingPermissions`. */
  applyGlobalSkipPermissions(_enabled: boolean): Promise<void> {
    return Promise.resolve();
  }

  // ---- Approvals -----------------------------------------------------------------
  //
  // pi has no approval concept anywhere (see `agents/pi.ts`), so there is
  // never anything pending here. These exist only so `PiSession` is
  // structurally interchangeable with the other three wherever the manager
  // and the WebSocket layer narrow on `transport === 'structured'`.

  pendingPermissions(): PermissionRequestEvent[] {
    return [];
  }

  resolvePermission(): boolean {
    return false;
  }

  // ---- Teardown --------------------------------------------------------------------

  terminate(graceMs?: number): void {
    if (!this.isAlive()) return;
    this._endedAt = Date.now();
    this.setStatus('killed');

    const holderProc = this.holderProc;
    if (holderProc) {
      holderProc.kill('SIGTERM');
      if (graceMs && graceMs > 0) {
        const killer = setTimeout(() => {
          if (this.holderProc === holderProc && !holderProc.exited) {
            holderProc.kill('SIGKILL');
          }
        }, graceMs);
        killer.unref?.();
      }
      return;
    }

    const child = this.child;
    if (!child) return;
    child.kill('SIGTERM');
    if (graceMs && graceMs > 0) {
      const killer = setTimeout(() => {
        if (this.child === child) child.kill('SIGKILL');
      }, graceMs);
      killer.unref?.();
    }
  }

  detachProcess(): void {
    if (this.holderProc) {
      this.notifyHeldStateChanged();
      const proc = this.holderProc;
      this.holderProc = null;
      proc.detach();
      return;
    }
    this.terminate();
  }

  dispose(): void {
    this.pending.clear();
    this.removeAllListeners();
  }

  /** No-op: idle hints are a terminal-only heuristic. */
  pollIdleHint(): void {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function findPiTerminalOnlyCommand(token: string): TerminalOnlySlashCommand | null {
  const lower = token.toLowerCase();
  for (const entry of PI_TERMINAL_ONLY_COMMANDS) {
    if (entry.name.toLowerCase() === lower) return entry;
    if (entry.aliases?.some((a) => a.toLowerCase() === lower)) return entry;
  }
  return null;
}

/** Never let one malformed pi payload kill the session's event handling. */
function normalizePiEventSafe(message: unknown, messageSeq: number): AgentEvent[] {
  try {
    return normalizePiEvent(message, messageSeq);
  } catch {
    return [];
  }
}
