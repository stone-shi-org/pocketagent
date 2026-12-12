import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACL_PROBE_DIR_ENV,
  ACL_PROBE_PS_COMMAND,
  ALLOW_INSECURE_DATA_DIR_ACL_ENV,
  assertWindowsDataDirAclSecure,
  CURRENT_SID_PS_COMMAND,
  defaultWindowsDataDir,
  findDisallowedDataDirAces,
  hardenWindowsDataDirAcl,
  isAllowedDataDirOwnerSid,
  isAllowedDataDirSid,
  normalizeSddlSid,
  parseProbeStdout,
  parseSddlDacl,
  prepareWindowsDataDir,
  resolveCurrentWindowsPrincipal,
  resolveIcaclsExecutable,
  resolvePowerShellExecutable,
  SID_ADMINISTRATORS,
  SID_CREATOR_OWNER,
  SID_SYSTEM,
  WindowsDataDirAclError,
  type ExecFileSyncFn,
  type ExecFileSyncOptions,
} from '../src/config/windows-acl.js';
import { ConfigError, loadConfig } from '../src/config/index.js';
import { TEST_TOKEN } from './helpers.js';

const USER_SID = 'S-1-5-21-3623811015-3361044348-30300820-1001';
const OTHER_USER_SID = 'S-1-5-21-3623811015-3361044348-30300820-1002';
const BUILTIN_ADMIN_SID = 'S-1-5-21-3623811015-3361044348-30300820-500';

/** Clean `%LOCALAPPDATA%\PocketAgent`: SYSTEM (SY), Administrators (BA), current user SID. */
const CLEAN_USER_SYSTEM_ADMINS_SDDL =
  `O:${USER_SID}G:S-1-5-21-3623811015-3361044348-30300820-513` +
  `D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER_SID})`;

/** Hardened via `icacls /inheritance:r /grant:r *<userSid>:(OI)(CI)F *S-1-5-18:(OI)(CI)F`. */
const HARDENED_SDDL =
  `O:${USER_SID}G:S-1-5-21-3623811015-3361044348-30300820-513` +
  `D:PAI(A;OICI;FA;;;${USER_SID})(A;OICI;FA;;;SY)`;

/**
 * SDDL produced by `Get-Acl` on BOTH English and German Windows for `C:\pa-data`
 * where `icacls` would print localized German names:
 *   `VORDEFINIERT\Benutzer:(I)(OI)(CI)(RX)`                     -> `(A;OICIID;0x1200a9;;;BU)`
 *   `NT-AUTORITÄT\Authentifizierte Benutzer:(I)(M)`             -> `(A;ID;0x1301bf;;;AU)`
 *   `NT-AUTORITÄT\Authentifizierte Benutzer:(I)(OI)(CI)(IO)(M)` -> `(A;OICIIOID;SDGXGWGR;;;AU)`
 *   `Jeder:(I)(R)`                                              -> `(A;ID;FR;;;WD)`
 */
const GERMAN_C_ROOT_SDDL =
  'O:BAG:SY' +
  'D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)' +
  '(A;OICIID;0x1200a9;;;BU)' +
  '(A;ID;0x1301bf;;;AU)' +
  '(A;OICIIOID;SDGXGWGR;;;AU)' +
  '(A;ID;FR;;;WD)';

/** Same German Windows directory expressed with explicit numeric SIDs rather than aliases. */
const GERMAN_NUMERIC_SIDS_SDDL =
  `O:${USER_SID}G:${USER_SID}` +
  `D:AI(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)(A;OICI;FA;;;${USER_SID})` +
  '(A;OICI;FR;;;S-1-5-32-545)(A;OICI;0x1301bf;;;S-1-5-11)(A;OICI;FR;;;S-1-1-0)';

/** Raw German `icacls` output (localized names that old name-based parsing failed open on). */
const RAW_GERMAN_ICACLS_OUTPUT = [
  'C:\\pa-data NT-AUTORITÄT\\SYSTEM:(I)(OI)(CI)(F)',
  '           VORDEFINIERT\\Administratoren:(I)(OI)(CI)(F)',
  '           VORDEFINIERT\\Benutzer:(I)(OI)(CI)(RX)',
  '           NT-AUTORITÄT\\Authentifizierte Benutzer:(I)(M)',
  '           Jeder:(I)(R)',
  '',
  '1 Dateien erfolgreich verarbeitet, bei 0 Dateien ist ein Verarbeitungsfehler aufgetreten.',
].join('\r\n');

function probeStdout(sddl: string, sid: string = USER_SID): string {
  return `SID=${sid}\r\nSDDL=${sddl}\r\n`;
}

describe('Windows data-dir defaults & SID-based ACL protection (PA-271)', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('defaultWindowsDataDir & principal fallback', () => {
    it('defaults to %LOCALAPPDATA%\\PocketAgent when LOCALAPPDATA is set', () => {
      expect(defaultWindowsDataDir({ LOCALAPPDATA: 'C:\\Users\\pa\\AppData\\Local' })).toBe(
        'C:\\Users\\pa\\AppData\\Local\\PocketAgent',
      );
    });

    it('falls back to <homedir>\\AppData\\Local\\PocketAgent when LOCALAPPDATA is unset', () => {
      expect(defaultWindowsDataDir({}, 'C:\\Users\\pa')).toBe(
        'C:\\Users\\pa\\AppData\\Local\\PocketAgent',
      );
      expect(defaultWindowsDataDir({ LOCALAPPDATA: '   ' }, 'C:\\Users\\pa')).toBe(
        'C:\\Users\\pa\\AppData\\Local\\PocketAgent',
      );
    });

    it('qualifies USERNAME with USERDOMAIN when available', () => {
      expect(resolveCurrentWindowsPrincipal({ USERDOMAIN: 'WIN11-SPIKE', USERNAME: 'pa' })).toBe(
        'WIN11-SPIKE\\pa',
      );
      expect(resolveCurrentWindowsPrincipal({ USERNAME: 'pa' })).toBe('pa');
      expect(resolveCurrentWindowsPrincipal({}, () => 'fallback-user')).toBe('fallback-user');
    });
  });

  describe('PowerShell & icacls resolution (PA-266 PATHEXT + %SystemRoot% fallback)', () => {
    it('prefers pwsh.exe over powershell.exe, then falls back to pinned %SystemRoot% path', () => {
      const binDir = makeTmpDir('pa-271-ps-');
      const psExe = path.join(binDir, 'powershell.exe');
      const pwshExe = path.join(binDir, 'pwsh.exe');

      // Nothing on PATH and pinned path absent -> fallback literal 'powershell.exe'
      expect(
        resolvePowerShellExecutable(
          { PATH: binDir, SystemRoot: 'C:\\Windows' },
          { searchDirs: [binDir] },
          () => false,
        ),
      ).toBe('powershell.exe');

      // Nothing on PATH, pinned %SystemRoot% exists -> returns pinned path
      expect(
        resolvePowerShellExecutable(
          { PATH: binDir, SystemRoot: 'C:\\Windows' },
          { searchDirs: [binDir] },
          (p) => p === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        ),
      ).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

      // Only powershell.exe on PATH -> uses it
      fs.writeFileSync(psExe, '');
      expect(
        resolvePowerShellExecutable({ PATH: binDir }, { searchDirs: [binDir] }, () => false),
      ).toBe(psExe);

      // Both pwsh.exe and powershell.exe on PATH -> prefers pwsh.exe
      fs.writeFileSync(pwshExe, '');
      expect(
        resolvePowerShellExecutable({ PATH: binDir }, { searchDirs: [binDir] }, () => false),
      ).toBe(pwshExe);
    });

    it('resolves icacls.exe via PATH or pinned %SystemRoot%\\System32\\icacls.exe', () => {
      const binDir = makeTmpDir('pa-271-icacls-');
      expect(
        resolveIcaclsExecutable(
          { PATH: binDir, SystemRoot: 'C:\\Windows' },
          { searchDirs: [binDir] },
          (p) => p === 'C:\\Windows\\System32\\icacls.exe',
        ),
      ).toBe('C:\\Windows\\System32\\icacls.exe');

      const icaclsExe = path.join(binDir, 'icacls.exe');
      fs.writeFileSync(icaclsExe, '');
      expect(
        resolveIcaclsExecutable({ PATH: binDir }, { searchDirs: [binDir] }, () => false),
      ).toBe(icaclsExe);
    });
  });

  describe('SDDL DACL parsing & strict SID allowlist', () => {
    it('normalizes well-known SDDL aliases to canonical SIDs', () => {
      expect(normalizeSddlSid('SY')).toBe(SID_SYSTEM);
      expect(normalizeSddlSid('BA')).toBe(SID_ADMINISTRATORS);
      expect(normalizeSddlSid('CO')).toBe(SID_CREATOR_OWNER);
      expect(normalizeSddlSid('BU')).toBe('S-1-5-32-545');
      expect(normalizeSddlSid('AU')).toBe('S-1-5-11');
      expect(normalizeSddlSid('WD')).toBe('S-1-1-0');
      expect(normalizeSddlSid('BG')).toBe('S-1-5-32-546');
      expect(normalizeSddlSid('AN')).toBe('S-1-5-7');
      expect(normalizeSddlSid(USER_SID.toLowerCase())).toBe(USER_SID);
    });

    it('allows only current user SID, SYSTEM, Administrators, and CREATOR OWNER', () => {
      expect(isAllowedDataDirSid('SY', USER_SID)).toBe(true);
      expect(isAllowedDataDirSid(SID_SYSTEM, USER_SID)).toBe(true);
      expect(isAllowedDataDirSid('BA', USER_SID)).toBe(true);
      expect(isAllowedDataDirSid(SID_ADMINISTRATORS, USER_SID)).toBe(true);
      expect(isAllowedDataDirSid('CO', USER_SID)).toBe(true);
      expect(isAllowedDataDirSid(SID_CREATOR_OWNER, USER_SID)).toBe(true);
      expect(isAllowedDataDirSid(USER_SID, USER_SID)).toBe(true);

      // Disallowed: Users, Authenticated Users, Everyone, Guests, Anonymous, other user, unknown
      expect(isAllowedDataDirSid('BU', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('S-1-5-32-545', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('AU', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('S-1-5-11', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('WD', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('S-1-1-0', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('BG', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('AN', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('DU', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('AC', USER_SID)).toBe(false);
      expect(isAllowedDataDirSid(OTHER_USER_SID, USER_SID)).toBe(false);
      expect(isAllowedDataDirSid('LA', USER_SID)).toBe(false);
      // LA is allowed only when the current user IS the built-in local Administrator (-500).
      expect(isAllowedDataDirSid('LA', BUILTIN_ADMIN_SID)).toBe(true);
    });

    it('restricts directory owner (O:) to current user SID, SYSTEM, Administrators (and LA only for -500)', () => {
      expect(isAllowedDataDirOwnerSid(USER_SID, USER_SID)).toBe(true);
      expect(isAllowedDataDirOwnerSid('SY', USER_SID)).toBe(true);
      expect(isAllowedDataDirOwnerSid(SID_SYSTEM, USER_SID)).toBe(true);
      expect(isAllowedDataDirOwnerSid('BA', USER_SID)).toBe(true);
      expect(isAllowedDataDirOwnerSid(SID_ADMINISTRATORS, USER_SID)).toBe(true);
      expect(isAllowedDataDirOwnerSid('LA', BUILTIN_ADMIN_SID)).toBe(true);

      // Disallowed owners: another user, Users (BU), Authenticated Users, Everyone, CREATOR OWNER, LA for non-500
      expect(isAllowedDataDirOwnerSid(OTHER_USER_SID, USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid('BU', USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid('S-1-5-32-545', USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid('AU', USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid('WD', USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid('CO', USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid(SID_CREATOR_OWNER, USER_SID)).toBe(false);
      expect(isAllowedDataDirOwnerSid('LA', USER_SID)).toBe(false);
    });

    it('parses O: owner alongside D: DACL and rejects malformed O:', () => {
      const parsedUser = parseSddlDacl(CLEAN_USER_SYSTEM_ADMINS_SDDL);
      expect(parsedUser?.ownerRaw).toBe(USER_SID);
      expect(parsedUser?.ownerSid).toBe(USER_SID);

      const parsedBa = parseSddlDacl(GERMAN_C_ROOT_SDDL);
      expect(parsedBa?.ownerRaw).toBe('BA');
      expect(parsedBa?.ownerSid).toBe(SID_ADMINISTRATORS);

      const parsedMissingOwner = parseSddlDacl(
        `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`,
      );
      expect(parsedMissingOwner).not.toBeNull();
      expect(parsedMissingOwner!.ownerRaw).toBeNull();
      expect(parsedMissingOwner!.ownerSid).toBeNull();

      // Empty or malformed O: returns null (fail closed as probe_failed)
      expect(parseSddlDacl(`O:D:PAI(A;OICI;FA;;;SY)`)).toBeNull();
      expect(parseSddlDacl(`O:NOT_A_SIDD:PAI(A;OICI;FA;;;SY)`)).toBeNull();
      expect(parseSddlDacl(`junkO:SYD:PAI(A;OICI;FA;;;SY)`)).toBeNull();
    });

    it('parses German/English C:\\pa-data SDDL and flags Benutzer (BU), Authentifizierte Benutzer (AU), Jeder (WD)', () => {
      const parsed = parseSddlDacl(GERMAN_C_ROOT_SDDL);
      expect(parsed).not.toBeNull();
      expect(parsed!.nullDacl).toBe(false);

      const disallowed = findDisallowedDataDirAces(parsed!.aces, USER_SID);
      expect(disallowed.map((a) => a.sid)).toEqual([
        'S-1-5-32-545',
        'S-1-5-11',
        'S-1-5-11',
        'S-1-1-0',
      ]);
    });

    it('ignores SACL (S:) audit/mandatory-label entries and explicit DENY ACEs in DACL', () => {
      const sddl =
        `O:${USER_SID}G:${USER_SID}` +
        `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})` +
        '(A;OICIIO;GA;;;CO)(D;OICI;FA;;;WD)(D;OICI;FA;;;BU)' +
        'S:(ML;;NW;;;LW)(AU;SAFA;FA;;;WD)';
      const parsed = parseSddlDacl(sddl);
      expect(parsed).not.toBeNull();
      expect(parsed!.aces.length).toBe(6);
      expect(findDisallowedDataDirAces(parsed!.aces, USER_SID)).toEqual([]);
    });

    it('catches conditional allow ACEs (XA) with nested parentheses for disallowed SIDs', () => {
      const sddl =
        `O:${USER_SID}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${USER_SID})` +
        '(XA;OICI;FR;;;BU;(WIN://SYSAPPID Contains "demo"))';
      const parsed = parseSddlDacl(sddl);
      expect(parsed).not.toBeNull();
      const disallowed = findDisallowedDataDirAces(parsed!.aces, USER_SID);
      expect(disallowed.map((a) => a.sid)).toEqual(['S-1-5-32-545']);
    });

    it('returns null (fail closed) for malformed SDDL, unknown DACL ACE types, or raw icacls text', () => {
      expect(parseSddlDacl('')).toBeNull();
      expect(parseSddlDacl(RAW_GERMAN_ICACLS_OUTPUT)).toBeNull();
      expect(parseSddlDacl('D:PAI(ZZ;OICI;FA;;;SY)')).toBeNull();
      expect(parseSddlDacl('D:PAI(A;OICI;FA;;;SY')).toBeNull();
      expect(parseSddlDacl('D:BOGUS(A;OICI;FA;;;SY)')).toBeNull();
    });

    it('detects NULL DACL (missing D: or D:NO_ACCESS_CONTROL)', () => {
      expect(parseSddlDacl(`O:${USER_SID}G:${USER_SID}`)?.nullDacl).toBe(true);
      expect(parseSddlDacl(`O:${USER_SID}D:NO_ACCESS_CONTROL`)?.nullDacl).toBe(true);
    });

    it('parses PowerShell probe stdout (including UTF-8 BOM and CRLF)', () => {
      const parsed = parseProbeStdout(`\uFEFF${probeStdout(CLEAN_USER_SYSTEM_ADMINS_SDDL)}`);
      expect(parsed).toEqual({
        currentUserSid: USER_SID,
        sddl: CLEAN_USER_SYSTEM_ADMINS_SDDL,
      });
      expect(parseProbeStdout(RAW_GERMAN_ICACLS_OUTPUT)).toBeNull();
      expect(parseProbeStdout('SID=not-a-sid\nSDDL=D:PAI(A;;FA;;;SY)\n')).toBeNull();
    });
  });

  describe('assertWindowsDataDirAclSecure', () => {
    it('passes on a clean user + SYSTEM + Administrators (+ CREATOR OWNER) ACL and passes dir via env var (no interpolation)', () => {
      let seenFile = '';
      let seenArgs: readonly string[] = [];
      let seenOpts: ExecFileSyncOptions | undefined;

      const sddlWithCreatorOwner = `${CLEAN_USER_SYSTEM_ADMINS_SDDL}(A;OICIIO;GA;;;CO)`;
      const run: ExecFileSyncFn = (file, args, options) => {
        seenFile = file;
        seenArgs = args;
        seenOpts = options;
        return probeStdout(sddlWithCreatorOwner);
      };

      // Deliberately include PowerShell metacharacters in path to verify no interpolation.
      const trickyDir = "C:\\Users\\pa's $(evil);dir\\AppData\\Local\\PocketAgent";
      expect(() =>
        assertWindowsDataDirAclSecure(trickyDir, {
          platform: 'win32',
          env: { PATH: '' },
          existsSync: () => false,
          execFileSync: run,
        }),
      ).not.toThrow();

      expect(seenFile).toBe('powershell.exe');
      expect(seenArgs).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ACL_PROBE_PS_COMMAND]);
      // Path MUST NOT appear anywhere in argv; MUST be passed via env var.
      expect(seenArgs.join(' ')).not.toContain(trickyDir);
      expect(seenOpts?.windowsHide).toBe(true);
      expect(seenOpts?.env?.[ACL_PROBE_DIR_ENV]).toBe(trickyDir);
    });

    it('REFUSES German-localized ACL fixtures (Benutzer / Authentifizierte Benutzer / Jeder) via SDDL SIDs', () => {
      for (const fixture of [GERMAN_C_ROOT_SDDL, GERMAN_NUMERIC_SIDS_SDDL]) {
        try {
          assertWindowsDataDirAclSecure('C:\\pa-data', {
            platform: 'win32',
            env: { PATH: '' },
            existsSync: () => false,
            execFileSync: () => probeStdout(fixture),
          });
          expect.unreachable('expected WindowsDataDirAclError');
        } catch (err) {
          expect(err).toBeInstanceOf(WindowsDataDirAclError);
          const aclErr = err as WindowsDataDirAclError;
          expect(aclErr.reason).toBe('broad_acl');
          expect(aclErr.offendingAces.map((a) => a.sid)).toContain('S-1-5-32-545');
          expect(aclErr.offendingAces.map((a) => a.sid)).toContain('S-1-5-11');
          expect(aclErr.offendingAces.map((a) => a.sid)).toContain('S-1-1-0');
          expect(aclErr.message).toContain(`*${USER_SID}:(OI)(CI)F`);
          expect(aclErr.message).toContain(`*${SID_SYSTEM}:(OI)(CI)F`);
          expect(aclErr.message).toContain(ALLOW_INSECURE_DATA_DIR_ACL_ENV);
        }
      }
    });

    it('REFUSES raw localized German icacls output (fails closed rather than silently passing)', () => {
      try {
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '' },
          existsSync: () => false,
          execFileSync: () => RAW_GERMAN_ICACLS_OUTPUT,
        });
        expect.unreachable('expected fail closed on localized icacls text');
      } catch (err) {
        expect(err).toBeInstanceOf(WindowsDataDirAclError);
        expect((err as WindowsDataDirAclError).reason).toBe('probe_failed');
      }
    });

    it('REFUSES an unknown extra SID (strict allowlist rejects another local user or arbitrary SID)', () => {
      const extraSid = 'S-1-5-21-99999999-88888888-77777777-2042';
      const sddlWithExtraUser =
        `O:${USER_SID}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)` +
        `(A;OICI;FA;;;${USER_SID})(A;OICI;FR;;;${extraSid})`;

      try {
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          probeAcl: () => ({ currentUserSid: USER_SID, sddl: sddlWithExtraUser }),
        });
        expect.unreachable('expected refusal for unknown extra SID');
      } catch (err) {
        expect(err).toBeInstanceOf(WindowsDataDirAclError);
        const aclErr = err as WindowsDataDirAclError;
        expect(aclErr.reason).toBe('broad_acl');
        expect(aclErr.offendingAces.map((a) => a.sid)).toEqual([extraSid]);
        expect(aclErr.message).toContain(extraSid);
      }
    });

    it('REFUSES an allowlisted DACL when owned by another local user or Users (BU / S-1-5-32-545)', () => {
      const cleanDacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;

      // 1. Pre-created by another local user (attacker retains WRITE_DAC via ownership)
      try {
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          probeAcl: () => ({ currentUserSid: USER_SID, sddl: `O:${OTHER_USER_SID}${cleanDacl}` }),
        });
        expect.unreachable('expected refusal for foreign user owner');
      } catch (err) {
        expect(err).toBeInstanceOf(WindowsDataDirAclError);
        const aclErr = err as WindowsDataDirAclError;
        expect(aclErr.reason).toBe('untrusted_owner');
        expect(aclErr.message).toContain(OTHER_USER_SID);
        expect(aclErr.message).toContain(`icacls "C:\\pa-data" /setowner "*${USER_SID}"`);
        expect(aclErr.message).toContain(ALLOW_INSECURE_DATA_DIR_ACL_ENV);
      }

      // 2. Owned by BUILTIN\Users (alias BU and explicit numeric SID)
      for (const ownerToken of ['BU', 'S-1-5-32-545']) {
        try {
          assertWindowsDataDirAclSecure('C:\\pa-data', {
            platform: 'win32',
            probeAcl: () => ({ currentUserSid: USER_SID, sddl: `O:${ownerToken}${cleanDacl}` }),
          });
          expect.unreachable(`expected refusal for owner ${ownerToken}`);
        } catch (err) {
          expect(err).toBeInstanceOf(WindowsDataDirAclError);
          const aclErr = err as WindowsDataDirAclError;
          expect(aclErr.reason).toBe('untrusted_owner');
          expect(aclErr.message).toContain('S-1-5-32-545');
          if (ownerToken === 'BU') {
            expect(aclErr.message).toContain('BU');
          }
          expect(aclErr.message).toContain(`/setowner "*${USER_SID}"`);
        }
      }

      // 3. Owned by CREATOR OWNER (CO) or LA for a non-500 user is also refused
      for (const ownerToken of ['CO', 'LA']) {
        expect(() =>
          assertWindowsDataDirAclSecure('C:\\pa-data', {
            platform: 'win32',
            probeAcl: () => ({ currentUserSid: USER_SID, sddl: `O:${ownerToken}${cleanDacl}` }),
          }),
        ).toThrow(WindowsDataDirAclError);
      }
    });

    it('PASSES for trusted owners (current user SID, BA, SY, and LA for -500 built-in Admin)', () => {
      const cleanDacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
      for (const ownerToken of [USER_SID, 'BA', SID_ADMINISTRATORS, 'SY', SID_SYSTEM]) {
        expect(() =>
          assertWindowsDataDirAclSecure('C:\\pa-data', {
            platform: 'win32',
            probeAcl: () => ({ currentUserSid: USER_SID, sddl: `O:${ownerToken}${cleanDacl}` }),
          }),
        ).not.toThrow();
      }

      const adminDacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)`;
      expect(() =>
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          probeAcl: () => ({ currentUserSid: BUILTIN_ADMIN_SID, sddl: `O:LA${adminDacl}` }),
        }),
      ).not.toThrow();
    });

    it('fails closed as probe_failed when O: owner is missing or unparseable', () => {
      const cleanDacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;

      for (const sddl of [cleanDacl, `O:BAD_OWNER${cleanDacl}`, `O:${cleanDacl}`]) {
        try {
          assertWindowsDataDirAclSecure('C:\\pa-data', {
            platform: 'win32',
            probeAcl: () => ({ currentUserSid: USER_SID, sddl }),
          });
          expect.unreachable('expected probe_failed for missing/unparseable O:');
        } catch (err) {
          expect(err).toBeInstanceOf(WindowsDataDirAclError);
          expect((err as WindowsDataDirAclError).reason).toBe('probe_failed');
          expect((err as Error).message).toContain(ALLOW_INSECURE_DATA_DIR_ACL_ENV);
        }
      }
    });

    it('REFUSES NULL DACL and empty DACL', () => {
      expect(() =>
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          probeAcl: () => ({ currentUserSid: USER_SID, sddl: `O:${USER_SID}D:NO_ACCESS_CONTROL` }),
        }),
      ).toThrow(/NULL DACL/);

      expect(() =>
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          probeAcl: () => ({ currentUserSid: USER_SID, sddl: `O:${USER_SID}D:P` }),
        }),
      ).toThrow(/DACL contains no ACEs/);
    });

    it('fails closed when probe throws or returns unparseable output', () => {
      const missingRun = vi.fn<ExecFileSyncFn>(() => {
        throw Object.assign(new Error('spawnSync powershell.exe ENOENT'), { code: 'ENOENT' });
      });
      try {
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '' },
          existsSync: () => false,
          execFileSync: missingRun,
        });
        expect.unreachable('expected fail closed');
      } catch (err) {
        expect(err).toBeInstanceOf(WindowsDataDirAclError);
        expect((err as WindowsDataDirAclError).reason).toBe('probe_failed');
        expect((err as Error).message).toContain(ALLOW_INSECURE_DATA_DIR_ACL_ENV);
      }

      expect(() =>
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '' },
          existsSync: () => false,
          execFileSync: () => 'SID=S-1-5-21-1-2-3-1001\r\nSDDL=not-valid-sddl\r\n',
        }),
      ).toThrow(/Unable to parse SDDL DACL/);
    });

    it('respects explicit allowInsecure opt-out and is a no-op on POSIX', () => {
      const run = vi.fn<ExecFileSyncFn>(() => {
        throw new Error('powershell missing');
      });
      expect(() =>
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          allowInsecure: true,
          execFileSync: run,
        }),
      ).not.toThrow();
      expect(run).not.toHaveBeenCalled();

      expect(() =>
        assertWindowsDataDirAclSecure('/var/lib/pocketagent', {
          platform: 'linux',
          execFileSync: run,
        }),
      ).not.toThrow();
      expect(() =>
        assertWindowsDataDirAclSecure('/var/lib/pocketagent', {
          platform: 'darwin',
          execFileSync: run,
        }),
      ).not.toThrow();
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe('hardenWindowsDataDirAcl & prepareWindowsDataDir', () => {
    it('hardens by SID (*<userSid> and *S-1-5-18, never localized SYSTEM) and verifies SDDL on first boot', () => {
      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const run: ExecFileSyncFn = (file, args) => {
        calls.push({ file, args });
        if (args.includes(CURRENT_SID_PS_COMMAND)) {
          return `${USER_SID}\r\n`;
        }
        if (args.includes(ACL_PROBE_PS_COMMAND)) {
          return probeStdout(HARDENED_SDDL);
        }
        return 'processed file: C:\\pa-data\r\n';
      };
      const mkdirSync = vi.fn();

      prepareWindowsDataDir('C:\\pa-data', {
        platform: 'win32',
        env: { PATH: '', USERDOMAIN: 'WIN11-DE', USERNAME: 'benutzer' },
        existsSync: () => false,
        mkdirSync,
        execFileSync: run,
      });

      expect(mkdirSync).toHaveBeenCalledWith('C:\\pa-data', { recursive: true });
      expect(calls).toEqual([
        {
          file: 'powershell.exe',
          args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CURRENT_SID_PS_COMMAND],
        },
        {
          file: 'icacls.exe',
          args: [
            'C:\\pa-data',
            '/inheritance:r',
            '/grant:r',
            `*${USER_SID}:(OI)(CI)F`,
            `*${SID_SYSTEM}:(OI)(CI)F`,
          ],
        },
        {
          file: 'powershell.exe',
          args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ACL_PROBE_PS_COMMAND],
        },
      ]);
    });

    it('falls back to safe principal name for user while still granting *S-1-5-18 if SID lookup fails', () => {
      const icaclsCalls: Array<readonly string[]> = [];
      const run: ExecFileSyncFn = (_file, args) => {
        if (args.includes(CURRENT_SID_PS_COMMAND)) {
          throw new Error('ps unavailable');
        }
        icaclsCalls.push(args);
        return 'ok';
      };

      hardenWindowsDataDirAcl('C:\\pa-data', {
        platform: 'win32',
        env: { PATH: '', USERDOMAIN: 'WIN11-DE', USERNAME: 'pa' },
        existsSync: () => false,
        execFileSync: run,
      });

      expect(icaclsCalls).toEqual([
        ['C:\\pa-data', '/inheritance:r', '/grant:r', 'WIN11-DE\\pa:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'],
      ]);
    });

    it('probes without mutating an already-existing data dir, refusing localized German broad ACLs and foreign owners', () => {
      const mkdirSync = vi.fn();
      const run = vi.fn<ExecFileSyncFn>(() => probeStdout(GERMAN_C_ROOT_SDDL));

      expect(() =>
        prepareWindowsDataDir('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '' },
          existsSync: () => true,
          mkdirSync,
          execFileSync: run,
        }),
      ).toThrow(WindowsDataDirAclError);

      expect(mkdirSync).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);

      // Attacker pre-created directory with a clean DACL while remaining owner -> refused without mutating
      const foreignOwnerRun = vi.fn<ExecFileSyncFn>(() =>
        probeStdout(
          `O:${OTHER_USER_SID}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`,
        ),
      );
      try {
        prepareWindowsDataDir('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '' },
          existsSync: () => true,
          mkdirSync,
          execFileSync: foreignOwnerRun,
        });
        expect.unreachable('expected untrusted_owner refusal');
      } catch (err) {
        expect(err).toBeInstanceOf(WindowsDataDirAclError);
        expect((err as WindowsDataDirAclError).reason).toBe('untrusted_owner');
      }
      expect(mkdirSync).not.toHaveBeenCalled();
      expect(foreignOwnerRun).toHaveBeenCalledTimes(1);
    });

    it('hardenWindowsDataDirAcl fails closed when icacls errors unless allowInsecure is set', () => {
      const failRun: ExecFileSyncFn = () => {
        throw new Error('access denied');
      };
      expect(() =>
        hardenWindowsDataDirAcl('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '', USERNAME: 'pa' },
          currentUserSid: USER_SID,
          existsSync: () => false,
          execFileSync: failRun,
        }),
      ).toThrow(WindowsDataDirAclError);

      expect(() =>
        hardenWindowsDataDirAcl('C:\\pa-data', {
          platform: 'win32',
          env: { PATH: '', USERNAME: 'pa' },
          currentUserSid: USER_SID,
          allowInsecure: true,
          existsSync: () => false,
          execFileSync: failRun,
        }),
      ).not.toThrow();
    });
  });

  describe('loadConfig win32 integration', () => {
    const baseEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
      ({
        POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
        LOCALAPPDATA: 'C:\\Users\\pa\\AppData\\Local',
        USERDOMAIN: 'WIN11-SPIKE',
        USERNAME: 'pa',
        PATH: '',
        ...extra,
      }) as NodeJS.ProcessEnv;

    it('defaults POCKETAGENT_DATA_DIR to %LOCALAPPDATA%\\PocketAgent on win32', () => {
      const cfg = loadConfig(baseEnv(), 'win32', undefined, {
        existsSync: () => false,
      });
      expect(cfg.dataDir).toBe('C:\\Users\\pa\\AppData\\Local\\PocketAgent');
      expect(cfg.databasePath).toBe('C:\\Users\\pa\\AppData\\Local\\PocketAgent\\pocketagent.db');
    });

    it('refuses to load config on win32 when an existing data root fails SID allowlist (German SDDL) and supports opt-out', () => {
      expect(() =>
        loadConfig(
          baseEnv({ POCKETAGENT_DATA_DIR: 'C:\\pa-data' }),
          'win32',
          undefined,
          {
            existsSync: () => true,
            execFileSync: () => probeStdout(GERMAN_C_ROOT_SDDL),
          },
        ),
      ).toThrow(ConfigError);

      // Clean user + SYSTEM + Administrators ACL succeeds
      const ok = loadConfig(
        baseEnv({ POCKETAGENT_DATA_DIR: 'C:\\pa-data' }),
        'win32',
        undefined,
        {
          existsSync: () => true,
          execFileSync: () => probeStdout(CLEAN_USER_SYSTEM_ADMINS_SDDL),
        },
      );
      expect(ok.dataDir).toBe('C:\\pa-data');

      // Explicit opt-out env var bypasses refusal (for broad DACL, foreign owner, and missing O:)
      const bypassed = loadConfig(
        baseEnv({
          POCKETAGENT_DATA_DIR: 'C:\\pa-data',
          [ALLOW_INSECURE_DATA_DIR_ACL_ENV]: 'true',
        }),
        'win32',
        undefined,
        {
          existsSync: () => true,
          execFileSync: () => probeStdout(GERMAN_C_ROOT_SDDL),
        },
      );
      expect(bypassed.dataDir).toBe('C:\\pa-data');
      expect(bypassed.allowInsecureDataDirAcl).toBe(true);

      // Foreign-owned existing dir with clean DACL is refused by loadConfig unless opted out
      const foreignOwnedSddl =
        `O:${OTHER_USER_SID}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
      expect(() =>
        loadConfig(
          baseEnv({ POCKETAGENT_DATA_DIR: 'C:\\pa-data' }),
          'win32',
          undefined,
          {
            existsSync: () => true,
            execFileSync: () => probeStdout(foreignOwnedSddl),
          },
        ),
      ).toThrow(ConfigError);

      const bypassedOwner = loadConfig(
        baseEnv({
          POCKETAGENT_DATA_DIR: 'C:\\pa-data',
          [ALLOW_INSECURE_DATA_DIR_ACL_ENV]: 'true',
        }),
        'win32',
        undefined,
        {
          existsSync: () => true,
          execFileSync: () => probeStdout(foreignOwnedSddl),
        },
      );
      expect(bypassedOwner.dataDir).toBe('C:\\pa-data');
    });
  });
});
