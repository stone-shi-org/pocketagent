import { describe, expect, it } from 'vitest';
import type { VaultIndexNoteItem } from '@pocketagent/protocol';
import { fuzzyMatchString, rankQuickSwitcherNotes } from './fuzzy-match.js';

function note(
  path: string,
  opts?: { aliases?: string[]; tags?: string[]; mtimeMs?: number; isMarkdown?: boolean },
): VaultIndexNoteItem {
  const base = path.split('/').pop() ?? path;
  const isMd = opts?.isMarkdown ?? base.endsWith('.md');
  return {
    path,
    title: isMd ? base.replace(/\.md$/i, '') : base,
    aliases: opts?.aliases ?? [],
    tags: opts?.tags ?? [],
    isMarkdown: isMd,
    mtimeMs: opts?.mtimeMs ?? 1_700_000_000_000,
  };
}

describe('fuzzy-match (PA-193 Quick Switcher)', () => {
  it('scores exact and prefix matches above scattered subsequences', () => {
    const exact = fuzzyMatchString('roadmap', 'Roadmap');
    const prefix = fuzzyMatchString('road', 'Roadmap 2026');
    const boundary = fuzzyMatchString('ar', 'Alpha Review');
    const scattered = fuzzyMatchString('ar', 'Cataloger');
    const miss = fuzzyMatchString('xyz', 'Roadmap');

    expect(exact).not.toBeNull();
    expect(prefix).not.toBeNull();
    expect(boundary).not.toBeNull();
    expect(scattered).not.toBeNull();
    expect(miss).toBeNull();

    expect(exact!.score).toBeGreaterThan(prefix!.score);
    expect(boundary!.score).toBeGreaterThan(scattered!.score);
    // Word-boundary DP prefers index 0 ('A') and index 6 ('R') in 'Alpha Review'
    expect(boundary!.indices).toEqual([0, 6]);
  });

  it('ranks notes across titles, frontmatter aliases, and paths', () => {
    const notes: VaultIndexNoteItem[] = [
      note('Projects/Alpha/Spec.md', { aliases: ['Launch Blueprint', 'Q4 Plan'], mtimeMs: 100 }),
      note('Topics/Architecture.md', { aliases: ['System Design'], mtimeMs: 200 }),
      note('Daily/2026-11-29.md', { mtimeMs: 300 }),
      note('Assets/diagram.png', { isMarkdown: false, mtimeMs: 400 }),
    ];

    // Match by alias surfaces the aliased note and records matchedAlias
    const aliasHits = rankQuickSwitcherNotes(notes, 'launch blue');
    expect(aliasHits[0]?.note.path).toBe('Projects/Alpha/Spec.md');
    expect(aliasHits[0]?.matchedAlias).toBe('Launch Blueprint');

    // Match by title beats path-only matches
    const titleHits = rankQuickSwitcherNotes(notes, 'arch');
    expect(titleHits[0]?.note.path).toBe('Topics/Architecture.md');
    expect(titleHits[0]?.matchedField).toBe('title');

    // Multi-token across path + title (`proj spec`)
    const multiHits = rankQuickSwitcherNotes(notes, 'proj spec');
    expect(multiHits).toHaveLength(1);
    expect(multiHits[0]?.note.path).toBe('Projects/Alpha/Spec.md');
  });

  it('orders empty query by recent notes first, then Markdown mtime descending', () => {
    const notes: VaultIndexNoteItem[] = [
      note('Old.md', { mtimeMs: 100 }),
      note('New.md', { mtimeMs: 500 }),
      note('Middle.md', { mtimeMs: 300 }),
      note('Pic.png', { isMarkdown: false, mtimeMs: 999 }),
    ];

    const hits = rankQuickSwitcherNotes(notes, '', ['Old.md']);
    expect(hits.map((h) => h.note.path)).toEqual(['Old.md', 'New.md', 'Middle.md', 'Pic.png']);
  });
});
