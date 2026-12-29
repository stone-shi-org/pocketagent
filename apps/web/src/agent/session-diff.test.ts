import { describe, expect, it } from 'vitest';
import type { SessionDiffFile } from '@pocketagent/protocol';
import {
  formatDiffLineReference,
  parseSessionDiffBranch,
  parseUnifiedDiffSections,
  statusBadgeForFile,
  summarizeSessionDiffTotals,
} from './session-diff.js';

describe('session-diff helpers', () => {
  it('parses branch names from git status --porcelain=v1 --branch', () => {
    expect(parseSessionDiffBranch('')).toBeNull();
    expect(parseSessionDiffBranch(' M src/app.ts\n')).toBeNull();
    expect(parseSessionDiffBranch('## main...origin/main [ahead 2]\n M src/app.ts\n')).toBe(
      'main...origin/main [ahead 2]',
    );
    expect(parseSessionDiffBranch('## No commits yet on feature/x\n')).toBe(
      'feature/x (no commits)',
    );
    expect(parseSessionDiffBranch('## Initial commit on main\n')).toBe('main (no commits)');
  });

  it('splits multi-file unified diffs with accurate old/new line numbers', () => {
    const raw = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,3 +10,4 @@ function greet() {',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 3;',
      '+const z = 4;',
      ' return x + y;',
      '\\ No newline at end of file',
      'diff --git "a/dir/with space/caf\\303\\251.txt" "b/dir/with space/caf\\303\\251.txt"',
      '--- "a/dir/with space/caf\\303\\251.txt"',
      '+++ "b/dir/with space/caf\\303\\251.txt"',
      '@@ -0,0 +1 @@',
      '+hello',
      'diff --git a/old.ts b/new.ts',
      'similarity index 100%',
      'rename from old.ts',
      'rename to new.ts',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
      '',
    ].join('\n');

    const sections = parseUnifiedDiffSections(raw);
    expect(sections).toHaveLength(4);

    const a = sections[0]!;
    expect(a.path).toBe('src/a.ts');
    expect(a.isBinary).toBe(false);
    expect(a.lines.filter((l) => l.kind !== 'meta')).toEqual([
      { kind: 'hunk', text: '@@ -10,3 +10,4 @@ function greet() {', oldLine: null, newLine: null },
      { kind: 'context', text: 'const x = 1;', oldLine: 10, newLine: 10 },
      { kind: 'remove', text: 'const y = 2;', oldLine: 11, newLine: null },
      { kind: 'add', text: 'const y = 3;', oldLine: null, newLine: 11 },
      { kind: 'add', text: 'const z = 4;', oldLine: null, newLine: 12 },
      { kind: 'context', text: 'return x + y;', oldLine: 12, newLine: 13 },
    ]);

    expect(sections[1]!.path).toBe('dir/with space/café.txt');
    expect(sections[1]!.lines.find((l) => l.kind === 'add')).toEqual({
      kind: 'add',
      text: 'hello',
      oldLine: null,
      newLine: 1,
    });

    expect(sections[2]!.oldPath).toBe('old.ts');
    expect(sections[2]!.newPath).toBe('new.ts');
    expect(sections[2]!.path).toBe('new.ts');

    expect(sections[3]!.path).toBe('logo.png');
    expect(sections[3]!.isBinary).toBe(true);
  });

  it('returns empty sections for blank input and handles unquoted paths with spaces', () => {
    expect(parseUnifiedDiffSections('')).toEqual([]);
    expect(parseUnifiedDiffSections('   \n')).toEqual([]);
    const [sec] = parseUnifiedDiffSections(
      'diff --git a/my folder/a.ts b/my folder/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(sec?.oldPath).toBe('my folder/a.ts');
    expect(sec?.newPath).toBe('my folder/a.ts');
  });

  it('summarizes totals, badges, and line references', () => {
    const files: SessionDiffFile[] = [
      { path: 'a.ts', code: ' M', status: 'modified', staged: false, unstaged: true, additions: 3, deletions: 1 },
      { path: 'b.ts', code: '??', status: 'untracked', staged: false, unstaged: true, additions: null, deletions: null },
      { path: 'c.png', code: 'A ', status: 'added', staged: true, unstaged: false, binary: true },
      { path: 'd.ts', code: ' D', status: 'deleted', staged: false, unstaged: true, additions: 0, deletions: 5 },
    ];
    expect(summarizeSessionDiffTotals(files)).toEqual({
      fileCount: 4,
      additions: 3,
      deletions: 6,
    });
    expect(statusBadgeForFile(files[0]!).label).toBe('M');
    expect(statusBadgeForFile(files[1]!).label).toBe('?');
    expect(statusBadgeForFile(files[2]!).label).toBe('A');
    expect(statusBadgeForFile(files[3]!).label).toBe('D');
    expect(formatDiffLineReference('src/a.ts', 42)).toBe('src/a.ts:42');
    expect(formatDiffLineReference('src/a.ts', null)).toBe('src/a.ts');
  });
});
