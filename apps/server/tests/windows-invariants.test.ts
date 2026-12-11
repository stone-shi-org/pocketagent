import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/config/index.js';
import { WINDOWS_SERVER_TESTS } from '../../../vitest.windows.config.js';

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.worktrees', 'data', 'test-reports']);

function collectFiles(
  root: string,
  predicate: (relPosix: string, name: string) => boolean,
  out: string[] = [],
  base: string = root,
): string[] {
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    const relPosix = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      collectFiles(full, predicate, out, base);
    } else if (predicate(relPosix, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function filesContainingCR(files: readonly string[]): string[] {
  const bad: string[] = [];
  for (const file of files) {
    const buf = fs.readFileSync(file);
    if (buf.includes(0x0d)) {
      bad.push(path.relative(REPO_ROOT, file).split(path.sep).join('/'));
    }
  }
  return bad.sort();
}

describe('Windows CI repository invariants (PA-276)', () => {
  describe('CRLF and .gitattributes guard (finding A / PA-265)', () => {
    it('keeps .gitattributes present, LF-only, and enforcing * text=auto eol=lf plus patch/sh LF rules', () => {
      const gitattributesPath = path.join(REPO_ROOT, '.gitattributes');
      expect(fs.existsSync(gitattributesPath)).toBe(true);

      const raw = fs.readFileSync(gitattributesPath);
      expect(raw.includes(0x0d)).toBe(false);

      const activeLines = raw
        .toString('utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));

      expect(activeLines).toContain('* text=auto eol=lf');
      expect(activeLines.some((line) => /^\*\.patch\b.*\beol=lf\b/.test(line))).toBe(true);
      expect(activeLines.some((line) => /^\*\.sh\b.*\beol=lf\b/.test(line))).toBe(true);
    });

    it('contains zero CR bytes in patches/*.patch so pnpm install never fails on Windows', () => {
      const patchesDir = path.join(REPO_ROOT, 'patches');
      expect(fs.existsSync(patchesDir)).toBe(true);

      const patchFiles = collectFiles(patchesDir, (_rel, name) => name.endsWith('.patch'), [], REPO_ROOT);
      expect(patchFiles.length).toBeGreaterThan(0);
      expect(filesContainingCR(patchFiles)).toEqual([]);
    });

    it('contains zero CR bytes in shell scripts (*.sh and scripts/macos/*)', () => {
      const shFiles = collectFiles(
        REPO_ROOT,
        (rel, name) => name.endsWith('.sh') || rel.startsWith('scripts/macos/'),
      );
      expect(shFiles.length).toBeGreaterThan(0);
      expect(filesContainingCR(shFiles)).toEqual([]);
    });

    it('keeps test.ps1 present, LF-only, and pure ASCII', () => {
      const testPs1 = path.join(REPO_ROOT, 'test.ps1');
      expect(fs.existsSync(testPs1)).toBe(true);

      const buf = fs.readFileSync(testPs1);
      expect(buf.includes(0x0d)).toBe(false);
      for (let i = 0; i < buf.length; i++) {
        expect(buf[i]).toBeLessThanOrEqual(0x7f);
      }
    });
  });

  describe('Windows Vitest subset integrity (vitest.windows.config.ts)', () => {
    it('always includes the O_NOFOLLOW, CRLF, and Windows regression suites', () => {
      const requiredSuites = [
        'tests/windows-invariants.test.ts',
        'tests/windows-real.test.ts',
        'tests/fs-safe.test.ts',
        'tests/windows-acl.test.ts',
        'tests/windows-task.test.ts',
        'tests/windows-console.test.ts',
        'tests/path-identity.test.ts',
        'tests/process-tree.test.ts',
        'tests/shell.test.ts',
        'tests/conversations.test.ts',
        'tests/host-profile.test.ts',
        'tests/browser-service.test.ts',
      ];
      for (const suite of requiredSuites) {
        expect(WINDOWS_SERVER_TESTS).toContain(suite);
      }
    });

    it('lists only existing server test files with no duplicates', () => {
      const seen = new Set<string>();
      const duplicates: string[] = [];
      const missing: string[] = [];

      for (const rel of WINDOWS_SERVER_TESTS) {
        if (seen.has(rel)) duplicates.push(rel);
        seen.add(rel);
        const full = path.join(REPO_ROOT, 'apps/server', rel);
        if (!fs.existsSync(full)) missing.push(rel);
      }

      expect(duplicates).toEqual([]);
      expect(missing).toEqual([]);
    });
  });
});
