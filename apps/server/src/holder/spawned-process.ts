import { EventEmitter } from 'node:events';
import { PassThrough, Writable, type Readable } from 'node:stream';
import type { SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { HolderClient, type HolderClientOptions } from './client.js';
import type {
  HolderAttachResponse,
  HolderOutputEvent,
  HolderSignalName,
  HolderSpawnParams,
  HolderStreamEvent,
} from './protocol.js';

const ALLOWED_SIGNALS = new Set<string>([
  'SIGTERM',
  'SIGKILL',
  'SIGINT',
  'SIGHUP',
  'SIGUSR1',
  'SIGUSR2',
  'SIGSTOP',
  'SIGCONT',
  'SIGQUIT',
]);

export interface HolderSpawnedProcessOptions extends HolderClientOptions {
  /**
   * When true, `stdin.end()` and `kill()` detach from the holder instead of
   * closing child stdin or signaling the process group. Used during PocketAgent
   * server shutdown so held agents survive restarts (PA-288 / PA-289 / PA-290).
   */
  detachOnClose?: boolean;
  /** Optional observer invoked for every stdout/stderr chunk with its seq number. */
  onOutputChunk?: (chunk: HolderOutputEvent) => void;
  /**
   * When true, `onOutputChunk` receives every raw output chunk without also
   * writing duplicate bytes into `stdout`/`stderr` PassThrough streams. Used
   * by protocol-aware shims (like `ClaudeHolderProcess`) that frame and filter
   * NDJSON lines onto their own streams.
   */
  suppressStreamWrites?: boolean;
}

/**
 * `SpawnedProcess`-compatible wrapper backed by a live `pa-holder` process.
 *
 * Bridges a `HolderClient` attachment onto Node `Writable` (`stdin`) and
 * `Readable` (`stdout` + `stderr`) streams with `kill()` and `'exit'`/`'error'`
 * events matching the Claude Agent SDK's `SpawnedProcess` contract — plus
 * `detach()` so PocketAgent can disconnect cleanly on shutdown without killing
 * the underlying coding agent.
 */
export class HolderSpawnedProcess implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly holderProcessId: string;
  readonly pid: number;
  readonly label: string | null;

  private readonly emitter = new EventEmitter();
  // Generous highWaterMark so buffered replay chunks arriving before a caller
  // attaches a `'data'` listener never stall or drop while waiting to flow.
  private readonly stdoutStream = new PassThrough({ highWaterMark: 1024 * 1024 });
  private readonly stderrStream = new PassThrough({ highWaterMark: 1024 * 1024 });
  private readonly client: HolderClient;
  private readonly onOutputChunk?: (chunk: HolderOutputEvent) => void;
  private readonly suppressStreamWrites: boolean;

  private _killed = false;
  private _detached = false;
  private _detachOnClose: boolean;
  private _exitCode: number | null = null;
  private _signalCode: NodeJS.Signals | null = null;
  private _exited = false;
  private _lastSeq: number;
  private _truncated: boolean;
  private _firstRetainedSeq: number;
  private _droppedChunks: number;
  private _droppedBytes: number;
  private resolveReplay!: () => void;
  readonly replayComplete: Promise<void>;

  private constructor(
    client: HolderClient,
    attachInfo: HolderAttachResponse,
    opts: HolderSpawnedProcessOptions,
  ) {
    this.client = client;
    this.holderProcessId = attachInfo.id;
    this.pid = attachInfo.pid;
    this.label = attachInfo.label;
    this._detachOnClose = opts.detachOnClose ?? false;
    this.onOutputChunk = opts.onOutputChunk;
    this.suppressStreamWrites = opts.suppressStreamWrites ?? false;
    this._lastSeq = attachInfo.fromSeq;
    this._truncated = attachInfo.truncated;
    this._firstRetainedSeq = attachInfo.firstRetainedSeq;
    this._droppedChunks = attachInfo.droppedChunks;
    this._droppedBytes = attachInfo.droppedBytes;
    this.stdout = this.stdoutStream;
    this.stderr = this.stderrStream;

    this.replayComplete = new Promise<void>((resolve) => {
      this.resolveReplay = resolve;
    });

    this.stdin = new Writable({
      write: (chunk: Buffer | string, encoding: BufferEncoding, callback) => {
        if (this._detached || this._exited) {
          callback();
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        void this.client
          .write(this.holderProcessId, buf)
          .then(() => callback())
          .catch((err: unknown) => {
            if (this._detached) callback();
            else callback(err instanceof Error ? err : new Error(String(err)));
          });
      },
      final: (callback) => {
        if (this._detached || this._exited) {
          callback();
          return;
        }
        if (this._detachOnClose) {
          this.detach();
          callback();
          return;
        }
        void this.client
          .eof(this.holderProcessId)
          .then(() => callback())
          .catch(() => callback());
      },
    });

    this.client.onEvent((event) => this.handleEvent(event));
    this.client.onClose((err) => {
      this.resolveReplay();
      if (this._detached || this._exited) return;
      this.stdoutStream.end();
      this.stderrStream.end();
      if (err) {
        this.emitter.emit('error', err);
      }
    });
  }

  /**
   * Spawn a brand-new process in `pa-holder`, verify protocol compatibility,
   * and attach from sequence 0.
   */
  static async spawn(
    socketPath: string,
    params: HolderSpawnParams,
    opts: HolderSpawnedProcessOptions = {},
  ): Promise<HolderSpawnedProcess> {
    const client = await HolderClient.connect(socketPath, opts);
    try {
      await client.hello();
      const spawned = await client.spawn(params);
      const bufferedEvents: HolderStreamEvent[] = [];
      let processInstance: HolderSpawnedProcess | null = null;
      const offTemp = client.onEvent((ev) => {
        if (processInstance === null) {
          bufferedEvents.push(ev);
        }
      });
      const attachInfo = await client.attach(spawned.id, 0);
      processInstance = new HolderSpawnedProcess(client, attachInfo, opts);
      offTemp();
      for (const ev of bufferedEvents) {
        processInstance.handleEvent(ev);
      }
      return processInstance;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  /**
   * Reattach to an existing `pa-holder` process, replaying all retained chunks
   * strictly after `fromSeq` before streaming live output.
   */
  static async attach(
    socketPath: string,
    holderProcessId: string,
    fromSeq = 0,
    opts: HolderSpawnedProcessOptions = {},
  ): Promise<HolderSpawnedProcess> {
    const client = await HolderClient.connect(socketPath, opts);
    try {
      await client.hello();
      const bufferedEvents: HolderStreamEvent[] = [];
      let processInstance: HolderSpawnedProcess | null = null;
      const offTemp = client.onEvent((ev) => {
        if (processInstance === null) {
          bufferedEvents.push(ev);
        }
      });
      const attachInfo = await client.attach(holderProcessId, fromSeq);
      processInstance = new HolderSpawnedProcess(client, attachInfo, opts);
      offTemp();
      for (const ev of bufferedEvents) {
        processInstance.handleEvent(ev);
      }
      return processInstance;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  get killed(): boolean {
    return this._killed;
  }

  get detached(): boolean {
    return this._detached;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  get signalCode(): NodeJS.Signals | null {
    return this._signalCode;
  }

  get lastSeq(): number {
    return this._lastSeq;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  get firstRetainedSeq(): number {
    return this._firstRetainedSeq;
  }

  get droppedChunks(): number {
    return this._droppedChunks;
  }

  get droppedBytes(): number {
    return this._droppedBytes;
  }

  /**
   * Switch whether `stdin.end()` and `kill()` detach instead of stopping the
   * child process. Flip to `true` before graceful PA shutdown so the SDK's
   * `query.close()` cleanly detaches without killing the held agent.
   */
  setDetachOnClose(enabled: boolean): void {
    this._detachOnClose = enabled;
  }

  /**
   * Detach from `pa-holder`, closing only the Unix socket client while leaving
   * the child process running undisturbed inside the holder.
   */
  detach(): void {
    if (this._detached) return;
    this._detached = true;
    this.resolveReplay();
    this.client.close();
    this.stdoutStream.end();
    this.stderrStream.end();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this._detached || this._exited) return false;
    if (this._detachOnClose) {
      this.detach();
      return true;
    }
    const sigName: HolderSignalName = ALLOWED_SIGNALS.has(signal)
      ? (signal as HolderSignalName)
      : 'SIGTERM';
    this._killed = true;
    void this.client.signal(this.holderProcessId, sigName).catch(() => undefined);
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

  private handleEvent(event: HolderStreamEvent): void {
    if (event.event === 'upgrade_starting') return;
    if (event.id !== this.holderProcessId) return;
    switch (event.event) {
      case 'output': {
        if (event.seq > this._lastSeq) {
          this._lastSeq = event.seq;
        }
        this.onOutputChunk?.(event);
        if (!this.suppressStreamWrites) {
          if (event.stream === 'stdout') {
            this.stdoutStream.write(event.data);
          } else {
            this.stderrStream.write(event.data);
          }
        }
        break;
      }
      case 'replay_end': {
        if (event.seq > this._lastSeq) {
          this._lastSeq = event.seq;
        }
        this._truncated = event.truncated;
        this._firstRetainedSeq = event.firstRetainedSeq;
        this._droppedChunks = event.droppedChunks;
        this._droppedBytes = event.droppedBytes;
        this.resolveReplay();
        break;
      }
      case 'exit': {
        if (this._exited) return;
        this._exited = true;
        this._exitCode = event.exitCode;
        this._signalCode = event.signal as NodeJS.Signals | null;
        this.resolveReplay();
        this.stdoutStream.end();
        this.stderrStream.end();
        this.emitter.emit('exit', this._exitCode, this._signalCode);
        break;
      }
      case 'detached': {
        if (this._detached) return;
        this._detached = true;
        this.resolveReplay();
        this.stdoutStream.end();
        this.stderrStream.end();
        break;
      }
    }
  }
}
