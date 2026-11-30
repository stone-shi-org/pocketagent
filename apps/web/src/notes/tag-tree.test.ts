import { describe, expect, it } from 'vitest';
import type { VaultTagItem } from '@pocketagent/protocol';
import { buildTagTree, filterTagTree } from './tag-tree.js';

describe('tag-tree (PA-193 nested Tags view)', () => {
  const sampleTags: VaultTagItem[] = [
    { tag: 'work', count: 5, directCount: 1, occurrenceCount: 7 },
    { tag: 'work/alpha', count: 3, directCount: 2, occurrenceCount: 4 },
    { tag: 'work/alpha/ui', count: 1, directCount: 1, occurrenceCount: 1 },
    { tag: 'work/beta', count: 2, directCount: 2, occurrenceCount: 2 },
    { tag: 'personal', count: 4, directCount: 4, occurrenceCount: 4 },
  ];

  it('builds a nested hierarchy sorted by count or alphabetically', () => {
    const byCount = buildTagTree(sampleTags, 'count');
    expect(byCount.map((n) => n.fullTag)).toEqual(['work', 'personal']);
    expect(byCount[0]!.children.map((c) => c.fullTag)).toEqual(['work/alpha', 'work/beta']);
    expect(byCount[0]!.children[0]!.children.map((c) => c.fullTag)).toEqual(['work/alpha/ui']);
    expect(byCount[0]!.children[0]!.children[0]!.segment).toBe('ui');

    const byName = buildTagTree(sampleTags, 'name');
    expect(byName.map((n) => n.fullTag)).toEqual(['personal', 'work']);
  });

  it('filters nested tags while keeping parent hierarchy intact', () => {
    const tree = buildTagTree(sampleTags, 'count');
    const filtered = filterTagTree(tree, '#ui');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.fullTag).toBe('work');
    expect(filtered[0]!.children.map((c) => c.fullTag)).toEqual(['work/alpha']);
    expect(filtered[0]!.children[0]!.children.map((c) => c.fullTag)).toEqual(['work/alpha/ui']);
  });
});
