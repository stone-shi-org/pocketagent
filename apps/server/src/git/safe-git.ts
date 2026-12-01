import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
  type ExecFileOptionsWithBufferEncoding,
  type ExecFileOptionsWithStringEncoding,
  type ExecFileSyncOptionsWithStringEncoding,
  type SpawnOptions,
} from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Safe git `-c` flags prepended to every server-initiated `git` invocation so
 * an untrusted or cloned repository's `.git/config` cannot execute arbitrary
 * commands via `core.fsmonitor` or `core.hooksPath`.
 */
export const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
] as const;

export type SafeGitExecOptions = Omit<ExecFileOptionsWithStringEncoding, 'encoding'>;
export type SafeGitExecBufferOptions = Omit<ExecFileOptionsWithBufferEncoding, 'encoding'>;
export type SafeGitExecSyncOptions = Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding'>;

/**
 * Runs `git` argv-only (`execFile`, never a shell) with `SAFE_GIT_CONFIG_ARGS`
 * always prepended, returning UTF-8 `stdout` and `stderr`.
 */
export function execSafeGit(
  args: readonly string[],
  options: SafeGitExecOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, ...args], {
    ...options,
    encoding: 'utf8',
  });
}

/**
 * Binary-safe variant of `execSafeGit` returning raw `Buffer` streams (e.g.
 * for `git show` on attachments or non-UTF-8 blobs).
 */
export function execSafeGitBuffer(
  args: readonly string[],
  options: SafeGitExecBufferOptions = {},
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, ...args], {
    ...options,
    encoding: 'buffer',
  });
}

/**
 * Synchronous argv-only `git` invocation with `SAFE_GIT_CONFIG_ARGS` prepended
 * (used only at process startup, e.g. reading the build commit hash).
 */
export function execSafeGitSync(
  args: readonly string[],
  options: SafeGitExecSyncOptions = {},
): string {
  return execFileSync('git', [...SAFE_GIT_CONFIG_ARGS, ...args], {
    ...options,
    encoding: 'utf8',
  });
}

/**
 * Spawns `git` argv-only with `SAFE_GIT_CONFIG_ARGS` prepended, for streaming
 * callers such as `git check-ignore -z --stdin`.
 */
export function spawnSafeGit(
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  return spawn('git', [...SAFE_GIT_CONFIG_ARGS, ...args], options);
}

/**
 * Builds a non-interactive `GIT_SSH_COMMAND` value by preserving the user's
 * effective SSH command (`GIT_SSH_COMMAND` env var, git `core.sshCommand`, or
 * legacy `GIT_SSH` executable) and appending `-o BatchMode=yes` if no
 * `BatchMode` option is already specified.
 */
export function buildBatchModeGitSshCommand(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  coreSshCommand?: string | null,
): string {
  const fromEnv = env.GIT_SSH_COMMAND?.trim();
  const fromConfig = coreSshCommand?.trim();
  const fromLegacy = env.GIT_SSH?.trim();
  let base: string;
  if (fromEnv) {
    base = fromEnv;
  } else if (fromConfig) {
    base = fromConfig;
  } else if (fromLegacy) {
    base = `'${fromLegacy.replace(/'/g, "'\\''")}'`;
  } else {
    base = 'ssh';
  }
  if (/(?:^|\s|-o)BatchMode\s*=/i.test(base)) {
    return base;
  }
  return `${base} -o BatchMode=yes`;
}

/**
 * Reads git's effective `core.sshCommand` in `cwd` (respecting `env`, e.g.
 * `GIT_CONFIG_GLOBAL`), returning `null` when unset. Only called when
 * `GIT_SSH_COMMAND` is not already set in env and a network git command needs it.
 */
export async function resolveCoreSshCommand(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const { stdout } = await execSafeGit(['config', '--get', 'core.sshCommand'], {
      cwd,
      env,
      timeout: 5_000,
    });
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}
