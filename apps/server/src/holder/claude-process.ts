import { EventEmitter } from 'node:events';
import { PassThrough, Writable, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { HolderOutputEvent } from './protocol.js';
import { HolderSpawnedProcess } from './spawned-process.js';

/** Prefix for `pa-holder` process labels owned by PocketAgent sessions. */
export const HOLDER_SESSION_LABEL_PREFIX = 'pa:session:';

export function holderLabelForSession(sessionId: string): string {
  return `${HOLDER_SESSION_LABEL_PREFIX}${sessionId}`;
}

export function sessionIdFromHolderLabel(label: string | null | undefined): string | null {
  if (!label || !label.startsWith(HOLDER_SESSION_LABEL_PREFIX)) return null;
  const id = label.slice(HOLDER_SESSION_LABEL_PREFIX.length);
  return id.length > 0 ? id : null;
}

export interface PersistedControlRequest {
  requestId: string;
  seq: number;
  line: string;
}

export interface ClaudeHolderProcessCallbacks {
  onSpawned?: (info: { holderProcessId: string; pid: number }) => void;
  onInitReply?: (reply: Record<string, unknown>) => void;
  onPendingControlRequestsChanged?: (pending: PersistedControlRequest[]) => void;
  onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
}

export interface ClaudeHolderSpawnOptions {
  label: string;
  timeoutMs?: number;
  callbacks?: ClaudeHolderProcessCallbacks;
}

export interface ClaudeHolderReattachOptions {
  fromSeq: number;
  savedInitReply: Record<string, unknown>;
  persistedControlRequests: PersistedControlRequest[];
  timeoutMs?: number;
  callbacks?: ClaudeHolderProcessCallbacks;
}

interface PendingPumpItem {
  seq: number;
  uuid: string | null;
  type: string;
}

/**
 * Strip `POCKETAGENT_*` variables as defense-in-depth before forwarding an SDK
 * spawn environment over the holder socket.
 */
function sanitizeSpawnEnv(
  env: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.toUpperCase().startsWith('POCKETAGENT_')) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Message types consumed internally by `@anthropic-ai/claude-agent-sdk`'s
 * `Query.readMessages()` and never yielded to `StructuredSession.pump()`.
 */
function isSdkInternalMessageType(type: unknown): boolean {
  return (
    type === 'control_response' ||
    type === 'control_request' ||
    type === 'control_cancel_request' ||
    type === 'keep_alive' ||
    type === 'transcript_mirror'
  );
}

/**
 * PA-290: Claude Agent SDK `SpawnedProcess` shim backed by `pa-holder`.
 *
 * Implements the handshake shim proven in PA-288 on top of PA-289's
 * protocol-agnostic `HolderSpawnedProcess`:
 * - **Spawn mode:** launches Claude inside `pa-holder`, captures the CLI's
 *   `initialize` `control_response`, persists unanswered CLI `control_request`s
 *   (e.g. `can_use_tool`) immediately, and advances `processedSeq` only after
 *   `EventBuffer` has processed each line via `ackMessage()`.
 * - **Reattach mode:** answers the new SDK's `initialize` from the saved reply
 *   without forwarding it to the CLI, re-injects unanswered CLI control
 *   requests (so parked approvals re-raise with no timeout), replays buffered
 *   output strictly after `fromSeq`, and streams live I/O thereafter.
 * - **Shutdown vs Stop:** `detach()` / `detachOnClose` maps SDK stdin-end and
 *   `kill()` to a clean socket detach leaving the held CLI running; explicit
 *   Stop (`kill()` with `detachOnClose === false`) signals the holder process
 *   group directly.
 */
export class ClaudeHolderProcess implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;

  private readonly mode: 'spawn' | 'reattach';
  private readonly callbacks: ClaudeHolderProcessCallbacks;
  private readonly emitter = new EventEmitter();
  private readonly stdoutStream = new PassThrough({ highWaterMark: 1024 * 1024 });
  private readonly stderrStream = new PassThrough({ highWaterMark: 1024 * 1024 });
  private readonly stdinDecoder = new StringDecoder('utf8');
  private readonly stdoutDecoder = new StringDecoder('utf8');

  private holderProc: HolderSpawnedProcess | null = null;
  private _holderProcessId: string | null = null;
  private _pid: number | null = null;
  private _killed = false;
  private _detached = false;
  private _detachOnClose = false;
  private _exited = false;
  private _exitCode: number | null = null;
  private _signalCode: NodeJS.Signals | null = null;
  private _exitedBeforeAttach = false;

  // Spawn buffering (while HolderSpawnedProcess.spawn resolves asynchronously)
  private pendingStdinWrites: string[] = [];
  private pendingKillSignal: NodeJS.Signals | null = null;
  private pendingEof = false;

  // NDJSON framing & handshake tracking
  private stdinLineBuf = '';
  private stdoutLineBuf = '';
  private stdoutLineStartSeq: number | null = null;
  private pendingInitRequestId: string | null = null;
  private readonly savedInitReply: Record<string, unknown> | null;
  private readonly persistedControlRequests: PersistedControlRequest[];
  private readonly unansweredControlRequests = new Map<string, PersistedControlRequest>();
  private readonly deliveredControlRequestIds = new Set<string>();

  // Reattach pre-initialize buffering
  private reattachInitDone: boolean;
  private replayBufferedMode: boolean;
  private preInitChunks: HolderOutputEvent[] = [];
  private deferredExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private resolveReplayFlushed!: () => void;
  readonly replayFlushed: Promise<void>;

  // EventBuffer-level sequence tracking
  private processedSeq: number;
  private highestReceivedSeq: number;
  private readonly pendingPumpQueue: PendingPumpItem[] = [];
  private drainWaiters: Array<() => void> = [];

  private resolveReady!: (info: { holderProcessId: string; pid: number }) => void;
  private rejectReady!: (err: Error) => void;
  readonly ready: Promise<{ holderProcessId: string; pid: number }>;

  private constructor(
    mode: 'spawn' | 'reattach',
    opts: {
      fromSeq: number;
      savedInitReply: Record<string, unknown> | null;
      persistedControlRequests: PersistedControlRequest[];
      callbacks?: ClaudeHolderProcessCallbacks;
    },
  ) {
    this.mode = mode;
    this.callbacks = opts.callbacks ?? {};
    this.savedInitReply = opts.savedInitReply;
    this.persistedControlRequests = opts.persistedControlRequests;
    this.processedSeq = opts.fromSeq;
    this.highestReceivedSeq = opts.fromSeq;
    this.reattachInitDone = mode === 'spawn';
    this.replayBufferedMode = mode === 'reattach';
    this.stdout = this.stdoutStream;
    this.stderr = this.stderrStream;

    this.replayFlushed = new Promise<void>((resolve) => {
      this.resolveReplayFlushed = resolve;
    });
    if (mode === 'spawn') {
      this.resolveReplayFlushed();
    }

    this.ready = new Promise<{ holderProcessId: string; pid: number }>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Prevent unhandled rejections if caller observes failure via `error`/`exit` instead of `ready`.
    this.ready.catch(() => undefined);

    this.stdin = new Writable({
      write: (chunk: Buffer | string, encoding: BufferEncoding, callback) => {
        if (this._detached || this._exited) {
          callback();
          return;
        }
        const text = Buffer.isBuffer(chunk)
          ? this.stdinDecoder.write(chunk)
          : this.stdinDecoder.write(Buffer.from(chunk, encoding));
        this.processStdinText(text);
        callback();
      },
      final: (callback) => {
        const rest = this.stdinDecoder.end();
        if (rest) this.processStdinText(rest);
        if (this.stdinLineBuf.length > 0) {
          this.handleStdinLine(this.stdinLineBuf);
          this.stdinLineBuf = '';
        }
        if (this._detached || this._exited) {
          callback();
          return;
        }
        if (this._detachOnClose) {
          this.detach();
          callback();
          return;
        }
        if (this.holderProc) {
          this.holderProc.stdin.end();
        } else {
          this.pendingEof = true;
        }
        callback();
      },
    });
  }

  /**
   * Synchronously creates a `SpawnedProcess` shim for `spawnClaudeCodeProcess`
   * during a fresh held Claude spawn. Starts the holder RPC immediately and
   * buffers initial SDK writes until the spawn+attach completes.
   */
  static forSpawn(
    socketPath: string,
    spawnOpts: SpawnOptions,
    opts: ClaudeHolderSpawnOptions,
  ): ClaudeHolderProcess {
    const proc = new ClaudeHolderProcess('spawn', {
      fromSeq: 0,
      savedInitReply: null,
      persistedControlRequests: [],
      callbacks: opts.callbacks,
    });

    const argv = [spawnOpts.command, ...spawnOpts.args];
    const env = sanitizeSpawnEnv(spawnOpts.env);
    const cwd = spawnOpts.cwd ?? process.cwd();

    void HolderSpawnedProcess.spawn(
      socketPath,
      {
        argv,
        env,
        cwd,
        mode: 'pipe',
        label: opts.label,
      },
      {
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        suppressStreamWrites: true,
        onOutputChunk: (chunk) => proc.onHolderChunk(chunk),
      },
    )
      .then((holderProc) => {
        proc.bindHolderProcess(holderProc);
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        proc.rejectReady(error);
        if (!proc._detached && !proc._exited) {
          proc._exited = true;
          proc.stdoutStream.end();
          proc.stderrStream.end();
          proc.emitter.emit('error', error);
          proc.emitter.emit('exit', 1, null);
        }
      });

    return proc;
  }

  /**
   * Connects to an existing `pa-holder` process and prepares a reattach shim
   * ready to be returned synchronously from `spawnClaudeCodeProcess`.
   */
  static async attach(
    socketPath: string,
    holderProcessId: string,
    opts: ClaudeHolderReattachOptions,
  ): Promise<ClaudeHolderProcess> {
    const proc = new ClaudeHolderProcess('reattach', {
      fromSeq: opts.fromSeq,
      savedInitReply: opts.savedInitReply,
      persistedControlRequests: opts.persistedControlRequests,
      callbacks: opts.callbacks,
    });

    const holderProc = await HolderSpawnedProcess.attach(
      socketPath,
      holderProcessId,
      opts.fromSeq,
      {
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        suppressStreamWrites: true,
        onOutputChunk: (chunk) => proc.onHolderChunk(chunk),
      },
    );
    proc.bindHolderProcess(holderProc);
    return proc;
  }

  private bindHolderProcess(holderProc: HolderSpawnedProcess): void {
    this.holderProc = holderProc;
    this._holderProcessId = holderProc.holderProcessId;
    this._pid = holderProc.pid;
    this._exitedBeforeAttach = holderProc.exitCode !== null || holderProc.signalCode !== null;

    if (this._detached) {
      holderProc.setDetachOnClose(true);
      holderProc.detach();
      this.resolveReady({ holderProcessId: holderProc.holderProcessId, pid: holderProc.pid });
      return;
    }

    if (this._detachOnClose) {
      holderProc.setDetachOnClose(true);
    }

    holderProc.on('exit', (code, signal) => {
      this.onHolderExit(code, signal);
    });
    holderProc.on('error', (err) => {
      if (this._detached || this._exited) return;
      this.resolveReplayFlushed();
      this.stdoutStream.end();
      this.stderrStream.end();
      this.emitter.emit('error', err);
    });

    this.callbacks.onSpawned?.({
      holderProcessId: holderProc.holderProcessId,
      pid: holderProc.pid,
    });
    this.resolveReady({
      holderProcessId: holderProc.holderProcessId,
      pid: holderProc.pid,
    });

    // Flush any stdin writes / kill / EOF queued while spawn was in flight.
    if (this.pendingStdinWrites.length > 0) {
      const queued = this.pendingStdinWrites;
      this.pendingStdinWrites = [];
      for (const line of queued) {
        holderProc.stdin.write(line);
      }
    }
    if (this.pendingEof) {
      this.pendingEof = false;
      holderProc.stdin.end();
    }
    if (this.pendingKillSignal !== null) {
      const sig = this.pendingKillSignal;
      this.pendingKillSignal = null;
      holderProc.kill(sig);
    }

    // If `HolderSpawnedProcess.attach` already processed an `exit` event during
    // attach before our listener registered, capture it now.
    if (holderProc.exitCode !== null || holderProc.signalCode !== null) {
      this.onHolderExit(holderProc.exitCode, holderProc.signalCode);
    }
  }

  // ---- Accessors -----------------------------------------------------------

  get holderProcessId(): string | null {
    return this._holderProcessId;
  }

  get pid(): number | null {
    return this._pid;
  }

  get lastProcessedSeq(): number {
    return this.processedSeq;
  }

  get exitedBeforeAttach(): boolean {
    return this._exitedBeforeAttach;
  }

  get detached(): boolean {
    return this._detached;
  }

  get killed(): boolean {
    // Reporting `true` once detached ensures the SDK's `close()` and process
    // exit cleanup skip their 2s SIGTERM timer and drop this handle from `ju`.
    return this._killed || this._detached;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  get signalCode(): NodeJS.Signals | null {
    return this._signalCode;
  }

  // ---- Control / lifecycle -------------------------------------------------

  setDetachOnClose(enabled: boolean): void {
    this._detachOnClose = enabled;
    this.holderProc?.setDetachOnClose(enabled);
  }

  detach(): void {
    if (this._detached) return;
    this._detached = true;
    this._detachOnClose = true;
    this.callbacks.onProcessedSeqChanged?.(this.processedSeq, { immediate: true });
    this.resolveReplayFlushed();
    this.notifyDrainWaiters();
    if (this.holderProc) {
      this.holderProc.setDetachOnClose(true);
      this.holderProc.detach();
    }
    this.stdoutStream.end();
    this.stderrStream.end();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this._detached || this._exited) return false;
    if (this._detachOnClose) {
      this.detach();
      return true;
    }
    this._killed = true;
    if (this.holderProc) {
      return this.holderProc.kill(signal);
    }
    this.pendingKillSignal = signal;
    return true;
  }

  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(
    event: 'exit' | 'error',
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((error: Error) => void),
  ): void {
    this.emitter.on(event, listener);
  }

  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  once(
    event: 'exit' | 'error',
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((error: Error) => void),
  ): void {
    this.emitter.once(event, listener);
  }

  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: 'error', listener: (error: Error) => void): void;
  off(
    event: 'exit' | 'error',
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((error: Error) => void),
  ): void {
    this.emitter.off(event, listener);
  }

  // ---- EventBuffer-level seq acknowledgment --------------------------------

  /**
   * Called by `StructuredSession.pump()` AFTER `EventBuffer` has processed a
   * message yielded by the SDK. Only then may `processedSeq` advance past the
   * holder chunk that contained this line.
   */
  ackMessage(message: unknown): void {
    if (this._detached) return;
    const msg =
      message && typeof message === 'object'
        ? (message as { uuid?: unknown; type?: unknown })
        : null;
    const uuid = typeof msg?.uuid === 'string' ? msg.uuid : null;
    const type = typeof msg?.type === 'string' ? msg.type : null;
    const isStreamEvent = type === 'stream_event';

    if (this.pendingPumpQueue.length > 0) {
      let matchIdx = -1;
      if (uuid !== null) {
        matchIdx = this.pendingPumpQueue.findIndex((item) => item.uuid === uuid);
      }
      if (matchIdx === -1 && type !== null) {
        matchIdx = this.pendingPumpQueue.findIndex((item) => item.type === type);
      }
      if (matchIdx === -1) {
        matchIdx = 0;
      }
      // Drop up through matchIdx (SDK delivers messages in FIFO order).
      this.pendingPumpQueue.splice(0, matchIdx + 1);
    }

    this.recomputeProcessedSeq(!isStreamEvent);
    if (this.pendingPumpQueue.length === 0) {
      this.notifyDrainWaiters();
    }
  }

  /**
   * Resolves once reattach replay has been pushed AND all replayed messages
   * have passed through `StructuredSession.pump()` (bounded by `timeoutMs`).
   */
  async waitForPumpDrain(timeoutMs = 1_500): Promise<void> {
    await Promise.race([
      this.replayFlushed,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
    if (this.pendingPumpQueue.length === 0 || this._detached) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.drainWaiters.push(done);
    });
  }

  private notifyDrainWaiters(): void {
    if (this.drainWaiters.length === 0) return;
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const w of waiters) w();
  }

  private recomputeProcessedSeq(immediate: boolean): void {
    let safeSeq = this.highestReceivedSeq;
    if (this.stdoutLineStartSeq !== null) {
      safeSeq = Math.min(safeSeq, this.stdoutLineStartSeq - 1);
    }
    if (this.pendingPumpQueue.length > 0) {
      safeSeq = Math.min(safeSeq, this.pendingPumpQueue[0]!.seq - 1);
    }
    if (safeSeq > this.processedSeq) {
      this.processedSeq = safeSeq;
      this.callbacks.onProcessedSeqChanged?.(safeSeq, { immediate });
    }
  }

  // ---- Stdin interception (SDK -> CLI) -------------------------------------

  private processStdinText(text: string): void {
    this.stdinLineBuf += text;
    let nl = this.stdinLineBuf.indexOf('\n');
    while (nl !== -1) {
      const line = this.stdinLineBuf.slice(0, nl).replace(/\r$/, '');
      this.stdinLineBuf = this.stdinLineBuf.slice(nl + 1);
      this.handleStdinLine(line);
      nl = this.stdinLineBuf.indexOf('\n');
    }
  }

  private handleStdinLine(line: string): void {
    if (!line.trim()) return;
    let parsed: Record<string, unknown> | null = null;
    try {
      const val: unknown = JSON.parse(line);
      if (val && typeof val === 'object') parsed = val as Record<string, unknown>;
    } catch {
      // Forward non-JSON verbatim
    }

    if (parsed) {
      if (parsed.type === 'control_request') {
        const req = parsed.request as { subtype?: unknown } | undefined;
        if (req?.subtype === 'initialize') {
          const reqId = typeof parsed.request_id === 'string' ? parsed.request_id : null;
          if (this.mode === 'reattach' && !this.reattachInitDone && this.savedInitReply) {
            this.reattachInitDone = true;
            // Answer `initialize` locally from the saved reply; never forward to the live CLI.
            const syntheticReply = {
              type: 'control_response',
              response: {
                ...this.savedInitReply,
                ...(reqId !== null ? { request_id: reqId } : {}),
              },
            };
            this.stdoutStream.write(`${JSON.stringify(syntheticReply)}\n`);
            void this.flushReattachReplay();
            return;
          }
          if (this.mode === 'spawn' && reqId !== null) {
            this.pendingInitRequestId = reqId;
          }
        }
      } else if (parsed.type === 'control_response') {
        const response = parsed.response as { request_id?: unknown } | undefined;
        const reqId = typeof response?.request_id === 'string' ? response.request_id : null;
        if (reqId !== null && this.unansweredControlRequests.delete(reqId)) {
          this.callbacks.onPendingControlRequestsChanged?.([
            ...this.unansweredControlRequests.values(),
          ]);
        }
      }
    }

    this.forwardToHolderStdin(`${line}\n`);
  }

  private forwardToHolderStdin(payload: string): void {
    if (this._detached || this._exited) return;
    if (this.holderProc) {
      this.holderProc.stdin.write(payload);
    } else {
      this.pendingStdinWrites.push(payload);
    }
  }

  // ---- Stdout/stderr interception (CLI -> SDK) -----------------------------

  private onHolderChunk(chunk: HolderOutputEvent): void {
    if (this._detached) return;
    if (this.replayBufferedMode) {
      this.preInitChunks.push(chunk);
      return;
    }
    this.handleHolderChunk(chunk);
  }

  private handleHolderChunk(chunk: HolderOutputEvent): void {
    if (this._detached) return;

    if (chunk.stream === 'stderr') {
      this.stderrStream.write(chunk.data);
      if (chunk.seq > this.highestReceivedSeq) {
        this.highestReceivedSeq = chunk.seq;
      }
      this.recomputeProcessedSeq(false);
      return;
    }

    const decoded = this.stdoutDecoder.write(chunk.data);
    if (this.stdoutLineBuf.length === 0 && decoded.length > 0) {
      this.stdoutLineStartSeq = chunk.seq;
    }
    this.stdoutLineBuf += decoded;

    let nl = this.stdoutLineBuf.indexOf('\n');
    while (nl !== -1) {
      const rawLine = this.stdoutLineBuf.slice(0, nl).replace(/\r$/, '');
      this.stdoutLineBuf = this.stdoutLineBuf.slice(nl + 1);
      if (this.stdoutLineBuf.length > 0) {
        this.stdoutLineStartSeq = chunk.seq;
      } else {
        this.stdoutLineStartSeq = null;
      }
      this.handleStdoutLine(rawLine, chunk.seq);
      nl = this.stdoutLineBuf.indexOf('\n');
    }

    if (chunk.seq > this.highestReceivedSeq) {
      this.highestReceivedSeq = chunk.seq;
    }
    this.recomputeProcessedSeq(false);
  }

  private handleStdoutLine(rawLine: string, seq: number): void {
    if (!rawLine.trim()) return;
    let parsed: Record<string, unknown> | null = null;
    try {
      const val: unknown = JSON.parse(rawLine);
      if (val && typeof val === 'object') parsed = val as Record<string, unknown>;
    } catch {
      this.stdoutStream.write(`${rawLine}\n`);
      return;
    }

    if (!parsed) {
      this.stdoutStream.write(`${rawLine}\n`);
      return;
    }

    if (parsed.type === 'control_response') {
      const response = parsed.response as Record<string, unknown> | undefined;
      const reqId = typeof response?.request_id === 'string' ? response.request_id : null;
      if (
        this.pendingInitRequestId !== null &&
        reqId === this.pendingInitRequestId &&
        response?.subtype === 'success'
      ) {
        const saved: Record<string, unknown> = { ...response };
        delete saved.request_id;
        this.pendingInitRequestId = null;
        this.callbacks.onInitReply?.(saved);
      }
      this.stdoutStream.write(`${rawLine}\n`);
      return;
    }

    if (parsed.type === 'control_request') {
      const reqId = typeof parsed.request_id === 'string' ? parsed.request_id : null;
      if (reqId !== null) {
        if (this.deliveredControlRequestIds.has(reqId)) {
          // Already re-injected on reattach; never double-raise the same approval.
          return;
        }
        this.deliveredControlRequestIds.add(reqId);
        this.unansweredControlRequests.set(reqId, { requestId: reqId, seq, line: rawLine });
        this.callbacks.onPendingControlRequestsChanged?.([
          ...this.unansweredControlRequests.values(),
        ]);
      }
      this.stdoutStream.write(`${rawLine}\n`);
      return;
    }

    if (parsed.type === 'control_cancel_request') {
      const reqId = typeof parsed.request_id === 'string' ? parsed.request_id : null;
      if (reqId !== null && this.unansweredControlRequests.delete(reqId)) {
        this.callbacks.onPendingControlRequestsChanged?.([
          ...this.unansweredControlRequests.values(),
        ]);
      }
      this.stdoutStream.write(`${rawLine}\n`);
      return;
    }

    if (!isSdkInternalMessageType(parsed.type)) {
      const uuid = typeof parsed.uuid === 'string' ? parsed.uuid : null;
      const type = typeof parsed.type === 'string' ? parsed.type : 'unknown';
      this.pendingPumpQueue.push({ seq, uuid, type });
    }

    this.stdoutStream.write(`${rawLine}\n`);
  }

  private async flushReattachReplay(): Promise<void> {
    if (this.holderProc) {
      await this.holderProc.replayComplete;
    }
    if (this._detached) {
      this.resolveReplayFlushed();
      return;
    }

    // Scan buffered replay chunks for any `control_cancel_request` that cancelled
    // a persisted approval while PocketAgent was detached.
    const cancelledIds = this.findCancelledControlRequestIds(this.preInitChunks);

    if (this.deferredExit === null) {
      let changed = false;
      for (const req of this.persistedControlRequests) {
        if (cancelledIds.has(req.requestId)) {
          changed = true;
          continue;
        }
        this.deliveredControlRequestIds.add(req.requestId);
        this.unansweredControlRequests.set(req.requestId, req);
        this.stdoutStream.write(`${req.line}\n`);
      }
      if (changed) {
        this.callbacks.onPendingControlRequestsChanged?.([
          ...this.unansweredControlRequests.values(),
        ]);
      }
    } else if (this.persistedControlRequests.length > 0) {
      // CLI already exited while detached; clear stale unanswered requests without flashing approvals.
      this.unansweredControlRequests.clear();
      this.callbacks.onPendingControlRequestsChanged?.([]);
    }

    // Drain every buffered replay (and any live chunks that arrived while awaiting replayComplete).
    while (this.preInitChunks.length > 0) {
      const batch = this.preInitChunks;
      this.preInitChunks = [];
      for (const chunk of batch) {
        this.handleHolderChunk(chunk);
      }
    }
    this.replayBufferedMode = false;
    this.resolveReplayFlushed();

    if (this.deferredExit !== null) {
      const exit = this.deferredExit;
      this.deferredExit = null;
      this.deliverExitAfterStdoutDrain(exit.code, exit.signal);
    }
  }

  private findCancelledControlRequestIds(chunks: readonly HolderOutputEvent[]): Set<string> {
    const cancelled = new Set<string>();
    if (this.persistedControlRequests.length === 0) return cancelled;
    const dec = new StringDecoder('utf8');
    let buf = '';
    for (const chunk of chunks) {
      if (chunk.stream !== 'stdout') continue;
      buf += dec.write(chunk.data);
    }
    buf += dec.end();
    for (const line of buf.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes('control_cancel_request')) continue;
      try {
        const parsed = JSON.parse(trimmed) as { type?: unknown; request_id?: unknown };
        if (parsed.type === 'control_cancel_request' && typeof parsed.request_id === 'string') {
          cancelled.add(parsed.request_id);
        }
      } catch {
        // ignore partial/non-JSON lines
      }
    }
    return cancelled;
  }

  private onHolderExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._detached || this._exited) return;
    if (this.replayBufferedMode) {
      this.deferredExit = { code, signal };
      return;
    }
    this.deliverExitAfterStdoutDrain(code, signal);
  }

  /**
   * Flush any trailing partial stdout bytes, end stdout/stderr, and emit `'exit'`
   * only AFTER the SDK's `readline` loop has consumed the buffered replay lines
   * so a non-zero exit while detached never aborts replay consumption prematurely.
   */
  private deliverExitAfterStdoutDrain(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._detached || this._exited) return;
    const tail = this.stdoutDecoder.end();
    if (tail) this.stdoutLineBuf += tail;
    if (this.stdoutLineBuf.trim()) {
      this.handleStdoutLine(this.stdoutLineBuf.replace(/\r$/, ''), this.highestReceivedSeq);
      this.stdoutLineBuf = '';
      this.stdoutLineStartSeq = null;
    }

    this._exited = true;
    this._exitCode = code;
    this._signalCode = signal;
    this.resolveReplayFlushed();

    let emitted = false;
    const emitExit = (): void => {
      if (emitted || this._detached) return;
      emitted = true;
      this.notifyDrainWaiters();
      this.emitter.emit('exit', this._exitCode, this._signalCode);
    };

    if (this.stdoutStream.readableEnded) {
      this.stderrStream.end();
      emitExit();
      return;
    }

    this.stdoutStream.once('end', () => {
      setImmediate(emitExit);
    });
    this.stdoutStream.end();
    this.stderrStream.end();
    // Safety fallback if nobody is reading stdout yet.
    const fallback = setTimeout(emitExit, 500);
    fallback.unref?.();
  }
}
