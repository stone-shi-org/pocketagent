import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getLayoutModePref,
  LAYOUT_MODE_STORAGE_KEY,
  layoutToggleLabel,
  parseLayoutMode,
  resolveIsDesktop,
  setLayoutModePref,
  subscribeLayoutModePref,
  toggledLayoutMode,
} from './layout-mode-pref.js';

function fakeStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe('layout-mode-pref', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses valid layout modes and defaults invalid values to auto', () => {
    expect(parseLayoutMode('auto')).toBe('auto');
    expect(parseLayoutMode('desktop')).toBe('desktop');
    expect(parseLayoutMode('mobile')).toBe('mobile');
    expect(parseLayoutMode('tablet')).toBe('auto');
    expect(parseLayoutMode(null)).toBe('auto');
  });

  it('persists layout mode override and notifies subscribers', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);
    const listener = vi.fn();
    const unsub = subscribeLayoutModePref(listener);

    expect(getLayoutModePref()).toBe('auto');
    setLayoutModePref('desktop');
    expect(getLayoutModePref()).toBe('desktop');
    expect(storage.getItem(LAYOUT_MODE_STORAGE_KEY)).toBe('desktop');
    expect(listener).toHaveBeenCalledTimes(1);

    setLayoutModePref('auto');
    expect(getLayoutModePref()).toBe('auto');
    expect(storage.getItem(LAYOUT_MODE_STORAGE_KEY)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
    setLayoutModePref('mobile');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('resolves desktop mode from override and media match', () => {
    expect(resolveIsDesktop('auto', true)).toBe(true);
    expect(resolveIsDesktop('auto', false)).toBe(false);
    expect(resolveIsDesktop('desktop', false)).toBe(true);
    expect(resolveIsDesktop('mobile', true)).toBe(false);
  });

  it('computes one-click toggle targets and labels', () => {
    expect(toggledLayoutMode('auto', 'phone')).toBe('desktop');
    expect(toggledLayoutMode('auto', 'desktop')).toBe('mobile');
    expect(toggledLayoutMode('desktop', 'desktop')).toBe('auto');
    expect(toggledLayoutMode('mobile', 'phone')).toBe('auto');

    expect(layoutToggleLabel('auto', 'phone')).toBe('Layout: Auto (→ Desktop)');
    expect(layoutToggleLabel('auto', 'desktop')).toBe('Layout: Auto (→ Mobile)');
    expect(layoutToggleLabel('desktop', 'desktop')).toBe('Layout: Desktop (→ Auto)');
    expect(layoutToggleLabel('mobile', 'phone')).toBe('Layout: Mobile (→ Auto)');
  });
});
