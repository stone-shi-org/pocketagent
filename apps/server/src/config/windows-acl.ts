/**
 * PA-271: Windows data-root ACL hardening and locale-independent SID-based
 * startup verification.
 *
 * On Windows, Node's POSIX `mode: 0o600` / `0o700` arguments are ignored and
 * newly created files/directories inherit their parent's NTFS ACL. Under a root
 * like `C:\pa-data`, that inherited ACL typically grants `Authenticated Users:
 * Modify` and `BUILTIN\Users: Read & Execute`, exposing `pocketagent.db`
 * (webhook signing secrets, encrypted provider keys, VAPID keys, staged
 * attachments) to every local account.
 *
 * Why SDDL + SID allowlist instead of `icacls` display names:
 * `icacls <dir>` prints principal names in the Windows UI display language
 * (e.g. German `VORDEFINIERT\Benutzer`, `NT-AUTORITÄT\Authentifizierte Benutzer`,
 * `Jeder`), so matching English names fails open on localized Windows. Instead:
 * - We probe the directory's SDDL (`(Get-Acl -LiteralPath $env:POCKETAGENT_ACL_PROBE_DIR).Sddl`)
 *   and the current user's SID (`[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value`)
 *   via argv-only PowerShell (`pwsh.exe` -> `powershell.exe` -> pinned
 *   `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`), passing the
 *   directory path exclusively via an environment variable (never string interpolation).
 * - We evaluate BOTH the directory owner (`O:`) and the DACL (`D:`) using a strict
 *   **allowlist** by SID:
 *   - Owner (`O:`): only the current user's SID, `SYSTEM` (`S-1-5-18` / `SY`), or
 *     `Administrators` (`S-1-5-32-544` / `BA`) (plus `LA` only when the current
 *     user is the `-500` built-in local Administrator). A directory's owner can
 *     always rewrite its DACL (`WRITE_DAC`), so a pre-created directory owned by
 *     another local account must be refused even if its current DACL looks clean.
 *   - DACL (`D:`): only the current user's SID, `SYSTEM` (`S-1-5-18` / `SY`),
 *     `Administrators` (`S-1-5-32-544` / `BA`), and `CREATOR OWNER` (`S-1-3-0` / `CO`)
 *     may hold allow entries.
 *   Any other owner or allow ACE (Users `S-1-5-32-545`/`BU`, Authenticated Users
 *   `S-1-5-11`/`AU`, Everyone `S-1-1-0`/`WD`, Guests `S-1-5-32-546`/`BG`, Anonymous
 *   `S-1-5-7`/`AN`, another user's SID, etc.), a missing/unparseable `O:`, a
 *   NULL/empty DACL, or any probe/parse failure fails closed unless
 *   `POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL=true` is explicitly set.
 * - First-boot hardening uses `icacls` argv-only with SIDs (`*<userSid>` and
 *   `*S-1-5-18`) rather than localized account names.
 *
 * On POSIX (`linux`, `darwin`), every function here is a no-op so existing
 * behavior is completely unchanged.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveExecutable, type ExecutableLookupOptions } from '../agents/registry.js';

export const ALLOW_INSECURE_DATA_DIR_ACL_ENV = 'POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL';
export const ACL_PROBE_DIR_ENV = 'POCKETAGENT_ACL_PROBE_DIR';

const ACL_PROBE_TIMEOUT_MS = 15_000;
const ICACLS_TIMEOUT_MS = 10_000;

/** Canonical SIDs permitted to hold allow ACEs on the PocketAgent data root. */
export const SID_SYSTEM = 'S-1-5-18';
export const SID_ADMINISTRATORS = 'S-1-5-32-544';
export const SID_CREATOR_OWNER = 'S-1-3-0';

const ALWAYS_ALLOWED_SIDS = new Set<string>([SID_SYSTEM, SID_ADMINISTRATORS, SID_CREATOR_OWNER]);
const ALWAYS_ALLOWED_OWNER_SIDS = new Set<string>([SID_SYSTEM, SID_ADMINISTRATORS]);

/**
 * Static PowerShell commands (argv-only `-Command`, never interpolated with user
 * or filesystem paths — target directory is read from `$env:POCKETAGENT_ACL_PROBE_DIR`).
 */
export const ACL_PROBE_PS_COMMAND =
  "$ErrorActionPreference='Stop';" +
  ' $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;' +
  ' $sddl=(Get-Acl -LiteralPath $env:POCKETAGENT_ACL_PROBE_DIR).Sddl;' +
  " Write-Output ('SID=' + $sid);" +
  " Write-Output ('SDDL=' + $sddl)";

export const CURRENT_SID_PS_COMMAND =
  "$ErrorActionPreference='Stop';" +
  ' Write-Output ([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)';

/**
 * Well-known SDDL 2-letter SID aliases ([MS-DTYP] 2.5.1.1) with fixed,
 * domain-independent canonical SIDs.
 */
const SDDL_ALIAS_TO_SID: Readonly<Record<string, string>> = {
  SY: SID_SYSTEM,
  BA: SID_ADMINISTRATORS,
  CO: SID_CREATOR_OWNER,
  BU: 'S-1-5-32-545', // BUILTIN\Users
  AU: 'S-1-5-11', // Authenticated Users
  WD: 'S-1-1-0', // Everyone (World)
  BG: 'S-1-5-32-546', // BUILTIN\Guests
  AN: 'S-1-5-7', // Anonymous Logon
  IU: 'S-1-5-4', // Interactive
  NU: 'S-1-5-2', // Network
  SU: 'S-1-5-6', // Service
  LS: 'S-1-5-19', // Local Service
  NS: 'S-1-5-20', // Network Service
  PU: 'S-1-5-32-547', // Power Users
  AC: 'S-1-15-2-1', // All Application Packages
  CG: 'S-1-3-1', // Creator Group
  OW: 'S-1-3-4', // Owner Rights
  PS: 'S-1-5-10', // Principal Self
  RC: 'S-1-5-12', // Restricted Code
  WR: 'S-1-5-33', // Write Restricted Code
  NO: 'S-1-5-32-556', // Network Configuration Operators
  BO: 'S-1-5-32-551', // Backup Operators
  PO: 'S-1-5-32-550', // Printer Operators
  SO: 'S-1-5-32-549', // Server Operators
  AO: 'S-1-5-32-548', // Account Operators
  RE: 'S-1-5-32-552', // Replicator
  RD: 'S-1-5-32-555', // Remote Desktop Users
  RU: 'S-1-5-32-554', // Pre-Windows 2000 Compatible Access
  ER: 'S-1-5-32-573', // Event Log Readers
  MU: 'S-1-5-32-558', // Performance Monitor Users
  LU: 'S-1-5-32-559', // Performance Log Users
  IS: 'S-1-5-32-568', // IIS_IUSRS
  CY: 'S-1-5-32-569', // Cryptographic Operators
  RM: 'S-1-5-32-580', // Remote Management Users
  UD: 'S-1-5-84-0-0-0-0-0', // User Mode Drivers
};

/** Human-readable labels for common disallowed SIDs/aliases in error messages. */
const SID_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  'S-1-5-32-545': 'Users',
  'S-1-5-11': 'Authenticated Users',
  'S-1-1-0': 'Everyone',
  'S-1-5-32-546': 'Guests',
  'S-1-5-7': 'Anonymous Logon',
  'S-1-5-4': 'Interactive',
  'S-1-5-2': 'Network',
  'S-1-15-2-1': 'All Application Packages',
  DU: 'Domain Users',
  DG: 'Domain Guests',
  LG: 'Local Guest',
};

const ALLOW_ACE_TYPES = new Set<string>(['A', 'OA', 'XA', 'ZA']);
const DENY_ACE_TYPES = new Set<string>(['D', 'OD', 'XD', 'ZD']);
const SID_RE = /^S-1-\d+(?:-\d+)+$/i;
const BUILTIN_LOCAL_ADMIN_SID_RE = /^S-1-5-21-\d+-\d+-\d+-500$/i;

export interface ExecFileSyncOptions {
  encoding: 'utf8';
  windowsHide: boolean;
  timeout: number;
  env?: NodeJS.ProcessEnv;
}

export type ExecFileSyncFn = (
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
) => string;

export interface ParsedSddlAce {
  aceType: string;
  aceFlags: string;
  rights: string;
  /** Raw SID token from SDDL (e.g. `BU`, `AU`, `WD`, `S-1-5-21-...`). */
  rawSid: string;
  /** Canonical SID when known (e.g. `S-1-5-32-545`), otherwise upper-case SDDL alias. */
  sid: string;
  kind: 'allow' | 'deny';
  grantsAccess: boolean;
  raw: string;
}

export interface ParsedSddlDacl {
  /** Raw `O:` owner token from SDDL (e.g. `BA`, `SY`, `S-1-5-21-...`), or `null` if `O:` is absent. */
  ownerRaw: string | null;
  /** Canonical normalized `O:` owner SID (e.g. `S-1-5-32-544`, `S-1-5-18`, `S-1-5-21-...`), or `null` if `O:` is absent. */
  ownerSid: string | null;
  /** True when the SDDL has no `D:` section or `D:NO_ACCESS_CONTROL` (Everyone Full Control). */
  nullDacl: boolean;
  flags: string;
  aces: ParsedSddlAce[];
}

export interface WindowsAclProbeResult {
  currentUserSid: string;
  sddl: string;
}

export interface WindowsDataDirAclOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  allowInsecure?: boolean;
  /** Injectable argv-only command runner (defaults to `child_process.execFileSync`). */
  execFileSync?: ExecFileSyncFn;
  /** Optional high-level probe injection returning `{ currentUserSid, sddl }`. */
  probeAcl?: (dataDir: string) => WindowsAclProbeResult;
  /** Injectable current user SID (avoids spawning PowerShell during hardening tests). */
  currentUserSid?: string;
  /** Injectable PATHEXT lookup options for resolving `pwsh.exe` / `powershell.exe` / `icacls.exe`. */
  lookupOpts?: ExecutableLookupOptions;
  /** Injectable existence check for testing on Linux. */
  existsSync?: (target: string) => boolean;
  /** Injectable mkdir for testing on Linux. */
  mkdirSync?: (target: string, options: { recursive: boolean }) => void;
  /** Injectable username lookup (fallback if SID lookup fails in hardening). */
  getUsername?: () => string;
}

export class WindowsDataDirAclError extends Error {
  override readonly name = 'WindowsDataDirAclError';
  readonly reason: 'broad_acl' | 'untrusted_owner' | 'probe_failed' | 'harden_failed';
  readonly offendingAces: ParsedSddlAce[];

  constructor(
    message: string,
    reason: 'broad_acl' | 'untrusted_owner' | 'probe_failed' | 'harden_failed',
    offendingAces: ParsedSddlAce[] = [],
  ) {
    super(message);
    this.reason = reason;
    this.offendingAces = offendingAces;
  }
}

function defaultExecFileSync(
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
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
 * otherwise bare `user`). Used only as a fallback when SID resolution is
 * unavailable during first-boot hardening.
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

function buildLookupOpts(
  env: NodeJS.ProcessEnv,
  lookupOpts?: ExecutableLookupOptions,
): ExecutableLookupOptions {
  const homeFromEnv = env.HOME || env.USERPROFILE;
  return {
    platform: 'win32',
    envPath: env.PATH ?? env.Path ?? '',
    pathExt: env.PATHEXT,
    ...(homeFromEnv ? { homeDir: homeFromEnv } : {}),
    ...lookupOpts,
  };
}

/**
 * Resolves PowerShell on Windows: prefers `pwsh.exe`, falls back to
 * `powershell.exe` via PA-266 PATHEXT lookup, then pinned
 * `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.
 */
export function resolvePowerShellExecutable(
  env: NodeJS.ProcessEnv = process.env,
  lookupOpts?: ExecutableLookupOptions,
  existsSync: (target: string) => boolean = fs.existsSync,
): string {
  const opts = buildLookupOpts(env, lookupOpts);
  const pwsh = resolveExecutable('pwsh.exe', opts);
  if (pwsh !== null) return pwsh;
  const powershell = resolveExecutable('powershell.exe', opts);
  if (powershell !== null) return powershell;

  const systemRoot = (env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '');
  const pinned = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (existsSync(pinned)) return pinned;
  return 'powershell.exe';
}

/**
 * Resolves `icacls.exe` via PA-266 PATHEXT lookup, falling back to pinned
 * `%SystemRoot%\System32\icacls.exe`.
 */
export function resolveIcaclsExecutable(
  env: NodeJS.ProcessEnv = process.env,
  lookupOpts?: ExecutableLookupOptions,
  existsSync: (target: string) => boolean = fs.existsSync,
): string {
  const opts = buildLookupOpts(env, lookupOpts);
  const resolved = resolveExecutable('icacls.exe', opts);
  if (resolved !== null) return resolved;

  const systemRoot = (env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '');
  const pinned = path.win32.join(systemRoot, 'System32', 'icacls.exe');
  if (existsSync(pinned)) return pinned;
  return 'icacls.exe';
}

export function isValidWindowsSid(sid: string): boolean {
  return SID_RE.test(sid.trim());
}

/**
 * Normalizes an SDDL trustee string (2-letter alias like `SY`/`BA`/`BU`/`AU`/`WD`
 * or numeric `S-1-...` SID) to canonical upper-case form.
 */
export function normalizeSddlSid(rawSid: string): string {
  const upper = rawSid.trim().toUpperCase();
  return SDDL_ALIAS_TO_SID[upper] ?? upper;
}

/**
 * Strict SID allowlist for PocketAgent's Windows data root:
 * only the current user's SID, `SYSTEM` (`S-1-5-18`), `Administrators`
 * (`S-1-5-32-544`), and `CREATOR OWNER` (`S-1-3-0`) may hold allow entries.
 *
 * When the current user IS the built-in local Administrator (`S-1-5-21-...-500`),
 * Windows SDDL encodes that account's ACE as `LA`, which is also allowed only
 * for that matching `-500` current user.
 */
export function isAllowedDataDirSid(rawOrNormalizedSid: string, currentUserSid: string): boolean {
  const canonical = normalizeSddlSid(rawOrNormalizedSid);
  if (ALWAYS_ALLOWED_SIDS.has(canonical)) return true;

  const normalizedUser = currentUserSid.trim().toUpperCase();
  if (!isValidWindowsSid(normalizedUser)) return false;
  if (canonical === normalizedUser) return true;
  if (canonical === 'LA' && BUILTIN_LOCAL_ADMIN_SID_RE.test(normalizedUser)) return true;

  return false;
}

/**
 * Strict SID allowlist for PocketAgent's Windows data-root owner (`O:`):
 * only the current user's SID, `SYSTEM` (`S-1-5-18` / `SY`), or
 * `Administrators` (`S-1-5-32-544` / `BA`) may own the directory (plus `LA`
 * only when the current user is the `-500` built-in local Administrator).
 *
 * A directory's owner implicitly holds `WRITE_DAC` and can rewrite its ACL at
 * any time, so a foreign owner must be refused even when the current DACL only
 * lists allowlisted SIDs. Note that unlike the DACL, `CREATOR OWNER` (`S-1-3-0`)
 * is not an allowlisted owner.
 */
export function isAllowedDataDirOwnerSid(
  rawOrNormalizedSid: string,
  currentUserSid: string,
): boolean {
  const canonical = normalizeSddlSid(rawOrNormalizedSid);
  if (ALWAYS_ALLOWED_OWNER_SIDS.has(canonical)) return true;

  const normalizedUser = currentUserSid.trim().toUpperCase();
  if (!isValidWindowsSid(normalizedUser)) return false;
  if (canonical === normalizedUser) return true;
  if (canonical === 'LA' && BUILTIN_LOCAL_ADMIN_SID_RE.test(normalizedUser)) return true;

  return false;
}

function isValidSddlTrustee(rawSid: string): boolean {
  return Boolean(rawSid) && (/^[A-Z]{2}$/i.test(rawSid) || isValidWindowsSid(rawSid));
}
function splitAceFields(body: string): string[] {
  const fields: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return [];
    } else if (ch === ';' && depth === 0) {
      fields.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0) return [];
  fields.push(body.slice(start));
  return fields;
}

/**
 * Parses the Owner (`O:`) and Discretionary ACL (`D:`) sections of a Windows
 * SDDL string. Returns `null` on malformed or unrecognizable input (including a
 * present-but-unparseable `O:` owner) so callers always fail closed.
 *
 * `G:` and `S:` (audit/mandatory label) sections are validated structurally and
 * ignored for access-control decisions.
 */
export function parseSddlDacl(sddl: string): ParsedSddlDacl | null {
  const trimmed = sddl.trim();
  if (!trimmed) return null;

  // Locate depth-0 section headers (`O:`, `G:`, `D:`, `S:`).
  const sections: Array<{ tag: string; start: number; bodyStart: number }> = [];
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth < 0) return null;
    } else if (ch === ':' && depth === 0) {
      if (i === 0) return null;
      const tag = trimmed[i - 1]!.toUpperCase();
      if (tag !== 'O' && tag !== 'G' && tag !== 'D' && tag !== 'S') {
        return null;
      }
      sections.push({ tag, start: i - 1, bodyStart: i + 1 });
    }
  }
  if (depth !== 0 || sections.length === 0 || sections[0]!.start !== 0) return null;

  // Ensure no duplicate section tags and locate `O:` and `D:`.
  const seen = new Set<string>();
  let ownerBody: string | null = null;
  let daclBody: string | null = null;
  for (let idx = 0; idx < sections.length; idx++) {
    const sec = sections[idx]!;
    if (seen.has(sec.tag)) return null;
    seen.add(sec.tag);
    const end = idx + 1 < sections.length ? sections[idx + 1]!.start : trimmed.length;
    if (sec.tag === 'O') {
      ownerBody = trimmed.slice(sec.bodyStart, end);
    } else if (sec.tag === 'D') {
      daclBody = trimmed.slice(sec.bodyStart, end);
    }
  }

  let ownerRaw: string | null = null;
  let ownerSid: string | null = null;
  if (ownerBody !== null) {
    const cleanedOwner = ownerBody.trim();
    if (!isValidSddlTrustee(cleanedOwner)) {
      return null;
    }
    ownerRaw = cleanedOwner;
    ownerSid = normalizeSddlSid(cleanedOwner);
  }

  // Missing `D:` section means a NULL DACL (grants Everyone Full Control).
  if (daclBody === null) {
    return { ownerRaw, ownerSid, nullDacl: true, flags: '', aces: [] };
  }

  const firstParen = daclBody.indexOf('(');
  const flags = (firstParen === -1 ? daclBody : daclBody.slice(0, firstParen)).trim();
  if (flags.toUpperCase() === 'NO_ACCESS_CONTROL') {
    return { ownerRaw, ownerSid, nullDacl: true, flags, aces: [] };
  }
  if (flags && !/^(?:P|AR|AI)+$/i.test(flags)) {
    return null;
  }

  if (firstParen === -1) {
    return { ownerRaw, ownerSid, nullDacl: false, flags, aces: [] };
  }

  const acePortion = daclBody.slice(firstParen);
  const rawAces: string[] = [];
  let aceStart = -1;
  depth = 0;
  for (let i = 0; i < acePortion.length; i++) {
    const ch = acePortion[i]!;
    if (ch === '(') {
      if (depth === 0) aceStart = i;
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        rawAces.push(acePortion.slice(aceStart, i + 1));
        aceStart = -1;
      }
    } else if (depth === 0 && !/\s/.test(ch)) {
      // Unexpected non-whitespace token between ACE blocks.
      return null;
    }
  }
  if (depth !== 0) return null;

  const aces: ParsedSddlAce[] = [];
  for (const raw of rawAces) {
    const inner = raw.slice(1, -1);
    const fields = splitAceFields(inner);
    if (fields.length < 6 || fields.length > 7) return null;

    const aceType = fields[0]!.trim().toUpperCase();
    const aceFlags = fields[1]!.trim().toUpperCase();
    const rights = fields[2]!.trim();
    const rawSid = fields[5]!.trim();

    let kind: 'allow' | 'deny';
    if (ALLOW_ACE_TYPES.has(aceType)) {
      kind = 'allow';
    } else if (DENY_ACE_TYPES.has(aceType)) {
      kind = 'deny';
    } else {
      // Unknown DACL ACE type -> fail closed rather than silently skipping.
      return null;
    }

    if (!isValidSddlTrustee(rawSid)) {
      return null;
    }

    const sid = normalizeSddlSid(rawSid);
    const grantsAccess = kind === 'allow' && !/^0x0+$/i.test(rights);
    aces.push({
      aceType,
      aceFlags,
      rights,
      rawSid,
      sid,
      kind,
      grantsAccess,
      raw,
    });
  }

  return { ownerRaw, ownerSid, nullDacl: false, flags, aces };
}

/**
 * Returns every allow ACE in `aces` whose SID is NOT in the strict allowlist
 * (`currentUserSid`, `S-1-5-18`, `S-1-5-32-544`, `S-1-3-0`).
 */
export function findDisallowedDataDirAces(
  aces: readonly ParsedSddlAce[],
  currentUserSid: string,
): ParsedSddlAce[] {
  return aces.filter(
    (ace) => ace.kind === 'allow' && ace.grantsAccess && !isAllowedDataDirSid(ace.sid, currentUserSid),
  );
}

export function parseProbeStdout(stdout: string): WindowsAclProbeResult | null {
  const cleaned = stdout.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/);
  let currentUserSid = '';
  let sddl = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('SID=')) {
      currentUserSid = line.slice('SID='.length).trim();
    } else if (line.startsWith('SDDL=')) {
      sddl = line.slice('SDDL='.length).trim();
    }
  }

  if (!isValidWindowsSid(currentUserSid) || !sddl) {
    return null;
  }
  return { currentUserSid: currentUserSid.toUpperCase(), sddl };
}

function resolveCurrentWindowsUserSid(opts: WindowsDataDirAclOptions): string | null {
  if (opts.currentUserSid) {
    const trimmed = opts.currentUserSid.trim().toUpperCase();
    return isValidWindowsSid(trimmed) ? trimmed : null;
  }

  const baseEnv = opts.env ?? process.env;
  const run = opts.execFileSync ?? defaultExecFileSync;
  const psBin = resolvePowerShellExecutable(baseEnv, opts.lookupOpts);

  try {
    const out = run(
      psBin,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CURRENT_SID_PS_COMMAND],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: ACL_PROBE_TIMEOUT_MS,
        env: baseEnv,
      },
    );
    const sid = out.replace(/^\uFEFF/, '').trim().toUpperCase();
    return isValidWindowsSid(sid) ? sid : null;
  } catch {
    return null;
  }
}

function formatSidForError(ace: ParsedSddlAce): string {
  const label = SID_DISPLAY_LABELS[ace.sid] ?? SID_DISPLAY_LABELS[ace.rawSid.toUpperCase()];
  const who = label ? `${ace.sid} (${label})` : ace.sid;
  return `${who} — ${ace.raw}`;
}

function formatOwnerForError(ownerSid: string, ownerRaw: string): string {
  const upperRaw = ownerRaw.toUpperCase();
  const label = SID_DISPLAY_LABELS[ownerSid] ?? SID_DISPLAY_LABELS[upperRaw];
  const aliasPart = upperRaw !== ownerSid ? `SDDL alias ${upperRaw}` : '';
  const details = [label, aliasPart].filter(Boolean).join(', ');
  return details ? `${ownerSid} (${details})` : ownerSid;
}

function formatOwnerRemediationCommand(
  dataDir: string,
  userSid: string | null,
  fallbackPrincipal: string | null,
): string {
  const userArg = userSid ? `*${userSid}` : (fallbackPrincipal ?? '%USERNAME%');
  return `icacls "${dataDir}" /setowner "${userArg}"`;
}

function formatRemediationCommand(
  dataDir: string,
  userSid: string | null,
  fallbackPrincipal: string | null,
): string {
  const userArg = userSid ? `*${userSid}` : (fallbackPrincipal ?? '%USERNAME%');
  return `icacls "${dataDir}" /inheritance:r /grant:r "${userArg}:(OI)(CI)F" "*${SID_SYSTEM}:(OI)(CI)F"`;
}

/**
 * Applies a tight explicit ACL to a newly created Windows data directory using
 * argv-only `icacls` (no shell): removes inheritance and grants Full Control
 * by locale-independent SID (`*<currentUserSid>` and `*S-1-5-18`).
 */
export function hardenWindowsDataDirAcl(
  dataDir: string,
  opts: WindowsDataDirAclOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return;

  const baseEnv = opts.env ?? process.env;
  const userSid = resolveCurrentWindowsUserSid(opts);
  const fallbackPrincipal = userSid ? null : resolveCurrentWindowsPrincipal(baseEnv, opts.getUsername);
  const userGrantTarget = userSid ? `*${userSid}` : fallbackPrincipal;

  if (!userGrantTarget) {
    if (opts.allowInsecure) return;
    throw new WindowsDataDirAclError(
      `Cannot harden Windows ACL on data root (${dataDir}): unable to determine current Windows user SID or name.\n\n` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you deliberately accept an unverified data directory ACL.`,
      'harden_failed',
    );
  }

  const run = opts.execFileSync ?? defaultExecFileSync;
  const icaclsBin = resolveIcaclsExecutable(baseEnv, opts.lookupOpts);
  const args = [
    dataDir,
    '/inheritance:r',
    '/grant:r',
    `${userGrantTarget}:(OI)(CI)F`,
    `*${SID_SYSTEM}:(OI)(CI)F`,
  ];

  try {
    run(icaclsBin, args, {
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
        `Run:\n\n    ${formatRemediationCommand(dataDir, userSid, fallbackPrincipal)}\n\n` +
        `or move POCKETAGENT_DATA_DIR under %LOCALAPPDATA%\\PocketAgent. ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true to bypass this check only if you accept the risk.`,
      'harden_failed',
    );
  }
}

/**
 * Probes `dataDir`'s Windows ACL in locale-independent SDDL form and enforces
 * a strict SID allowlist on both the owner (`O:`: `currentUserSid`, `S-1-5-18`,
 * `S-1-5-32-544`) and the DACL (`D:`: plus `S-1-3-0`).
 *
 * Throws `WindowsDataDirAclError` if:
 * - the `O:` owner is missing or unparseable (`probe_failed`),
 * - the `O:` owner is not in the trusted owner allowlist (`untrusted_owner`),
 * - any non-allowlisted SID holds an allow ACE (`broad_acl`),
 * - the security descriptor has a NULL or empty DACL, or
 * - the probe fails or returns unparseable output (fail closed).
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

  const baseEnv = opts.env ?? process.env;
  let probe: WindowsAclProbeResult | null;

  if (opts.probeAcl) {
    try {
      const injected = opts.probeAcl(dataDir);
      probe =
        injected && isValidWindowsSid(injected.currentUserSid) && injected.sddl.trim()
          ? {
              currentUserSid: injected.currentUserSid.trim().toUpperCase(),
              sddl: injected.sddl.trim(),
            }
          : null;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new WindowsDataDirAclError(
        `Unable to verify Windows ACL on POCKETAGENT_DATA_DIR (${dataDir}): ${detail}\n\n` +
          `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
          `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you explicitly opt out of the Windows ACL check.`,
        'probe_failed',
      );
    }
  } else {
    const run = opts.execFileSync ?? defaultExecFileSync;
    const psBin = resolvePowerShellExecutable(baseEnv, opts.lookupOpts);
    let stdout: string;
    try {
      stdout = run(
        psBin,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ACL_PROBE_PS_COMMAND],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: ACL_PROBE_TIMEOUT_MS,
          env: { ...baseEnv, [ACL_PROBE_DIR_ENV]: dataDir },
        },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new WindowsDataDirAclError(
        `Unable to verify Windows ACL on POCKETAGENT_DATA_DIR (${dataDir}) via PowerShell Get-Acl: ${detail}\n\n` +
          `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
          `Ensure pwsh.exe or powershell.exe is available, or set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true ` +
          `if you explicitly opt out of the Windows ACL check.`,
        'probe_failed',
      );
    }
    probe = parseProbeStdout(stdout);
  }

  if (!probe) {
    throw new WindowsDataDirAclError(
      `Unable to parse Windows ACL (SDDL / current user SID) for POCKETAGENT_DATA_DIR (${dataDir}).\n\n` +
        `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you explicitly opt out of the Windows ACL check.`,
      'probe_failed',
    );
  }

  const parsed = parseSddlDacl(probe.sddl);
  if (!parsed) {
    throw new WindowsDataDirAclError(
      `Unable to parse SDDL DACL for POCKETAGENT_DATA_DIR (${dataDir}).\n\n` +
        `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you explicitly opt out of the Windows ACL check.`,
      'probe_failed',
    );
  }

  const fallbackPrincipal = resolveCurrentWindowsPrincipal(baseEnv, opts.getUsername);

  if (!parsed.ownerSid || !parsed.ownerRaw) {
    throw new WindowsDataDirAclError(
      `Unable to verify owner (O:) in Windows SDDL for POCKETAGENT_DATA_DIR (${dataDir}).\n\n` +
        `PocketAgent fails closed when it cannot confirm that the data root is owned by your account, ` +
        `SYSTEM, or Administrators. Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you explicitly ` +
        `opt out of the Windows ACL check.`,
      'probe_failed',
    );
  }

  if (!isAllowedDataDirOwnerSid(parsed.ownerSid, probe.currentUserSid)) {
    throw new WindowsDataDirAclError(
      `Refusing to start: POCKETAGENT_DATA_DIR (${dataDir}) is owned by ${formatOwnerForError(parsed.ownerSid, parsed.ownerRaw)}, ` +
        `which is outside the trusted owner allowlist (${probe.currentUserSid}, ${SID_SYSTEM} SYSTEM, ${SID_ADMINISTRATORS} Administrators).\n\n` +
        `A directory's owner can always rewrite its ACL to grant themselves read or write access to ` +
        `pocketagent.db (webhook signing secrets, encrypted provider API keys), VAPID keys, and staged attachments.\n\n` +
        `Take ownership and lock down the ACL:\n\n` +
        `    ${formatOwnerRemediationCommand(dataDir, probe.currentUserSid, fallbackPrincipal)}\n` +
        `    ${formatRemediationCommand(dataDir, probe.currentUserSid, fallbackPrincipal)}\n\n` +
        `Or move POCKETAGENT_DATA_DIR to the default %LOCALAPPDATA%\\PocketAgent (user, SYSTEM, Administrators only). ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you deliberately accept an untrusted owner.`,
      'untrusted_owner',
    );
  }

  if (parsed.nullDacl) {
    throw new WindowsDataDirAclError(
      `Refusing to start: POCKETAGENT_DATA_DIR (${dataDir}) has a NULL DACL (grants Everyone full access).\n\n` +
        `Fix the ACL on this directory:\n\n    ${formatRemediationCommand(dataDir, probe.currentUserSid, fallbackPrincipal)}\n\n` +
        `Or move POCKETAGENT_DATA_DIR to the default %LOCALAPPDATA%\\PocketAgent (user, SYSTEM, Administrators only). ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you deliberately accept a shared ACL.`,
      'broad_acl',
    );
  }

  if (parsed.aces.length === 0) {
    throw new WindowsDataDirAclError(
      `Unable to verify Windows ACL on POCKETAGENT_DATA_DIR (${dataDir}): DACL contains no ACEs.\n\n` +
        `PocketAgent fails closed when it cannot confirm that the data root is private to your account. ` +
        `Set ${ALLOW_INSECURE_DATA_DIR_ACL_ENV}=true only if you explicitly opt out of the Windows ACL check.`,
      'probe_failed',
    );
  }

  const offending = findDisallowedDataDirAces(parsed.aces, probe.currentUserSid);
  if (offending.length > 0) {
    const listed = offending.map((a) => `  - ${formatSidForError(a)}`).join('\n');
    throw new WindowsDataDirAclError(
      `Refusing to start: POCKETAGENT_DATA_DIR (${dataDir}) has allow ACEs for SIDs outside the allowlist ` +
        `(${probe.currentUserSid}, ${SID_SYSTEM} SYSTEM, ${SID_ADMINISTRATORS} Administrators, ${SID_CREATOR_OWNER} CREATOR OWNER):\n` +
        `${listed}\n\n` +
        `The data root holds pocketagent.db (webhook signing secrets, encrypted provider API keys), ` +
        `VAPID keys, and staged attachments — other local accounts must not have read or write access.\n\n` +
        `Fix the ACL on this directory:\n\n    ${formatRemediationCommand(dataDir, probe.currentUserSid, fallbackPrincipal)}\n\n` +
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
 *   ACL via SID-based `icacls`, and verifies the resulting SDDL ACL.
 * - If `dataDir` already exists: verifies its SDDL ACL against the strict SID
 *   allowlist and refuses to start on any disallowed allow ACE or probe failure.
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
