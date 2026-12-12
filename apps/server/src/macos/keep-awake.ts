import { spawn, type ChildProcess } from 'node:child_process';

/**
 * PA-279: macOS idle-sleep assertion (`caffeinate -i -w <pid>`) run as a child
 * of `node` rather than wrapping `node` in `ProgramArguments`.
 *
 * Why a child instead of a LaunchAgent wrapper (`caffeinate -i node ...`):
 * macOS TCC attributes Screen Recording and Accessibility grants to the
 * responsible process launched by `launchd`. When `caffeinate` wrapped `node`,
 * `caffeinate` became the responsible process — so granting `node` in System
 * Settings had no effect and operators would have had to grant `/usr/bin/caffeinate`
 * globally. Running `node` directly as the LaunchAgent job and spawning
 * `/usr/bin/caffeinate -i -w <node pid>` as a child keeps `node` as the single
 * responsible process in both normal and `--keep-awake` modes, while `-w <pid>`
 * guarantees macOS releases the idle-sleep assertion automatically even if
 * `node` exits abnormally (SIGKILL) and launchd restarts re-create it cleanly.
 */

export const MACOS_CAFFEINATE_BIN = '/usr/bin/caffeinate';

export interface MacKeepAwakeHandle {
  stop(): void;
}

export interface StartMacKeepAwakeOptions {
  /** Platform override for unit tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Env var value or explicit boolean (`POCKETAGENT_KEEP_AWAKE`). */
  enabled?: boolean | string | undefined;
  /** PID to watch via `caffeinate -w <pid>` (defaults to `process.pid`). */
  pid?: number;
  /** Injectable spawn for tests so non-macOS CI can verify argv and lifecycle. */
  spawnFn?: typeof spawn;
  logger?: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
}

export function isKeepAwakeEnabled(raw: boolean | string | undefined): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function startMacKeepAwake(opts: StartMacKeepAwakeOptions = {}): MacKeepAwakeHandle | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return null;

  const rawEnabled = opts.enabled !== undefined ? opts.enabled : process.env.POCKETAGENT_KEEP_AWAKE;
  if (!isKeepAwakeEnabled(rawEnabled)) return null;

  const pid = opts.pid ?? process.pid;
  const spawnFn = opts.spawnFn ?? spawn;

  let child: ChildProcess;
  try {
    child = spawnFn(MACOS_CAFFEINATE_BIN, ['-i', '-w', String(pid)], {
      stdio: 'ignore',
    });
  } catch (err) {
    opts.logger?.warn(
      { err: err instanceof Error ? err.message : String(err), bin: MACOS_CAFFEINATE_BIN },
      'failed to spawn macOS caffeinate keep-awake helper',
    );
    return null;
  }

  child.unref?.();
  child.on('error', (err) => {
    opts.logger?.warn(
      { err: err.message, bin: MACOS_CAFFEINATE_BIN },
      'macOS caffeinate keep-awake helper failed',
    );
  });

  opts.logger?.info({ pid: child.pid, watchPid: pid }, 'macOS keep-awake assertion active via caffeinate');

  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (!child.killed && child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
      }
    },
  };
}
