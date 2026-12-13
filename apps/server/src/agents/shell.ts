import path from 'node:path';
import type { AgentAdapter } from './types.js';
import {
  resolveExecutable,
  wrapLoginShellCommand,
  type ExecutableLookupOptions,
} from './registry.js';

export type ShellFamily = 'posix' | 'powershell' | 'cmd' | 'other';

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const POWERSHELL_SHELLS = new Set(['pwsh', 'powershell']);
const CMD_SHELLS = new Set(['cmd']);

/**
 * Classifies a configured shell path/name by its CLI flag conventions.
 *
 * Uses `path.win32.basename` so both `/` and `\` separators work regardless of
 * host OS (including unit tests on Linux asserting Windows shell paths), and
 * strips Windows executable extensions (`.exe`, `.cmd`, `.bat`, `.com`) case-
 * insensitively.
 */
export function classifyShellFamily(shellPath: string): ShellFamily {
  const trimmed = shellPath.trim();
  if (!trimmed) return 'other';
  const base = path.win32.basename(trimmed).toLowerCase();
  const stem = base.replace(/\.(exe|cmd|bat|com)$/, '');
  if (POSIX_SHELLS.has(stem)) return 'posix';
  if (POWERSHELL_SHELLS.has(stem)) return 'powershell';
  if (CMD_SHELLS.has(stem)) return 'cmd';
  return 'other';
}

/**
 * Argv for launching an interactive PTY shell session (`createShellAdapter`).
 *
 * - POSIX shells (`sh`, `bash`, `zsh`, `dash`, `ksh`): `['-i']` — without it
 *   most POSIX shells skip rc files and print no prompt.
 * - PowerShell (`pwsh`, `powershell`): `['-NoLogo']` — Windows PowerShell 5.1
 *   interprets `-i` as `-InputFormat` and immediately exits `-196608`.
 * - `cmd.exe` / other shells: `[]`.
 */
export function buildInteractiveShellArgs(shellPath: string): string[] {
  switch (classifyShellFamily(shellPath)) {
    case 'posix':
      return ['-i'];
    case 'powershell':
      return ['-NoLogo'];
    case 'cmd':
    case 'other':
      return [];
  }
}

/**
 * Argv for one-shot non-interactive command execution (`planner/tools.ts`).
 *
 * - PowerShell: `['-NoLogo', '-NoProfile', '-Command', command]`
 * - `cmd.exe`: `['/d', '/c', command]` (`/d` skips AutoRun registry entries)
 * - POSIX / other Unix shells: `['-lc', wrapLoginShellCommand(shellPath, command, platform)]`
 */
export function buildShellCommandArgs(
  shellPath: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  switch (classifyShellFamily(shellPath)) {
    case 'powershell':
      return ['-NoLogo', '-NoProfile', '-Command', command];
    case 'cmd':
      return ['/d', '/c', command];
    case 'posix':
    case 'other':
      return ['-lc', wrapLoginShellCommand(shellPath, command, platform)];
  }
}

/**
 * Resolves the default `shell` setting from environment and platform.
 *
 * On `win32`, `$SHELL` is deliberately ignored because OpenSSH, Git Bash, and
 * MSYS set it to values (`powershell.exe` with `-i` breakage, or POSIX paths
 * like `/usr/bin/bash`) that are bad defaults; instead prefer `pwsh.exe` if it
 * resolves via PATHEXT, then `powershell.exe`, then `cmd.exe`.
 *
 * Linux and macOS keep `$SHELL` -> `/bin/zsh` (darwin) or `/bin/bash` (linux).
 */
export function resolveDefaultShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookupOpts?: ExecutableLookupOptions,
): string {
  const configured = env.POCKETAGENT_SHELL?.trim();
  if (configured) return configured;

  if (platform === 'win32') {
    const homeFromEnv = env.HOME || env.USERPROFILE;
    const opts: ExecutableLookupOptions = {
      platform: 'win32',
      envPath: env.PATH ?? env.Path ?? '',
      pathExt: env.PATHEXT,
      ...(homeFromEnv ? { homeDir: homeFromEnv } : {}),
      ...lookupOpts,
    };
    if (resolveExecutable('pwsh.exe', opts) !== null) return 'pwsh.exe';
    if (resolveExecutable('powershell.exe', opts) !== null) return 'powershell.exe';
    return 'cmd.exe';
  }

  return env.SHELL?.trim() || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
}

/**
 * An interactive shell session. Uses shell-family-aware flags so POSIX shells
 * get `-i`, PowerShell gets `-NoLogo`, and `cmd.exe` gets no flags.
 */
export function createShellAdapter(
  shellPath: string,
  resolveBin: (name: string) => string | null = resolveExecutable,
): AgentAdapter {
  const label = path.win32.basename(shellPath) || shellPath;
  return {
    id: 'shell',
    displayName: 'Shell',
    description: `Interactive ${label} session`,
    // A shell has no structured mode — it is only ever a terminal.
    transports: ['terminal'],
    defaultTransport: 'terminal',

    buildCommand() {
      return { command: shellPath, args: buildInteractiveShellArgs(shellPath) };
    },

    bin: shellPath,

    isAvailable() {
      return resolveBin(shellPath) !== null;
    },
  };
}
