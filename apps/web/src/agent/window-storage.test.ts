import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWindowPref, removeWindowPref, writeWindowPref } from './window-storage.js';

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

describe('window-storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('isolates already-open windows from later edits in another window, including default-seeded state', () => {
    const sharedLocal = fakeStorage();
    const winASession = fakeStorage();
    const winBSession = fakeStorage();
    vi.stubGlobal('localStorage', sharedLocal);

    // Both windows open before any setting is saved; defaultSeed snapshots the initial default per window
    vi.stubGlobal('sessionStorage', winASession);
    expect(readWindowPref('k', '0')).toBeNull();
    vi.stubGlobal('sessionStorage', winBSession);
    expect(readWindowPref('k', '0')).toBeNull();

    // Window A changes the setting -> updates Window A sessionStorage + shared localStorage
    vi.stubGlobal('sessionStorage', winASession);
    writeWindowPref('k', '1');
    expect(readWindowPref('k', '0')).toBe('1');

    // Window B reloads -> reads its own seeded '0' instead of Window A's '1'
    vi.stubGlobal('sessionStorage', winBSession);
    expect(readWindowPref('k', '0')).toBe('0');

    // Brand-new Window C opens -> seeds from shared localStorage ('1')
    const winCSession = fakeStorage();
    vi.stubGlobal('sessionStorage', winCSession);
    expect(readWindowPref('k', '0')).toBe('1');
  });

  it('preserves explicit cleared values in sessionStorage even when removeLocal clears localStorage', () => {
    const sharedLocal = fakeStorage();
    const winASession = fakeStorage();
    const winBSession = fakeStorage();
    vi.stubGlobal('localStorage', sharedLocal);

    vi.stubGlobal('sessionStorage', winASession);
    writeWindowPref('k', '["A"]');

    // Window B seeds ["A"], then clears to []
    vi.stubGlobal('sessionStorage', winBSession);
    expect(readWindowPref('k', '[]')).toBe('["A"]');
    writeWindowPref('k', '[]', { removeLocal: true });
    expect(sharedLocal.getItem('k')).toBeNull();
    expect(readWindowPref('k', '[]')).toBe('[]');

    // Window A writes again -> Window B still stays at []
    vi.stubGlobal('sessionStorage', winASession);
    writeWindowPref('k', '["B"]');

    vi.stubGlobal('sessionStorage', winBSession);
    expect(readWindowPref('k', '[]')).toBe('[]');
  });

  it('removes keys cleanly and handles missing or throwing storage', () => {
    const sharedLocal = fakeStorage();
    const winSession = fakeStorage();
    vi.stubGlobal('localStorage', sharedLocal);
    vi.stubGlobal('sessionStorage', winSession);

    writeWindowPref('k', 'val');
    removeWindowPref('k');
    expect(sharedLocal.getItem('k')).toBeNull();
    expect(winSession.getItem('k')).toBeNull();

    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('sessionStorage', undefined);
    expect(() => writeWindowPref('k', 'val')).not.toThrow();
    expect(() => removeWindowPref('k')).not.toThrow();
    expect(readWindowPref('k', '0')).toBeNull();
  });
});
