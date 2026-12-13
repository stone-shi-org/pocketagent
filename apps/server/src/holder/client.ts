import net from 'node:net';
import {
  checkHolderProtocol,
  describeHolderIncompatibility,
  HolderError,
  HolderProtocolError,
  type HolderAttachResponse,
  type HolderHelloResponse,
  type HolderProcessSummary,
  type HolderResizeResponse,
  type HolderShutdownResponse,
  type HolderSignalName,
  type HolderSignalResponse,
  type HolderSpawnParams,
  type HolderSpawnResponse,
  type HolderStreamEvent,
  type HolderUpgradeResult,
  type HolderWireLastUpgrade,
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
    const rawLastUpgrade = res.lastUpgrade as Record<string, unknown> | null | undefined;
    let lastUpgrade: HolderWireLastUpgrade | null = null;
    if (
      rawLastUpgrade &&
      typeof rawLastUpgrade === 'object' &&
      typeof rawLastUpgrade.fromVersion === 'string' &&
      typeof rawLastUpgrade.toVersion === 'string'
    ) {
      lastUpgrade = {
        fromVersion: rawLastUpgrade.fromVersion,
        toVersion: rawLastUpgrade.toVersion,
        processesKept: Number(rawLastUpgrade.processesKept ?? 0),
        upgradedAtMs: Number(rawLastUpgrade.upgradedAtMs ?? 0),
      };
    }
    return {
      holderVersion: String(res.holderVersion ?? ''),
      protocol: compat.hostRange,
      negotiatedProtocol: compat.negotiatedVersion,
      pid: Number(res.pid ?? 0),
      processCount: Number(res.processCount ?? 0),
      maxProcesses: Number(res.maxProcesses ?? 0),
      bufferBytes: Number(res.bufferBytes ?? 0),
      exitRetentionSecs: Number(res.exitRetentionSecs ?? 0),
      supportsInPlaceUpgrade:
        compat.negotiatedVersion >= 2 && Boolean(res.supportsInPlaceUpgrade),
      lastUpgrade,
      supportsPty: compat.negotiatedVersion >= 3 && Boolean(res.supportsPty),
      runnerImageVersion:
        compat.negotiatedVersion >= 3 && typeof res.runnerImageVersion === 'string' && res.runnerImageVersion.trim() !== ''
          ? res.runnerImageVersion.trim()
          : null,
    };
  }

  async spawn(params: HolderSpawnParams): Promise<HolderSpawnResponse> {
    const res = await this.rpc({
      op: 'spawn',
      argv: params.argv,
      ...(params.env !== undefined ? { env: params.env } : {}),
      cwd: params.cwd,
      mode: params.mode ?? 'pipe',
      ...(params.cols !== undefined ? { cols: params.cols } : {}),
      ...(params.rows !== undefined ? { rows: params.rows } : {}),
      ...(params.label !== undefined ? { label: params.label } : {}),
    });
    return {
      id: String(res.id),
      pid: Number(res.pid),
      label: typeof res.label === 'string' ? res.label : null,
      seq: Number(res.seq ?? 0),
    };
  }

  /** Protocol v3: resize a PTY-mode process via `TIOCSWINSZ`. */
  async resize(id: string, cols: number, rows: number): Promise<HolderResizeResponse> {
    const res = await this.rpc({ op: 'resize', id, cols, rows });
    return {
      id: String(res.id),
      cols: Number(res.cols ?? cols),
      rows: Number(res.rows ?? rows),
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

  /**
   * Protocol v2: requests an in-place `execve` upgrade to `binaryPath`.
   *
   * On pre-exec refusal (`self_test_failed`, `invalid_binary`, `in_place_unavailable`,
   * `unsupported_op`, `handoff_failed`) or `execve_failed`, rejects with the holder's
   * `HolderError`. On successful `execve`, the holder emits `upgrade_starting` and the
   * kernel closes the client socket atomically (`FD_CLOEXEC`), resolving with the
   * handoff metadata so the caller can reconnect and verify `hello()`.
   */
  async upgrade(binaryPath: string, timeoutMs = 10_000): Promise<HolderUpgradeResult> {
    if (this.closed) {
      throw new HolderError('closed', 'Holder client connection is closed');
    }

    let startingInfo: HolderUpgradeResult | null = null;
    const unsubEvent = this.onEvent((ev) => {
      if (ev.event === 'upgrade_starting') {
        startingInfo = {
          executing: true,
          fromVersion: ev.fromVersion,
          toVersion: ev.toVersion,
          processCount: ev.processCount,
        };
      }
    });

    try {
      await this.rpc({ op: 'upgrade', binaryPath }, timeoutMs);
      // If a mock or future holder sends an explicit ok response after upgrade_starting.
      if (startingInfo) return startingInfo;
      return {
        executing: true,
        fromVersion: '',
        toVersion: '',
        processCount: 0,
      };
    } catch (err) {
      // Expected success signal for execve handoff: `upgrade_starting` arrived
      // and then the kernel closed this FD_CLOEXEC socket atomically.
      if (
        startingInfo !== null &&
        err instanceof HolderError &&
        (err.code === 'socket_closed' || err.code === 'socket_error')
      ) {
        return startingInfo;
      }
      throw err;
    } finally {
      unsubEvent();
    }
  }

  /**
   * Protocol v2: requests graceful holder shutdown (used for idle-restart fallback
   * with `onlyIfIdle: true` and `exitCode: 75` so systemd `Restart=on-failure`
   * restarts the daemon onto the newly staged binary).
   */
  async shutdown(
    opts: { onlyIfIdle?: boolean; exitCode?: number } = {},
  ): Promise<HolderShutdownResponse> {
    const res = await this.rpc({
      op: 'shutdown',
      ...(opts.onlyIfIdle !== undefined ? { onlyIfIdle: opts.onlyIfIdle } : {}),
      ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
    });
    return {
      shuttingDown: Boolean(res.shuttingDown),
      exitCode: Number(res.exitCode ?? 0),
    };
  }

  private rpc(
    payload: Record<string, unknown>,
    timeoutOverrideMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new HolderError('closed', 'Holder client connection is closed'));
    }
    const reqId = `r${this.nextReqId++}`;
    const effectiveTimeout = timeoutOverrideMs ?? this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new HolderError('rpc_timeout', `Holder RPC timed out (${String(payload.op)})`));
      }, effectiveTimeout);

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
      case 'upgrade_starting':
        return {
          event: 'upgrade_starting',
          fromVersion: typeof parsed.fromVersion === 'string' ? parsed.fromVersion : '',
          toVersion: typeof parsed.toVersion === 'string' ? parsed.toVersion : '',
          processCount: Number(parsed.processCount ?? 0),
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
