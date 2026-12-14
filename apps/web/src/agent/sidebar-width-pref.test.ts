import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampSidebarWidth,
  COMPACT_SIDEBAR_THRESHOLD,
  DEFAULT_SIDEBAR_WIDTH,
  getSidebarCollapsedPref,
  getSidebarWidthPref,
  isCompactSidebarWidth,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  setSidebarCollapsedPref,
  setSidebarWidthPref,
  shouldCollapseSidebarOnDrag,
  SIDEBAR_COLLAPSE_THRESHOLD,
} from './sidebar-width-pref.js';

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

describe('sidebar width preference', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clamps width to min and max boundaries', () => {
    expect(clampSidebarWidth(100)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(250)).toBe(250);
    expect(clampSidebarWidth(1000)).toBe(MAX_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(Number.NaN)).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  it('returns default width when unset', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(getSidebarWidthPref()).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  it('saves and reads preferred sidebar width', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    setSidebarWidthPref(400);
    expect(getSidebarWidthPref()).toBe(400);
  });

  it('clamps saved width upon reading', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    setSidebarWidthPref(150);
    expect(getSidebarWidthPref()).toBe(MIN_SIDEBAR_WIDTH);
    setSidebarWidthPref(800);
    expect(getSidebarWidthPref()).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('handles unavailable localStorage gracefully', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => setSidebarWidthPref(350)).not.toThrow();
    expect(getSidebarWidthPref()).toBe(DEFAULT_SIDEBAR_WIDTH);
    expect(() => setSidebarCollapsedPref(true)).not.toThrow();
    expect(getSidebarCollapsedPref()).toBe(false);
  });

  it('detects snap-collapse threshold when dragging far left', () => {
    expect(shouldCollapseSidebarOnDrag(SIDEBAR_COLLAPSE_THRESHOLD - 1)).toBe(true);
    expect(shouldCollapseSidebarOnDrag(0)).toBe(true);
    expect(shouldCollapseSidebarOnDrag(SIDEBAR_COLLAPSE_THRESHOLD)).toBe(false);
    expect(shouldCollapseSidebarOnDrag(MIN_SIDEBAR_WIDTH)).toBe(false);
    expect(shouldCollapseSidebarOnDrag(Number.NaN)).toBe(false);
  });

  it('detects compact sidebar width threshold for tighter margins', () => {
    expect(isCompactSidebarWidth(MIN_SIDEBAR_WIDTH)).toBe(true);
    expect(isCompactSidebarWidth(COMPACT_SIDEBAR_THRESHOLD)).toBe(true);
    expect(isCompactSidebarWidth(COMPACT_SIDEBAR_THRESHOLD + 1)).toBe(false);
    expect(isCompactSidebarWidth(DEFAULT_SIDEBAR_WIDTH)).toBe(false);
    expect(isCompactSidebarWidth(Number.NaN)).toBe(false);
  });

  it('persists collapsed preference in localStorage', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(getSidebarCollapsedPref()).toBe(false);
    setSidebarCollapsedPref(true);
    expect(getSidebarCollapsedPref()).toBe(true);
    setSidebarCollapsedPref(false);
    expect(getSidebarCollapsedPref()).toBe(false);
  });

  it('isolates sidebar width and collapsed state per browser window via sessionStorage', () => {
    const sharedLocal = fakeStorage();
    const winASession = fakeStorage();
    const winBSession = fakeStorage();
    vi.stubGlobal('localStorage', sharedLocal);

    // Window A sets wide docked sidebar
    vi.stubGlobal('sessionStorage', winASession);
    setSidebarWidthPref(440);
    setSidebarCollapsedPref(false);

    // Brand-new Window B seeds from Window A's localStorage snapshot
    vi.stubGlobal('sessionStorage', winBSession);
    expect(getSidebarWidthPref()).toBe(440);
    expect(getSidebarCollapsedPref()).toBe(false);

    // Window B narrows and collapses its sidebar
    setSidebarWidthPref(210);
    setSidebarCollapsedPref(true);

    // Window A reloads and keeps its own docked 440px sidebar
    vi.stubGlobal('sessionStorage', winASession);
    expect(getSidebarWidthPref()).toBe(440);
    expect(getSidebarCollapsedPref()).toBe(false);

    // Window B reloads and keeps its own collapsed 210px sidebar
    vi.stubGlobal('sessionStorage', winBSession);
    expect(getSidebarWidthPref()).toBe(210);
    expect(getSidebarCollapsedPref()).toBe(true);
  });
});
