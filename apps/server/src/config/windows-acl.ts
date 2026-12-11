/**
 * PA-271: Windows data-root ACL hardening and startup verification.
 *
 * On Windows, Node's POSIX `mode: 0o600` / `0o700` arguments are ignored and
 * newly created files/directories inherit their parent's NTFS ACL. Under a root
 * like `C:\pa-data`, that inherited ACL typically grants `Authenticated Users:
 * Modify` and `BUILTIN\Users: Read & Execute`, exposing `pocketagent.db`
 * (webhook signing secrets, encrypted provider keys, VAPID keys, staged
 * attachments) to every local account.
 *
 * This module provides:
 * - Default Windows data root resolution (`%LOCALAPPDATA%\PocketAgent`).
 * - First-boot explicit ACL hardening via `icacls` (argv-only, no shell).
 * - Startup ACL probing via `icacls` (argv-only, injectable for Linux tests)
 *   that fails closed when the data root is accessible to `Users`,
 *   `Authenticated Users`, `Everyone`, `Guests`, or `ANONYMOUS LOGON`, or when
 *   `icacls` is unavailable/fails — unless `POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL`
 *   is explicitly enabled.
 *
 * On POSIX (`linux`, `darwin`), every function here is a no-op so existing
 * behavior is completely unchanged.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ALLOW_INSECURE_DATA_DIR_ACL_ENV = 'POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL';

const ICACLS_TIMEOUT_MS = 10_000;

/**
 * Well-known overly broad Windows principals (and their locale-independent SIDs)
 * that must never hold granting ACEs on the PocketAgent data root.
 */
const BROAD_WINDOWS_PRINCIPALS = new Set<string>([
  'everyone',
  '\\everyone',
  'world',
  's-1-1-0',
  '*s-1-1-0',
  'users',
  'builtin\\users',
  's-1-5-32-545',
  '*s-1-5-32-545',
  'authenticated users',
  'nt authority\\authenticated users',
  's-1-5-11',
  '*s-1-5-11',
  'guests',
  'builtin\\guests',
  's-1-5-32-546',
  '*s-1-5-32-546',
  'anonymous logon',
  'nt authority\\anonymous logon',
  's-1-5-7',
  '*s-1-5-7',
]);

/** Inheritance/type flags in `icacls` output that do not themselves grant rights. */
const NON_RIGHT_FLAGS = new Set<string>(['I', 'OI', 'CI', 'IO', 'NP', 'DENY', 'N']);

export type ExecFileSyncFn = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; windowsHide: boolean; timeout: number },
) => string;

export interface ParsedIcaclsAce {
  principal: string;
  permissions: string;
  isDeny: boolean;
  grantsAccess: boolean;
  raw: string;
}

export interface WindowsDataDirAclOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  allowInsecure?: boolean;
  /** Injectable argv-only command runner (defaults to `child_process.execFileSync`). */
  execFileSync?: ExecFileSyncFn;
  /** Injectable existence check for testing on Linux. */
  existsSync?: (target: string) => boolean;
  /** Injectable mkdir for testing on Linux. */
  mkdirSync?: (target: string, options: { recursive: boolean }) => void;
  /** Injectable username lookup (defaults to `os.userInfo().username`). */
  getUsername?: () => string;
}

export class WindowsDataDirAclError extends Error {
  override readonly name = 'WindowsDataDirAclError';
  readonly reason: 'broad_acl' | 'probe_failed' | 'harden_failed';
  readonly offendingAces: ParsedIcaclsAce[];

  constructor(
    message: string,
    reason: 'broad_acl' | 'probe_failed' | 'harden_failed',
    offendingAces: ParsedIcaclsAce[] = [],
  ) {
    super(message);
    this.reason = reason;
    this.offendingAces = offendingAces;
  }
}

function defaultExecFileSync(
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; windowsHide: boolean; timeout: number },
): string {
  return execFileSync(file, [...args], options);
}

/**
 * Resolves the default PocketAgent data root on Windows:
 * `%LOCALAPPDATA%\PocketAgent` (user, SYSTEM, Administrators only ACL by default),
 * falling back to `<homedir>\AppData\Local\PocketAgent` if `LOCALAPPDATA` is unset.
 */
export function defaultWindowsDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    return path.win32.join(localAppData.replace(/\//g, '\\'), 'PocketAgent');
  }
  return path.win32.join(homeDir.replace(/\//g, '\\'), 'AppData', 'Local', 'PocketAgent');
}

/**
 * Resolves the Windows account name (`DOMAIN\user` when `USERDOMAIN` is set,
 * otherwise bare `user`) used as the owner grant in `icacls /grant:r`.
 */
export function resolveCurrentWindowsPrincipal(
  env: NodeJS.ProcessEnv = process.env,
  getUsername: () => string = () => os.userInfo().username,
): string | null {
  let rawUser = env.USERNAME?.trim() ?? '';
  if (!rawUser) {
    try {
      rawUser = getUsername().trim();
    } catch {
      rawUser = '';
    }
  }
  if (!rawUser || /[\x00-\x1f\x7f]/.test(rawUser)) return null;
  const domain = env.USERDOMAIN?.trim();
  if (domain && !/[\x00-\x1f\x7f]/.test(domain) && !rawUser.includes('\\')) {
    return `${domain}\\${rawUser}`;
  }
  return rawUser;
}

export function isBroadWindowsPrincipal(principal: string): boolean {
  const normalized = principal.trim().replace(/\s+/g, ' ').toLowerCase();
  return BROAD_WINDOWS_PRINCIPALS.has(normalized);
}

function parseAceTokens(permissions: string): { isDeny: boolean; grantsAccess: boolean } {
  const tokens: string[] = [];
  const re = /\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(permissions)) !== null) {
    const inner = match[1]!;
    for (const part of inner.split(',')) {
      const token = part.trim().toUpperCase();
      if (token) tokens.push(token);
    }
  }
  const isDeny = tokens.includes('DENY');
  const grantsAccess = !isDeny && tokens.some((t) => !NON_RIGHT_FLAGS.has(t));
  return { isDeny, grantsAccess };
}

function stripLeadingTargetPath(line: string, targetDir?: string): string {
  if (targetDir) {
    const normTarget = targetDir.replace(/\//g, '\\').replace(/\\+$/, '');
    const lowerLine = line.toLowerCase();
    const lowerTarget = normTarget.toLowerCase();
    if (lowerLine.startsWith(lowerTarget)) {
      let idx = normTarget.length;
      while (idx < line.length && line[idx] === '\\') idx++;
      if (idx < line.length && /\s/.test(line[idx]!)) {
        return line.slice(idx).trim();
      }
    }
  }
  // Fallback when `icacls` echoes a differently-cased or 8.3 path prefix on line 1:
  // a Windows path prefix starts with `X:\` or `\\` and is followed by whitespace
  // before `<principal>:(...)`.
  const trimmed = line.trim();
  if (/^(?:[A-Za-z]:\\|\\\\)/.test(trimmed)) {
    const firstSpace = trimmed.search(/\s+/);
    if (firstSpace > 0) {
      const rest = trimmed.slice(firstSpace).trim();
      if (/^[^:]+:\(.+\)$/.test(rest)) {
        return rest;
      }
    }
  }
  return trimmed;
}

/**
 * Parses `icacls <dir>` stdout into structured ACE entries.
 * Handles spaces in both the directory path and principal names.
 */
export function parseIcaclsOutput(output: string, targetDir?: string): ParsedIcaclsAce[] {
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  const aces: ParsedIcaclsAce[] = [];
  let sawFirstNonEmpty = false;

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    let candidate: string;
    if (!sawFirstNonEmpty) {
      sawFirstNonEmpty = true;
      candidate = stripLeadingTargetPath(rawLine, targetDir);
    } else {
      candidate = rawLine.trim();
    }

    const match = /^([^:]+):(\(.+\))$/.exec(candidate);
    if (!match) continue;
    const principal = match[1]!.trim();
    const permissions = match[2]!.trim();
    if (!principal) continue;
    const { isDeny, grantsAccess } = parseAceTokens(permissions);
    aces.push({
      principal,
      permissions,
      isDeny,
      grantsAccess,
      raw: `${principal}:${permissions}`,
    });
  }

  return aces;
}

export function findInsecureDataDirAces(aces: readonly ParsedIcaclsAce[]): ParsedIcaclsAce[] {
  return aces.filter((ace) => !ace.isDeny && ace.grantsAccess && isBroadWindowsPrincipal(ace.principal));
}

function formatRemediationCommand(dataDir: string, principal: string | null): string {
  const userArg = principal ?? '%USERNAME%';
  return `icacls "${dataDir}" /inheritance:r /grant:r "${userArg}:(OI)(CI)F" "SYSTEM:(OI)(CI)F"`;
}

/**
 * Applies a tight explicit ACL to a newly created Windows data directory using
 * argv-only `icacls` (no shell): removes inheritance and grants Full Control
 * only to the current user and `SYSTEM`.
 */
export function hardenWindowsDataDirAcl(
  dataDir: string,
  opts: WindowsDataDirAclOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return;

  const principal = resolveCurrentWindowsPrincipal(opts.env, opts.getUsername);
  if (!principal) {
    if (opts.allowInsecure) return;
    throw new WindowsDataDirAclError(
      `Cannot harden Windows ACL on data root (${dataDir}): unable to determine current Windows user name.\n\n` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you deliberately accept an unverified data directory ACL.`,
      'harden_failed',
    );
  }

  const run = opts.execFileSync ?? defaultExecFileSync;
  const args = [
    dataDir,
    '/inheritance:r',
    '/grant:r',
    `${principal}:(OI)(CI)F`,
    'SYSTEM:(OI)(CI)F',
  ];

  try {
    run('icacls', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: ICACLS_TIMEOUT_MS,
    });
  } catch (err) {
    if (opts.allowInsecure) return;
    const detail = err instanceof Error ? err.message : String(err);
    throw new WindowsDataDirAclError(
      `Failed to set a restricted Windows ACL on the new data root (${dataDir}): ${detail}\n\n` +
        `PocketAgent refuses to start with an unhardened data directory because pocketagent.db ` +
        `holds webhook signing secrets, encrypted provider API keys, and VAPID keys. ` +
        `Run:\n\n    ${formatRemediationCommand(dataDir, principal)}\n\n` +
        `or move POCKETAGENT_DATA_DIR under %LOCALAPPDATA%\\PocketAgent. ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true to bypass this check only if you accept the risk.`,
      'harden_failed',
    );
  }
}

/**
 * Probes `dataDir`'s Windows ACL via argv-only `icacls` and throws
 * `WindowsDataDirAclError` if:
 * - any overly broad principal (`Users`, `Authenticated Users`, `Everyone`,
 *   `Guests`, `ANONYMOUS LOGON`) holds a granting ACE, OR
 * - `icacls` is unavailable, exits non-zero, or yields no parseable ACEs (fail closed).
 *
 * No-op on non-`win32` platforms or when `opts.allowInsecure === true`.
 */
export function assertWindowsDataDirAclSecure(
  dataDir: string,
  opts: WindowsDataDirAclOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return;
  if (opts.allowInsecure) return;

  const run = opts.execFileSync ?? defaultExecFileSync;
  const principal = resolveCurrentWindowsPrincipal(opts.env, opts.getUsername);

  let stdout: string;
  try {
    stdout = run('icacls', [dataDir], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: ICACLS_TIMEOUT_MS,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new WindowsDataDirAclError(
      `Unable to verify Windows ACL on POCKETAGENT_DATA_DIR (${dataDir}) via icacls: ${detail}\n\n` +
        `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
        `Ensure icacls.exe is available on PATH, or set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true ` +
        `if you explicitly opt out of the Windows ACL check.`,
      'probe_failed',
    );
  }

  const aces = parseIcaclsOutput(stdout, dataDir);
  if (aces.length === 0) {
    throw new WindowsDataDirAclError(
      `Unable to parse Windows ACL output from icacls for POCKETAGENT_DATA_DIR (${dataDir}).\n\n` +
        `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you explicitly opt out of the Windows ACL check.`,
      'probe_failed',
    );
  }

  const offending = findInsecureDataDirAces(aces);
  if (offending.length > 0) {
    const listed = offending.map((a) => `  - ${a.raw}`).join('\n');
    throw new WindowsDataDirAclError(
      `Refusing to start: POCKETAGENT_DATA_DIR (${dataDir}) has an overly permissive Windows ACL:\n` +
        `${listed}\n\n` +
        `The data root holds pocketagent.db (webhook signing secrets, encrypted provider API keys), ` +
        `VAPID keys, and staged attachments — other local accounts must not have read or write access.\n\n` +
        `Fix the ACL on this directory:\n\n    ${formatRemediationCommand(dataDir, principal)}\n\n` +
        `Or move POCKETAGENT_DATA_DIR to the default %LOCALAPPDATA%\\PocketAgent (user, SYSTEM, Administrators only). ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you deliberately accept a shared ACL.`,
      'broad_acl',
      offending,
    );
  }
}

/**
 * First-boot / startup data-directory guard on Windows:
 * - If `dataDir` does not exist yet: creates it, applies a restricted explicit
 *   ACL via `icacls`, and verifies the resulting ACL.
 * - If `dataDir` already exists: verifies its ACL and refuses to start if
 *   readable/writable by Users / Authenticated Users / Everyone.
 *
 * No-op on POSIX (`linux`, `darwin`).
 */
export function prepareWindowsDataDir(
  dataDir: string,
  opts: WindowsDataDirAclOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return;

  const existsFn = opts.existsSync ?? fs.existsSync;
  const mkdirFn = opts.mkdirSync ?? ((target, o) => fs.mkdirSync(target, o));

  if (!existsFn(dataDir)) {
    mkdirFn(dataDir, { recursive: true });
    hardenWindowsDataDirAcl(dataDir, opts);
  }

  assertWindowsDataDirAclSecure(dataDir, opts);
}
