import { execFile, type ExecFileException, type ExecFileOptions } from 'node:child_process';

export interface ProcessTreeLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  debug?(obj: Record<string, unknown>, msg: string): void;
}

export type ProcessTreeExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => void;

export interface KillProcessTreeOptions {
  signal?: NodeJS.Signals;
  /**
   * Optional single-process fallback when POSIX `process.kill(-pid, signal)`
   * cannot reach a group (for example when a child has already exited or in
   * test doubles with synthetic pids).
   */
  fallbackKill?: () => void;
  logger?: ProcessTreeLogger;
  /** Injectable for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Injectable for tests; defaults to `process.kill`. */
  kill?: (pid: number, signal?: NodeJS.Signals | number) => void;
  /** Injectable for tests; defaults to `execFile`. */
  execFile?: ProcessTreeExecFile;
  /** Injectable Windows SystemRoot for tests (defaults to `process.env.SystemRoot || 'C:\\Windows'`). */
  systemRoot?: string;
}

const TASKKILL_TIMEOUT_MS = 10_000;

/**
 * Resolves `taskkill.exe` under `%SystemRoot%\System32` rather than via PATH
 * (on Windows PATH search checks the current working directory first).
 */
export function windowsTaskkillPath(systemRoot?: string): string {
  const root = systemRoot || process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  return `${root.replace(/[\\/]+$/, '')}\\System32\\taskkill.exe`;
}

export function isPosixAlreadyGoneError(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === 'ESRCH';
}

/**
 * True when a kill failure simply means the target process has already exited.
 * Unexpected errors (for example `Signals not supported on windows.` or
 * permission errors) must return false so callers log them instead of
 * swallowing bugs silently.
 */
export function isAlreadyGoneError(err: unknown): boolean {
  if (!err) return false;
  if (isPosixAlreadyGoneError(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /already (?:gone|exited|killed)|killed already/i.test(message);
}

export function isWindowsTaskkillAlreadyGone(
  err: ExecFileException | null,
  stderr = '',
  stdout = '',
): boolean {
  if (!err) return false;
  const code = (err as { code?: unknown }).code;
  // Windows taskkill exits with 128 (ERROR_WAIT_NO_CHILDREN) when the PID is
  // not found, regardless of OS UI language.
  if (code === 128) return true;
  const output = `${stderr}\n${stdout}`;
  return /not found\b|no running instance|process .* is not running/i.test(output);
}

export function logKillError(
  logger: ProcessTreeLogger | undefined,
  obj: Record<string, unknown>,
  msg: string,
): void {
  if (logger) logger.warn(obj, msg);
  else console.warn(msg, obj);
}

/**
 * Terminate a process and all of its descendants.
 *
 * - On Windows (`win32`): `process.kill(-pid)` throws `ESRCH` because Windows
 *   has no POSIX process groups, so we invoke `taskkill /T /F /PID <pid>` via
 *   argv (`execFile`, no shell, `windowsHide: true`).
 * - On POSIX: signals the process group (`process.kill(-pid, signal)`) with an
 *   optional single-process fallback, preserving exact existing semantics while
 *   logging non-`ESRCH` failures instead of swallowing them silently.
 */
export function killProcessTree(
  pid: number | undefined,
  options: KillProcessTreeOptions = {},
): void {
  // Guard <= 1 on POSIX: `-0` signals our own process group and `-1` signals
  // every process we have permission to signal.
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return;

  const platform = options.platform ?? process.platform;
  const signal = options.signal ?? 'SIGKILL';

  if (platform === 'win32') {
    const execFileFn: ProcessTreeExecFile =
      options.execFile ??
      ((file, args, execOpts, cb) => {
        execFile(file, [...args], { ...execOpts, encoding: 'utf8' }, cb);
      });
    try {
      execFileFn(
        windowsTaskkillPath(options.systemRoot),
        ['/T', '/F', '/PID', String(pid)],
        { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
        (err, stdout, stderr) => {
          if (!err) return;
          const outText = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          if (isWindowsTaskkillAlreadyGone(err, errText, outText)) return;
          logKillError(
            options.logger,
            {
              pid,
              signal,
              code: (err as { code?: unknown }).code,
              err,
              ...(errText.trim() ? { stderr: errText.trim() } : {}),
            },
            'failed to kill Windows process tree',
          );
          if ((err as { code?: unknown }).code === 'ENOENT' && options.fallbackKill) {
            try {
              options.fallbackKill();
            } catch (fallbackErr) {
              if (!isAlreadyGoneError(fallbackErr)) {
                logKillError(
                  options.logger,
                  { pid, signal, err: fallbackErr },
                  'failed to kill process after taskkill ENOENT',
                );
              }
            }
          }
        },
      );
    } catch (err) {
      logKillError(
        options.logger,
        { pid, signal, err },
        'failed to invoke taskkill for Windows process tree',
      );
    }
    return;
  }

  const killFn = options.kill ?? process.kill;
  try {
    killFn(-pid, signal);
  } catch (err) {
    if (!isPosixAlreadyGoneError(err)) {
      logKillError(options.logger, { pid, signal, err }, 'failed to signal process group');
    }
    if (options.fallbackKill) {
      try {
        options.fallbackKill();
      } catch (fallbackErr) {
        if (!isPosixAlreadyGoneError(fallbackErr)) {
          logKillError(
            options.logger,
            { pid, signal, err: fallbackErr },
            'failed to signal process',
          );
        }
      }
    }
  }
}
