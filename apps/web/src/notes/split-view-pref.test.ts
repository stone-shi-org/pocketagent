import { describe, expect, it, vi } from 'vitest';
import {
  clampSplitRatio,
  DEFAULT_SPLIT_VIEW_PREF,
  enterSplitPref,
  loadSplitViewPref,
  parseSplitViewPref,
  saveSplitViewPref,
  serializeSplitViewPref,
  SPLIT_VIEW_DEFAULT_RATIO,
  SPLIT_VIEW_MAX_RATIO,
  SPLIT_VIEW_MIN_RATIO,
  swapSplitSides,
} from './split-view-pref.js';

describe('split-view-pref', () => {
  it('clamps split ratio within bounds and handles non-finite numbers', () => {
    expect(clampSplitRatio(0.1)).toBe(SPLIT_VIEW_MIN_RATIO);
    expect(clampSplitRatio(0.95)).toBe(SPLIT_VIEW_MAX_RATIO);
    expect(clampSplitRatio(0.5)).toBe(0.5);
    expect(clampSplitRatio(0.333333)).toBe(0.333);
    expect(clampSplitRatio(Number.NaN)).toBe(SPLIT_VIEW_DEFAULT_RATIO);
    expect(clampSplitRatio(Number.POSITIVE_INFINITY)).toBe(SPLIT_VIEW_DEFAULT_RATIO);
  });

  it('parses defaults on missing or invalid JSON and sanitizes valid fields', () => {
    expect(parseSplitViewPref(null)).toEqual(DEFAULT_SPLIT_VIEW_PREF);
    expect(parseSplitViewPref('')).toEqual(DEFAULT_SPLIT_VIEW_PREF);
    expect(parseSplitViewPref('not-json')).toEqual(DEFAULT_SPLIT_VIEW_PREF);
    expect(parseSplitViewPref('[]')).toEqual(DEFAULT_SPLIT_VIEW_PREF);

    expect(
      parseSplitViewPref(
        JSON.stringify({
          open: true,
          editorMode: 'live',
          editorSide: 'right',
          ratio: 0.62,
          scrollSync: false,
        }),
      ),
    ).toEqual({
      open: true,
      editorMode: 'live',
      editorSide: 'right',
      ratio: 0.62,
      scrollSync: false,
    });

    expect(
      parseSplitViewPref(
        JSON.stringify({
          open: 'yes',
          editorMode: 'unknown',
          editorSide: 'top',
          ratio: 5,
        }),
      ),
    ).toEqual({
      open: false,
      editorMode: 'source',
      editorSide: 'left',
      ratio: SPLIT_VIEW_MAX_RATIO,
      scrollSync: true,
    });
  });

  it('round-trips through localStorage scoped by host, vault, and breakout', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    vi.stubGlobal('localStorage', mockStorage);
    try {
      const pref = {
        open: true,
        editorMode: 'live' as const,
        editorSide: 'right' as const,
        ratio: 0.4,
        scrollSync: false,
      };
      saveSplitViewPref('local', 'vault-1', pref, 'main');
      expect(loadSplitViewPref('local', 'vault-1', 'main')).toEqual(pref);
      expect(loadSplitViewPref('local', 'vault-1', 'breakout')).toEqual(DEFAULT_SPLIT_VIEW_PREF);
      expect(serializeSplitViewPref(pref)).toContain('"editorMode":"live"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('enterSplitPref preserves active edit mode or falls back to stored editorMode from Read', () => {
    expect(enterSplitPref(DEFAULT_SPLIT_VIEW_PREF, 'read')).toEqual({
      ...DEFAULT_SPLIT_VIEW_PREF,
      open: true,
      editorMode: 'source',
    });
    expect(enterSplitPref({ ...DEFAULT_SPLIT_VIEW_PREF, editorMode: 'live' }, 'read')).toEqual({
      ...DEFAULT_SPLIT_VIEW_PREF,
      open: true,
      editorMode: 'live',
    });
    expect(enterSplitPref(DEFAULT_SPLIT_VIEW_PREF, 'live')).toEqual({
      ...DEFAULT_SPLIT_VIEW_PREF,
      open: true,
      editorMode: 'live',
    });
    expect(enterSplitPref({ ...DEFAULT_SPLIT_VIEW_PREF, editorMode: 'live' }, 'source')).toEqual({
      ...DEFAULT_SPLIT_VIEW_PREF,
      open: true,
      editorMode: 'source',
    });
  });

  it('swapSplitSides flips side and mirrors ratio', () => {
    const swapped = swapSplitSides({
      open: true,
      editorMode: 'source',
      editorSide: 'left',
      ratio: 0.35,
      scrollSync: true,
    });
    expect(swapped.editorSide).toBe('right');
    expect(swapped.ratio).toBe(0.65);

    const swappedBack = swapSplitSides(swapped);
    expect(swappedBack.editorSide).toBe('left');
    expect(swappedBack.ratio).toBe(0.35);
  });
});
