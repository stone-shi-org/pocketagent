import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  clampTerminalFontSize,
  getTerminalFontOverride,
  getTerminalFontSize,
  resolveInitialTerminalFontSize,
  setTerminalFontOverride,
  setTerminalFontSize,
  stepTerminalFontSize,
} from './terminal-font-pref.js';

/** A minimal in-memory stand-in for the real `localStorage`. */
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

describe('terminal font override preference', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('has no override until one is set', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(getTerminalFontOverride()).toBeNull();
  });

  it('remembers a font name once set', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    setTerminalFontOverride('MesloLGS NF');
    expect(getTerminalFontOverride()).toBe('MesloLGS NF');
  });

  it('trims surrounding whitespace', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    setTerminalFontOverride('  Fira Code  ');
    expect(getTerminalFontOverride()).toBe('Fira Code');
  });

  it('clears the override when set to blank, rather than storing an empty string', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    setTerminalFontOverride('MesloLGS NF');
    setTerminalFontOverride('   ');
    expect(getTerminalFontOverride()).toBeNull();
  });

  it('degrades to "no override" rather than throwing when storage is unavailable', () => {
    // No global `localStorage` at all — the situation this runs under in the
    // plain-Node test environment (and the same shape a browser's private
    // mode throwing on every access would take).
    vi.stubGlobal('localStorage', undefined);
    expect(() => setTerminalFontOverride('MesloLGS NF')).not.toThrow();
    expect(getTerminalFontOverride()).toBeNull();
  });
});

describe('terminal font size preference (PA-350)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clamps and steps font size strictly within min/max bounds', () => {
    expect(clampTerminalFontSize(4)).toBe(TERMINAL_FONT_SIZE_MIN);
    expect(clampTerminalFontSize(99)).toBe(TERMINAL_FONT_SIZE_MAX);
    expect(clampTerminalFontSize(15.6)).toBe(16);
    expect(stepTerminalFontSize(13, 1)).toBe(14);
    expect(stepTerminalFontSize(13, -1)).toBe(12);
    expect(stepTerminalFontSize(TERMINAL_FONT_SIZE_MAX, 1)).toBe(TERMINAL_FONT_SIZE_MAX);
    expect(stepTerminalFontSize(TERMINAL_FONT_SIZE_MIN, -1)).toBe(TERMINAL_FONT_SIZE_MIN);
  });

  it('persists clamped sizes in localStorage and falls back to viewport default when unset', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(getTerminalFontSize()).toBeNull();
    expect(resolveInitialTerminalFontSize(390)).toBe(12);
    expect(resolveInitialTerminalFontSize(1024)).toBe(13);

    expect(setTerminalFontSize(17)).toBe(17);
    expect(getTerminalFontSize()).toBe(17);
    expect(resolveInitialTerminalFontSize(390)).toBe(17);

    expect(setTerminalFontSize(999)).toBe(TERMINAL_FONT_SIZE_MAX);
    expect(getTerminalFontSize()).toBe(TERMINAL_FONT_SIZE_MAX);

    expect(setTerminalFontSize(null)).toBeNull();
    expect(getTerminalFontSize()).toBeNull();
  });

  it('degrades safely when localStorage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(setTerminalFontSize(18)).toBe(18);
    expect(getTerminalFontSize()).toBeNull();
    expect(resolveInitialTerminalFontSize(400)).toBe(12);
  });
});
