import {
  isCustomClaudeProviderId,
  type HolderLastUpgradeInfo,
  type HolderUpgradePendingState,
  type HolderUpgradeStatus,
  type HostHolderStatus,
  type ProtocolRange,
  type SessionHolderDirectReason,
  type SessionTransport,
} from '@pocketagent/protocol';
import { readSetting, writeSetting, type Db } from '../db/index.js';
import { HolderClient } from './client.js';
import {
  HolderError,
  HolderProtocolError,
  type HolderHelloResponse,
  type HolderProcessSummary,
  type HolderSignalName,
  type HolderSpawnParams,
} from './protocol.js';
import {
  HolderSpawnedProcess,
  type HolderSpawnedProcessOptions,
} from './spawned-process.js';
import {
  atomicCopyExecutable,
  isNewerHolderVersion,
  probeBinaryVersion,
  resolveDefaultInstalledHolderBinary,
  resolveDefaultShippedHolderBinary,
  restartHolderViaSupervisor,
  runBinarySelfTest,
  verifyShippedBinaryChecksum,
} from './upgrade.js';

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

const LAST_UPGRADE_SETTING_KEY = 'holder_last_upgrade_json';
const HOLDER_IDLE_RESTART_EXIT_CODE = 75;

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
  /** PA-292: reads `config.upgradeHolderAutomatically` live (defaults to `() => true`). */
  isAutoUpgradeEnabled?: () => boolean;
  /**
   * Engines permitted to spawn through the holder. Defaults to
   * `SUPPORTED_HOLDER_ENGINES`; overridable in tests or opt-in smoke paths.
   */
  supportedEngines?: ReadonlySet<string>;
  /** Probe timeout in ms (default 1500ms). */
  probeTimeoutMs?: number;
  /** Grace period (ms) before killing orphan holder processes discovered at boot (default 30_000ms). */
  orphanGraceMs?: number;
  /** PA-292: SQLite handle for persisting `lastUpgrade` across PA restarts. */
  db?: Db;
  /**
   * PA-292: Path to the `pa-holder` binary shipped with this PA build.
   * - `undefined`: auto-discover (`holder-artifacts/pa-holder-<platform>`, then `holder/target/release/pa-holder`).
   * - `null`: explicitly disable shipped binary discovery (useful in tests).
   * - `string`: explicit path (e.g. `POCKETAGENT_HOLDER_SHIPPED_BIN` or test fixture).
   */
  shippedBinPath?: string | null;
  /** PA-292: Optional override for the shipped binary's semver (test seam). */
  shippedVersionOverride?: string | null;
  /**
   * PA-292: Optional native installed binary path (e.g. `~/.local/bin/pa-holder`)
   * atomically replaced when upgrading so future supervisor restarts boot the new binary.
   * Pass `null` in tests to avoid touching the host user's `~/.local/bin/pa-holder`.
   */
  installedBinPath?: string | null;
  /** PA-292: Poll interval (ms) while waiting for holder to become idle (default 10_000ms). */
  idlePollIntervalMs?: number;
  /** PA-292: Max wait (ms) for holder socket to reconnect after execve or idle restart (default 5_000ms). */
  reconnectTimeoutMs?: number;
  /** PA-292: Injectable idle-restart hook (test seam / custom supervisor). */
  idleRestartHolder?: () => Promise<{ restarted: boolean; reason?: string }>;
  logger?: HolderServiceLogger;
}

interface CachedProbe {
  reachable: boolean;
  compatible: boolean;
  version: string | null;
  protocol: ProtocolRange | null;
  negotiatedProtocol: number | null;
  supportsInPlaceUpgrade: boolean;
  pid: number | null;
  processCount: number;
  error: string | null;
}

export interface StopAllHeldResult {
  stoppedCount: number;
  processIds: string[];
}

export interface HolderUpgradeOutcome {
  upgraded: boolean;
  method?: 'in_place' | 'idle_restart';
  fromVersion?: string;
  toVersion?: string;
  processesKept?: number;
  pendingState?: HolderUpgradePendingState | null;
  reason?: string;
}

function readPersistedLastUpgrade(db?: Db): HolderLastUpgradeInfo | null {
  if (!db) return null;
  try {
    const raw = readSetting(db, LAST_UPGRADE_SETTING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<HolderLastUpgradeInfo>;
    if (
      typeof parsed.fromVersion === 'string' &&
      typeof parsed.toVersion === 'string' &&
      typeof parsed.processesKept === 'number' &&
      (parsed.method === 'in_place' || parsed.method === 'idle_restart') &&
      typeof parsed.upgradedAt === 'number'
    ) {
      return {
        fromVersion: parsed.fromVersion,
        toVersion: parsed.toVersion,
        processesKept: parsed.processesKept,
        method: parsed.method,
        upgradedAt: parsed.upgradedAt,
      };
    }
  } catch {
    // Ignore malformed persisted metadata.
  }
  return null;
}

function writePersistedLastUpgrade(db: Db | undefined, info: HolderLastUpgradeInfo): void {
  if (!db) return;
  try {
    writeSetting(db, LAST_UPGRADE_SETTING_KEY, JSON.stringify(info));
  } catch {
    // Best-effort persistence.
  }
}

/**
 * Server-side coordinator for the optional `pa-holder` session holder daemon
 * (PA-289, PA-290, PA-291, PA-292).
 *
 * Responsibilities:
 * - Probes `POCKETAGENT_HOLDER_SOCKET` at boot and on demand without ever
 *   failing server boot when unset or unreachable (logs fallback once).
 * - PA-292: On boot compares shipped `pa-holder` version vs running (`hello`);
 *   when newer and `upgradeHolderAutomatically` is enabled, upgrades in place
 *   via `execve` handoff (keeping live children) or falls back to idle-restart
 *   when in-place upgrade is unavailable.
 * - Reports holder status (version, protocol range, process count, reachability,
 *   held vs direct session counts, upgrade status) for `GET /api/hosts` and
 *   Settings — NEVER `/health`.
 * - Enforces the held-vs-direct decision gate (availability + runtime setting +
 *   engine support gate + structured transport only).
 * - Implements "Stop all held agents" (`POST /api/admin/holder/stop-all`),
 *   killing only holder children while leaving direct PA sessions untouched.
 */
export class HolderService {
  readonly socketPath: string | null;
  readonly orphanGraceMs: number;
  private readonly isEnabledFn: () => boolean;
  private readonly isAutoUpgradeEnabledFn: () => boolean;
  private readonly supportedEngines: ReadonlySet<string>;
  private readonly probeTimeoutMs: number;
  private readonly db?: Db;
  private readonly shippedBinPathOpt: string | null | undefined;
  private readonly shippedVersionOverride: string | null | undefined;
  private readonly installedBinPathOpt: string | null | undefined;
  private readonly idlePollIntervalMs: number;
  private readonly reconnectTimeoutMs: number;
  private readonly idleRestartHolderFn?: () => Promise<{ restarted: boolean; reason?: string }>;
  private readonly logger?: HolderServiceLogger;

  private loggedUnreachable = false;
  private loggedReady = false;
  private orphanProcessIds = new Set<string>();
  private cached: CachedProbe = {
    reachable: false,
    compatible: false,
    version: null,
    protocol: null,
    negotiatedProtocol: null,
    supportsInPlaceUpgrade: false,
    pid: null,
    processCount: 0,
    error: null,
  };

  private resolvedShippedBinPath: string | null = null;
  private resolvedShippedVersion: string | null = null;
  private shippedProbed = false;
  private pendingUpgrade = false;
  private pendingState: HolderUpgradePendingState | null = null;
  private pendingReason: string | null = null;
  private pendingFallbackReason: string | null = null;
  private lastUpgrade: HolderLastUpgradeInfo | null = null;
  private upgradeInFlight: Promise<HolderUpgradeOutcome> | null = null;
  private idlePollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(opts: HolderServiceOptions) {
    this.socketPath = opts.socketPath;
    this.orphanGraceMs = opts.orphanGraceMs ?? 30_000;
    this.isEnabledFn = opts.isEnabled;
    this.isAutoUpgradeEnabledFn = opts.isAutoUpgradeEnabled ?? (() => true);
    this.supportedEngines = opts.supportedEngines ?? SUPPORTED_HOLDER_ENGINES;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 1_500;
    this.db = opts.db;
    this.shippedBinPathOpt = opts.shippedBinPath;
    this.shippedVersionOverride = opts.shippedVersionOverride;
    this.installedBinPathOpt = opts.installedBinPath;
    this.idlePollIntervalMs = opts.idlePollIntervalMs ?? 10_000;
    this.reconnectTimeoutMs = opts.reconnectTimeoutMs ?? 5_000;
    this.idleRestartHolderFn = opts.idleRestartHolder;
    this.logger = opts.logger;
    this.lastUpgrade = readPersistedLastUpgrade(opts.db);
  }

  /** Stops any background idle-upgrade polling timer on server shutdown. */
  stop(): void {
    this.stopped = true;
    this.stopIdleUpgradeWatcher();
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

  getUpgradeStatus(): HolderUpgradeStatus {
    return {
      shippedVersion: this.resolvedShippedVersion,
      pending: this.pendingUpgrade,
      pendingState: this.pendingState,
      pendingReason: this.pendingReason,
      lastUpgrade: this.lastUpgrade,
    };
  }

  /**
   * Synchronous status view for `HostInfo` (`GET /api/hosts`, `GET /api/projects`).
   */
  getStatus(counts: { held: number; direct: number } = { held: 0, direct: 0 }): HostHolderStatus {
    const upgradeStatus = this.getUpgradeStatus();
    const includeUpgrade =
      this.configured ||
      upgradeStatus.lastUpgrade !== null ||
      upgradeStatus.shippedVersion !== null ||
      upgradeStatus.pending;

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
      ...(includeUpgrade ? { upgrade: upgradeStatus } : {}),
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
        negotiatedProtocol: null,
        supportsInPlaceUpgrade: false,
        pid: null,
        processCount: 0,
        error: null,
      };
      return this.getStatus(counts);
    }

    let client: HolderClient | null = null;
    try {
      client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
      const hello = await client.hello();
      this.applyHello(hello);
      this.loggedUnreachable = false;
      if (!this.loggedReady) {
        this.loggedReady = true;
        this.logger?.info(
          {
            holderVersion: hello.holderVersion,
            protocol: hello.protocol,
            negotiatedProtocol: hello.negotiatedProtocol,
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
          negotiatedProtocol: null,
          supportsInPlaceUpgrade: false,
          pid: null,
          processCount: 0,
          error: err.message,
        };
      } else {
        this.cached = {
          reachable: false,
          compatible: false,
          version: null,
          protocol: null,
          negotiatedProtocol: null,
          supportsInPlaceUpgrade: false,
          pid: null,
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

  private applyHello(hello: HolderHelloResponse): void {
    this.cached = {
      reachable: true,
      compatible: true,
      version: hello.holderVersion,
      protocol: hello.protocol,
      negotiatedProtocol: hello.negotiatedProtocol,
      supportsInPlaceUpgrade: hello.supportsInPlaceUpgrade,
      pid: hello.pid,
      processCount: hello.processCount,
      error: null,
    };

    if (
      hello.lastUpgrade &&
      (!this.lastUpgrade || hello.lastUpgrade.upgradedAtMs > this.lastUpgrade.upgradedAt)
    ) {
      this.lastUpgrade = {
        fromVersion: hello.lastUpgrade.fromVersion,
        toVersion: hello.lastUpgrade.toVersion,
        processesKept: hello.lastUpgrade.processesKept,
        method: 'in_place',
        upgradedAt: hello.lastUpgrade.upgradedAtMs,
      };
      writePersistedLastUpgrade(this.db, this.lastUpgrade);
    }

    // If the running holder has caught up to (or passed) the shipped version,
    // clear any stale pending state.
    if (
      this.resolvedShippedVersion &&
      !isNewerHolderVersion(this.resolvedShippedVersion, hello.holderVersion)
    ) {
      this.clearPendingUpgrade();
    }
  }

  private clearPendingUpgrade(): void {
    this.pendingUpgrade = false;
    this.pendingState = null;
    this.pendingReason = null;
    this.pendingFallbackReason = null;
    this.stopIdleUpgradeWatcher();
  }

  private async ensureShippedBinaryProbed(): Promise<{
    binPath: string | null;
    version: string | null;
  }> {
    if (this.shippedProbed) {
      return { binPath: this.resolvedShippedBinPath, version: this.resolvedShippedVersion };
    }
    this.shippedProbed = true;

    const binPath =
      this.shippedBinPathOpt !== undefined
        ? this.shippedBinPathOpt
        : resolveDefaultShippedHolderBinary();
    this.resolvedShippedBinPath = binPath;

    if (!binPath) {
      this.resolvedShippedVersion = null;
      return { binPath: null, version: null };
    }

    if (this.shippedVersionOverride) {
      this.resolvedShippedVersion = this.shippedVersionOverride;
    } else {
      this.resolvedShippedVersion = await probeBinaryVersion(binPath);
    }

    return { binPath: this.resolvedShippedBinPath, version: this.resolvedShippedVersion };
  }

  private resolveInstalledBinPath(): string | null {
    if (this.installedBinPathOpt !== undefined) {
      return this.installedBinPathOpt;
    }
    return resolveDefaultInstalledHolderBinary();
  }

  /**
   * PA-292: Boot-time automatic holder upgrade check.
   *
   * Compares the shipped `pa-holder` binary version against the running holder
   * (`hello`). When newer:
   * - Respects `upgradeHolderAutomatically` (when off, records why pending).
   * - Verifies optional `.sha256` sidecar checksum before upgrading.
   * - Attempts in-place `execve` handoff when supported (keeping all children).
   * - On self-test refusal, keeps old holder running untouched and records why.
   * - When in-place upgrade is unavailable or refused for non-self-test reasons,
   *   falls back to idle-restart (immediately if 0 live processes, else watches
   *   until idle and reports `"holder upgrade pending until idle"`).
   */
  async maybeAutoUpgradeOnBoot(): Promise<HolderUpgradeOutcome> {
    if (this.upgradeInFlight) {
      return this.upgradeInFlight;
    }
    const run = this.runAutoUpgradeCheck().finally(() => {
      this.upgradeInFlight = null;
    });
    this.upgradeInFlight = run;
    return run;
  }

  private async runAutoUpgradeCheck(): Promise<HolderUpgradeOutcome> {
    if (!this.configured || !this.socketPath) {
      return { upgraded: false };
    }
    if (!this.cached.reachable || !this.cached.compatible || !this.cached.version) {
      return { upgraded: false };
    }

    const { binPath, version: shippedVersion } = await this.ensureShippedBinaryProbed();
    if (!binPath || !shippedVersion) {
      return { upgraded: false };
    }

    const runningVersion = this.cached.version;
    if (!isNewerHolderVersion(shippedVersion, runningVersion)) {
      this.clearPendingUpgrade();
      return { upgraded: false };
    }

    if (!this.isAutoUpgradeEnabledFn()) {
      this.pendingUpgrade = true;
      this.pendingState = 'disabled';
      this.pendingReason = `Automatic holder upgrade is disabled in Settings (${runningVersion} → ${shippedVersion}).`;
      this.stopIdleUpgradeWatcher();
      return {
        upgraded: false,
        pendingState: 'disabled',
        reason: this.pendingReason,
      };
    }

    const checksum = verifyShippedBinaryChecksum(binPath);
    if (!checksum.ok) {
      this.pendingUpgrade = true;
      this.pendingState = 'refused';
      this.pendingReason = checksum.error ?? 'Shipped pa-holder checksum verification failed.';
      this.logger?.warn(
        { runningVersion, shippedVersion, reason: this.pendingReason },
        'session holder upgrade refused: checksum verification failed',
      );
      return {
        upgraded: false,
        pendingState: 'refused',
        reason: this.pendingReason,
      };
    }

    const canInPlace =
      (this.cached.negotiatedProtocol ?? 1) >= 2 && this.cached.supportsInPlaceUpgrade;

    if (canInPlace) {
      let client: HolderClient | null = null;
      try {
        client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
        const helloBefore = await client.hello();
        const prevPid = helloBefore.pid;
        const result = await client.upgrade(binPath);
        client.close();
        client = null;

        const helloAfter = await this.waitForHolderReconnect(this.reconnectTimeoutMs);
        if (!helloAfter) {
          this.pendingUpgrade = true;
          this.pendingState = 'failed';
          this.pendingReason = `Holder did not reconnect within ${this.reconnectTimeoutMs}ms after in-place upgrade.`;
          this.logger?.warn(
            { runningVersion, shippedVersion, reason: this.pendingReason },
            'session holder reconnect timed out after in-place upgrade',
          );
          return { upgraded: false, pendingState: 'failed', reason: this.pendingReason };
        }

        this.applyHello(helloAfter);

        if (isNewerHolderVersion(shippedVersion, helloAfter.holderVersion)) {
          this.pendingUpgrade = true;
          this.pendingState = 'failed';
          this.pendingReason = `Holder reconnected on ${helloAfter.holderVersion} instead of expected ${shippedVersion}.`;
          return { upgraded: false, pendingState: 'failed', reason: this.pendingReason };
        }

        const processesKept =
          helloAfter.lastUpgrade?.processesKept ?? result.processCount ?? helloAfter.processCount;
        const record: HolderLastUpgradeInfo = {
          fromVersion: runningVersion,
          toVersion: helloAfter.holderVersion,
          processesKept,
          method: 'in_place',
          upgradedAt: helloAfter.lastUpgrade?.upgradedAtMs || Date.now(),
        };
        this.lastUpgrade = record;
        writePersistedLastUpgrade(this.db, record);
        this.clearPendingUpgrade();

        // Keep native supervisor's installed binary in sync for future reboots.
        const installedPath = this.resolveInstalledBinPath();
        if (installedPath && installedPath !== binPath) {
          try {
            atomicCopyExecutable(binPath, installedPath);
          } catch (copyErr) {
            this.logger?.warn(
              {
                installedPath,
                error: copyErr instanceof Error ? copyErr.message : String(copyErr),
              },
              'could not update installed pa-holder binary after in-place upgrade',
            );
          }
        }

        this.logger?.info(
          {
            fromVersion: record.fromVersion,
            toVersion: record.toVersion,
            processesKept: record.processesKept,
            pid: helloAfter.pid,
            samePid: helloAfter.pid === prevPid,
            method: 'in_place',
          },
          'session holder upgraded in place',
        );

        return {
          upgraded: true,
          method: 'in_place',
          fromVersion: record.fromVersion,
          toVersion: record.toVersion,
          processesKept: record.processesKept,
        };
      } catch (err) {
        client?.close();
        const code = err instanceof HolderError ? err.code : 'upgrade_failed';
        const message = err instanceof Error ? err.message : String(err);

        // Self-test failure or invalid binary: NEVER restart into a broken binary!
        if (code === 'self_test_failed' || code === 'invalid_binary') {
          this.pendingUpgrade = true;
          this.pendingState = 'refused';
          this.pendingReason = message;
          this.stopIdleUpgradeWatcher();
          this.logger?.warn(
            { runningVersion, shippedVersion, code, reason: message },
            'session holder upgrade refused by --self-test; keeping old holder running',
          );
          return {
            upgraded: false,
            pendingState: 'refused',
            reason: message,
          };
        }

        // In-place upgrade unavailable or failed for environmental/execve reasons:
        // fall back to idle-restart.
        this.logger?.warn(
          { runningVersion, shippedVersion, code, reason: message },
          'in-place holder upgrade unavailable/failed; falling back to idle-restart',
        );
        return this.enterIdleRestartFallback(runningVersion, shippedVersion, binPath, message);
      }
    }

    const fallbackReason =
      (this.cached.negotiatedProtocol ?? 1) < 2
        ? `Running holder speaks protocol v${this.cached.negotiatedProtocol ?? 1} (in-place upgrade requires v2).`
        : 'Running holder reported in-place upgrade unavailable.';
    return this.enterIdleRestartFallback(runningVersion, shippedVersion, binPath, fallbackReason);
  }

  private async enterIdleRestartFallback(
    runningVersion: string,
    shippedVersion: string,
    shippedBinPath: string,
    fallbackReason: string,
  ): Promise<HolderUpgradeOutcome> {
    // Always verify the new binary passes --self-test before ever staging it for idle-restart.
    const selfTest = await runBinarySelfTest(shippedBinPath);
    if (!selfTest.ok) {
      this.pendingUpgrade = true;
      this.pendingState = 'refused';
      this.pendingReason = selfTest.error ?? 'New pa-holder --self-test failed.';
      this.stopIdleUpgradeWatcher();
      this.logger?.warn(
        { runningVersion, shippedVersion, reason: this.pendingReason },
        'idle-restart holder upgrade refused: new binary failed --self-test',
      );
      return {
        upgraded: false,
        pendingState: 'refused',
        reason: this.pendingReason,
      };
    }

    this.pendingFallbackReason = fallbackReason;
    const liveCount = await this.countLiveHolderProcesses();
    if (liveCount === 0) {
      return this.executeIdleRestart(runningVersion, shippedVersion, shippedBinPath, fallbackReason);
    }

    this.pendingUpgrade = true;
    this.pendingState = 'pending_until_idle';
    this.pendingReason = `Holder upgrade pending until idle (${runningVersion} → ${shippedVersion}; ${liveCount} live ${liveCount === 1 ? 'process' : 'processes'}). ${fallbackReason}`;
    this.logger?.info(
      { runningVersion, shippedVersion, liveCount, reason: fallbackReason },
      'holder upgrade pending until idle',
    );
    this.startIdleUpgradeWatcher();
    return {
      upgraded: false,
      pendingState: 'pending_until_idle',
      reason: this.pendingReason,
    };
  }

  private async countLiveHolderProcesses(): Promise<number> {
    try {
      const procs = await this.listProcesses();
      const live = procs.filter((p) => !p.exited).length;
      this.cached.processCount = live;
      return live;
    } catch {
      return this.cached.processCount;
    }
  }

  private async executeIdleRestart(
    runningVersion: string,
    shippedVersion: string,
    shippedBinPath: string,
    fallbackReason: string,
  ): Promise<HolderUpgradeOutcome> {
    if (!this.socketPath) return { upgraded: false };

    const liveCount = await this.countLiveHolderProcesses();
    if (liveCount > 0) {
      this.pendingUpgrade = true;
      this.pendingState = 'pending_until_idle';
      this.pendingReason = `Holder upgrade pending until idle (${runningVersion} → ${shippedVersion}; ${liveCount} live ${liveCount === 1 ? 'process' : 'processes'}). ${fallbackReason}`;
      this.startIdleUpgradeWatcher();
      return { upgraded: false, pendingState: 'pending_until_idle', reason: this.pendingReason };
    }

    // Stage the verified binary at the supervisor's ExecStart path before restarting.
    const installedPath = this.resolveInstalledBinPath();
    if (installedPath && installedPath !== shippedBinPath) {
      try {
        atomicCopyExecutable(shippedBinPath, installedPath);
      } catch (err) {
        const msg = `Cannot stage new pa-holder binary at ${installedPath}: ${err instanceof Error ? err.message : String(err)}`;
        this.pendingUpgrade = true;
        this.pendingState = 'failed';
        this.pendingReason = msg;
        this.stopIdleUpgradeWatcher();
        this.logger?.warn({ installedPath, reason: msg }, 'idle-restart holder upgrade failed to stage binary');
        return { upgraded: false, pendingState: 'failed', reason: msg };
      }
    }

    let restarted = false;
    let restartReason: string | undefined;

    if (this.idleRestartHolderFn) {
      const res = await this.idleRestartHolderFn();
      restarted = res.restarted;
      restartReason = res.reason;
    } else if ((this.cached.negotiatedProtocol ?? 1) >= 2) {
      let client: HolderClient | null = null;
      try {
        client = await HolderClient.connect(this.socketPath, { timeoutMs: this.probeTimeoutMs });
        await client.hello();
        await client.shutdown({ onlyIfIdle: true, exitCode: HOLDER_IDLE_RESTART_EXIT_CODE });
        restarted = true;
      } catch (err) {
        if (err instanceof HolderError && err.code === 'not_idle') {
          const freshLive = await this.countLiveHolderProcesses();
          this.pendingUpgrade = true;
          this.pendingState = 'pending_until_idle';
          this.pendingReason = `Holder upgrade pending until idle (${runningVersion} → ${shippedVersion}; ${freshLive} live ${freshLive === 1 ? 'process' : 'processes'}). ${fallbackReason}`;
          this.startIdleUpgradeWatcher();
          return { upgraded: false, pendingState: 'pending_until_idle', reason: this.pendingReason };
        }
        restartReason = err instanceof Error ? err.message : String(err);
      } finally {
        client?.close();
      }
    } else {
      const res = await restartHolderViaSupervisor();
      restarted = res.restarted;
      restartReason = res.reason;
    }

    if (!restarted) {
      this.pendingUpgrade = true;
      this.pendingState = 'pending_until_idle';
      this.pendingReason = `Holder upgrade pending until idle (${runningVersion} → ${shippedVersion}). ${restartReason ?? fallbackReason}`;
      this.stopIdleUpgradeWatcher();
      this.logger?.warn(
        { runningVersion, shippedVersion, reason: this.pendingReason },
        'idle-restart holder upgrade could not restart holder automatically',
      );
      return { upgraded: false, pendingState: 'pending_until_idle', reason: this.pendingReason };
    }

    const helloAfter = await this.waitForHolderReconnect(this.reconnectTimeoutMs);
    if (!helloAfter) {
      this.pendingUpgrade = true;
      this.pendingState = 'failed';
      this.pendingReason = `Holder did not reconnect within ${this.reconnectTimeoutMs}ms after idle restart.`;
      this.stopIdleUpgradeWatcher();
      return { upgraded: false, pendingState: 'failed', reason: this.pendingReason };
    }

    this.applyHello(helloAfter);

    if (isNewerHolderVersion(shippedVersion, helloAfter.holderVersion)) {
      this.pendingUpgrade = true;
      this.pendingState = 'failed';
      this.pendingReason = `Holder restarted on ${helloAfter.holderVersion} instead of ${shippedVersion}.`;
      this.stopIdleUpgradeWatcher();
      return { upgraded: false, pendingState: 'failed', reason: this.pendingReason };
    }

    const record: HolderLastUpgradeInfo = {
      fromVersion: runningVersion,
      toVersion: helloAfter.holderVersion,
      processesKept: 0,
      method: 'idle_restart',
      upgradedAt: Date.now(),
    };
    this.lastUpgrade = record;
    writePersistedLastUpgrade(this.db, record);
    this.clearPendingUpgrade();

    this.logger?.info(
      {
        fromVersion: record.fromVersion,
        toVersion: record.toVersion,
        processesKept: 0,
        pid: helloAfter.pid,
        method: 'idle_restart',
      },
      'session holder upgraded via idle restart',
    );

    return {
      upgraded: true,
      method: 'idle_restart',
      fromVersion: record.fromVersion,
      toVersion: record.toVersion,
      processesKept: 0,
    };
  }

  private async waitForHolderReconnect(timeoutMs: number): Promise<HolderHelloResponse | null> {
    if (!this.socketPath) return null;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped) {
      let client: HolderClient | null = null;
      try {
        client = await HolderClient.connect(this.socketPath, {
          timeoutMs: Math.min(500, Math.max(100, deadline - Date.now())),
        });
        const hello = await client.hello();
        return hello;
      } catch {
        await new Promise((r) => setTimeout(r, 40));
      } finally {
        client?.close();
      }
    }
    return null;
  }

  private startIdleUpgradeWatcher(): void {
    if (this.stopped || this.idlePollTimer !== null || this.idlePollIntervalMs <= 0) return;
    this.idlePollTimer = setInterval(() => {
      void this.tryIdleUpgradeNow();
    }, this.idlePollIntervalMs);
    this.idlePollTimer.unref();
  }

  private stopIdleUpgradeWatcher(): void {
    if (this.idlePollTimer !== null) {
      clearInterval(this.idlePollTimer);
      this.idlePollTimer = null;
    }
  }

  /**
   * Checks whether a `pending_until_idle` upgrade can now execute because the
   * holder has zero live processes. Safe to call on session exit and timer ticks.
   */
  async tryIdleUpgradeNow(): Promise<HolderUpgradeOutcome> {
    if (this.stopped || this.upgradeInFlight) return { upgraded: false };
    if (this.pendingState !== 'pending_until_idle') return { upgraded: false };
    if (!this.isAutoUpgradeEnabledFn()) {
      this.stopIdleUpgradeWatcher();
      return { upgraded: false };
    }
    const binPath = this.resolvedShippedBinPath;
    const shippedVersion = this.resolvedShippedVersion;
    const runningVersion = this.cached.version;
    if (!binPath || !shippedVersion || !runningVersion) {
      this.stopIdleUpgradeWatcher();
      return { upgraded: false };
    }

    const run = (async (): Promise<HolderUpgradeOutcome> => {
      const live = await this.countLiveHolderProcesses();
      if (live > 0) {
        this.pendingReason = `Holder upgrade pending until idle (${runningVersion} → ${shippedVersion}; ${live} live ${live === 1 ? 'process' : 'processes'}). ${this.pendingFallbackReason ?? ''}`.trim();
        return { upgraded: false, pendingState: 'pending_until_idle', reason: this.pendingReason };
      }
      return this.executeIdleRestart(
        runningVersion,
        shippedVersion,
        binPath,
        this.pendingFallbackReason ?? 'In-place upgrade unavailable.',
      );
    })().finally(() => {
      this.upgradeInFlight = null;
    });
    this.upgradeInFlight = run;
    return run;
  }

  /**
   * Called when `PATCH /api/settings` flips `upgradeHolderAutomatically` at runtime.
   */
  async onAutoUpgradeSettingChanged(
    enabled: boolean,
    heldSessionCount: number,
  ): Promise<void> {
    if (!this.configured) return;
    if (!enabled) {
      this.stopIdleUpgradeWatcher();
      if (
        this.resolvedShippedVersion &&
        this.cached.version &&
        isNewerHolderVersion(this.resolvedShippedVersion, this.cached.version)
      ) {
        this.pendingUpgrade = true;
        this.pendingState = 'disabled';
        this.pendingReason = `Automatic holder upgrade is disabled in Settings (${this.cached.version} → ${this.resolvedShippedVersion}).`;
      }
      return;
    }

    if (heldSessionCount === 0) {
      await this.maybeAutoUpgradeOnBoot();
      return;
    }

    // Active PA-attached sessions are open right now; avoid dropping their live
    // sockets mid-turn. Upgrade automatically on next PA restart or once idle.
    const { version: shippedVersion } = await this.ensureShippedBinaryProbed();
    if (
      shippedVersion &&
      this.cached.version &&
      isNewerHolderVersion(shippedVersion, this.cached.version)
    ) {
      this.pendingUpgrade = true;
      this.pendingState = 'pending_until_idle';
      this.pendingReason = `Holder upgrade pending until idle (${this.cached.version} → ${shippedVersion}; will apply when idle or on next PocketAgent restart).`;
      this.startIdleUpgradeWatcher();
    }
  }

  /** Triggered when a held session stops/exits so an idle-waiting upgrade runs promptly. */
  notifyHeldSessionStopped(): void {
    if (this.pendingState === 'pending_until_idle') {
      void this.tryIdleUpgradeNow();
    }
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
        this.notifyHeldSessionStopped();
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
      if (this.cached.processCount === 0) {
        this.notifyHeldSessionStopped();
      }
      return { stoppedCount: processIds.length, processIds };
    } finally {
      client.close();
    }
  }
}
