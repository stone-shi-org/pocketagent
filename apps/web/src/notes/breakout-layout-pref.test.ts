import { describe, expect, it } from 'vitest';
import {
  breakoutLayoutStorageKey,
  clampBreakoutTreeWidth,
  DEFAULT_BREAKOUT_LAYOUT_PREF,
  DEFAULT_BREAKOUT_TREE_WIDTH,
  loadBreakoutLayoutPref,
  MAX_BREAKOUT_TREE_WIDTH,
  MIN_BREAKOUT_TREE_WIDTH,
  parseBreakoutLayoutPref,
  saveBreakoutLayoutPref,
  serializeBreakoutLayoutPref,
  toggleBreakoutTree,
  toggleBreakoutZen,
  type BreakoutLayoutPref,
} from './breakout-layout-pref.js';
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

describe('breakout-layout-pref (PA-255)', () => {
  it('round-trips treeWidth, treeCollapsed, and zen isolated per (hostId, vaultId)', () => {
    const storage = createMemoryStorage();
    const prefA: BreakoutLayoutPref = { treeWidth: 320, treeCollapsed: true, zen: false };
    const prefB: BreakoutLayoutPref = { treeWidth: 210, treeCollapsed: false, zen: true };

    saveBreakoutLayoutPref('local', 'vault-1', prefA, storage);
    saveBreakoutLayoutPref('local', 'vault-2', prefB, storage);
    saveBreakoutLayoutPref('dev02', 'vault-1', prefB, storage);

    expect(loadBreakoutLayoutPref('local', 'vault-1', storage)).toEqual(prefA);
    expect(loadBreakoutLayoutPref('local', 'vault-2', storage)).toEqual(prefB);
    expect(loadBreakoutLayoutPref('dev02', 'vault-1', storage)).toEqual(prefB);
    expect(loadBreakoutLayoutPref('local', 'missing', storage)).toEqual(
      DEFAULT_BREAKOUT_LAYOUT_PREF,
    );
  });

  it('uses distinct host+vault breakout keys that never collide with main sidebar prefs', () => {
    expect(breakoutLayoutStorageKey('dev01', 'v-1')).toBe('pocketagent:breakout:dev01:v-1');
    expect(breakoutLayoutStorageKey('', 'v-1')).toBe('pocketagent:breakout:local:v-1');
    expect(breakoutLayoutStorageKey('host/a', 'v:1')).toBe(
      'pocketagent:breakout:host%2Fa:v%3A1',
    );
  });

  it('clamps out-of-range and non-finite treeWidth values on parse and serialize', () => {
    expect(clampBreakoutTreeWidth(Number.NaN)).toBe(DEFAULT_BREAKOUT_TREE_WIDTH);
    expect(clampBreakoutTreeWidth(40)).toBe(MIN_BREAKOUT_TREE_WIDTH);
    expect(clampBreakoutTreeWidth(999)).toBe(MAX_BREAKOUT_TREE_WIDTH);
    expect(clampBreakoutTreeWidth(299.6)).toBe(300);

    const parsed = parseBreakoutLayoutPref(
      JSON.stringify({ treeWidth: 50, treeCollapsed: true, zen: true }),
    );
    expect(parsed).toEqual({
      treeWidth: MIN_BREAKOUT_TREE_WIDTH,
      treeCollapsed: true,
      zen: true,
    });

    const serialized = serializeBreakoutLayoutPref({
      treeWidth: 1200,
      treeCollapsed: false,
      zen: true,
    });
    expect(JSON.parse(serialized)).toEqual({
      treeWidth: MAX_BREAKOUT_TREE_WIDTH,
      treeCollapsed: false,
      zen: true,
    });
  });

  it('toggles tree and Zen cleanly without losing underlying treeCollapsed state', () => {
    // Entering Zen preserves `treeCollapsed: true` so exiting Zen restores it.
    const collapsed: BreakoutLayoutPref = { treeWidth: 280, treeCollapsed: true, zen: false };
    const inZen = toggleBreakoutZen(collapsed);
    expect(inZen).toEqual({ treeWidth: 280, treeCollapsed: true, zen: true });
    expect(toggleBreakoutZen(inZen)).toEqual(collapsed);

    // Asking to toggle the tree while in Zen exits Zen and reveals the tree immediately.
    expect(toggleBreakoutTree(inZen)).toEqual({ treeWidth: 280, treeCollapsed: false, zen: false });

    // Outside Zen, toggling the tree flips `treeCollapsed`.
    expect(toggleBreakoutTree(DEFAULT_BREAKOUT_LAYOUT_PREF)).toEqual({
      treeWidth: DEFAULT_BREAKOUT_TREE_WIDTH,
      treeCollapsed: true,
      zen: false,
    });
  });

  it('degrades gracefully on missing, corrupted, or throwing storage', () => {
    expect(loadBreakoutLayoutPref('local', 'v1', null)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);

    const storage = createMemoryStorage();
    storage.setItem(breakoutLayoutStorageKey('local', 'v1'), '{broken-json');
    expect(loadBreakoutLayoutPref('local', 'v1', storage)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);

    storage.setItem(breakoutLayoutStorageKey('local', 'v1'), JSON.stringify(['not-an-object']));
    expect(loadBreakoutLayoutPref('local', 'v1', storage)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);

    const throwing: StorageLike = {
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
    expect(() =>
      saveBreakoutLayoutPref('local', 'v1', DEFAULT_BREAKOUT_LAYOUT_PREF, throwing),
    ).not.toThrow();
    expect(loadBreakoutLayoutPref('local', 'v1', throwing)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);
  });
});
