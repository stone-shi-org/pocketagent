import { describe, expect, it } from 'vitest';
import type { ToolItem, TranscriptItem } from '../agent/transcript.js';
import {
  detectWorktreeBranchFromCwd,
  extractCodingTurnChangedFiles,
  resolveVaultChangedFilePath,
  toVaultRelativePath,
} from './turn-changed-files.js';

function makeTool(overrides: Partial<ToolItem>): ToolItem {
  return {
    type: 'tool',
    key: 't1',
    toolUseId: 'tu1',
    name: 'Edit',
    summary: 'Edit file',
    filePath: null,
    input: {},
    result: 'ok',
    resultTruncated: false,
    isError: false,
    awaitingApproval: false,
    denied: false,
    ...overrides,
  };
}

describe('apps/web/src/notes/turn-changed-files', () => {
  const vaultRoot = '/data/vaults/my-notes';

  it('normalizes vault-relative paths and rejects outside or internal metadata paths', () => {
    expect(toVaultRelativePath('/data/vaults/my-notes/Projects/Roadmap.md', vaultRoot)).toBe(
      'Projects/Roadmap.md',
    );
    expect(toVaultRelativePath('./Inbox/Daily.md', vaultRoot)).toBe('Inbox/Daily.md');
    expect(toVaultRelativePath('/data/other/secret.md', vaultRoot)).toBeNull();
    expect(toVaultRelativePath('../escape.md', vaultRoot)).toBeNull();
    expect(toVaultRelativePath('/data/vaults/my-notes/.obsidian/app.json', vaultRoot)).toBeNull();
    expect(toVaultRelativePath('/data/vaults/my-notes/.git/HEAD', vaultRoot)).toBeNull();
    expect(toVaultRelativePath('/data/vaults/my-notes/.pocketagent/versions/x', vaultRoot)).toBeNull();
  });

  it('derives deduplicated changed files and inline diffs across backends while skipping errored/denied/pending calls', () => {
    const leaves: TranscriptItem[] = [
      // Read tool should be ignored
      makeTool({ key: 't0', name: 'Read', filePath: `${vaultRoot}/Welcome.md` }),
      // Claude Edit
      makeTool({
        key: 't1',
        name: 'Edit',
        filePath: `${vaultRoot}/Welcome.md`,
        input: { old_string: 'old line', new_string: 'new line' },
      }),
      // Second edit to same file deduplicates and preserves both inline diffs
      makeTool({
        key: 't2',
        name: 'Write',
        filePath: `${vaultRoot}/Welcome.md`,
        input: { content: '# Rewritten\n' },
      }),
      // Antigravity replace_file_content
      makeTool({
        key: 't3',
        name: 'replace_file_content',
        filePath: `${vaultRoot}/Topics/Design.md`,
        input: { TargetContent: 'draft', ReplacementContent: 'final' },
      }),
      // Errored, denied, and pending calls must be excluded
      makeTool({
        key: 't4',
        name: 'Edit',
        filePath: `${vaultRoot}/Errored.md`,
        isError: true,
      }),
      makeTool({
        key: 't5',
        name: 'Edit',
        filePath: `${vaultRoot}/Denied.md`,
        denied: true,
      }),
      makeTool({
        key: 't6',
        name: 'Edit',
        filePath: `${vaultRoot}/Pending.md`,
        awaitingApproval: true,
      }),
      // Outside vault file must be excluded
      makeTool({
        key: 't7',
        name: 'Write',
        filePath: '/tmp/outside.md',
        input: { content: 'nope' },
      }),
    ];

    const files = extractCodingTurnChangedFiles(leaves, vaultRoot);
    expect(files.map((f) => f.relPath)).toEqual(['Welcome.md', 'Topics/Design.md']);
    expect(files[0]!.toolNames).toEqual(['Edit', 'Write']);
    expect(files[0]!.hasFullWrite).toBe(true);
    expect(files[0]!.inlineDiffs).toEqual([
      { toolName: 'Edit', before: 'old line', after: 'new line' },
      { toolName: 'Write', before: '', after: '# Rewritten\n' },
    ]);
    expect(files[1]!.inlineDiffs).toEqual([
      { toolName: 'replace_file_content', before: 'draft', after: 'final' },
    ]);
  });

  it('matches macOS /private/var and /private/tmp realpath aliases in both directions (PA-191)', () => {
    expect(
      toVaultRelativePath(
        '/var/folders/ab/cd/T/my-vault/Projects/Roadmap.md',
        '/private/var/folders/ab/cd/T/my-vault',
      ),
    ).toBe('Projects/Roadmap.md');

    expect(
      toVaultRelativePath(
        '/private/tmp/notes-vault/Daily/2026-11-30.md',
        '/tmp/notes-vault',
      ),
    ).toBe('Daily/2026-11-30.md');

    // Still rejects escaping outside the aliased vault root
    expect(
      toVaultRelativePath('/var/folders/ab/cd/T/other-vault/Secret.md', '/private/var/folders/ab/cd/T/my-vault'),
    ).toBeNull();
  });

  it('extracts multi-file Codex apply_patch and fileChange mutations with inline diffs (PA-191)', () => {
    const patchText = [
      '*** Begin Patch',
      '*** Update File: Projects/Roadmap.md',
      '@@ -1,3 +1,3 @@',
      ' # Roadmap',
      '-Old milestone',
      '+Shipped milestone',
      '*** Add File: Inbox/NewNote.md',
      '+# New Note',
      '+Body line',
      '*** Update File: Drafts/OldName.md',
      '*** Move to: Published/Renamed.md',
      '@@ -1 +1 @@',
      '-draft',
      '+published',
      '*** Update File: .obsidian/workspace.json',
      '@@ -1 +1 @@',
      '-{}',
      '+{"x":1}',
      '*** End Patch',
    ].join('\n');

    const leaves: TranscriptItem[] = [
      makeTool({
        key: 'cx1',
        name: 'apply_patch',
        filePath: null,
        input: { patch: patchText },
      }),
      makeTool({
        key: 'cx2',
        name: 'fileChange',
        filePath: null,
        input: {
          changes: [
            {
              path: '/private/tmp/codex-vault/Notes/Summary.md',
              kind: 'update',
              diff: '@@ -1,2 +1,2 @@\n # Summary\n-v1\n+v2\n',
            },
            {
              path: '/tmp/outside/Secret.md',
              kind: 'update',
              diff: '@@ -1 +1 @@\n-a\n+b\n',
            },
          ],
        },
      }),
    ];

    const files = extractCodingTurnChangedFiles(leaves, '/tmp/codex-vault');
    expect(files.map((f) => f.relPath)).toEqual([
      'Projects/Roadmap.md',
      'Inbox/NewNote.md',
      'Published/Renamed.md',
      'Notes/Summary.md',
    ]);
    expect(files[0]!.inlineDiffs).toEqual([
      { toolName: 'apply_patch', before: '# Roadmap\nOld milestone', after: '# Roadmap\nShipped milestone' },
    ]);
    expect(files[1]!.hasFullWrite).toBe(true);
    expect(files[1]!.inlineDiffs).toEqual([
      { toolName: 'apply_patch', before: '', after: '# New Note\nBody line' },
    ]);
    expect(files[2]!.inlineDiffs).toEqual([
      { toolName: 'apply_patch', before: 'draft', after: 'published' },
    ]);
    expect(files[3]!.inlineDiffs).toEqual([
      { toolName: 'fileChange', before: '# Summary\nv1', after: '# Summary\nv2' },
    ]);
  });

  it('resolves worktree session absolute and relative edits with inWorktree=true and handles non-macOS symlinked roots (PA-191 re-review)', () => {
    const wtCwd = '/data/vaults/my-notes/.worktrees/reorg-topics';
    expect(detectWorktreeBranchFromCwd(wtCwd, vaultRoot)).toBe('reorg-topics');
    expect(detectWorktreeBranchFromCwd(vaultRoot, vaultRoot)).toBeNull();

    // Absolute edit inside the session's worktree is NOT dropped and is marked inWorktree=true
    expect(
      resolveVaultChangedFilePath(`${wtCwd}/Projects/Roadmap.md`, vaultRoot, { sessionCwd: wtCwd }),
    ).toEqual({
      relPath: 'Projects/Roadmap.md',
      inWorktree: true,
      worktreeBranch: 'reorg-topics',
    });

    // Relative edit (e.g. Codex apply_patch) in a worktree session is also marked inWorktree=true
    expect(
      resolveVaultChangedFilePath('Inbox/NewNote.md', vaultRoot, { sessionCwd: wtCwd }),
    ).toEqual({
      relPath: 'Inbox/NewNote.md',
      inWorktree: true,
      worktreeBranch: 'reorg-topics',
    });

    // Internal directories inside the worktree and other worktrees stay excluded
    expect(
      resolveVaultChangedFilePath(`${wtCwd}/.obsidian/workspace.json`, vaultRoot, { sessionCwd: wtCwd }),
    ).toBeNull();
    expect(
      resolveVaultChangedFilePath('/data/vaults/my-notes/.worktrees/other-branch/A.md', vaultRoot, {
        sessionCwd: wtCwd,
      }),
    ).toBeNull();

    // Full extraction on a worktree coding turn preserves chips + diffs for both Edit and apply_patch
    const wtLeaves: TranscriptItem[] = [
      makeTool({
        key: 'wt-edit',
        name: 'Edit',
        filePath: `${wtCwd}/Projects/Roadmap.md`,
        input: { old_string: 'old', new_string: 'new' },
      }),
      makeTool({
        key: 'wt-patch',
        name: 'apply_patch',
        filePath: null,
        input: {
          patch: '*** Begin Patch\n*** Add File: Inbox/NewNote.md\n+# Worktree Note\n*** End Patch',
        },
      }),
    ];
    const wtFiles = extractCodingTurnChangedFiles(wtLeaves, vaultRoot, { sessionCwd: wtCwd });
    expect(wtFiles.map((f) => ({ relPath: f.relPath, inWorktree: f.inWorktree, worktreeBranch: f.worktreeBranch }))).toEqual([
      { relPath: 'Projects/Roadmap.md', inWorktree: true, worktreeBranch: 'reorg-topics' },
      { relPath: 'Inbox/NewNote.md', inWorktree: true, worktreeBranch: 'reorg-topics' },
    ]);

    // Non-macOS Linux symlink alias (vault realpath `/mnt/data/notes`, agent session_started.cwd `/home/me/notes`)
    const linuxResolved = resolveVaultChangedFilePath('/home/me/notes/Topics/Linux.md', '/mnt/data/notes', {
      extraRootPaths: ['/home/me/notes'],
    });
    expect(linuxResolved).toEqual({ relPath: 'Topics/Linux.md', inWorktree: false });
  });
});
