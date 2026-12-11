import { describe, expect, it, vi } from 'vitest';
import {
  ALLOW_INSECURE_DATA_DIR_ACL_ENV,
  assertWindowsDataDirAclSecure,
  defaultWindowsDataDir,
  findInsecureDataDirAces,
  hardenWindowsDataDirAcl,
  isBroadWindowsPrincipal,
  parseIcaclsOutput,
  prepareWindowsDataDir,
  resolveCurrentWindowsPrincipal,
  WindowsDataDirAclError,
  type ExecFileSyncFn,
} from '../src/config/windows-acl.js';
import { ConfigError, loadConfig } from '../src/config/index.js';
import { TEST_TOKEN } from './helpers.js';

const TIGHT_LOCALAPPDATA_ACL = [
  'C:\\Users\\pa\\AppData\\Local\\PocketAgent NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)',
  '                                          BUILTIN\\Administrators:(I)(OI)(CI)(F)',
  '                                          WIN11-SPIKE\\pa:(I)(OI)(CI)(F)',
  '',
  'Successfully processed 1 files; Failed processing 0 files',
].join('\r\n');

const HARDENED_ACL = [
  'C:\\pa-data WIN11-SPIKE\\pa:(OI)(CI)(F)',
  '           NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
  '',
  'Successfully processed 1 files; Failed processing 0 files',
].join('\r\n');

const INSECURE_C_ROOT_ACL = [
  'C:\\pa-data NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)',
  '           BUILTIN\\Administrators:(I)(OI)(CI)(F)',
  '           BUILTIN\\Users:(I)(OI)(CI)(RX)',
  '           NT AUTHORITY\\Authenticated Users:(I)(M)',
  '           NT AUTHORITY\\Authenticated Users:(I)(OI)(CI)(IO)(M)',
  '',
  'Successfully processed 1 files; Failed processing 0 files',
].join('\r\n');

describe('Windows data-dir defaults & ACL protection (PA-271)', () => {
  describe('defaultWindowsDataDir', () => {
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
  });

  describe('resolveCurrentWindowsPrincipal', () => {
    it('qualifies USERNAME with USERDOMAIN when available', () => {
      expect(resolveCurrentWindowsPrincipal({ USERDOMAIN: 'WIN11-SPIKE', USERNAME: 'pa' })).toBe(
        'WIN11-SPIKE\\pa',
      );
      expect(resolveCurrentWindowsPrincipal({ USERNAME: 'pa' })).toBe('pa');
      expect(resolveCurrentWindowsPrincipal({}, () => 'fallback-user')).toBe('fallback-user');
    });
  });

  describe('parseIcaclsOutput & broad principal detection', () => {
    it('parses standard icacls output and ignores summary footer', () => {
      const aces = parseIcaclsOutput(INSECURE_C_ROOT_ACL, 'C:\\pa-data');
      expect(aces.map((a) => a.principal)).toEqual([
        'NT AUTHORITY\\SYSTEM',
        'BUILTIN\\Administrators',
        'BUILTIN\\Users',
        'NT AUTHORITY\\Authenticated Users',
        'NT AUTHORITY\\Authenticated Users',
      ]);
      const insecure = findInsecureDataDirAces(aces);
      expect(insecure.map((a) => a.raw)).toEqual([
        'BUILTIN\\Users:(I)(OI)(CI)(RX)',
        'NT AUTHORITY\\Authenticated Users:(I)(M)',
        'NT AUTHORITY\\Authenticated Users:(I)(OI)(CI)(IO)(M)',
      ]);
    });

    it('handles paths and usernames containing spaces', () => {
      const dir = 'C:\\Users\\Alice Smith\\AppData\\Local\\PocketAgent';
      const output = [
        `${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)`,
        '                                               BUILTIN\\Administrators:(OI)(CI)(F)',
        '                                               DESKTOP-123\\Alice Smith:(OI)(CI)(F)',
        '                                               Everyone:(OI)(CI)(R)',
        '',
        'Successfully processed 1 files; Failed processing 0 files',
      ].join('\r\n');
      const aces = parseIcaclsOutput(output, dir);
      expect(aces.map((a) => a.principal)).toEqual([
        'NT AUTHORITY\\SYSTEM',
        'BUILTIN\\Administrators',
        'DESKTOP-123\\Alice Smith',
        'Everyone',
      ]);
      expect(findInsecureDataDirAces(aces).map((a) => a.principal)).toEqual(['Everyone']);
    });

    it('does not flag explicit DENY or (N) no-access ACEs for broad principals', () => {
      const output = [
        'C:\\pa-data WIN11-SPIKE\\pa:(OI)(CI)(F)',
        '           NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
        '           BUILTIN\\Users:(OI)(CI)(DENY)(R)',
        '           Everyone:(N)',
      ].join('\r\n');
      const aces = parseIcaclsOutput(output, 'C:\\pa-data');
      expect(findInsecureDataDirAces(aces)).toEqual([]);
    });

    it('flags well-known SIDs and does not false-positive on Administrators or user accounts', () => {
      expect(isBroadWindowsPrincipal('BUILTIN\\Users')).toBe(true);
      expect(isBroadWindowsPrincipal('NT AUTHORITY\\Authenticated Users')).toBe(true);
      expect(isBroadWindowsPrincipal('Everyone')).toBe(true);
      expect(isBroadWindowsPrincipal('*S-1-5-11')).toBe(true);
      expect(isBroadWindowsPrincipal('S-1-1-0')).toBe(true);
      expect(isBroadWindowsPrincipal('S-1-5-32-545')).toBe(true);

      expect(isBroadWindowsPrincipal('BUILTIN\\Administrators')).toBe(false);
      expect(isBroadWindowsPrincipal('NT AUTHORITY\\SYSTEM')).toBe(false);
      expect(isBroadWindowsPrincipal('WIN11-SPIKE\\pa')).toBe(false);
      expect(isBroadWindowsPrincipal('WIN11-SPIKE\\users-admin')).toBe(false);
    });
  });

  describe('assertWindowsDataDirAclSecure', () => {
    it('passes on tight user/SYSTEM/Administrators ACL', () => {
      const run = vi.fn<ExecFileSyncFn>(() => TIGHT_LOCALAPPDATA_ACL);
      expect(() =>
        assertWindowsDataDirAclSecure('C:\\Users\\pa\\AppData\\Local\\PocketAgent', {
          platform: 'win32',
          execFileSync: run,
        }),
      ).not.toThrow();
      expect(run).toHaveBeenCalledWith('icacls', ['C:\\Users\\pa\\AppData\\Local\\PocketAgent'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      });
    });

    it('refuses Users / Authenticated Users / Everyone with actionable remediation', () => {
      const run = vi.fn<ExecFileSyncFn>(() => INSECURE_C_ROOT_ACL);
      try {
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          env: { USERDOMAIN: 'WIN11-SPIKE', USERNAME: 'pa' },
          execFileSync: run,
        });
        expect.unreachable('expected WindowsDataDirAclError');
      } catch (err) {
        expect(err).toBeInstanceOf(WindowsDataDirAclError);
        const aclErr = err as WindowsDataDirAclError;
        expect(aclErr.reason).toBe('broad_acl');
        expect(aclErr.offendingAces.length).toBe(3);
        expect(aclErr.message).toContain('BUILTIN\\Users');
        expect(aclErr.message).toContain('Authenticated Users');
        expect(aclErr.message).toContain('/inheritance:r');
        expect(aclErr.message).toContain(ALLOW_INSECURE_DATA_DIR_ACL_ENV);
      }
    });

    it('refuses unresolved broad SIDs such as *S-1-5-11', () => {
      const output = [
        'C:\\pa-data WIN11-SPIKE\\pa:(OI)(CI)(F)',
        '           *S-1-5-11:(I)(M)',
      ].join('\r\n');
      expect(() =>
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
          execFileSync: () => output,
        }),
      ).toThrow(/\*S-1-5-11/);
    });

    it('fails closed when icacls is unavailable or returns unparseable output', () => {
      const missingRun = vi.fn<ExecFileSyncFn>(() => {
        throw Object.assign(new Error('spawnSync icacls ENOENT'), { code: 'ENOENT' });
      });
      try {
        assertWindowsDataDirAclSecure('C:\\pa-data', {
          platform: 'win32',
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
          execFileSync: () => 'C:\\pa-data: Access is denied.\r\n',
        }),
      ).toThrow(/Unable to parse Windows ACL output/);
    });

    it('respects explicit allowInsecure opt-out and is a no-op on POSIX', () => {
      const run = vi.fn<ExecFileSyncFn>(() => {
        throw new Error('icacls missing');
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
    it('hardens with argv-only icacls arguments and verifies on first boot', () => {
      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const run: ExecFileSyncFn = (file, args) => {
        calls.push({ file, args });
        if (args.length === 1) return HARDENED_ACL;
        return 'processed file: C:\\pa-data\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n';
      };
      const mkdirSync = vi.fn();

      prepareWindowsDataDir('C:\\pa-data', {
        platform: 'win32',
        env: { USERDOMAIN: 'WIN11-SPIKE', USERNAME: 'pa' },
        existsSync: () => false,
        mkdirSync,
        execFileSync: run,
      });

      expect(mkdirSync).toHaveBeenCalledWith('C:\\pa-data', { recursive: true });
      expect(calls).toEqual([
        {
          file: 'icacls',
          args: [
            'C:\\pa-data',
            '/inheritance:r',
            '/grant:r',
            'WIN11-SPIKE\\pa:(OI)(CI)F',
            'SYSTEM:(OI)(CI)F',
          ],
        },
        {
          file: 'icacls',
          args: ['C:\\pa-data'],
        },
      ]);
    });

    it('probes without mutating an already-existing data dir, refusing insecure ACLs', () => {
      const mkdirSync = vi.fn();
      const run = vi.fn<ExecFileSyncFn>(() => INSECURE_C_ROOT_ACL);

      expect(() =>
        prepareWindowsDataDir('C:\\pa-data', {
          platform: 'win32',
          env: { USERDOMAIN: 'WIN11-SPIKE', USERNAME: 'pa' },
          existsSync: () => true,
          mkdirSync,
          execFileSync: run,
        }),
      ).toThrow(WindowsDataDirAclError);

      expect(mkdirSync).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith('icacls', ['C:\\pa-data'], expect.objectContaining({ windowsHide: true }));
    });

    it('hardenWindowsDataDirAcl fails closed when icacls errors unless allowInsecure is set', () => {
      const failRun: ExecFileSyncFn = () => {
        throw new Error('access denied');
      };
      expect(() =>
        hardenWindowsDataDirAcl('C:\\pa-data', {
          platform: 'win32',
          env: { USERNAME: 'pa' },
          execFileSync: failRun,
        }),
      ).toThrow(WindowsDataDirAclError);

      expect(() =>
        hardenWindowsDataDirAcl('C:\\pa-data', {
          platform: 'win32',
          env: { USERNAME: 'pa' },
          allowInsecure: true,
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
        ...extra,
      }) as NodeJS.ProcessEnv;

    it('defaults POCKETAGENT_DATA_DIR to %LOCALAPPDATA%\\PocketAgent on win32', () => {
      const cfg = loadConfig(baseEnv(), 'win32', undefined, {
        existsSync: () => false,
      });
      expect(cfg.dataDir).toBe('C:\\Users\\pa\\AppData\\Local\\PocketAgent');
      expect(cfg.databasePath).toBe('C:\\Users\\pa\\AppData\\Local\\PocketAgent\\pocketagent.db');
    });

    it('refuses to load config on win32 when an existing data root has broad ACLs', () => {
      expect(() =>
        loadConfig(
          baseEnv({ POCKETAGENT_DATA_DIR: 'C:\\pa-data' }),
          'win32',
          undefined,
          {
            existsSync: () => true,
            execFileSync: () => INSECURE_C_ROOT_ACL,
          },
        ),
      ).toThrow(ConfigError);

      // Tight ACL succeeds
      const ok = loadConfig(
        baseEnv({ POCKETAGENT_DATA_DIR: 'C:\\pa-data' }),
        'win32',
        undefined,
        {
          existsSync: () => true,
          execFileSync: () => HARDENED_ACL,
        },
      );
      expect(ok.dataDir).toBe('C:\\pa-data');

      // Explicit opt-out env var bypasses refusal
      const bypassed = loadConfig(
        baseEnv({
          POCKETAGENT_DATA_DIR: 'C:\\pa-data',
          [ALLOW_INSECURE_DATA_DIR_ACL_ENV]: 'true',
        }),
        'win32',
        undefined,
        {
          existsSync: () => true,
          execFileSync: () => INSECURE_C_ROOT_ACL,
        },
      );
      expect(bypassed.dataDir).toBe('C:\\pa-data');
      expect(bypassed.allowInsecureDataDirAcl).toBe(true);
    });
  });
});
