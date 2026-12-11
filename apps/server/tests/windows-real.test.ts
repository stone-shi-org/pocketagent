/**
 * Real-Windows regression tests (PA-276).
 *
 * Guarded by `describe.skipIf(process.platform !== 'win32')` so they never run
 * on Linux or macOS, and execute against the real Windows OS (real NTFS
 * junctions/symlinks, real `taskkill.exe`, real `PATHEXT` executable lookup,
 * and real `fs.realpathSync.native`) rather than mocks on Windows CI agents.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findExecutableCandidates, resolveExecutable } from '../src/agents/registry.js';
import { openNoFollow, openNoFollowAsync } from '../src/fs-safe.js';
import { canonicalizePath, canonicalPathKey } from '../src/path-identity.js';
import { killProcessTree } from '../src/process-tree.js';
import { waitFor } from './helpers.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process still exists but belongs to another privilege context.
    return code === 'EPERM';
  }
}

// PA-276: exercises real Windows APIs (NTFS junctions, taskkill, PATHEXT, realpathSync.native).
describe.skipIf(process.platform !== 'win32')('Real Windows regression suite (PA-276; win32 only)', () => {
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

  describe('openNoFollow / openNoFollowAsync on real NTFS (PA-271)', () => {
    it('opens regular files and enforces O_WRONLY | O_TRUNC and O_CREAT | O_EXCL', async () => {
      const dir = makeTmpDir('pa-276-fs-');
      const file = path.join(dir, 'regular.txt');
      fs.writeFileSync(file, 'initial-content', 'utf8');

      const rfd = openNoFollow(file, fs.constants.O_RDONLY);
      try {
        expect(fs.readFileSync(rfd, 'utf8')).toBe('initial-content');
      } finally {
        fs.closeSync(rfd);
      }

      const wfd = openNoFollow(file, fs.constants.O_WRONLY | fs.constants.O_TRUNC);
      try {
        fs.writeSync(wfd, 'replaced');
      } finally {
        fs.closeSync(wfd);
      }
      expect(fs.readFileSync(file, 'utf8')).toBe('replaced');

      const exclFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
      expect(() => openNoFollow(file, exclFlags, 0o644)).toThrow(/EEXIST/);

      const created = path.join(dir, 'created.txt');
      const cfd = openNoFollow(created, exclFlags, 0o644);
      try {
        fs.writeSync(cfd, 'fresh');
      } finally {
        fs.closeSync(cfd);
      }
      expect(fs.readFileSync(created, 'utf8')).toBe('fresh');

      const handle = await openNoFollowAsync(created, fs.constants.O_RDONLY);
      try {
        expect((await handle.readFile()).toString('utf8')).toBe('fresh');
      } finally {
        await handle.close();
      }
    });

    it('refuses a real NTFS directory junction (unprivileged) with ELOOP', async () => {
      const dir = makeTmpDir('pa-276-junction-');
      const outside = path.join(dir, 'outside');
      const junction = path.join(dir, 'junction-link');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret', 'utf8');
      // NTFS directory junctions do not require Developer Mode or elevation.
      fs.symlinkSync(outside, junction, 'junction');

      try {
        openNoFollow(junction, fs.constants.O_RDONLY);
        expect.unreachable('expected openNoFollow to reject NTFS junction');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
      }

      await expect(openNoFollowAsync(junction, fs.constants.O_RDONLY)).rejects.toMatchObject({
        code: 'ELOOP',
      });
    });

    it('refuses a real file symlink with ELOOP without truncating its target when symlink creation is permitted', async () => {
      const dir = makeTmpDir('pa-276-symlink-');
      const target = path.join(dir, 'target.txt');
      const link = path.join(dir, 'link.txt');
      fs.writeFileSync(target, 'keep-me', 'utf8');

      try {
        fs.symlinkSync(target, link, 'file');
      } catch (err) {
        // Without Developer Mode or SeCreateSymbolicLinkPrivilege, file symlink
        // creation fails with EPERM; the unprivileged junction test above still
        // covers real NTFS reparse-point refusal.
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          return;
        }
        throw err;
      }

      try {
        openNoFollow(link, fs.constants.O_RDONLY);
        expect.unreachable('expected openNoFollow to reject file symlink');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
      }

      try {
        openNoFollow(link, fs.constants.O_WRONLY | fs.constants.O_TRUNC);
        expect.unreachable('expected openNoFollow O_TRUNC to reject file symlink');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ELOOP');
      }
      expect(fs.readFileSync(target, 'utf8')).toBe('keep-me');

      await expect(openNoFollowAsync(link, fs.constants.O_RDONLY)).rejects.toMatchObject({
        code: 'ELOOP',
      });
    });
  });

  describe('killProcessTree with real taskkill.exe (PA-269)', () => {
    it('terminates both parent and grandchild processes in the tree', async () => {
      const dir = makeTmpDir('pa-276-tree-');
      const pidFile = path.join(dir, 'grandchild.pid');

      // Parent spawns a long-lived grandchild, records its PID to disk, and waits.
      const parentScript = [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });',
        'fs.writeFileSync(process.argv[1], String(child.pid), "utf8");',
        'setInterval(() => {}, 60000);',
      ].join('\n');

      const parent = spawn(process.execPath, ['-e', parentScript, pidFile], {
        stdio: 'ignore',
        windowsHide: true,
      });

      let grandchildPid: number | undefined;
      try {
        expect(parent.pid).toBeGreaterThan(1);
        await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().length > 0, {
          timeout: 8_000,
        });
        grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
        expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
        expect(isPidAlive(parent.pid!)).toBe(true);
        expect(isPidAlive(grandchildPid)).toBe(true);

        // Real win32 killProcessTree -> invokes real `taskkill /T /F /PID <parent.pid>`.
        killProcessTree(parent.pid);

        await waitFor(() => !isPidAlive(parent.pid!) && !isPidAlive(grandchildPid!), {
          timeout: 10_000,
        });
      } finally {
        if (parent.pid && isPidAlive(parent.pid)) {
          killProcessTree(parent.pid);
        }
        if (grandchildPid && isPidAlive(grandchildPid)) {
          killProcessTree(grandchildPid);
        }
      }
    });
  });

  describe('PATHEXT executable lookup on real Windows (PA-266)', () => {
    it('resolves .cmd shims and prefers .exe over .cmd across real PATH directories', () => {
      const dir = makeTmpDir('pa-276-pathext-');
      const shimDir = path.join(dir, 'shims');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(shimDir);
      fs.mkdirSync(binDir);

      const cmdOnly = path.join(shimDir, 'pa-shim-only.cmd');
      fs.writeFileSync(cmdOnly, '@echo off\r\necho shim\r\n', 'utf8');

      const bothCmd = path.join(shimDir, 'pa-dual-tool.cmd');
      const bothExe = path.join(binDir, 'pa-dual-tool.exe');
      fs.writeFileSync(bothCmd, '@echo off\r\necho shim\r\n', 'utf8');
      fs.writeFileSync(bothExe, 'MZ', 'utf8');

      const envPath = `${shimDir}${path.delimiter}${binDir}`;
      const lookupOpts = {
        envPath,
        searchDirs: [shimDir, binDir],
      };

      const shimCandidates = findExecutableCandidates('pa-shim-only', lookupOpts);
      expect(shimCandidates.length).toBeGreaterThanOrEqual(1);
      expect(shimCandidates[0]!.path.toLowerCase()).toBe(cmdOnly.toLowerCase());
      expect(shimCandidates[0]!.shim).toBe(true);

      // Even though shimDir appears first in PATH, native .exe beats .cmd shim.
      const dualCandidates = findExecutableCandidates('pa-dual-tool', lookupOpts);
      expect(dualCandidates.length).toBeGreaterThanOrEqual(1);
      expect(dualCandidates[0]!.path.toLowerCase()).toBe(bothExe.toLowerCase());
      expect(dualCandidates[0]!.shim).toBe(false);
      expect(resolveExecutable('pa-dual-tool', lookupOpts)?.toLowerCase()).toBe(bothExe.toLowerCase());

      // Built-in Windows executable on real system PATH resolves via PATHEXT.
      const resolvedCmd = resolveExecutable('cmd');
      expect(resolvedCmd).not.toBeNull();
      expect(resolvedCmd!.toLowerCase()).toMatch(/\\cmd\.exe$/);
    });
  });

  describe('canonicalPathKey / canonicalizePath on real NTFS (PA-270)', () => {
    it('normalizes mixed-case and forward-slash variants via realpathSync.native', () => {
      const dir = makeTmpDir('pa-276-case-');
      const nested = path.join(dir, 'MixedCaseDir');
      fs.mkdirSync(nested);

      const upperVariant = nested.toUpperCase();
      const slashVariant = nested.toLowerCase().replace(/\\/g, '/') + '/';

      expect(canonicalPathKey(upperVariant)).toBe(canonicalPathKey(slashVariant));
      expect(canonicalizePath(upperVariant)).toBe(canonicalizePath(slashVariant));
      expect(canonicalizePath(slashVariant)).toContain('MixedCaseDir');
      expect(canonicalizePath(slashVariant)).not.toContain('/');
    });
  });
});
