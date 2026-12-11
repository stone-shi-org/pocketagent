import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openNoFollow,
  openNoFollowAsync,
  type FileHandleLike,
  type FsAsyncLike,
  type FsSyncLike,
  type StatLike,
} from '../src/fs-safe.js';
import { REPO_ROOT } from '../src/config/index.js';

function makeStat(overrides: Partial<StatLike> = {}): StatLike {
  return {
    isSymbolicLink: () => false,
    ino: 0x1_0000_0000_0042n,
    dev: 0xabcd_1234n,
    ...overrides,
  };
}

describe('fs-safe openNoFollow / openNoFollowAsync (PA-271)', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-271-fs-safe-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // PA-276: exercises kernel O_NOFOLLOW and unprivileged file symlinks on POSIX.
  // Real Windows NTFS junction/symlink coverage lives in `windows-real.test.ts`.
  describe.skipIf(process.platform === 'win32')(
    'POSIX branch (real filesystem — requires POSIX O_NOFOLLOW and unprivileged symlinks)',
    () => {
    it('opens a regular file for reading and refuses symlinks with ELOOP', () => {
      const dir = makeTmpDir();
      const target = path.join(dir, 'real.txt');
      const link = path.join(dir, 'link.txt');
      const dangling = path.join(dir, 'dangling.txt');
      fs.writeFileSync(target, 'hello-pa-271', 'utf8');
      fs.symlinkSync(target, link);
      fs.symlinkSync(path.join(dir, 'does-not-exist.txt'), dangling);

      const fd = openNoFollow(target, fs.constants.O_RDONLY);
      try {
        expect(fs.readFileSync(fd, 'utf8')).toBe('hello-pa-271');
      } finally {
        fs.closeSync(fd);
      }

      for (const bad of [link, dangling]) {
        try {
          openNoFollow(bad, fs.constants.O_RDONLY);
          expect.unreachable('expected symlink open to fail');
        } catch (err) {
          expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
        }
      }
    });

    it('supports O_WRONLY | O_TRUNC on regular files and refuses symlinks without modifying target', () => {
      const dir = makeTmpDir();
      const target = path.join(dir, 'note.md');
      const link = path.join(dir, 'note-link.md');
      fs.writeFileSync(target, 'original', 'utf8');
      fs.symlinkSync(target, link);

      try {
        openNoFollow(link, fs.constants.O_WRONLY | fs.constants.O_TRUNC);
        expect.unreachable('expected symlink truncate open to fail');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
      }
      expect(fs.readFileSync(target, 'utf8')).toBe('original');

      const fd = openNoFollow(target, fs.constants.O_WRONLY | fs.constants.O_TRUNC);
      try {
        fs.writeSync(fd, 'updated');
      } finally {
        fs.closeSync(fd);
      }
      expect(fs.readFileSync(target, 'utf8')).toBe('updated');
    });

    it('supports O_CREAT | O_EXCL and refuses existing files or symlinks with EEXIST', () => {
      const dir = makeTmpDir();
      const fresh = path.join(dir, 'fresh.txt');
      const outside = path.join(dir, 'outside.txt');
      const link = path.join(dir, 'link.txt');
      fs.writeFileSync(outside, 'untouched', 'utf8');
      fs.symlinkSync(outside, link);

      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
      const fd = openNoFollow(fresh, flags, 0o644);
      try {
        fs.writeSync(fd, 'created');
      } finally {
        fs.closeSync(fd);
      }
      expect(fs.readFileSync(fresh, 'utf8')).toBe('created');

      for (const existing of [fresh, link]) {
        try {
          openNoFollow(existing, flags, 0o644);
          expect.unreachable('expected EEXIST');
        } catch (err) {
          expect((err as NodeJS.ErrnoException).code).toBe('EEXIST');
        }
      }
      expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
    });

    it('openNoFollowAsync opens regular files and refuses symlinks with ELOOP', async () => {
      const dir = makeTmpDir();
      const target = path.join(dir, 'skill.md');
      const link = path.join(dir, 'skill-link.md');
      fs.writeFileSync(target, 'skill-body', 'utf8');
      fs.symlinkSync(target, link);

      const handle = await openNoFollowAsync(target, fs.constants.O_RDONLY);
      try {
        expect((await handle.readFile()).toString('utf8')).toBe('skill-body');
      } finally {
        await handle.close();
      }

      await expect(openNoFollowAsync(link, fs.constants.O_RDONLY)).rejects.toMatchObject({
        code: 'ELOOP',
      });
    });
  });

  describe('POSIX branch (mocked fs)', () => {
    it('ORs O_NOFOLLOW directly into flags on POSIX without extra lstat/fstat', () => {
      const openSync = vi.fn(() => 42);
      const lstatSync = vi.fn();
      const fstatSync = vi.fn();
      const mockFs: FsSyncLike = {
        constants: { O_NOFOLLOW: 0x20000, O_CREAT: 0x40, O_EXCL: 0x80, O_TRUNC: 0x200 },
        lstatSync,
        openSync,
        fstatSync,
        ftruncateSync: vi.fn(),
        closeSync: vi.fn(),
      };

      const fd = openNoFollow('/tmp/file.txt', fs.constants.O_RDONLY, undefined, {
        platform: 'linux',
        fs: mockFs,
      });
      expect(fd).toBe(42);
      expect(openSync).toHaveBeenCalledWith('/tmp/file.txt', fs.constants.O_RDONLY | 0x20000);
      expect(lstatSync).not.toHaveBeenCalled();
      expect(fstatSync).not.toHaveBeenCalled();
    });
  });

  describe('win32 branch (mocked fs)', () => {
    const winConstants = {
      O_NOFOLLOW: undefined,
      O_CREAT: 0x100,
      O_EXCL: 0x400,
      O_TRUNC: 0x200,
    };

    it('opens a normal file when lstat and fstat ino/dev match (including 64-bit bigint ino)', () => {
      const stat = makeStat({ ino: 0x1234_5678_9abc_def0n, dev: 0x1122_3344n });
      const lstatSync = vi.fn(() => stat);
      const openSync = vi.fn(() => 7);
      const fstatSync = vi.fn(() => makeStat({ ino: 0x1234_5678_9abc_def0n, dev: 0x1122_3344n }));
      const closeSync = vi.fn();

      const fd = openNoFollow('C:\\vault\\note.md', fs.constants.O_RDONLY, undefined, {
        platform: 'win32',
        fs: {
          constants: winConstants,
          lstatSync,
          openSync,
          fstatSync,
          ftruncateSync: vi.fn(),
          closeSync,
        },
      });

      expect(fd).toBe(7);
      expect(lstatSync).toHaveBeenCalledWith('C:\\vault\\note.md', { bigint: true });
      expect(openSync).toHaveBeenCalledWith('C:\\vault\\note.md', fs.constants.O_RDONLY);
      expect(fstatSync).toHaveBeenCalledWith(7, { bigint: true });
      expect(closeSync).not.toHaveBeenCalled();
    });

    it('refuses a symlink or NTFS junction at lstat with ELOOP without calling openSync', () => {
      const openSync = vi.fn(() => 9);
      const mockFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => makeStat({ isSymbolicLink: () => true })),
        openSync,
        fstatSync: vi.fn(),
        ftruncateSync: vi.fn(),
        closeSync: vi.fn(),
      };

      try {
        openNoFollow('C:\\vault\\junction-target', fs.constants.O_RDONLY, undefined, {
          platform: 'win32',
          fs: mockFs,
        });
        expect.unreachable('expected ELOOP');
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        expect(e.code).toBe('ELOOP');
        expect(e.syscall).toBe('open');
        expect(e.path).toBe('C:\\vault\\junction-target');
      }
      expect(openSync).not.toHaveBeenCalled();
    });

    it('detects TOCTOU swap via ino mismatch, closes fd, and throws ELOOP', () => {
      const closeSync = vi.fn();
      const mockFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => makeStat({ ino: 100n, dev: 1n })),
        openSync: vi.fn(() => 11),
        fstatSync: vi.fn(() => makeStat({ ino: 200n, dev: 1n })),
        ftruncateSync: vi.fn(),
        closeSync,
      };

      expect(() =>
        openNoFollow('C:\\vault\\swapped.md', fs.constants.O_RDONLY, undefined, {
          platform: 'win32',
          fs: mockFs,
        }),
      ).toThrow(/ELOOP/);
      try {
        openNoFollow('C:\\vault\\swapped.md', fs.constants.O_RDONLY, undefined, {
          platform: 'win32',
          fs: mockFs,
        });
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
      }
      expect(closeSync).toHaveBeenCalledWith(11);
    });

    it('detects TOCTOU swap via dev mismatch, closes fd, and throws ELOOP', () => {
      const closeSync = vi.fn();
      const mockFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => makeStat({ ino: 100n, dev: 1n })),
        openSync: vi.fn(() => 12),
        fstatSync: vi.fn(() => makeStat({ ino: 100n, dev: 2n })),
        ftruncateSync: vi.fn(),
        closeSync,
      };

      try {
        openNoFollow('C:\\vault\\cross-vol.md', fs.constants.O_RDONLY, undefined, {
          platform: 'win32',
          fs: mockFs,
        });
        expect.unreachable('expected ELOOP');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
      }
      expect(closeSync).toHaveBeenCalledWith(12);
    });

    it('defers O_TRUNC to ftruncateSync after identity verification so a swapped link cannot truncate outside targets', () => {
      const openSync = vi.fn(() => 15);
      const ftruncateSync = vi.fn();
      const closeSync = vi.fn();

      // 1. Swapped file: openSync MUST NOT receive O_TRUNC, ftruncateSync MUST NOT run.
      const swappedFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => makeStat({ ino: 1n, dev: 1n })),
        openSync,
        fstatSync: vi.fn(() => makeStat({ ino: 2n, dev: 1n })),
        ftruncateSync,
        closeSync,
      };
      expect(() =>
        openNoFollow('C:\\vault\\edit.md', fs.constants.O_WRONLY | winConstants.O_TRUNC, undefined, {
          platform: 'win32',
          fs: swappedFs,
        }),
      ).toThrow(/ELOOP/);
      expect(openSync).toHaveBeenCalledWith('C:\\vault\\edit.md', fs.constants.O_WRONLY);
      expect(ftruncateSync).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledWith(15);

      // 2. Matching file: openSync strips O_TRUNC, ftruncateSync(fd, 0) runs after fstat matches.
      openSync.mockClear();
      ftruncateSync.mockClear();
      closeSync.mockClear();
      const okFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => makeStat({ ino: 5n, dev: 1n })),
        openSync,
        fstatSync: vi.fn(() => makeStat({ ino: 5n, dev: 1n })),
        ftruncateSync,
        closeSync,
      };
      const fd = openNoFollow('C:\\vault\\edit.md', fs.constants.O_WRONLY | winConstants.O_TRUNC, undefined, {
        platform: 'win32',
        fs: okFs,
      });
      expect(fd).toBe(15);
      expect(openSync).toHaveBeenCalledWith('C:\\vault\\edit.md', fs.constants.O_WRONLY);
      expect(ftruncateSync).toHaveBeenCalledWith(15, 0);
      expect(closeSync).not.toHaveBeenCalled();
    });

    it('handles O_CREAT | O_EXCL: creates on ENOENT and refuses existing symlink/file with EEXIST', () => {
      const flags = fs.constants.O_WRONLY | winConstants.O_CREAT | winConstants.O_EXCL;

      // Missing target -> creates exclusively
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      const openSync = vi.fn(() => 21);
      const createFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => {
          throw enoent;
        }),
        openSync,
        fstatSync: vi.fn(),
        ftruncateSync: vi.fn(),
        closeSync: vi.fn(),
      };
      expect(openNoFollow('C:\\vault\\new.txt', flags, 0o644, { platform: 'win32', fs: createFs })).toBe(21);
      expect(openSync).toHaveBeenCalledWith('C:\\vault\\new.txt', flags, 0o644);

      // Existing symlink -> EEXIST without calling openSync
      const openExisting = vi.fn(() => 22);
      const existingLinkFs: FsSyncLike = {
        constants: winConstants,
        lstatSync: vi.fn(() => makeStat({ isSymbolicLink: () => true })),
        openSync: openExisting,
        fstatSync: vi.fn(),
        ftruncateSync: vi.fn(),
        closeSync: vi.fn(),
      };
      try {
        openNoFollow('C:\\vault\\link.txt', flags, 0o644, { platform: 'win32', fs: existingLinkFs });
        expect.unreachable('expected EEXIST');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('EEXIST');
      }
      expect(openExisting).not.toHaveBeenCalled();
    });

    it('openNoFollowAsync enforces win32 lstat -> open -> stat identity check and closes on mismatch', async () => {
      const close = vi.fn(async () => {});
      const truncate = vi.fn(async () => {});
      const handle: FileHandleLike = {
        stat: vi.fn(async () => makeStat({ ino: 99n, dev: 3n })),
        truncate,
        close,
      };
      const okFs: FsAsyncLike<FileHandleLike> = {
        lstat: vi.fn(async () => makeStat({ ino: 99n, dev: 3n })),
        open: vi.fn(async () => handle),
      };
      const opened = await openNoFollowAsync('C:\\skills\\a.md', fs.constants.O_RDONLY, undefined, {
        platform: 'win32',
        fs: okFs,
        constants: winConstants,
      });
      expect(opened).toBe(handle);
      expect(close).not.toHaveBeenCalled();

      // Symlink refused
      const symlinkOpen = vi.fn(async () => handle);
      await expect(
        openNoFollowAsync('C:\\skills\\link.md', fs.constants.O_RDONLY, undefined, {
          platform: 'win32',
          fs: {
            lstat: vi.fn(async () => makeStat({ isSymbolicLink: () => true })),
            open: symlinkOpen,
          },
          constants: winConstants,
        }),
      ).rejects.toMatchObject({ code: 'ELOOP' });
      expect(symlinkOpen).not.toHaveBeenCalled();

      // Swap detected -> closes handle & throws ELOOP
      const closeOnSwap = vi.fn(async () => {});
      const swappedHandle: FileHandleLike = {
        stat: vi.fn(async () => makeStat({ ino: 777n, dev: 3n })),
        truncate: vi.fn(async () => {}),
        close: closeOnSwap,
      };
      await expect(
        openNoFollowAsync('C:\\skills\\race.md', fs.constants.O_RDONLY, undefined, {
          platform: 'win32',
          fs: {
            lstat: vi.fn(async () => makeStat({ ino: 111n, dev: 3n })),
            open: vi.fn(async () => swappedHandle),
          },
          constants: winConstants,
        }),
      ).rejects.toMatchObject({ code: 'ELOOP' });
      expect(closeOnSwap).toHaveBeenCalledTimes(1);
    });
  });

  describe('repo invariant: no raw O_NOFOLLOW outside fs-safe.ts', () => {
    function stripComments(source: string): string {
      // Remove block comments and single-line comments while preserving line count.
      return source
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
    }

    function collectSourceFiles(root: string, out: string[] = []): string[] {
      if (!fs.existsSync(root)) return out;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (
          entry.name === 'node_modules' ||
          entry.name === 'dist' ||
          entry.name === '.worktrees' ||
          entry.name === 'tests'
        ) {
          continue;
        }
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) {
          collectSourceFiles(full, out);
        } else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) && !entry.name.includes('.test.')) {
          out.push(full);
        }
      }
      return out;
    }

    it('forbids raw O_NOFOLLOW usage anywhere under apps/ or packages/ outside apps/server/src/fs-safe.ts', () => {
      const allowedFile = path.resolve(REPO_ROOT, 'apps/server/src/fs-safe.ts');
      const files = [
        ...collectSourceFiles(path.join(REPO_ROOT, 'apps')),
        ...collectSourceFiles(path.join(REPO_ROOT, 'packages')),
      ];

      const violations: string[] = [];
      for (const file of files) {
        if (path.resolve(file) === allowedFile) continue;
        const raw = fs.readFileSync(file, 'utf8');
        if (!raw.includes('O_NOFOLLOW')) continue;
        const stripped = stripComments(raw);
        if (/\bO_NOFOLLOW\b/.test(stripped)) {
          violations.push(path.relative(REPO_ROOT, file));
        }
      }

      expect(violations).toEqual([]);
    });
  });
});
