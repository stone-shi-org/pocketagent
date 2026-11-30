import { describe, expect, it } from 'vitest';
import type { ToolItem, TranscriptItem } from '../agent/transcript.js';
import { extractCodingTurnChangedFiles, toVaultRelativePath } from './turn-changed-files.js';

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
});
