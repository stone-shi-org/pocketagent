import { StringDecoder } from 'node:string_decoder';
import type { HolderOutputEvent } from './protocol.js';
import { HolderSpawnedProcess } from './spawned-process.js';
import { HOLDER_SESSION_LABEL_PREFIX } from './claude-process.js';

/** Prefix for `pa-holder` process labels owned by shared PocketAgent engine daemons. */
export const HOLDER_SERVER_LABEL_PREFIX = 'pa:server:';

export function holderLabelForServer(engine: 'opencode' | 'codex'): string {
  return `${HOLDER_SERVER_LABEL_PREFIX}${engine}`;
}

export function isPocketAgentHolderLabel(label: string | null | undefined): boolean {
  if (!label) return false;
  return (
    label.startsWith(HOLDER_SESSION_LABEL_PREFIX) ||
    label.startsWith(HOLDER_SERVER_LABEL_PREFIX)
  );
}

/**
 * Strip `POCKETAGENT_*` variables as defense-in-depth before forwarding any
 * child spawn environment over the holder Unix socket.
 */
export function sanitizeHolderEnv(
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

export interface JsonRpcHolderProcessCallbacks {
  /**
   * Invoked for each complete stdout line (split strictly on `\n`, trailing
   * `\r` stripped; never splitting on U+2028/U+2029 so pi RPC stays compliant).
   * Return `true` to request an immediate `last_seq` flush (e.g. on approvals
   * or turn completion), or `false`/`void` for throttled flushing.
   */
  onStdoutLine: (line: string, seq: number, isReplay: boolean) => boolean | void;
  /** Invoked for decoded stderr text chunks. */
  onStderrText?: (text: string) => void;
  /** Invoked when `processedSeq` advances strictly AFTER `onStdoutLine` finishes. */
  onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
  /** Invoked once the underlying child exits (after all buffered stdout lines are drained). */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /** Invoked on holder transport error (not called on intentional `detach()`). */
  onError?: (err: Error) => void;
}

export interface JsonRpcHolderSpawnParams {
  argv: string[];
  env?: Record<string, string>;
  cwd: string;
  label: string;
  timeoutMs?: number;
}

/**
 * PA-291: Shared newline-delimited JSON-RPC process wrapper over `pa-holder`
 * used by `codex app-server`, `pi --mode rpc`, and `agy acp`.
 *
 * Key invariants:
 * - Splits stdout strictly on bare `\n` (trailing `\r` stripped) — never
 *   U+2028/U+2029 (`pi` RPC docs forbid Node `readline` splitting on them).
 * - Advances `processedSeq` strictly AFTER `onStdoutLine` completes, holding
 *   `stdoutLineStartSeq` across chunk boundaries so a partial line never skips
 *   past its starting chunk.
 * - Supports deferred dispatch on `attach()` (`startDispatch()` / `drainReplay()`)
 *   so callers (notably `CodexServerManager` with multiple threads) can register
 *   every session handler and re-inject persisted pending requests BEFORE any
 *   replayed stdout chunk is delivered.
 * - Delivers `onExit` only AFTER every buffered replay line has been dispatched
 *   so a process that exited while detached never drops its final output.
 * - `detach()` flushes `processedSeq`, sets `detachOnClose = true`, and closes
 *   the holder Unix socket without signaling the held agent process.
 */
export class JsonRpcHolderProcess {
  readonly holderProcessId: string;
  readonly pid: number;
  readonly label: string | null;

  private readonly holderProc: HolderSpawnedProcess;
  private readonly callbacks: JsonRpcHolderProcessCallbacks;
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');

  private stdoutLineBuf = '';
  private stdoutLineStartSeq: number | null = null;
  private processedSeq: number;
  private highestReceivedSeq: number;

  private buffering: boolean;
  private bufferedChunks: HolderOutputEvent[] = [];
  private deferredExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  private _detached = false;
  private _exited = false;
  private _exitCode: number | null = null;
  private _signalCode: NodeJS.Signals | null = null;
  private readonly _exitedBeforeAttach: boolean;

  private constructor(
    holderProc: HolderSpawnedProcess,
    fromSeq: number,
    deferDispatch: boolean,
    callbacks: JsonRpcHolderProcessCallbacks,
  ) {
    this.holderProc = holderProc;
    this.holderProcessId = holderProc.holderProcessId;
    this.pid = holderProc.pid;
    this.label = holderProc.label;
    this.callbacks = callbacks;
    this.processedSeq = fromSeq;
    this.highestReceivedSeq = fromSeq;
    this.buffering = deferDispatch;
    this._exitedBeforeAttach = holderProc.exitCode !== null || holderProc.signalCode !== null;

    holderProc.on('exit', (code, signal) => {
      this.handleHolderExit(code, signal);
    });
    holderProc.on('error', (err) => {
      if (this._detached || this._exited) return;
      this.callbacks.onError?.(err);
    });
  }

  static async spawn(
    socketPath: string,
    params: JsonRpcHolderSpawnParams,
    callbacks: JsonRpcHolderProcessCallbacks,
  ): Promise<JsonRpcHolderProcess> {
    let instance: JsonRpcHolderProcess | null = null;
    const preBindChunks: HolderOutputEvent[] = [];
    const holderProc = await HolderSpawnedProcess.spawn(
      socketPath,
      {
        argv: params.argv,
        env: sanitizeHolderEnv(params.env),
        cwd: params.cwd,
        mode: 'pipe',
        label: params.label,
      },
      {
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        suppressStreamWrites: true,
        onOutputChunk: (chunk) => {
          if (instance) {
            instance.onHolderChunk(chunk);
          } else {
            preBindChunks.push(chunk);
          }
        },
      },
    );
    instance = new JsonRpcHolderProcess(holderProc, 0, false, callbacks);
    for (const chunk of preBindChunks) {
      instance.onHolderChunk(chunk);
    }
    if (holderProc.exitCode !== null || holderProc.signalCode !== null) {
      instance.handleHolderExit(holderProc.exitCode, holderProc.signalCode);
    }
    return instance;
  }

  /**
   * Reattach to an existing `pa-holder` process from `fromSeq`. Buffers all
   * replayed and incoming chunks until the caller invokes `drainReplay()`.
   */
  static async attach(
    socketPath: string,
    holderProcessId: string,
    fromSeq: number,
    callbacks: JsonRpcHolderProcessCallbacks,
    opts: { timeoutMs?: number } = {},
  ): Promise<JsonRpcHolderProcess> {
    let instance: JsonRpcHolderProcess | null = null;
    const preBindChunks: HolderOutputEvent[] = [];
    const holderProc = await HolderSpawnedProcess.attach(socketPath, holderProcessId, fromSeq, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      suppressStreamWrites: true,
      onOutputChunk: (chunk) => {
        if (instance) {
          instance.onHolderChunk(chunk);
        } else {
          preBindChunks.push(chunk);
        }
      },
    });
    instance = new JsonRpcHolderProcess(holderProc, fromSeq, true, callbacks);
    for (const chunk of preBindChunks) {
      instance.onHolderChunk(chunk);
    }
    if (holderProc.exitCode !== null || holderProc.signalCode !== null) {
      instance.handleHolderExit(holderProc.exitCode, holderProc.signalCode);
    }
    return instance;
  }

  // ---- Accessors -----------------------------------------------------------

  get lastProcessedSeq(): number {
    return this.processedSeq;
  }

  get truncated(): boolean {
    return this.holderProc.truncated;
  }

  get exited(): boolean {
    return this._exited;
  }

  get detached(): boolean {
    return this._detached;
  }

  get exitedBeforeAttach(): boolean {
    return this._exitedBeforeAttach;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  get signalCode(): NodeJS.Signals | null {
    return this._signalCode;
  }

  // ---- Replay & live dispatch ----------------------------------------------

  /**
   * Waits for `pa-holder`'s `replay_end` marker, drains every buffered chunk
   * through `onStdoutLine` / `onStderrText`, switches to live streaming mode,
   * and delivers any deferred exit if the process exited while detached.
   */
  async drainReplay(timeoutMs = 5_000): Promise<void> {
    await Promise.race([
      this.holderProc.replayComplete,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
    if (this._detached) return;

    while (this.bufferedChunks.length > 0) {
      const batch = this.bufferedChunks;
      this.bufferedChunks = [];
      for (const chunk of batch) {
        this.processChunk(chunk);
      }
    }
    this.buffering = false;
    // Flush the latest processed seq immediately once replay finishes.
    if (this.processedSeq > 0) {
      this.callbacks.onProcessedSeqChanged?.(this.processedSeq, { immediate: true });
    }

    if (this.deferredExit !== null) {
      const exit = this.deferredExit;
      this.deferredExit = null;
      this.deliverExit(exit.code, exit.signal);
    }
  }

  // ---- Stdin & lifecycle ---------------------------------------------------

  writeLine(line: string): void {
    if (this._detached || this._exited) {
      throw new Error('Held process is not running.');
    }
    this.holderProc.stdin.write(`${line}\n`);
  }

  writeRaw(payload: string): void {
    if (this._detached || this._exited) {
      throw new Error('Held process is not running.');
    }
    this.holderProc.stdin.write(payload);
  }

  endStdin(): void {
    if (this._detached || this._exited) return;
    this.holderProc.stdin.end();
  }

  /**
   * Cleanly detach from `pa-holder` on PocketAgent shutdown without stopping
   * the underlying held agent process.
   */
  detach(): void {
    if (this._detached) return;
    this._detached = true;
    this.buffering = false;
    this.bufferedChunks = [];
    this.callbacks.onProcessedSeqChanged?.(this.processedSeq, { immediate: true });
    this.holderProc.setDetachOnClose(true);
    this.holderProc.detach();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this._detached || this._exited) return false;
    return this.holderProc.kill(signal);
  }

  // ---- Chunk framing -------------------------------------------------------

  private onHolderChunk(chunk: HolderOutputEvent): void {
    if (this._detached) return;
    if (this.buffering) {
      this.bufferedChunks.push(chunk);
      return;
    }
    this.processChunk(chunk);
  }

  private processChunk(chunk: HolderOutputEvent): void {
    if (this._detached) return;

    if (chunk.stream === 'stderr') {
      const text = this.stderrDecoder.write(chunk.data);
      if (text) this.callbacks.onStderrText?.(text);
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

    let immediateFlush = false;
    let nl = this.stdoutLineBuf.indexOf('\n');
    while (nl !== -1) {
      const rawLine = this.stdoutLineBuf.slice(0, nl).replace(/\r$/, '');
      this.stdoutLineBuf = this.stdoutLineBuf.slice(nl + 1);
      if (this.stdoutLineBuf.length > 0) {
        this.stdoutLineStartSeq = chunk.seq;
      } else {
        this.stdoutLineStartSeq = null;
      }
      const wantsImmediate = this.callbacks.onStdoutLine(rawLine, chunk.seq, chunk.replay);
      if (wantsImmediate === true) immediateFlush = true;
      nl = this.stdoutLineBuf.indexOf('\n');
    }

    if (chunk.seq > this.highestReceivedSeq) {
      this.highestReceivedSeq = chunk.seq;
    }
    this.recomputeProcessedSeq(immediateFlush);
  }

  private recomputeProcessedSeq(immediate: boolean): void {
    let safeSeq = this.highestReceivedSeq;
    if (this.stdoutLineStartSeq !== null) {
      safeSeq = Math.min(safeSeq, this.stdoutLineStartSeq - 1);
    }
    if (safeSeq > this.processedSeq) {
      this.processedSeq = safeSeq;
      this.callbacks.onProcessedSeqChanged?.(safeSeq, { immediate });
    } else if (immediate && this.processedSeq > 0) {
      this.callbacks.onProcessedSeqChanged?.(this.processedSeq, { immediate: true });
    }
  }

  private handleHolderExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._detached || this._exited) return;
    if (this.buffering) {
      this.deferredExit = { code, signal };
      return;
    }
    this.deliverExit(code, signal);
  }

  private deliverExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._detached || this._exited) return;

    const stdoutTail = this.stdoutDecoder.end();
    if (stdoutTail) this.stdoutLineBuf += stdoutTail;
    if (this.stdoutLineBuf.trim()) {
      const rawLine = this.stdoutLineBuf.replace(/\r$/, '');
      this.stdoutLineBuf = '';
      this.stdoutLineStartSeq = null;
      this.callbacks.onStdoutLine(rawLine, this.highestReceivedSeq, false);
    }
    const stderrTail = this.stderrDecoder.end();
    if (stderrTail) this.callbacks.onStderrText?.(stderrTail);

    this.recomputeProcessedSeq(true);
    this._exited = true;
    this._exitCode = code;
    this._signalCode = signal;
    this.callbacks.onExit?.(code, signal);
  }
}
