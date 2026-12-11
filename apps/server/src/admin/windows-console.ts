import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

/**
 * Fixed Task Scheduler task name installed by
 * `scripts/windows/pocketagent-task.ps1 install-to-console` (PA-273).
 *
 * Kept as a closed constant so no HTTP caller can ever supply an arbitrary
 * task name, target username, or session ID.
 */
export const WINDOWS_TO_CONSOLE_TASK_NAME = 'PocketAgentToConsole';

export type ReturnToConsoleResult =
  | { ok: true; taskName: string }
  | { ok: false; code: 'unsupported_platform' | 'task_not_installed' | 'task_failed'; message: string };

export interface ExecFileLikeResult {
  stdout: string;
  stderr: string;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean },
) => Promise<ExecFileLikeResult>;

export interface WindowsConsoleRunner {
  isAvailable(): Promise<boolean>;
  returnToConsole(): Promise<ReturnToConsoleResult>;
}

export interface WindowsConsoleOptions {
  platform?: NodeJS.Platform;
  execFile?: ExecFileLike;
  systemRoot?: string;
}

const defaultExecFile: ExecFileLike = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], {
    encoding: 'utf8',
    timeout: options.timeout,
    windowsHide: options.windowsHide,
  });
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
};

function schtasksPath(systemRoot?: string): string {
  const root = systemRoot || process.env.SystemRoot || 'C:\\Windows';
  return `${root.replace(/[\\/]+$/, '')}\\System32\\schtasks.exe`;
}

export function createWindowsConsoleRunner(opts: WindowsConsoleOptions = {}): WindowsConsoleRunner {
  const platform = opts.platform ?? process.platform;
  const runExecFile = opts.execFile ?? defaultExecFile;
  const taskPath = `\\${WINDOWS_TO_CONSOLE_TASK_NAME}`;

  async function queryInstalled(): Promise<boolean> {
    if (platform !== 'win32') return false;
    try {
      await runExecFile(schtasksPath(opts.systemRoot), ['/Query', '/TN', taskPath], {
        timeout: 3_000,
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  return {
    isAvailable: queryInstalled,

    async returnToConsole(): Promise<ReturnToConsoleResult> {
      if (platform !== 'win32') {
        return {
          ok: false,
          code: 'unsupported_platform',
          message: 'Return to console is only available on Windows hosts.',
        };
      }

      const installed = await queryInstalled();
      if (!installed) {
        return {
          ok: false,
          code: 'task_not_installed',
          message:
            `Scheduled task "${WINDOWS_TO_CONSOLE_TASK_NAME}" is not installed or not readable by this user. ` +
            'Run scripts\\windows\\pocketagent-task.ps1 install-to-console once from an elevated (Administrator) PowerShell prompt.',
        };
      }

      try {
        await runExecFile(schtasksPath(opts.systemRoot), ['/Run', '/TN', taskPath], {
          timeout: 10_000,
          windowsHide: true,
        });
        return { ok: true, taskName: WINDOWS_TO_CONSOLE_TASK_NAME };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: 'task_failed',
          message: `Failed to trigger "${WINDOWS_TO_CONSOLE_TASK_NAME}": ${detail}`,
        };
      }
    },
  };
}
