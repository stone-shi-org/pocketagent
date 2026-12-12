import { beforeEach, describe, expect, it } from 'vitest';
import {
  clampOutlineHeight,
  clampOutlinePrefPosition,
  clampOutlineWidth,
  DEFAULT_OUTLINE_LEVEL_PREF,
  DEFAULT_OUTLINE_PANEL_PREF,
  DEFAULT_TOOLBAR_HEADING_DEPTH,
  loadOutlineLevelPref,
  loadOutlinePanelPref,
  loadToolbarHeadingDepth,
  OUTLINE_PANEL_DEFAULT_WIDTH,
  OUTLINE_PANEL_MAX_WIDTH,
  OUTLINE_PANEL_MIN_HEIGHT,
  OUTLINE_PANEL_MIN_WIDTH,
  parseOutlineLevelPref,
  parseOutlinePanelPref,
  parseToolbarHeadingDepth,
  saveOutlineLevelPref,
  saveOutlinePanelPref,
  saveToolbarHeadingDepth,
  subscribeToolbarHeadingDepth,
} from './outline-panel-pref.js';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe('outline-panel-pref (PA-204)', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('persists open/closed, docked/floating, collapsed, and position per vault', () => {
    expect(loadOutlinePanelPref('local', 'v1')).toEqual(DEFAULT_OUTLINE_PANEL_PREF);

    saveOutlinePanelPref('local', 'v1', {
      open: true,
      mode: 'floating',
      collapsed: true,
      x: 820,
      y: 120,
      width: 300,
      height: 480,
    });

    expect(loadOutlinePanelPref('local', 'v1')).toEqual({
      open: true,
      mode: 'floating',
      collapsed: true,
      x: 820,
      y: 120,
      width: 300,
      height: 480,
    });

    // Different vault or host stays isolated
    expect(loadOutlinePanelPref('local', 'v2')).toEqual(DEFAULT_OUTLINE_PANEL_PREF);
    expect(loadOutlinePanelPref('mac01', 'v1')).toEqual(DEFAULT_OUTLINE_PANEL_PREF);
    // Breakout scope persists independently from main app (PA-255)
    expect(loadOutlinePanelPref('local', 'v1', undefined, 'breakout')).toEqual(
      DEFAULT_OUTLINE_PANEL_PREF,
    );
    saveOutlinePanelPref(
      'local',
      'v1',
      {
        open: true,
        mode: 'docked',
        collapsed: false,
        x: 0,
        y: 0,
        width: 240,
        height: 360,
      },
      'breakout',
    );
    expect(loadOutlinePanelPref('local', 'v1', undefined, 'breakout').open).toBe(true);
    expect(loadOutlinePanelPref('local', 'v1', undefined, 'breakout').mode).toBe('docked');
    expect(loadOutlinePanelPref('local', 'v1').mode).toBe('floating');
  });

  it('clamps width, height, and floating coordinates within viewport bounds', () => {
    expect(clampOutlineWidth(50)).toBe(OUTLINE_PANEL_MIN_WIDTH);
    expect(clampOutlineWidth(900)).toBe(OUTLINE_PANEL_MAX_WIDTH);
    expect(clampOutlineWidth(Number.NaN)).toBe(OUTLINE_PANEL_DEFAULT_WIDTH);
    expect(clampOutlineHeight(50)).toBe(OUTLINE_PANEL_MIN_HEIGHT);

    const clamped = clampOutlinePrefPosition(
      {
        open: true,
        mode: 'floating',
        collapsed: false,
        x: 5000,
        y: -40,
        width: 260,
        height: 400,
      },
      { width: 1200, height: 800, topInset: 48 },
    );
    expect(clamped.x).toBe(1200 - 260 - 16);
    expect(clamped.y).toBe(48 + 16);
  });

  it('falls back safely on malformed JSON', () => {
    expect(parseOutlinePanelPref('{not-json')).toEqual(DEFAULT_OUTLINE_PANEL_PREF);
    expect(parseOutlinePanelPref('[]')).toEqual(DEFAULT_OUTLINE_PANEL_PREF);
    expect(parseOutlinePanelPref(null)).toEqual(DEFAULT_OUTLINE_PANEL_PREF);
  });

  it('persists global Outline heading-level preference per host and falls back safely on invalid values (PA-256)', () => {
    expect(loadOutlineLevelPref('local')).toBe(DEFAULT_OUTLINE_LEVEL_PREF);

    saveOutlineLevelPref('local', 2);
    expect(loadOutlineLevelPref('local')).toBe(2);
    // Isolated per host
    expect(loadOutlineLevelPref('mac01')).toBe('all');

    saveOutlineLevelPref('mac01', 3);
    expect(loadOutlineLevelPref('local')).toBe(2);
    expect(loadOutlineLevelPref('mac01')).toBe(3);

    saveOutlineLevelPref('local', 'all');
    expect(loadOutlineLevelPref('local')).toBe('all');

    expect(parseOutlineLevelPref('1')).toBe(1);
    expect(parseOutlineLevelPref('6')).toBe(6);
    expect(parseOutlineLevelPref('all')).toBe('all');
    expect(parseOutlineLevelPref('0')).toBe('all');
    expect(parseOutlineLevelPref('7')).toBe('all');
    expect(parseOutlineLevelPref('invalid')).toBe('all');
    expect(parseOutlineLevelPref(null)).toBe('all');
  });

  it('persists note toolbar heading depth (L1/L2/L3) across loads and broadcasts to subscribers', () => {
    expect(loadToolbarHeadingDepth()).toBe(DEFAULT_TOOLBAR_HEADING_DEPTH);
    const seen: number[] = [];
    const unsubscribe = subscribeToolbarHeadingDepth((d) => seen.push(d));

    saveToolbarHeadingDepth(1);
    expect(loadToolbarHeadingDepth()).toBe(1);
    expect(seen).toEqual([1]);

    saveToolbarHeadingDepth(3);
    expect(loadToolbarHeadingDepth()).toBe(3);
    expect(seen).toEqual([1, 3]);

    saveToolbarHeadingDepth(2);
    expect(loadToolbarHeadingDepth()).toBe(2);
    expect(seen).toEqual([1, 3, 2]);

    unsubscribe();
    saveToolbarHeadingDepth(3);
    expect(seen).toEqual([1, 3, 2]);

    expect(parseToolbarHeadingDepth('1')).toBe(1);
    expect(parseToolbarHeadingDepth('2')).toBe(2);
    expect(parseToolbarHeadingDepth('3')).toBe(3);
    expect(parseToolbarHeadingDepth('4')).toBe(2);
    expect(parseToolbarHeadingDepth('invalid')).toBe(2);
    expect(parseToolbarHeadingDepth(null)).toBe(2);
  });
});
