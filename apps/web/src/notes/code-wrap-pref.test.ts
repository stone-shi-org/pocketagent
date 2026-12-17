import { describe, expect, it, vi } from 'vitest';
import {
  CODE_WRAP_PREF_STORAGE_KEY,
  DEFAULT_CODE_WRAP_PREF,
  loadCodeWrapPref,
  parseCodeWrapPref,
  saveCodeWrapPref,
  subscribeCodeWrapPref,
  toggleCodeWrapPref,
} from './code-wrap-pref.js';

describe('code-wrap-pref', () => {
  it('defaults to false on empty or invalid raw values and parses truthy/falsy strings', () => {
    expect(DEFAULT_CODE_WRAP_PREF).toBe(false);
    expect(parseCodeWrapPref(null)).toBe(false);
    expect(parseCodeWrapPref(undefined)).toBe(false);
    expect(parseCodeWrapPref('')).toBe(false);
    expect(parseCodeWrapPref('bogus')).toBe(false);
    expect(parseCodeWrapPref('false')).toBe(false);
    expect(parseCodeWrapPref('0')).toBe(false);
    expect(parseCodeWrapPref('true')).toBe(true);
    expect(parseCodeWrapPref('TRUE')).toBe(true);
    expect(parseCodeWrapPref(' 1 ')).toBe(true);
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
      const unsub = subscribeCodeWrapPref((wrapped) => seen.push(wrapped));

      expect(loadCodeWrapPref()).toBe(false);
      expect(saveCodeWrapPref(true)).toBe(true);
      expect(store.get(CODE_WRAP_PREF_STORAGE_KEY)).toBe('true');
      expect(loadCodeWrapPref()).toBe(true);

      expect(toggleCodeWrapPref()).toBe(false);
      expect(store.get(CODE_WRAP_PREF_STORAGE_KEY)).toBe('false');
      expect(loadCodeWrapPref()).toBe(false);

      expect(toggleCodeWrapPref()).toBe(true);
      expect(seen).toEqual([true, false, true]);

      unsub();
      saveCodeWrapPref(false);
      expect(seen).toEqual([true, false, true]);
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
      const unsub = subscribeCodeWrapPref((wrapped) => seen.push(wrapped));
      expect(loadCodeWrapPref()).toBe(false);
      expect(toggleCodeWrapPref(false)).toBe(true);
      expect(toggleCodeWrapPref(true)).toBe(false);
      expect(seen).toEqual([true, false]);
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
      const unsub = subscribeCodeWrapPref((wrapped) => seen.push(wrapped));
      const storageListeners = listeners.get('storage');
      expect(storageListeners?.size).toBe(1);

      for (const fn of storageListeners ?? []) {
        fn({ key: 'unrelated', newValue: 'true' } as StorageEvent);
        fn({ key: CODE_WRAP_PREF_STORAGE_KEY, newValue: 'true' } as StorageEvent);
        fn({ key: CODE_WRAP_PREF_STORAGE_KEY, newValue: null } as StorageEvent);
      }
      expect(seen).toEqual([true, false]);

      unsub();
      expect(listeners.get('storage')?.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
