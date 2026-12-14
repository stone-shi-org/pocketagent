import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampFloatingSidebarPos,
  defaultFloatingSidebarPos,
  FLOATING_SIDEBAR_IDLE_MS,
  FLOATING_SIDEBAR_MARGIN,
  FLOATING_SIDEBAR_STORAGE_KEY,
  getFloatingSidebarMinimizedPref,
  loadFloatingSidebarPos,
  saveFloatingSidebarPos,
  setFloatingSidebarMinimizedPref,
} from './floating-sidebar-pref.js';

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

describe('floating-sidebar-pref (PA-219)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('computes default position below tab bar and clear of host rail', () => {
    expect(defaultFloatingSidebarPos({ topInset: 38, railWidth: 56 })).toEqual({
      x: 56 + FLOATING_SIDEBAR_MARGIN,
      y: 38 + FLOATING_SIDEBAR_MARGIN,
    });
  });

  it('clamps out-of-bounds positions inside viewport bounds', () => {
    const bounds = { width: 1000, height: 700, topInset: 40, margin: 12 };
    const size = { width: 248, height: 280 };
    expect(clampFloatingSidebarPos({ x: -100, y: 0 }, size, bounds)).toEqual({ x: 12, y: 52 });
    expect(clampFloatingSidebarPos({ x: 2000, y: 2000 }, size, bounds)).toEqual({
      x: 740,
      y: 408,
    });
  });

  it('persists and clamps loaded positions, falling back on malformed JSON', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);
    const bounds = { width: 1200, height: 800, topInset: 36, margin: 12 };
    const size = { width: 248, height: 280 };

    saveFloatingSidebarPos({ x: 420.4, y: 180.6 });
    expect(loadFloatingSidebarPos(bounds, size)).toEqual({ x: 420, y: 181 });

    storage.setItem(FLOATING_SIDEBAR_STORAGE_KEY, '{bad-json');
    expect(loadFloatingSidebarPos(bounds, size, { railWidth: 56 })).toEqual({ x: 68, y: 48 });
  });

  it('persists minimized state and defines a 10s idle translucency timeout', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(FLOATING_SIDEBAR_IDLE_MS).toBe(10_000);
    expect(getFloatingSidebarMinimizedPref()).toBe(false);
    setFloatingSidebarMinimizedPref(true);
    expect(getFloatingSidebarMinimizedPref()).toBe(true);
    setFloatingSidebarMinimizedPref(false);
    expect(getFloatingSidebarMinimizedPref()).toBe(false);
  });

  it('isolates floating sidebar position and minimized state per browser window', () => {
    const sharedLocal = fakeStorage();
    const winASession = fakeStorage();
    const winBSession = fakeStorage();
    const bounds = { width: 1200, height: 800, topInset: 36, margin: 12 };
    const size = { width: 248, height: 280 };
    vi.stubGlobal('localStorage', sharedLocal);

    vi.stubGlobal('sessionStorage', winASession);
    saveFloatingSidebarPos({ x: 300, y: 120 });
    setFloatingSidebarMinimizedPref(false);

    vi.stubGlobal('sessionStorage', winBSession);
    expect(loadFloatingSidebarPos(bounds, size)).toEqual({ x: 300, y: 120 });
    expect(getFloatingSidebarMinimizedPref()).toBe(false);
    saveFloatingSidebarPos({ x: 640, y: 260 });
    setFloatingSidebarMinimizedPref(true);

    // Window A keeps its own position & visible state
    vi.stubGlobal('sessionStorage', winASession);
    expect(loadFloatingSidebarPos(bounds, size)).toEqual({ x: 300, y: 120 });
    expect(getFloatingSidebarMinimizedPref()).toBe(false);
  });
});
