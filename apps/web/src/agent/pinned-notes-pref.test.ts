import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PINNED_NOTES_HEIGHT,
  MAX_PINNED_NOTES_HEIGHT,
  MIN_PINNED_NOTES_HEIGHT,
  clampPinnedNotesHeight,
  derivePinnedNoteTitle,
  loadPinnedChatNote,
  savePinnedChatNote,
} from './pinned-notes-pref.js';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe('pinned-notes-pref', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('derives titles from the first markdown heading or falls back to first content line', () => {
    expect(derivePinnedNoteTitle('\n## ML Design: **Feed Ranking** System\n- Stage 1')).toBe(
      'ML Design: Feed Ranking System',
    );
    expect(derivePinnedNoteTitle('- Use [Two-Tower](https://example.com) retrieval\n- Then rank')).toBe(
      'Use Two-Tower retrieval',
    );
    expect(derivePinnedNoteTitle('   \n```\ncode\n```')).toBe('code');
    expect(derivePinnedNoteTitle('   \n\n')).toBe('Pinned notes');
  });

  it('clamps pinned note heights to global and container-relative bounds', () => {
    expect(clampPinnedNotesHeight(Number.NaN)).toBe(DEFAULT_PINNED_NOTES_HEIGHT);
    expect(clampPinnedNotesHeight(20)).toBe(MIN_PINNED_NOTES_HEIGHT);
    expect(clampPinnedNotesHeight(2000)).toBe(MAX_PINNED_NOTES_HEIGHT);
    // Container-relative ceiling: 70% of 400px = 280px
    expect(clampPinnedNotesHeight(500, 400)).toBe(280);
  });

  it('round-trips and clears per-chat pinned notes in localStorage', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());

    expect(loadPinnedChatNote('chat-1')).toBeNull();

    savePinnedChatNote('chat-1', {
      messageKey: 'msg-1',
      title: 'Recommendation System Notes',
      markdown: '## Recommendation System Notes\n- Candidate generation\n- Ranking',
      collapsed: false,
      heightPx: 280,
      updatedAt: 1234,
    });

    const loaded = loadPinnedChatNote('chat-1');
    expect(loaded).toEqual({
      messageKey: 'msg-1',
      title: 'Recommendation System Notes',
      markdown: '## Recommendation System Notes\n- Candidate generation\n- Ranking',
      collapsed: false,
      heightPx: 280,
      updatedAt: 1234,
    });
    expect(loadPinnedChatNote('chat-2')).toBeNull();

    savePinnedChatNote('chat-1', null);
    expect(loadPinnedChatNote('chat-1')).toBeNull();
  });
});
