import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadNoteTabsState,
  MAX_PERSISTED_NOTE_TRAIL,
  noteTabsStorageKey,
  saveNoteTabsState,
} from './note-tabs-pref.js';
import { emptyNoteTabsState, MAX_NOTE_TABS, type NoteTabsState } from './note-tabs.js';
import type { StorageLike } from './unsaved-guard.js';

function createMemoryStorage(): StorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe('note-tabs-pref persistence (PA-248)', () => {
  it('round-trips open tabs, pinned set, preview flag, active tab, and trails isolated per (host, vault)', () => {
    const storage = createMemoryStorage();
    const stateA: NoteTabsState = {
      tabs: [
        {
          id: 't1',
          path: 'Welcome.md',
          pinned: true,
          history: { entries: ['Welcome.md'], index: 0 },
          lastUsedAt: 10,
        },
        {
          id: 't2',
          path: 'Topics/Architecture.md',
          history: { entries: ['Welcome.md', 'Topics/Architecture.md'], index: 1 },
          lastUsedAt: 20,
        },
        {
          id: 't3',
          path: 'Topics/Summary.md',
          preview: true,
          history: { entries: ['Topics/Summary.md'], index: 0 },
          lastUsedAt: 30,
        },
      ],
      activeTabId: 't2',
    };
    const stateB: NoteTabsState = {
      tabs: [
        {
          id: 'b1',
          path: 'OtherVault.md',
          history: { entries: ['OtherVault.md'], index: 0 },
          lastUsedAt: 5,
        },
      ],
      activeTabId: 'b1',
    };

    saveNoteTabsState('local', 'vault-1', stateA, storage);
    saveNoteTabsState('local', 'vault-2', stateB, storage);
    saveNoteTabsState('remote-1', 'vault-1', stateB, storage);

    expect(loadNoteTabsState('local', 'vault-1', storage)).toEqual(stateA);
    expect(loadNoteTabsState('local', 'vault-2', storage)).toEqual(stateB);
    expect(loadNoteTabsState('remote-1', 'vault-1', storage)).toEqual(stateB);
    expect(loadNoteTabsState('local', 'missing', storage)).toEqual(emptyNoteTabsState());
  });

  it('caps persisted trails at MAX_PERSISTED_NOTE_TRAIL while keeping index pointing at the tab path', () => {
    const storage = createMemoryStorage();
    const entries = Array.from({ length: MAX_PERSISTED_NOTE_TRAIL + 15 }, (_, i) => `Note${i + 1}.md`);
    const activePath = entries[entries.length - 1]!;
    const state: NoteTabsState = {
      tabs: [
        {
          id: 't1',
          path: activePath,
          history: { entries, index: entries.length - 1 },
          lastUsedAt: 100,
        },
      ],
      activeTabId: 't1',
    };

    saveNoteTabsState('local', 'v1', state, storage);
    const loaded = loadNoteTabsState('local', 'v1', storage);
    expect(loaded.tabs[0]?.history.entries).toHaveLength(MAX_PERSISTED_NOTE_TRAIL);
    expect(loaded.tabs[0]?.history.index).toBe(MAX_PERSISTED_NOTE_TRAIL - 1);
    expect(loaded.tabs[0]?.history.entries[loaded.tabs[0]!.history.index]).toBe(activePath);
  });

  it('enforces pinned-first ordering, single preview invariant, and MAX_NOTE_TABS cap on corrupted/hand-edited payloads', () => {
    const storage = createMemoryStorage();
    const rawTabs = Array.from({ length: MAX_NOTE_TABS + 5 }, (_, i) => ({
      id: `t${i + 1}`,
      path: `N${i + 1}.md`,
      ...(i === MAX_NOTE_TABS + 2 ? { pinned: true, preview: true } : {}),
      ...(i === 2 || i === 3 ? { preview: true } : {}),
      history: { entries: [`N${i + 1}.md`], index: 0 },
      lastUsedAt: i + 1,
    }));
    storage.setItem(
      noteTabsStorageKey('local', 'v1'),
      JSON.stringify({ tabs: rawTabs, activeTabId: 't1' }),
    );

    const loaded = loadNoteTabsState('local', 'v1', storage);
    expect(loaded.tabs).toHaveLength(MAX_NOTE_TABS);
    // Pinned tab moved to front and stripped of `preview`
    expect(loaded.tabs[0]?.id).toBe(`t${MAX_NOTE_TABS + 3}`);
    expect(loaded.tabs[0]?.pinned).toBe(true);
    expect(loaded.tabs[0]?.preview).toBeUndefined();
    // Active tab t1 protected from eviction despite smallest lastUsedAt
    expect(loaded.tabs.some((t) => t.id === 't1')).toBe(true);
    // At most one preview tab survives
    expect(loaded.tabs.filter((t) => t.preview).length).toBeLessThanOrEqual(1);
  });

  it('degrades gracefully when storage is missing, corrupted, or throws', () => {
    expect(loadNoteTabsState('local', 'v1', null)).toEqual(emptyNoteTabsState());

    const storage = createMemoryStorage();
    storage.setItem(noteTabsStorageKey('local', 'v1'), '{broken-json');
    expect(loadNoteTabsState('local', 'v1', storage)).toEqual(emptyNoteTabsState());

    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(() => saveNoteTabsState('local', 'v1', emptyNoteTabsState(), throwingStorage)).not.toThrow();
    expect(loadNoteTabsState('local', 'v1', throwingStorage)).toEqual(emptyNoteTabsState());
  });

  it('isolates breakout note tabs from main-app note tabs for the same (host, vault) (PA-255)', () => {
    const storage = createMemoryStorage();
    const mainTabs: NoteTabsState = {
      tabs: [
        {
          id: 'm1',
          path: 'MainOnly.md',
          history: { entries: ['MainOnly.md'], index: 0 },
          lastUsedAt: 10,
        },
      ],
      activeTabId: 'm1',
    };
    const breakoutTabs: NoteTabsState = {
      tabs: [
        {
          id: 'b1',
          path: 'BreakoutOnly.md',
          history: { entries: ['BreakoutOnly.md'], index: 0 },
          lastUsedAt: 20,
        },
      ],
      activeTabId: 'b1',
    };

    saveNoteTabsState('local', 'vault-1', mainTabs, storage, 'main');
    saveNoteTabsState('local', 'vault-1', breakoutTabs, storage, 'breakout');

    expect(noteTabsStorageKey('local', 'vault-1', 'breakout')).not.toBe(
      noteTabsStorageKey('local', 'vault-1', 'main'),
    );
    expect(loadNoteTabsState('local', 'vault-1', storage, 'main')).toEqual(mainTabs);
    expect(loadNoteTabsState('local', 'vault-1', storage, 'breakout')).toEqual(breakoutTabs);
  });

  describe('per-window sessionStorage isolation', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('keeps each browser window isolated via sessionStorage while seeding new windows from localStorage', () => {
      const sharedLocal = createMemoryStorage();
      const windowASession = createMemoryStorage();
      const windowBSession = createMemoryStorage();
      vi.stubGlobal('localStorage', sharedLocal);

      const initialState: NoteTabsState = {
        tabs: [
          {
            id: 't1',
            path: 'Alpha.md',
            history: { entries: ['Alpha.md'], index: 0 },
            lastUsedAt: 10,
          },
          {
            id: 't2',
            path: 'Beta.md',
            history: { entries: ['Beta.md'], index: 0 },
            lastUsedAt: 20,
          },
        ],
        activeTabId: 't1',
      };

      // Window A opens Alpha + Beta
      vi.stubGlobal('sessionStorage', windowASession);
      saveNoteTabsState('local', 'vault-1', initialState);

      // Brand-new Window B seeds from shared localStorage into its own sessionStorage
      vi.stubGlobal('sessionStorage', windowBSession);
      expect(loadNoteTabsState('local', 'vault-1')).toEqual(initialState);

      // Window A reorders and opens a third note — updates Window A sessionStorage + shared localStorage
      const rearrangedA: NoteTabsState = {
        tabs: [
          {
            id: 't2',
            path: 'Beta.md',
            history: { entries: ['Beta.md'], index: 0 },
            lastUsedAt: 20,
          },
          {
            id: 't3',
            path: 'Gamma.md',
            history: { entries: ['Gamma.md'], index: 0 },
            lastUsedAt: 30,
          },
        ],
        activeTabId: 't3',
      };
      vi.stubGlobal('sessionStorage', windowASession);
      saveNoteTabsState('local', 'vault-1', rearrangedA);

      // Window B reloads/remounts the vault and still sees its own original tab strip
      vi.stubGlobal('sessionStorage', windowBSession);
      expect(loadNoteTabsState('local', 'vault-1')).toEqual(initialState);

      // Window B closes all note tabs; an explicitly empty state stays empty rather than re-seeding from localStorage
      saveNoteTabsState('local', 'vault-1', emptyNoteTabsState());
      expect(loadNoteTabsState('local', 'vault-1')).toEqual(emptyNoteTabsState());

      // Window A still keeps its own tabs untouched
      vi.stubGlobal('sessionStorage', windowASession);
      expect(loadNoteTabsState('local', 'vault-1')).toEqual(rearrangedA);
    });
  });

  it('isolates ink-breakout tab storage scope from main and classic breakout scopes (PA-303)', () => {
    const storage = createMemoryStorage();
    const mainTabs: NoteTabsState = {
      tabs: [
        {
          id: 'm1',
          path: 'Notes/Spec.md',
          history: { entries: ['Notes/Spec.md'], index: 0 },
          lastUsedAt: 1,
        },
      ],
      activeTabId: 'm1',
    };
    const breakoutTabs: NoteTabsState = {
      tabs: [
        {
          id: 'b1',
          path: 'Notes/Meeting.md',
          history: { entries: ['Notes/Meeting.md'], index: 0 },
          lastUsedAt: 2,
        },
      ],
      activeTabId: 'b1',
    };
    const inkTabs: NoteTabsState = {
      tabs: [
        {
          id: 'i1',
          path: 'Planners/2027 Daily.ink.md',
          history: { entries: ['Planners/2027 Daily.ink.md'], index: 0 },
          lastUsedAt: 3,
        },
      ],
      activeTabId: 'i1',
    };

    expect(noteTabsStorageKey('local', 'v1', 'main')).toBe('pocketagent:note-tabs:v1:local:v1');
    expect(noteTabsStorageKey('local', 'v1', 'breakout')).toBe(
      'pocketagent:note-tabs:v1:breakout:local:v1',
    );
    expect(noteTabsStorageKey('local', 'v1', 'ink-breakout')).toBe(
      'pocketagent:note-tabs:v1:ink-breakout:local:v1',
    );

    saveNoteTabsState('local', 'v1', mainTabs, storage, 'main');
    saveNoteTabsState('local', 'v1', breakoutTabs, storage, 'breakout');
    saveNoteTabsState('local', 'v1', inkTabs, storage, 'ink-breakout');

    expect(loadNoteTabsState('local', 'v1', storage, 'main')).toEqual(mainTabs);
    expect(loadNoteTabsState('local', 'v1', storage, 'breakout')).toEqual(breakoutTabs);
    expect(loadNoteTabsState('local', 'v1', storage, 'ink-breakout')).toEqual(inkTabs);
  });
});
