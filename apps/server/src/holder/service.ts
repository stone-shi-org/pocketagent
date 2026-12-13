import {
  isCustomClaudeProviderId,
  type HostHolderStatus,
  type ProtocolRange,
  type SessionHolderDirectReason,
  type SessionTransport,
} from '@pocketagent/protocol';
import { HolderClient } from './client.js';
import {
  HolderError,
  HolderProtocolError,
  type HolderProcessSummary,
  type HolderSignalName,
  type HolderSpawnParams,
} from './protocol.js';
import {
  HolderSpawnedProcess,
  type HolderSpawnedProcessOptions,
} from './spawned-process.js';

/**
 * PA-289 / PA-290 / PA-291 engine support gate: an engine is routed through
 * `pa-holder` ONLY once its reattach path is implemented and tested.
 * - PA-290: `claude` (including `custom-claude:*` provider variants)
 * - PA-291: `opencode`, `codex`, `pi`, `agy`
 */
export const SUPPORTED_HOLDER_ENGINES: ReadonlySet<string> = new Set([
  'claude',
  'opencode',
  'codex',
  'pi',
  'agy',
]);

export type SessionModeDecision =
  | { readonly mode: 'held' }
  | {
      readonly mode: 'direct';
      readonly reason: SessionHolderDirectReason;
    };

export interface HolderServiceLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export interface HolderServiceOptions {
  /** Boot-time Unix socket path (`POCKETAGENT_HOLDER_SOCKET`), or null when unset. */
  socketPath: string | null;
  /** Reads `config.keepAgentsRunningAcrossRestarts` live. */
  isEnabled: () => boolean;
  /**
   * Engines permitted to spawn through the holder. Defaults to
   * `SUPPORTED_HOLDER_ENGINES` (empty in PA-289); overridable in tests or
   * opt-in smoke paths.
   */
  supportedEngines?: ReadonlySet<string>;
  /** Probe timeout in ms (default 1500ms). */
  probeTimeoutMs?: number;
  /** Grace period (ms) before killing orphan holder processes discovered at boot (default 30_000ms). */
  orphanGraceMs?: number;
  logger?: HolderServiceLogger;
}

interface CachedProbe {
  reachable: boolean;
  compatible: boolean;
  version: string | null;
  protocol: ProtocolRange | null;
  processCount: number;
  error: string | null;
}

export interface StopAllHeldResult {
  stoppedCount: number;
  processIds: string[];
}

/**
 * Server-side coordinator for the optional `pa-holder` session holder daemon (PA-289).
 *
 * Responsibilities:
 * - Probes `POCKETAGENT_HOLDER_SOCKET` at boot and on demand without ever
 *   failing server boot when unset or unreachable (logs fallback once).
 * - Reports holder status (version, protocol range, process count, reachability,
 *   held vs direct session counts) for `GET /api/hosts` and Settings — NEVER `/health`.
 * - Enforces the held-vs-direct decision gate (availability + runtime setting +
 *   engine support gate + structured transport only).
 * - Implements "Stop all held agents" (`POST /api/admin/holder/stop-all`),
 *   killing only holder children while leaving direct PA sessions untouched.
 */
export class HolderService {
  readonly socketPath: string | null;
  readonly orphanGraceMs: number;
  private readonly isEnabledFn: () => boolean;
  private readonly supportedEngines: ReadonlySet<string>;
  private readonly probeTimeoutMs: number;
  private readonly logger?: HolderServiceLogger;

  private loggedUnreachable = false;
  private loggedReady = false;
  private orphanProcessIds = new Set<string>();
  private cached: CachedProbe = {
    reachable: false,
    compatible: false,
    version: null,
    protocol: null,
    processCount: 0,
    error: null,
  };

  constructor(opts: HolderServiceOptions) {
    this.socketPath = opts.socketPath;
    this.orphanGraceMs = opts.orphanGraceMs ?? 30_000;
    this.isEnabledFn = opts.isEnabled;
    this.supportedEngines = opts.supportedEngines ?? SUPPORTED_HOLDER_ENGINES;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 1_500;
    this.logger = opts.logger;
  }

  /** PA-290: record current orphan process ids discovered at boot (for status reporting). */
  setOrphanProcessIds(ids: Iterable<string>): void {
    this.orphanProcessIds = new Set(ids);
  }

  /** PA-290: current tracked orphan process ids pending grace cleanup. */
  getOrphanProcessIds(): string[] {
    return [...this.orphanProcessIds];
  }

  get configured(): boolean {
    return this.socketPath !== null;
  }

  isAvailable(): boolean {
    return this.configured && this.cached.reachable && this.cached.compatible;
  }

  /**
   * Synchronous status view for `HostInfo` (`GET /api/hosts`, `GET /api/projects`).
   */
  getStatus(counts: { held: number; direct: number } = { held: 0, direct: 0 }): HostHolderStatus {
    return {
      configured: this.configured,
      reachable: this.cached.reachable,
      compatible: this.cached.compatible,
      version: this.cached.version,
      protocol: this.cached.protocol,
      processCount: this.cached.processCount,
      heldSessions: counts.held,
      directSessions: counts.direct,
      ...(this.orphanProcessIds.size > 0 ? { orphanCount: this.orphanProcessIds.size } : {}),
      ...(this.cached.error !== null ? { error: this.cached.error } : {}),
    };
  }

  /**
   * Probes `pa-holder` over its Unix socket via `hello`, verifying protocol
   * compatibility. Never throws — unreachable or incompatible holders update
   * cached status and fall back to direct spawning.
   */
  async probe(counts: { held: number; direct: number } = { held: 0, direct: 0 }): Promise<HostHolderStatus> {
    if (!this.socketPath) {
      this.cached = {
        reachable: false,
        compatible: false,
        version: null,
        protocol: null,
        processCount: 0,
        error: null,
      };
      return this.getStatus(counts);
    }

    let client: HolderClient | null = null;
    try {
      client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
      const hello = await client.hello();
      this.cached = {
        reachable: true,
        compatible: true,
        version: hello.holderVersion,
        protocol: hello.protocol,
        processCount: hello.processCount,
        error: null,
      };
      this.loggedUnreachable = false;
      if (!this.loggedReady) {
        this.loggedReady = true;
        this.logger?.info(
          {
            holderVersion: hello.holderVersion,
            protocol: hello.protocol,
            processCount: hello.processCount,
          },
          'session holder connected',
        );
      }
    } catch (err) {
      this.loggedReady = false;
      if (err instanceof HolderProtocolError) {
        this.cached = {
          reachable: true,
          compatible: false,
          version: null,
          protocol: err.compatibility.hostRange,
          processCount: 0,
          error: err.message,
        };
      } else {
        this.cached = {
          reachable: false,
          compatible: false,
          version: null,
          protocol: null,
          processCount: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      // Log fallback once per outage so an unconfigured/stopped holder never spams logs.
      if (!this.loggedUnreachable) {
        this.loggedUnreachable = true;
        this.logger?.warn(
          {
            socket: this.socketPath,
            reason: this.cached.error,
          },
          'session holder unavailable; falling back to direct spawn',
        );
      }
    } finally {
      client?.close();
    }

    return this.getStatus(counts);
  }

  /**
   * Decides whether a brand-new session for `(engineId, transport)` should
   * spawn through `pa-holder` (held) or directly under PocketAgent (direct).
   *
   * Native terminal sessions always stay on tmux/direct; unsupported engines
   * stay direct automatically even with the runtime setting enabled.
   */
  resolveSessionMode(engineId: string, transport: SessionTransport): SessionModeDecision {
    if (transport !== 'structured') {
      return { mode: 'direct', reason: 'terminal_transport' };
    }
    if (!this.configured) {
      return { mode: 'direct', reason: 'holder_not_configured' };
    }
    if (!this.cached.reachable) {
      return { mode: 'direct', reason: 'holder_unreachable' };
    }
    if (!this.cached.compatible) {
      return { mode: 'direct', reason: 'holder_incompatible' };
    }
    if (!this.isEnabledFn()) {
      return { mode: 'direct', reason: 'setting_disabled' };
    }
    const canonicalEngine = isCustomClaudeProviderId(engineId) ? 'claude' : engineId;
    if (!this.supportedEngines.has(engineId) && !this.supportedEngines.has(canonicalEngine)) {
      return { mode: 'direct', reason: 'engine_unsupported' };
    }
    return { mode: 'held' };
  }

  /** List processes currently tracked by `pa-holder`. */
  async listProcesses(labelPrefix?: string): Promise<HolderProcessSummary[]> {
    if (!this.socketPath) {
      throw new HolderError('not_configured', 'Session holder is not configured on this host.');
    }
    const client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
    try {
      await client.hello();
      return await client.list(labelPrefix);
    } finally {
      client.close();
    }
  }

  /** Spawn a process via `pa-holder` and return a `SpawnedProcess`-compatible handle. */
  async spawnProcess(
    params: HolderSpawnParams,
    opts: HolderSpawnedProcessOptions = {},
  ): Promise<HolderSpawnedProcess> {
    if (!this.socketPath) {
      throw new HolderError('not_configured', 'Session holder is not configured on this host.');
    }
    return HolderSpawnedProcess.spawn(this.socketPath, params, opts);
  }

  /** Reattach to an existing `pa-holder` process from `fromSeq`. */
  async attachProcess(
    holderProcessId: string,
    fromSeq = 0,
    opts: HolderSpawnedProcessOptions = {},
  ): Promise<HolderSpawnedProcess> {
    if (!this.socketPath) {
      throw new HolderError('not_configured', 'Session holder is not configured on this host.');
    }
    return HolderSpawnedProcess.attach(this.socketPath, holderProcessId, fromSeq, opts);
  }

  /** Send a POSIX signal to a specific process owned by `pa-holder`. */
  async signalProcess(holderProcessId: string, signal: HolderSignalName): Promise<boolean> {
    if (!this.socketPath) {
      throw new HolderError('not_configured', 'Session holder is not configured on this host.');
    }
    const client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
    try {
      await client.hello();
      const res = await client.signal(holderProcessId, signal);
      return res.signaled;
    } finally {
      client.close();
    }
  }

  /** Forget an exited process in `pa-holder` so its exit buffer is reclaimed immediately. */
  async forgetProcess(holderProcessId: string): Promise<void> {
    if (!this.socketPath) return;
    let client: HolderClient | null = null;
    try {
      client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
      await client.hello();
      await client.forget(holderProcessId);
    } catch {
      // Best-effort cleanup; expired exits are pruned automatically by pa-holder.
    } finally {
      client?.close();
    }
  }

  /**
   * Stops every live process owned by `pa-holder` (SIGTERM, then SIGKILL after
   * a short grace window). Never touches direct PocketAgent sessions.
   */
  async stopAllHeldProcesses(graceMs = 2_000): Promise<StopAllHeldResult> {
    if (!this.socketPath) {
      throw new HolderError('not_configured', 'Session holder is not configured on this host.');
    }
    const client = await HolderClient.connect(this.socketPath, { timeoutMs: 5_000 });
    try {
      await client.hello();
      const all = await client.list();
      const live = all.filter((p) => !p.exited);
      if (live.length === 0) {
        this.cached.processCount = 0;
        return { stoppedCount: 0, processIds: [] };
      }

      const processIds = live.map((p) => p.id);
      await Promise.allSettled(processIds.map((id) => client.signal(id, 'SIGTERM')));

      const deadline = Date.now() + graceMs;
      let remaining = new Set(processIds);
      while (remaining.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        const current = await client.list();
        remaining = new Set(
          current.filter((p) => !p.exited && remaining.has(p.id)).map((p) => p.id),
        );
      }

      if (remaining.size > 0) {
        await Promise.allSettled([...remaining].map((id) => client.signal(id, 'SIGKILL')));
      }

      const after = await client.list();
      this.cached.processCount = after.filter((p) => !p.exited).length;
      return { stoppedCount: processIds.length, processIds };
    } finally {
      client.close();
    }
  }
}
