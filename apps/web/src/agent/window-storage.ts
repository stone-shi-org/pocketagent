/**
 * Per-window preference persistence helper (`sessionStorage` primary +
 * `localStorage` initial seed).
 *
 * Keeps live workspace chrome (left sidebar width/collapse/floating state,
 * sidebar trees/filters, vault folder trees, breakout left tree) isolated per
 * Chrome window/tab across reloads and remounts, while still seeding brand-new
 * windows from the user's most recent preference in `localStorage`.
 */

import type { StorageLike } from '../notes/unsaved-guard.js';

function getSessionStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function getLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Reads `key` from per-window `sessionStorage` first. When absent in this
 * window, falls back to shared `localStorage` and seeds `sessionStorage`
 * (using `defaultSeed` when `localStorage` also has no entry) so subsequent
 * edits in another browser window never overwrite this window's state.
 */
export function readWindowPref(key: string, defaultSeed?: string): string | null {
  const ss = getSessionStorage();
  if (ss) {
    try {
      const windowRaw = ss.getItem(key);
      if (windowRaw !== null) return windowRaw;
    } catch {
      /* ignore sessionStorage read errors */
    }
  }
  const ls = getLocalStorage();
  let seedRaw: string | null = null;
  if (ls) {
    try {
      seedRaw = ls.getItem(key);
    } catch {
      seedRaw = null;
    }
  }
  const toSeed = seedRaw ?? defaultSeed ?? null;
  if (ss && toSeed !== null) {
    try {
      ss.setItem(key, toSeed);
    } catch {
      /* best effort */
    }
  }
  return seedRaw;
}

/**
 * Writes `value` to per-window `sessionStorage` and mirrors it to `localStorage`
 * (or removes from `localStorage` when `options.removeLocal` is true) so new
 * windows seed from the latest value while open windows stay independent.
 */
export function writeWindowPref(
  key: string,
  value: string,
  options?: { removeLocal?: boolean },
): void {
  const ss = getSessionStorage();
  if (ss) {
    try {
      ss.setItem(key, value);
    } catch {
      /* private browsing or quota full — best effort only */
    }
  }
  const ls = getLocalStorage();
  if (ls) {
    try {
      if (options?.removeLocal) ls.removeItem(key);
      else ls.setItem(key, value);
    } catch {
      /* private browsing or quota full — best effort only */
    }
  }
}

/** Removes `key` from both `sessionStorage` and `localStorage`. */
export function removeWindowPref(key: string): void {
  try {
    getSessionStorage()?.removeItem(key);
  } catch {
    /* best effort */
  }
  try {
    getLocalStorage()?.removeItem(key);
  } catch {
    /* best effort */
  }
}
