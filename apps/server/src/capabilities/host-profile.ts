import type { HostProfile, ProcessBackendId } from '@pocketagent/protocol';
import { resolveExecutable, type ExecutableLookupOptions } from '../agents/registry.js';
import { findSystemdRun } from '../backends/systemd-scope.js';

/**
 * PA-275: Measured host capability profile.
 *
 * Reported on both `HostInfo` (`GET /api/hosts`, `GET /api/projects`) and
 * `HostCapabilities` (`GET /api/capabilities`, `get_capabilities`). Measured
 * from the host's actual executables (zero subprocesses — filesystem lookup
 * only via `resolveExecutable` / `findSystemdRun`) rather than guessed from
 * `platform` alone, except on `win32` where tmux cannot exist natively.
 */
export interface HostProfileCapabilities {
  profile: HostProfile;
  profileReasons: string[];
  processBackends: ProcessBackendId[];
  tmuxAdoption: boolean;
  systemdScope: boolean;
}

export interface DetectHostProfileOptions {
  platform?: NodeJS.Platform;
  /** Configured `tmux` executable name or path (defaults to `'tmux'`). */
  tmuxBin?: string;
  /** Lookup overrides for unit tests (`searchDirs`, `pathModule`, `fsModule`, etc.). */
  lookupOpts?: ExecutableLookupOptions;
  /** Injectable `systemd-run` probe for unit tests. */
  findSystemdRunFn?: () => string | null;
}

export const WINDOWS_NO_TMUX_REASON =
  'Terminal sessions on this host end when the server restarts — no tmux on Windows';

export const MISSING_TMUX_REASON =
  'Terminal sessions on this host end when the server restarts — tmux is not installed on this host';

/**
 * Measures what process-management features this host supports.
 *
 * - On `win32`: tmux does not exist natively (even if an MSYS/WSL shim shares
 *   the name, `TmuxBackend` relies on POSIX Unix sockets). Advertises the
 *   `lite` profile with `processBackends: ['direct']`, `tmuxAdoption: false`,
 *   and `systemdScope: false`.
 * - On POSIX (`linux`, `darwin`, etc.): measures whether `tmuxBin` resolves on
 *   the host's executable search directories. When present, advertises the
 *   `full` profile (`processBackends: ['direct', 'tmux']`, `tmuxAdoption: true`);
 *   when absent, advertises `lite` (`processBackends: ['direct']`,
 *   `tmuxAdoption: false`).
 * - `systemdScope` is `true` only on `linux` when both `tmux` and `systemd-run`
 *   are available. A Linux container or macOS host with tmux still advertises
 *   `profile: 'full'` because durable terminal sessions work there.
 */
export function detectHostProfile(opts?: DetectHostProfileOptions): HostProfileCapabilities {
  const platform = opts?.platform ?? process.platform;
  const tmuxBin = opts?.tmuxBin?.trim() || 'tmux';

  const tmuxSupported =
    platform !== 'win32' &&
    resolveExecutable(tmuxBin, {
      ...opts?.lookupOpts,
      platform,
    }) !== null;

  const findSystemd = opts?.findSystemdRunFn ?? findSystemdRun;
  const systemdScope = platform === 'linux' && tmuxSupported && findSystemd() !== null;

  if (!tmuxSupported) {
    return {
      profile: 'lite',
      profileReasons: [platform === 'win32' ? WINDOWS_NO_TMUX_REASON : MISSING_TMUX_REASON],
      processBackends: ['direct'],
      tmuxAdoption: false,
      systemdScope: false,
    };
  }

  return {
    profile: 'full',
    profileReasons: [],
    processBackends: ['direct', 'tmux'],
    tmuxAdoption: true,
    systemdScope,
  };
}

/**
 * Validates a requested process backend (`'direct' | 'tmux'`) against this
 * host's capabilities. Returns a human-readable refusal message, or `null`
 * when supported.
 *
 * When `checkBinary` is `false` (used in `loadConfig` at boot, mirroring
 * `tmuxSessionScopeSliceProblem`), only platform impossibility (`win32`) is
 * refused; missing binaries on POSIX are checked in `PATCH /api/settings`,
 * `update_settings`, and `TmuxBackend.checkAvailable()`.
 */
export function processBackendProblem(
  backend: string | null | undefined,
  opts?: DetectHostProfileOptions & { checkBinary?: boolean },
): string | null {
  if (backend !== 'tmux') return null;
  const platform = opts?.platform ?? process.platform;
  if (platform === 'win32') {
    return (
      'Process backend "tmux" is not supported on Windows — no tmux on Windows. ' +
      'Use the "direct" backend instead.'
    );
  }
  if (opts?.checkBinary === false) return null;
  const profile = detectHostProfile(opts);
  if (profile.processBackends.includes('tmux')) return null;
  const tmuxBin = opts?.tmuxBin?.trim() || 'tmux';
  return (
    `Process backend "tmux" is not available on this host — \`${tmuxBin}\` was not found on PATH. ` +
    `Install tmux or use the "direct" backend instead.`
  );
}

/**
 * Validates a non-empty `adoptTmuxSocket` setting against this host's
 * capabilities. Blank/empty always clears adoption and is accepted everywhere.
 */
export function adoptTmuxSocketProblem(
  socket: string | null | undefined,
  opts?: DetectHostProfileOptions & { checkBinary?: boolean },
): string | null {
  const trimmed = socket?.trim() ?? '';
  if (!trimmed) return null;
  const platform = opts?.platform ?? process.platform;
  if (platform === 'win32') {
    return (
      `tmux adoption (adoptTmuxSocket: ${JSON.stringify(trimmed)}) is not supported on Windows — ` +
      `no tmux on Windows. Leave adoptTmuxSocket empty.`
    );
  }
  if (opts?.checkBinary === false) return null;
  const profile = detectHostProfile(opts);
  if (profile.tmuxAdoption) return null;
  const tmuxBin = opts?.tmuxBin?.trim() || 'tmux';
  return (
    `tmux adoption (adoptTmuxSocket: ${JSON.stringify(trimmed)}) requires \`${tmuxBin}\`, ` +
    `which was not found on this host's PATH. Install tmux or leave adoptTmuxSocket empty.`
  );
}

/**
 * User-facing message returned when a caller tries to list/create/attach
 * adoptable tmux sessions on a host where tmux adoption cannot exist.
 */
export function tmuxAdoptionUnavailableMessage(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return 'tmux sessions and tmux adoption are not supported on Windows — no tmux on Windows.';
  }
  return 'tmux sessions and tmux adoption are not available on this host — tmux is not installed.';
}
