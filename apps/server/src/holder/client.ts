import net from 'node:net';
import {
  checkHolderProtocol,
  describeHolderIncompatibility,
  HolderError,
  HolderProtocolError,
  type HolderAttachResponse,
  type HolderHelloResponse,
  type HolderProcessSummary,
  type HolderSignalName,
  type HolderSignalResponse,
  type HolderSpawnParams,
  type HolderSpawnResponse,
  type HolderStreamEvent,
} from './protocol.js';

export interface HolderClientOptions {
  /** Connection and single-RPC timeout in milliseconds (default 3000ms). */
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Low-level NDJSON RPC + streaming client for `pa-holder` over a Unix socket.
 *
 * Security & privacy discipline:
 * - Unix domain socket only (never TCP).
 * - Never logs stdio bytes, argv values, or environment variables.
 */
export class HolderClient {
  private readonly socket: net.Socket;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<(event: HolderStreamEvent) => void>();
  private readonly closeListeners = new Set<(err?: Error) => void>();
  private nextReqId = 1;
  private lineBuf = '';
  private closed = false;

  private constructor(socket: net.Socket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;

    socket.on('data', (chunk: Buffer) => {
      this.onData(chunk.toString('utf8'));
    });

    socket.on('error', (err) => {
      this.handleClose(err);
    });

    socket.on('close', () => {
      this.handleClose();
    });
  }

  static connect(socketPath: string, opts: HolderClientOptions = {}): Promise<HolderClient> {
    const timeoutMs = opts.timeoutMs ?? 3_000;
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new HolderError('connect_timeout', `Timed out connecting to holder socket ${socketPath}`));
      }, timeoutMs);

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new HolderClient(socket, timeoutMs));
      });

      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new HolderError('connect_failed', `Could not connect to holder socket: ${err.message}`));
      });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onEvent(listener: (event: HolderStreamEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (err?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.rejectAllPending(new HolderError('closed', 'Holder client connection closed'));
  }

  async hello(): Promise<HolderHelloResponse> {
    const res = await this.rpc({ op: 'hello' });
    const protocol = res.protocol as { min?: unknown; max?: unknown } | undefined;
    const range =
      protocol && typeof protocol.min === 'number' && typeof protocol.max === 'number'
        ? { min: protocol.min, max: protocol.max }
        : null;
    const compat = checkHolderProtocol(range);
    if (!compat.compatible) {
      throw new HolderProtocolError(compat, describeHolderIncompatibility(compat));
    }
    return {
      holderVersion: String(res.holderVersion ?? ''),
      protocol: compat.hostRange,
      pid: Number(res.pid ?? 0),
      processCount: Number(res.processCount ?? 0),
      maxProcesses: Number(res.maxProcesses ?? 0),
      bufferBytes: Number(res.bufferBytes ?? 0),
      exitRetentionSecs: Number(res.exitRetentionSecs ?? 0),
    };
  }

  async spawn(params: HolderSpawnParams): Promise<HolderSpawnResponse> {
    const res = await this.rpc({
      op: 'spawn',
      argv: params.argv,
      ...(params.env !== undefined ? { env: params.env } : {}),
      cwd: params.cwd,
      mode: params.mode ?? 'pipe',
      ...(params.label !== undefined ? { label: params.label } : {}),
    });
    return {
      id: String(res.id),
      pid: Number(res.pid),
      label: typeof res.label === 'string' ? res.label : null,
      seq: Number(res.seq ?? 0),
    };
  }

  async attach(id: string, fromSeq = 0): Promise<HolderAttachResponse> {
    const res = await this.rpc({
      op: 'attach',
      id,
      fromSeq,
    });
    return {
      id: String(res.id),
      pid: Number(res.pid),
      label: typeof res.label === 'string' ? res.label : null,
      fromSeq: Number(res.fromSeq ?? 0),
      toSeq: Number(res.toSeq ?? 0),
      firstRetainedSeq: Number(res.firstRetainedSeq ?? 1),
      truncated: Boolean(res.truncated),
      droppedChunks: Number(res.droppedChunks ?? 0),
      droppedBytes: Number(res.droppedBytes ?? 0),
      exited: Boolean(res.exited),
      exitCode: typeof res.exitCode === 'number' ? res.exitCode : null,
      signal: typeof res.signal === 'string' ? res.signal : null,
    };
  }

  async write(id: string, data: Buffer | Uint8Array | string): Promise<number> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const res = await this.rpc({
      op: 'write',
      id,
      data: buf.toString('base64'),
    });
    return Number(res.bytesWritten ?? buf.length);
  }

  async eof(id: string): Promise<void> {
    await this.rpc({ op: 'eof', id });
  }

  async signal(id: string, signal: HolderSignalName): Promise<HolderSignalResponse> {
    const res = await this.rpc({ op: 'signal', id, signal });
    return {
      id: String(res.id),
      signaled: Boolean(res.signaled),
      alreadyExited: Boolean(res.alreadyExited),
    };
  }

  async list(labelPrefix?: string): Promise<HolderProcessSummary[]> {
    const res = await this.rpc({
      op: 'list',
      ...(labelPrefix !== undefined ? { labelPrefix } : {}),
    });
    const raw = Array.isArray(res.processes) ? res.processes : [];
    return raw as HolderProcessSummary[];
  }

  async forget(id: string): Promise<void> {
    await this.rpc({ op: 'forget', id });
  }

  private rpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new HolderError('closed', 'Holder client connection is closed'));
    }
    const reqId = `r${this.nextReqId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new HolderError('rpc_timeout', `Holder RPC timed out (${String(payload.op)})`));
      }, this.timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });

      const line = `${JSON.stringify({ reqId, ...payload })}\n`;
      this.socket.write(line, (err) => {
        if (!err) return;
        const entry = this.pending.get(reqId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(reqId);
          reject(new HolderError('write_failed', `Failed writing to holder socket: ${err.message}`));
        }
      });
    });
  }

  private onData(text: string): void {
    this.lineBuf += text;
    let newlineIdx = this.lineBuf.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.lineBuf.slice(0, newlineIdx).trim();
      this.lineBuf = this.lineBuf.slice(newlineIdx + 1);
      if (rawLine.length > 0) {
        this.handleLine(rawLine);
      }
      newlineIdx = this.lineBuf.indexOf('\n');
    }
  }

  private handleLine(rawLine: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type === 'res') {
      const reqId = typeof parsed.reqId === 'string' ? parsed.reqId : null;
      if (!reqId) return;
      const entry = this.pending.get(reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(reqId);
      if (parsed.ok === true) {
        entry.resolve(parsed);
      } else {
        const errObj = parsed.error as { code?: unknown; message?: unknown } | undefined;
        entry.reject(
          new HolderError(
            typeof errObj?.code === 'string' ? errObj.code : 'holder_error',
            typeof errObj?.message === 'string' ? errObj.message : 'Holder returned an error',
          ),
        );
      }
      return;
    }

    if (parsed.type === 'event') {
      const event = this.parseEvent(parsed);
      if (!event) return;
      for (const listener of this.eventListeners) {
        listener(event);
      }
    }
  }

  private parseEvent(parsed: Record<string, unknown>): HolderStreamEvent | null {
    const id = typeof parsed.id === 'string' ? parsed.id : '';
    switch (parsed.event) {
      case 'output':
        return {
          event: 'output',
          id,
          stream: parsed.stream === 'stderr' ? 'stderr' : 'stdout',
          seq: Number(parsed.seq ?? 0),
          data: Buffer.from(typeof parsed.data === 'string' ? parsed.data : '', 'base64'),
          replay: Boolean(parsed.replay),
        };
      case 'replay_end':
        return {
          event: 'replay_end',
          id,
          seq: Number(parsed.seq ?? 0),
          firstRetainedSeq: Number(parsed.firstRetainedSeq ?? 1),
          truncated: Boolean(parsed.truncated),
          droppedChunks: Number(parsed.droppedChunks ?? 0),
          droppedBytes: Number(parsed.droppedBytes ?? 0),
        };
      case 'exit':
        return {
          event: 'exit',
          id,
          exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
          signal: typeof parsed.signal === 'string' ? parsed.signal : null,
        };
      case 'detached':
        return {
          event: 'detached',
          id,
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'unknown',
        };
      default:
        return null;
    }
  }

  private handleClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(
      err
        ? new HolderError('socket_error', err.message)
        : new HolderError('socket_closed', 'Holder socket closed unexpectedly'),
    );
    for (const listener of this.closeListeners) {
      listener(err);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
