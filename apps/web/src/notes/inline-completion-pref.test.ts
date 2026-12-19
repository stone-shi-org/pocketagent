import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NOTE_INLINE_COMPLETION_PREF,
  NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY,
  loadNoteInlineCompletionPref,
  parseNoteInlineCompletionPref,
  saveNoteInlineCompletionPref,
  subscribeNoteInlineCompletionPref,
  toggleNoteInlineCompletionPref,
} from './inline-completion-pref.js';

describe('inline-completion-pref (PA-310)', () => {
  it('defaults to true on empty or invalid raw values and parses truthy/falsy strings', () => {
    expect(DEFAULT_NOTE_INLINE_COMPLETION_PREF).toBe(true);
    expect(parseNoteInlineCompletionPref(null)).toBe(true);
    expect(parseNoteInlineCompletionPref(undefined)).toBe(true);
    expect(parseNoteInlineCompletionPref('')).toBe(true);
    expect(parseNoteInlineCompletionPref('bogus')).toBe(true);
    expect(parseNoteInlineCompletionPref('true')).toBe(true);
    expect(parseNoteInlineCompletionPref('TRUE')).toBe(true);
    expect(parseNoteInlineCompletionPref(' 1 ')).toBe(true);
    expect(parseNoteInlineCompletionPref('on')).toBe(true);
    expect(parseNoteInlineCompletionPref('false')).toBe(false);
    expect(parseNoteInlineCompletionPref('FALSE')).toBe(false);
    expect(parseNoteInlineCompletionPref(' 0 ')).toBe(false);
    expect(parseNoteInlineCompletionPref('off')).toBe(false);
  });

  it('persists, reloads, toggles, and notifies subscribers via localStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    try {
      const seen: boolean[] = [];
      const unsub = subscribeNoteInlineCompletionPref((enabled) => seen.push(enabled));

      expect(loadNoteInlineCompletionPref()).toBe(true);
      expect(saveNoteInlineCompletionPref(false)).toBe(false);
      expect(store.get(NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY)).toBe('false');
      expect(loadNoteInlineCompletionPref()).toBe(false);

      expect(toggleNoteInlineCompletionPref()).toBe(true);
      expect(store.get(NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY)).toBe('true');
      expect(loadNoteInlineCompletionPref()).toBe(true);

      expect(toggleNoteInlineCompletionPref()).toBe(false);
      expect(seen).toEqual([false, true, false]);

      unsub();
      saveNoteInlineCompletionPref(true);
      expect(seen).toEqual([false, true, false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still toggles and notifies listeners when localStorage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    try {
      const seen: boolean[] = [];
      const unsub = subscribeNoteInlineCompletionPref((enabled) => seen.push(enabled));
      expect(loadNoteInlineCompletionPref()).toBe(true);
      expect(toggleNoteInlineCompletionPref(true)).toBe(false);
      expect(toggleNoteInlineCompletionPref(false)).toBe(true);
      expect(seen).toEqual([false, true]);
      unsub();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('syncs across tabs via window storage events', () => {
    const listeners = new Map<string, Set<(e: StorageEvent) => void>>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: StorageEvent) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (e: StorageEvent) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });
    try {
      const seen: boolean[] = [];
      const unsub = subscribeNoteInlineCompletionPref((enabled) => seen.push(enabled));
      const storageListeners = listeners.get('storage');
      expect(storageListeners?.size).toBe(1);

      for (const fn of storageListeners ?? []) {
        fn({ key: 'unrelated', newValue: 'false' } as StorageEvent);
        fn({ key: NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY, newValue: 'false' } as StorageEvent);
        fn({ key: NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY, newValue: null } as StorageEvent);
      }
      expect(seen).toEqual([false, true]);

      unsub();
      expect(listeners.get('storage')?.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
