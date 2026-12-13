import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { JsonRpcHolderProcess } from '../holder/index.js';

export interface CodexOutboundRequest {
  id: string;
  method: string;
  threadId?: string | null;
  sentAt: number;
}

export interface CodexPendingServerRequest {
  id: number;
  threadId: string;
  method: string;
  params: Record<string, unknown>;
  seq: number;
}

export interface CodexHeldServerState {
  codexHome: string | null;
  nextRequestId: number;
  outboundInFlight: CodexOutboundRequest[];
  pendingServerRequests: CodexPendingServerRequest[];
}

export interface CodexRecoveredOutboundReply {
  id: string;
  method: string;
  result?: unknown;
  error?: string;
}

export interface CodexServerHolderOptions {
  socketPath: string;
  label: string;
  onSpawned?: (info: { holderProcessId: string; pid: number; state: CodexHeldServerState }) => void;
  onStateChanged?: (state: CodexHeldServerState) => void;
  onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
  onExited?: () => void;
}

export interface CodexServerReattachOptions {
  executablePath: string;
  env: Record<string, string>;
  cwd: string;
  holderSocketPath: string;
  holderProcessId: string;
  pid: number;
  fromSeq: number;
  savedState: CodexHeldServerState;
  onStateChanged?: (state: CodexHeldServerState) => void;
  onProcessedSeqChanged?: (seq: number, opts: { immediate: boolean }) => void;
  onExited?: () => void;
}

const CODEX_READ_ONLY_METHODS = new Set<string>([
  'model/list',
  'skills/list',
  'hooks/list',
  'collaborationMode/list',
  'experimentalFeature/list',
  'mcpServerStatus/list',
  'permissionProfile/list',
  'plugin/list',
  'thread/read',
  'thread/goal/get',
  'thread/memory/read',
  'thread/backgroundTerminals/list',
  'account/rateLimits/read',
  'account/usage/read',
  'memory/status',
]);

/**
 * One `codex app-server` process, shared by every `CodexSession` on this
 * server.
 *
 * Third shape of "structured" in this codebase: `StructuredSession` holds an
 * SDK query open, `AgySession` holds one `agy` subprocess open per session and
 * writes NDJSON prompts to its stdin, `OpencodeSession`
 * talks HTTP + SSE to a shared daemon. This one talks newline-delimited
 * JSON-RPC 2.0 over the child's stdin/stdout (confirmed empirically against
 * the real, installed CLI v0.147.0 — the protocol's own schema says nothing
 * about wire framing, only payload shapes). `codex app-server` is bidirectional:
 * it sends *us* requests too — a real approval gate (`item/commandExecution/
 * requestApproval`, `item/fileChange/requestApproval`) that genuinely blocks
 * the tool call until answered, unlike `agy`'s headless mode. One `initialize`
 * handshake per process; every session after that is a `thread/start` over
 * the same connection, demuxed by `threadId`.
 */
export class CodexServerManager extends EventEmitter<{ crashed: [] }> {
  private child: ChildProcessWithoutNullStreams | null = null;
  private holderProc: JsonRpcHolderProcess | null = null;
  private _holderProcessId: string | null = null;
  private _pid: number | null = null;
  private _isHeld = false;
  private starting: Promise<void> | null = null;
  private ready = false;
  private _codexHome: string | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly outboundInFlight = new Map<string, CodexOutboundRequest>();
  private readonly recoveredOutboundInFlight = new Map<string, CodexOutboundRequest>();
  private readonly pendingServerRequests = new Map<number, CodexPendingServerRequest>();
  private readonly deliveredServerRequestIds = new Set<number>();
  private readonly handlers = new Map<string, (message: JsonRpcIncoming) => void>();
  private readonly recoveredReplyHandlers = new Map<
    string,
    (reply: CodexRecoveredOutboundReply) => void
  >();

  constructor(
    private readonly opts: {
      executablePath: string;
      env: Record<string, string>;
      cwd: string;
      holder?: CodexServerHolderOptions;
    },
  ) {
    super();
    this._isHeld = Boolean(opts.holder);
  }

  /**
   * PA-291: Reattach to an already-initialized held `codex app-server` owned
   * by `pa-holder`. Does NOT send a new `initialize` request; buffers replayed
   * stdout until `finishReattachReplay()` is called after all surviving
   * `CodexSession` threads have registered their handlers.
   */
  static async reattach(opts: CodexServerReattachOptions): Promise<CodexServerManager> {
    const manager = new CodexServerManager({
      executablePath: opts.executablePath,
      env: opts.env,
      cwd: opts.cwd,
      holder: {
        socketPath: opts.holderSocketPath,
        label: 'pa:server:codex',
        onStateChanged: opts.onStateChanged,
        onProcessedSeqChanged: opts.onProcessedSeqChanged,
        onExited: opts.onExited,
      },
    });
    manager._isHeld = true;
    manager._holderProcessId = opts.holderProcessId;
    manager._pid = opts.pid;
    manager._codexHome = opts.savedState.codexHome;
    manager.ready = true;

    let maxIdNum = opts.savedState.nextRequestId;
    for (const req of opts.savedState.outboundInFlight) {
      manager.recoveredOutboundInFlight.set(req.id, req);
      const m = /^pa_(\d+)$/.exec(req.id);
      if (m) maxIdNum = Math.max(maxIdNum, Number(m[1]) + 1);
    }
    // Leave a generous gap so post-restart outbound ids never collide with pre-restart in-flight ids.
    manager.nextRequestId = maxIdNum + 100;

    for (const pendingReq of opts.savedState.pendingServerRequests) {
      manager.pendingServerRequests.set(pendingReq.id, pendingReq);
    }

    const holderProc = await JsonRpcHolderProcess.attach(
      opts.holderSocketPath,
      opts.holderProcessId,
      opts.fromSeq,
      {
        onStdoutLine: (line, seq) => manager.handleLine(line, seq),
        onProcessedSeqChanged: (seq, flushOpts) =>
          opts.onProcessedSeqChanged?.(seq, flushOpts),
        onExit: () => {
          manager.handleHeldProcessExit(true);
        },
        onError: () => {
          manager.handleHeldProcessExit(true);
        },
      },
    );
    manager.holderProc = holderProc;
    manager._pid = holderProc.pid;
    return manager;
  }

  get isHeld(): boolean {
    return this._isHeld;
  }

  get holderProcessId(): string | null {
    return this._holderProcessId;
  }

  get pid(): number | null {
    return this._pid ?? this.child?.pid ?? null;
  }

  get isLive(): boolean {
    return this.ready || this.starting !== null;
  }

  get exitedBeforeAttach(): boolean {
    return this.holderProc?.exitedBeforeAttach === true;
  }

  snapshotHeldState(): CodexHeldServerState {
    return {
      codexHome: this._codexHome,
      nextRequestId: this.nextRequestId,
      outboundInFlight: [
        ...this.recoveredOutboundInFlight.values(),
        ...this.outboundInFlight.values(),
      ],
      pendingServerRequests: [...this.pendingServerRequests.values()],
    };
  }

  private notifyStateChanged(): void {
    if (!this._isHeld) return;
    this.opts.holder?.onStateChanged?.(this.snapshotHeldState());
  }

  /**
   * Called after every surviving `CodexSession` has called `register()` on
   * this reattached server: re-injects any persisted unanswered server→client
   * requests (approvals) and drains the holder's buffered stdout replay through
   * the normal JSON-RPC parser.
   */
  async finishReattachReplay(): Promise<void> {
    if (!this.holderProc) return;
    // Re-inject persisted unanswered approvals unless the process already exited while detached.
    if (!this.holderProc.exitedBeforeAttach && this.pendingServerRequests.size > 0) {
      for (const req of [...this.pendingServerRequests.values()]) {
        const handler = this.handlers.get(req.threadId);
        if (!handler) continue;
        this.deliveredServerRequestIds.add(req.id);
        handler({
          method: req.method,
          params: req.params,
          id: req.id,
        });
      }
    } else if (this.holderProc.exitedBeforeAttach && this.pendingServerRequests.size > 0) {
      this.pendingServerRequests.clear();
      this.notifyStateChanged();
    }

    await this.holderProc.drainReplay();
  }

  private handleHeldProcessExit(wasReady: boolean): void {
    this.holderProc = null;
    this._holderProcessId = null;
    this._pid = null;
    this.ready = false;
    this._codexHome = null;
    this.outboundInFlight.clear();
    this.recoveredOutboundInFlight.clear();
    this.pendingServerRequests.clear();
    this.deliveredServerRequestIds.clear();
    this.rejectAllPending(new Error('codex app-server exited.'));
    this.opts.holder?.onExited?.();
    if (wasReady) this.emit('crashed');
  }

  /**
   * The `codexHome` path reported by `codex app-server`'s `initialize` result
   * (e.g. `~/.codex` or `$CODEX_HOME`), or `null` before initialization.
   */
  get codexHome(): string | null {
    return this._codexHome;
  }

  async ensureStarted(): Promise<void> {
    if (this.ready) return;
    // Cleared once this attempt settles, success or failure, so a later
    // crash (child exits after `ready` was true) or a failed spawn both
    // leave the next call free to retry instead of replaying a stale
    // rejected promise forever.
    if (!this.starting) {
      this.starting = this.spawnAndInitialize().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private spawnAndInitialize(): Promise<void> {
    if (this.opts.holder) {
      return this.spawnHeldAndInitialize(this.opts.holder);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGTERM');
        reject(new Error('codex app-server did not respond to initialize in time.'));
      }, 15_000);
      timeout.unref?.();

      // Default transport is stdio:// — explicit here so a future default
      // change upstream cannot silently switch this to something else.
      const child = spawn(this.opts.executablePath, ['app-server', '--stdio'], {
        cwd: this.opts.cwd,
        env: this.opts.env,
      });
      this.child = child;
      this._pid = child.pid ?? null;

      let stderrTail = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-4000);
      });

      readline.createInterface({ input: child.stdout }).on('line', (line) => this.handleLine(line, 0));

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(err);
      });

      child.on('exit', (code) => {
        const wasReady = this.ready;
        this.child = null;
        this._pid = null;
        this.ready = false;
        this._codexHome = null;
        this.rejectAllPending(new Error('codex app-server exited.'));
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(
            new Error(
              stderrTail.trim() || `codex app-server exited with code ${code} before it was ready.`,
            ),
          );
        }
        if (wasReady) this.emit('crashed');
      });

      // `clientInfo` is required by the real server; version/title are
      // cosmetic (shown in its own diagnostics), not load-bearing.
      //
      // `capabilities.experimentalApi: true` opts every session sharing this
      // one process into codex's experimental RPC surface — confirmed live
      // (v0.147.0) that `thread/settings/update` (the only call that lets
      // `CodexSession` switch a thread's model/effort live — see
      // `CodexSession.setModel`/`setEffort`) is otherwise rejected outright
      // with "requires experimentalApi capability", not a soft no-op. This is
      // a deliberate, process-wide opt-in into an API codex's own schema
      // marks unstable, made once here rather than per-session, since the
      // capability is negotiated at `initialize` and there is only one of
      // those per shared process.
      this.sendRequestOn(child, 'initialize', {
        clientInfo: { name: 'pocketagent', title: 'PocketAgent', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }).then(
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (isRecord(res) && typeof res.codexHome === 'string' && res.codexHome.trim().length > 0) {
            this._codexHome = res.codexHome.trim();
          }
          this.ready = true;
          resolve();
        },
        (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(err);
        },
      );
    });
  }

  private async spawnHeldAndInitialize(holderOpts: CodexServerHolderOptions): Promise<void> {
    let stderrTail = '';
    let settled = false;
    let rejectInit: ((err: Error) => void) | null = null;

    const holderProc = await JsonRpcHolderProcess.spawn(
      holderOpts.socketPath,
      {
        argv: [this.opts.executablePath, 'app-server', '--stdio'],
        env: this.opts.env,
        cwd: this.opts.cwd,
        label: holderOpts.label,
      },
      {
        onStdoutLine: (line, seq) => this.handleLine(line, seq),
        onStderrText: (text) => {
          stderrTail = (stderrTail + text).slice(-4000);
        },
        onProcessedSeqChanged: (seq, flushOpts) =>
          holderOpts.onProcessedSeqChanged?.(seq, flushOpts),
        onExit: (code) => {
          const wasReady = this.ready;
          this.handleHeldProcessExit(wasReady);
          if (!settled) {
            settled = true;
            rejectInit?.(
              new Error(
                stderrTail.trim() || `codex app-server exited with code ${code} before it was ready.`,
              ),
            );
          }
        },
        onError: (err) => {
          const wasReady = this.ready;
          this.handleHeldProcessExit(wasReady);
          if (!settled) {
            settled = true;
            rejectInit?.(err);
          }
        },
      },
    );

    this.holderProc = holderProc;
    this._holderProcessId = holderProc.holderProcessId;
    this._pid = holderProc.pid;
    this._isHeld = true;

    await new Promise<void>((resolve, reject) => {
      rejectInit = reject;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        holderProc.kill('SIGTERM');
        reject(new Error('codex app-server did not respond to initialize in time.'));
      }, 15_000);
      timeout.unref?.();

      this.sendRequestOnHeld(holderProc, 'initialize', {
        clientInfo: { name: 'pocketagent', title: 'PocketAgent', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }).then(
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (isRecord(res) && typeof res.codexHome === 'string' && res.codexHome.trim().length > 0) {
            this._codexHome = res.codexHome.trim();
          }
          this.ready = true;
          holderOpts.onSpawned?.({
            holderProcessId: holderProc.holderProcessId,
            pid: holderProc.pid,
            state: this.snapshotHeldState(),
          });
          resolve();
        },
        (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(err);
        },
      );
    });
  }

  private handleLine(line: string, seq: number): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return false; // Never let one malformed line take down the connection.
    }
    if (!isRecord(message)) return false;

    // A response to one of *our* outgoing requests: has our own string id,
    // no `method`. See `sendRequestOn` — we mint string ids specifically so
    // they can never collide with the plain integers the server uses for its
    // own requests to us, which matters because both directions share one
    // connection.
    if (typeof message.id === 'string' && message.method === undefined) {
      const hadOutbound = this.outboundInFlight.delete(message.id);
      const entry = this.pending.get(message.id);
      if (entry) {
        this.pending.delete(message.id);
        if (hadOutbound) this.notifyStateChanged();
        if ('error' in message) {
          entry.reject(new Error(describeJsonRpcError(message.error)));
        } else {
          entry.resolve(message.result);
        }
        return hadOutbound;
      }

      // PA-291: Match a late reply to an outbound request that was in flight
      // across a PocketAgent restart (never re-sent).
      const recovered = this.recoveredOutboundInFlight.get(message.id);
      if (recovered) {
        this.recoveredOutboundInFlight.delete(message.id);
        this.notifyStateChanged();
        if (recovered.threadId) {
          const handler = this.recoveredReplyHandlers.get(recovered.threadId);
          if (handler) {
            handler({
              id: recovered.id,
              method: recovered.method,
              ...('error' in message
                ? { error: describeJsonRpcError(message.error) }
                : { result: message.result }),
            });
          }
        }
        return true;
      }
      if (hadOutbound) this.notifyStateChanged();
      return false;
    }

    // Everything else is either a notification (`method`, no `id`) or a
    // genuine server->client request (`method` + `id`, reply owed). Both are
    // scoped to a thread via `params.threadId` where there is one to attach
    // to; global, thread-less messages (rate limits, account updates, mcp
    // startup) have no session to reach.
    if (typeof message.method === 'string') {
      const params = isRecord(message.params) ? message.params : {};
      const threadId = typeof params.threadId === 'string' ? params.threadId : null;
      if (!threadId) return false;
      const serverReqId = typeof message.id === 'number' ? message.id : undefined;

      if (serverReqId !== undefined && this._isHeld) {
        if (this.deliveredServerRequestIds.has(serverReqId)) {
          // Already re-injected from persisted state on reattach; never double-raise.
          return false;
        }
        this.deliveredServerRequestIds.add(serverReqId);
        this.pendingServerRequests.set(serverReqId, {
          id: serverReqId,
          threadId,
          method: message.method,
          params,
          seq,
        });
        this.notifyStateChanged();
      } else if (message.method === 'turn/completed' && this._isHeld) {
        // Prune any stale pending requests belonging to this thread once its turn finishes.
        let pruned = false;
        for (const [reqId, pendingReq] of [...this.pendingServerRequests]) {
          if (pendingReq.threadId === threadId) {
            this.pendingServerRequests.delete(reqId);
            pruned = true;
          }
        }
        if (pruned) this.notifyStateChanged();
      }

      this.handlers.get(threadId)?.({
        method: message.method,
        params,
        id: serverReqId,
      });

      return serverReqId !== undefined || message.method === 'turn/completed';
    }
    return false;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private sendRequestOn(child: ChildProcessWithoutNullStreams, method: string, params: unknown): Promise<unknown> {
    const id = `pa_${this.nextRequestId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private sendRequestOnHeld(
    holderProc: JsonRpcHolderProcess,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const id = `pa_${this.nextRequestId++}`;
    const threadId = isRecord(params) && typeof params.threadId === 'string' ? params.threadId : null;
    this.outboundInFlight.set(id, { id, method, threadId, sentAt: Date.now() });
    if (!CODEX_READ_ONLY_METHODS.has(method)) {
      this.notifyStateChanged();
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        holderProc.writeLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        this.outboundInFlight.delete(id);
        this.notifyStateChanged();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async sendRequest<T = unknown>(method: string, params: unknown): Promise<T> {
    await this.ensureStarted();
    if (this.holderProc) {
      return this.sendRequestOnHeld(this.holderProc, method, params) as Promise<T>;
    }
    const child = this.child;
    if (!child) throw new Error('codex app-server is not running.');
    return this.sendRequestOn(child, method, params) as Promise<T>;
  }

  /** Answers a server-initiated request (an approval, most importantly). No response-to-our-response is expected. */
  replyToServerRequest(id: number, result: unknown): void {
    const hadPending = this.pendingServerRequests.delete(id);
    if (hadPending) this.notifyStateChanged();
    if (this.holderProc) {
      try {
        this.holderProc.writeLine(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch {
        /* holder process already gone */
      }
      return;
    }
    if (!this.child) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  }

  register(
    threadId: string,
    handler: (message: JsonRpcIncoming) => void,
    recoveredReplyHandler?: (reply: CodexRecoveredOutboundReply) => void,
  ): void {
    this.handlers.set(threadId, handler);
    if (recoveredReplyHandler) {
      this.recoveredReplyHandlers.set(threadId, recoveredReplyHandler);
    }
  }

  unregister(threadId: string): void {
    this.handlers.delete(threadId);
    this.recoveredReplyHandlers.delete(threadId);
  }

  /**
   * Detaches the holder socket on PocketAgent shutdown without terminating
   * the held `codex app-server` process inside `pa-holder`.
   */
  detach(): void {
    this.notifyStateChanged();
    this.handlers.clear();
    this.recoveredReplyHandlers.clear();
    this.rejectAllPending(new Error('codex app-server detaching for PocketAgent restart.'));
    this.removeAllListeners();
    if (this.holderProc) {
      this.holderProc.detach();
      this.holderProc = null;
    }
    this.ready = false;
    this.starting = null;
  }

  dispose(): void {
    this.handlers.clear();
    this.recoveredReplyHandlers.clear();
    this.outboundInFlight.clear();
    this.recoveredOutboundInFlight.clear();
    this.pendingServerRequests.clear();
    this.deliveredServerRequestIds.clear();
    this.rejectAllPending(new Error('codex app-server is shutting down.'));
    this.removeAllListeners();
    if (this.holderProc) {
      this.holderProc.kill('SIGTERM');
      this.holderProc.detach();
      this.holderProc = null;
    }
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
    this._holderProcessId = null;
    this._pid = null;
    this.ready = false;
    this.starting = null;
  }
}

/** A notification (`id` undefined) or a server request awaiting a reply (`id` set). */
export interface JsonRpcIncoming {
  method: string;
  params: Record<string, unknown>;
  id?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeJsonRpcError(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return 'codex app-server request failed.';
}
