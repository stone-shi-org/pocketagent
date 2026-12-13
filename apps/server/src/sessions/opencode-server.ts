import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { SessionHolderDirectReason } from '@pocketagent/protocol';
import { HolderSpawnedProcess, sanitizeHolderEnv } from '../holder/index.js';

export interface OpencodeServerHeldSpawnInfo {
  holderProcessId: string;
  pid: number;
  baseUrl: string;
  apiVersion: 'v1' | 'v2';
  password: string | null;
}

export interface OpencodeServerHolderOptions {
  socketPath: string;
  label: string;
  onSpawned?: (info: OpencodeServerHeldSpawnInfo) => void;
  onExited?: () => void;
}

export interface OpencodeServerReattachOptions {
  executablePath: string;
  env: Record<string, string>;
  cwd: string;
  logger?: { warn: (o: object, m?: string) => void };
  holderSocketPath: string;
  holderProcessId: string;
  pid: number;
  fromSeq: number;
  baseUrl: string;
  apiVersion: 'v1' | 'v2';
  password: string | null;
  onExited?: () => void;
}

/**
 * One `opencode serve` process, shared by every `OpencodeSession` on this
 * server.
 *
 * This is a different shape from Claude's `StructuredSession` (one Agent SDK
 * query per chat) and `AgySession` (one `agy` process per session): opencode's
 * server is a genuine multi-session daemon — `POST /session?directory=<cwd>`
 * takes the working directory per request, not at spawn time — so spawning
 * one per chat would waste the ~1-2s plugin/provider/LSP boot sequence for no
 * reason. Lazily started on the first opencode session, kept running for the
 * life of this process, torn down in `SessionManager.shutdown()`.
 *
 * Events arrive over `GET /event` SSE streams demuxed by `properties.sessionID`
 * (opencode's own per-session `/session/{id}/event` exists too, but one
 * connection per directory covers every session in it). This is *not* one
 * single global stream, even though the daemon itself is: `/event` only
 * delivers session/message events when called with a matching `directory`
 * query param (confirmed against its own OpenAPI doc and by observation —
 * without it you get `server.connected`/`server.heartbeat` and nothing else,
 * silently, forever). So one SSE connection is kept per distinct directory
 * that has a registered session, ref-counted as sessions for that directory
 * come and go, rather than one connection for the whole process.
 */
export class OpencodeServerManager extends EventEmitter<{ crashed: [] }> {
  private child: ChildProcessWithoutNullStreams | null = null;
  private holderProc: HolderSpawnedProcess | null = null;
  private _holderProcessId: string | null = null;
  private _pid: number | null = null;
  private _isHeld = false;
  private readonly _directReason: SessionHolderDirectReason | null;
  private baseUrl: string | null = null;
  private password: string | null = null;
  private _apiVersion: 'v1' | 'v2' = 'v1';
  private starting: Promise<string> | null = null;
  private ready = false;
  private readonly eventStreams = new Map<
    string,
    { abort: AbortController; refCount: number; connected: Promise<void>; resolveConnected: () => void }
  >();
  private readonly handlers = new Map<string, { directory: string; handler: (raw: unknown) => void }>();

  constructor(
    private readonly opts: {
      executablePath: string;
      env: Record<string, string>;
      cwd: string;
      logger?: { warn: (o: object, m?: string) => void };
      holder?: OpencodeServerHolderOptions;
      directReason?: SessionHolderDirectReason | null;
    },
  ) {
    super();
    this._isHeld = Boolean(opts.holder);
    this._directReason = opts.holder ? null : (opts.directReason ?? null);
  }

  /**
   * PA-291: Reattach to an already-running held `opencode serve` process owned
   * by `pa-holder`, verifying HTTP reachability on its persisted loopback port
   * and attaching to `pa-holder` from `fromSeq` to monitor future exits.
   */
  static async reattach(opts: OpencodeServerReattachOptions): Promise<OpencodeServerManager> {
    const manager = new OpencodeServerManager({
      executablePath: opts.executablePath,
      env: opts.env,
      cwd: opts.cwd,
      logger: opts.logger,
      holder: {
        socketPath: opts.holderSocketPath,
        label: 'pa:server:opencode',
        onExited: opts.onExited,
      },
    });
    manager.baseUrl = opts.baseUrl;
    manager._apiVersion = opts.apiVersion;
    manager.password = opts.password;
    manager._holderProcessId = opts.holderProcessId;
    manager._pid = opts.pid;
    manager._isHeld = true;
    manager.ready = true;

    // Verify the held HTTP server is genuinely reachable before accepting reattach.
    const probePath = opts.apiVersion === 'v2' ? '/api/command' : '/command';
    const probeQuery =
      opts.apiVersion === 'v2'
        ? { 'location[directory]': opts.cwd }
        : { directory: opts.cwd };
    const probeUrl = new URL(probePath, opts.baseUrl);
    for (const [k, v] of Object.entries(probeQuery)) {
      probeUrl.searchParams.set(k, v);
    }
    const headers: Record<string, string> = {};
    if (opts.apiVersion === 'v2' && opts.password) {
      headers['Authorization'] = `Basic ${Buffer.from(`opencode:${opts.password}`).toString('base64')}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    timer.unref?.();
    try {
      const res = await fetch(probeUrl, { method: 'GET', headers, signal: controller.signal });
      if (!res.ok) {
        throw new Error(`opencode reattach probe ${probePath} returned HTTP ${res.status}`);
      }
    } finally {
      clearTimeout(timer);
    }

    const holderProc = await HolderSpawnedProcess.attach(
      opts.holderSocketPath,
      opts.holderProcessId,
      opts.fromSeq,
      { suppressStreamWrites: true },
    );
    if (holderProc.exitCode !== null || holderProc.signalCode !== null) {
      holderProc.detach();
      throw new Error('held opencode serve exited before reattach completed');
    }
    manager.holderProc = holderProc;
    manager._pid = holderProc.pid;
    holderProc.on('exit', () => {
      manager.handleProcessExit(true);
    });
    return manager;
  }

  get apiVersion(): 'v1' | 'v2' {
    return this._apiVersion;
  }

  get isV2(): boolean {
    return this._apiVersion === 'v2';
  }

  get isHeld(): boolean {
    return this._isHeld;
  }

  get holderProcessId(): string | null {
    return this._holderProcessId;
  }

  get directReason(): SessionHolderDirectReason | null {
    return this._directReason;
  }

  get pid(): number | null {
    return this._pid ?? this.child?.pid ?? null;
  }

  /** True while this server instance is starting or ready (live). */
  get isLive(): boolean {
    return this.ready || this.starting !== null;
  }

  private handleProcessExit(wasReady: boolean): void {
    this.child = null;
    this.holderProc = null;
    this._holderProcessId = null;
    this._pid = null;
    this.baseUrl = null;
    this.password = null;
    this._apiVersion = 'v1';
    this.ready = false;
    for (const { abort, resolveConnected } of this.eventStreams.values()) {
      abort.abort();
      resolveConnected();
    }
    this.eventStreams.clear();
    this.starting = null;
    this.opts.holder?.onExited?.();
    if (wasReady) this.emit('crashed');
  }

  /** Spawns the server on first call; every later call reuses it. */
  async ensureStarted(): Promise<string> {
    if (this.baseUrl) return this.baseUrl;
    if (!this.starting) this.starting = this.spawnAndWait();
    return this.starting;
  }

  private spawnAndWait(): Promise<string> {
    if (this.opts.holder) {
      return this.spawnHeldAndWait(this.opts.holder);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        fn();
      };

      const child = spawn(
        this.opts.executablePath,
        ['serve', '--port', '0', '--hostname', '127.0.0.1'],
        { cwd: this.opts.cwd, env: this.opts.env },
      );
      this.child = child;
      this._pid = child.pid ?? null;

      const timeout = setTimeout(() => {
        settle(() => {
          child.kill('SIGTERM');
          reject(new Error('opencode serve did not report a listening address in time.'));
        });
      }, 15_000);
      timeout.unref?.();

      let stderrTail = '';
      const onLine = (line: string): void => {
        // v1 prints: `opencode server listening on http://127.0.0.1:PORT`
        // v2 prints: `server listening on http://127.0.0.1:PORT`
        // followed immediately by `server password <token>`.
        const v1Match = /^opencode server listening on (http:\/\/\S+)/.exec(line);
        if (v1Match && v1Match[1]) {
          this._apiVersion = 'v1';
          this.baseUrl = v1Match[1];
          this.ready = true;
          settle(() => resolve(this.baseUrl!));
          return;
        }

        const v2Match = /^server listening on (http:\/\/\S+)/.exec(line);
        if (v2Match && v2Match[1]) {
          this._apiVersion = 'v2';
          this.baseUrl = v2Match[1];
          if (this.password) {
            this.ready = true;
            settle(() => resolve(this.baseUrl!));
          } else {
            // Give up to 1000ms for "server password <token>" line
            setTimeout(() => {
              if (this.baseUrl && !this.ready) {
                this.ready = true;
                settle(() => resolve(this.baseUrl!));
              }
            }, 1000).unref?.();
          }
          return;
        }

        const pwMatch = /^server password (\S+)/.exec(line);
        if (pwMatch && pwMatch[1]) {
          this.password = pwMatch[1];
          this._apiVersion = 'v2';
          if (this.baseUrl && !this.ready) {
            this.ready = true;
            settle(() => resolve(this.baseUrl!));
          }
          return;
        }
      };

      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        stderrTail = (stderrTail + line + '\n').slice(-4000);
        onLine(line);
      });
      readline.createInterface({ input: child.stderr }).on('line', (line) => {
        stderrTail = (stderrTail + line + '\n').slice(-4000);
        onLine(line);
      });

      child.on('error', (err) => {
        settle(() => reject(err));
      });

      child.on('exit', (code) => {
        const wasReady = this.ready;
        this.handleProcessExit(wasReady);
        settle(() =>
          reject(
            new Error(
              stderrTail.trim() || `opencode serve exited with code ${code} before it was ready.`,
            ),
          ),
        );
      });
    });
  }

  private async spawnHeldAndWait(holderOpts: OpencodeServerHolderOptions): Promise<string> {
    const holderProc = await HolderSpawnedProcess.spawn(holderOpts.socketPath, {
      argv: [this.opts.executablePath, 'serve', '--port', '0', '--hostname', '127.0.0.1'],
      env: sanitizeHolderEnv(this.opts.env),
      cwd: this.opts.cwd,
      mode: 'pipe',
      label: holderOpts.label,
    });
    this.holderProc = holderProc;
    this._holderProcessId = holderProc.holderProcessId;
    this._pid = holderProc.pid;
    this._isHeld = true;

    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        fn();
      };

      const finishReady = (): void => {
        this.ready = true;
        holderOpts.onSpawned?.({
          holderProcessId: holderProc.holderProcessId,
          pid: holderProc.pid,
          baseUrl: this.baseUrl!,
          apiVersion: this._apiVersion,
          password: this.password,
        });
        settle(() => resolve(this.baseUrl!));
      };

      const timeout = setTimeout(() => {
        settle(() => {
          holderProc.kill('SIGTERM');
          reject(new Error('opencode serve did not report a listening address in time.'));
        });
      }, 15_000);
      timeout.unref?.();

      let stderrTail = '';
      const onLine = (line: string): void => {
        const v1Match = /^opencode server listening on (http:\/\/\S+)/.exec(line);
        if (v1Match && v1Match[1]) {
          this._apiVersion = 'v1';
          this.baseUrl = v1Match[1];
          finishReady();
          return;
        }

        const v2Match = /^server listening on (http:\/\/\S+)/.exec(line);
        if (v2Match && v2Match[1]) {
          this._apiVersion = 'v2';
          this.baseUrl = v2Match[1];
          if (this.password) {
            finishReady();
          } else {
            setTimeout(() => {
              if (this.baseUrl && !this.ready) {
                finishReady();
              }
            }, 1000).unref?.();
          }
          return;
        }

        const pwMatch = /^server password (\S+)/.exec(line);
        if (pwMatch && pwMatch[1]) {
          this.password = pwMatch[1];
          this._apiVersion = 'v2';
          if (this.baseUrl && !this.ready) {
            finishReady();
          }
          return;
        }
      };

      readline.createInterface({ input: holderProc.stdout }).on('line', (line) => {
        stderrTail = (stderrTail + line + '\n').slice(-4000);
        onLine(line);
      });
      readline.createInterface({ input: holderProc.stderr }).on('line', (line) => {
        stderrTail = (stderrTail + line + '\n').slice(-4000);
        onLine(line);
      });

      holderProc.on('error', (err) => {
        settle(() => reject(err));
      });

      holderProc.on('exit', (code) => {
        const wasReady = this.ready;
        this.handleProcessExit(wasReady);
        settle(() =>
          reject(
            new Error(
              stderrTail.trim() || `opencode serve exited with code ${code} before it was ready.`,
            ),
          ),
        );
      });
    });
  }

  /**
   * Opens (or joins) the one event stream for `directory`, ref-counted so it
   * closes once the last session using it unregisters. Safe to call before
   * the server has finished spawning — a resumed session can call `register`
   * without ever calling `request` first (no `POST /session` needed when
   * `resumeAgentSessionId` is already known), so this cannot assume
   * `this.baseUrl` is set yet.
   */
  private ensureEventStreamFor(directory: string): void {
    const existing = this.eventStreams.get(directory);
    if (existing) {
      existing.refCount++;
      return;
    }
    const abort = new AbortController();
    let resolveConnected!: () => void;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    this.eventStreams.set(directory, { abort, refCount: 1, connected, resolveConnected });
    this.ensureStarted()
      .then((url) => {
        if (abort.signal.aborted) {
          resolveConnected();
          return;
        }
        void this.readEventStream(url, directory, abort.signal, resolveConnected);
      })
      .catch(() => {
        resolveConnected();
        this.eventStreams.delete(directory);
      });
  }

  /**
   * Resolves once the SSE event stream for `directory` has received its HTTP
   * response headers (or `timeoutMs` elapses), ensuring live events cannot be
   * missed during a boot-reattach HTTP backfill.
   */
  async waitForEventStreamConnected(directory: string, timeoutMs = 2_000): Promise<void> {
    const entry = this.eventStreams.get(directory);
    if (!entry) return;
    await Promise.race([
      entry.connected,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  /** Reconnects on a transient drop; gives up once the directory's last session unregisters. */
  private async readEventStream(
    baseUrl: string,
    directory: string,
    signal: AbortSignal,
    onConnected?: () => void,
  ): Promise<void> {
    for (;;) {
      if (signal.aborted) return;
      try {
        const url = new URL(this._apiVersion === 'v2' ? '/api/event' : '/event', baseUrl);
        // Required for v1: without a `directory` query param, `/event` delivers
        // only session-less bookkeeping. For v2, `/api/event` is global across
        // all locations.
        if (this._apiVersion !== 'v2') {
          url.searchParams.set('directory', directory);
        }
        const headers: Record<string, string> = {};
        if (this._apiVersion === 'v2' && this.password) {
          headers['Authorization'] = `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
        }
        const res = await fetch(url, { headers, signal });
        onConnected?.();
        const body = res.body;
        if (!body) return;
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const chunk = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            this.dispatchSseChunk(chunk);
          }
        }
      } catch {
        if (signal.aborted) return;
        this.opts.logger?.warn({ directory }, 'opencode event stream dropped, reconnecting');
      }
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  private dispatchSseChunk(chunk: string): void {
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      const properties = isRecord(parsed.properties) ? parsed.properties : null;
      const data = isRecord(parsed.data) ? parsed.data : null;
      const sessionID =
        (typeof properties?.sessionID === 'string' ? properties.sessionID : null) ??
        (typeof data?.sessionID === 'string' ? data.sessionID : null) ??
        (isRecord(data?.metadata) && typeof data.metadata.sessionID === 'string'
          ? (data.metadata.sessionID as string)
          : null);
      // Session-less events (plugin/catalog/provider bookkeeping) have no
      // handler to reach and are not part of any chat's transcript.
      if (!sessionID) continue;
      this.handlers.get(sessionID)?.handler(parsed);
    }
  }

  /**
   * One opencode session id maps to at most one live `OpencodeSession`
   * handler. `directory` is the session's own cwd — it opens (or joins) that
   * directory's event stream, since that is what `/event` requires to
   * deliver anything for this session at all.
   */
  register(sessionId: string, directory: string, handler: (raw: unknown) => void): void {
    this.handlers.set(sessionId, { directory, handler });
    this.ensureEventStreamFor(directory);
  }

  unregister(sessionId: string): void {
    const entry = this.handlers.get(sessionId);
    this.handlers.delete(sessionId);
    if (!entry) return;
    const stream = this.eventStreams.get(entry.directory);
    if (!stream) return;
    stream.refCount--;
    if (stream.refCount <= 0) {
      stream.abort.abort();
      this.eventStreams.delete(entry.directory);
    }
  }

  async request<T>(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      query?: Record<string, string | undefined>;
    } = {},
  ): Promise<T> {
    const baseUrl = await this.ensureStarted();
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this._apiVersion === 'v2' && this.password) {
      headers['Authorization'] = `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
    }
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `opencode server ${init.method ?? 'GET'} ${path} -> ${res.status}: ${text.slice(0, 300)}`,
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /**
   * `GET /api/model`, tolerant of the one race this server genuinely has.
   *
   * `ensureStarted()` (inside `request()`) resolves the moment opencode
   * prints "listening on" — that only means the HTTP server accepted the
   * socket, not that its own provider/model catalog has finished loading.
   * Confirmed empirically against a real, freshly-spawned `opencode serve`
   * (v1.18.30): the very first `/api/model` call after "listening" answers
   * `data: []` every time, and every call from roughly one to two seconds
   * later answers with the real catalog (hundreds to low thousands of
   * entries) — `location[directory]` played no part; a directory with no
   * project at all answered identically to a real one once warm. Both
   * callers of this (a session's own `fetchInitialModels`, and PA-50's
   * "Refresh" button in `SessionManager.discoverModels`) have no catalog of
   * their own to fall back on, so an empty answer from a server that only
   * just started is indistinguishable from "opencode truly has zero models
   * configured" without retrying — and the latter is not something a real
   * deployment produces: even with no provider configured, `/api/model`
   * still lists the built-in community database once warm. So retry briefly
   * rather than trust a lone empty answer; give up and return whatever the
   * last attempt got (including `[]`) if it never warms up in time, since
   * this must never hang a "Refresh" click or a session's own startup
   * indefinitely.
   */
  async requestModelCatalog(directory: string): Promise<unknown[]> {
    const attempts = 8;
    const delayMs = 400;
    let data: unknown[] = [];
    for (let i = 0; i < attempts; i++) {
      const res = await this.request<{ data?: unknown[] }>('/api/model', {
        method: 'GET',
        query: { 'location[directory]': directory },
      });
      data = res.data ?? [];
      if (data.length > 0) return data;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
    }
    return data;
  }

  /**
   * Detaches SSE streams and the holder socket on PocketAgent shutdown without
   * killing a held `opencode serve` process inside `pa-holder`.
   */
  detach(): void {
    for (const { abort, resolveConnected } of this.eventStreams.values()) {
      abort.abort();
      resolveConnected();
    }
    this.eventStreams.clear();
    this.handlers.clear();
    this.removeAllListeners();
    if (this.holderProc) {
      this.holderProc.setDetachOnClose(true);
      this.holderProc.detach();
      this.holderProc = null;
    }
    this.ready = false;
    this.starting = null;
  }

  /** Kills the shared process. Every registered session must have already stopped using it. */
  dispose(): void {
    for (const { abort, resolveConnected } of this.eventStreams.values()) {
      abort.abort();
      resolveConnected();
    }
    this.eventStreams.clear();
    this.handlers.clear();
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
    this.baseUrl = null;
    this.password = null;
    this._apiVersion = 'v1';
    this.ready = false;
    this.starting = null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
