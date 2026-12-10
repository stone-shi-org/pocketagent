/**
 * PA-255: Per-(hostId, vaultId) layout persistence for Notes breakout windows.
 *
 * Stored under its own `breakout:<hostId>:<vaultId>` key namespace so resizing
 * the tree, collapsing it, or toggling Zen mode inside a breakout window never
 * alters the main app's sidebar or layout preferences.
 */

import { DEFAULT_HOST_ID } from '../api/host.js';
import type { StorageLike } from './unsaved-guard.js';

export interface BreakoutLayoutPref {
  treeWidth: number;
  treeCollapsed: boolean;
  zen: boolean;
}

export const DEFAULT_BREAKOUT_TREE_WIDTH = 260;
export const MIN_BREAKOUT_TREE_WIDTH = 180;
export const MAX_BREAKOUT_TREE_WIDTH = 480;

export const DEFAULT_BREAKOUT_LAYOUT_PREF: BreakoutLayoutPref = {
  treeWidth: DEFAULT_BREAKOUT_TREE_WIDTH,
  treeCollapsed: false,
  zen: false,
};

const KEY_PREFIX = 'pocketagent:breakout:';

export function breakoutLayoutStorageKey(hostId: string, vaultId: string): string {
  const effectiveHost = hostId || DEFAULT_HOST_ID;
  return `${KEY_PREFIX}${encodeURIComponent(effectiveHost)}:${encodeURIComponent(vaultId)}`;
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function clampBreakoutTreeWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_BREAKOUT_TREE_WIDTH;
  return Math.round(Math.max(MIN_BREAKOUT_TREE_WIDTH, Math.min(MAX_BREAKOUT_TREE_WIDTH, width)));
}

export function parseBreakoutLayoutPref(raw: string | null | undefined): BreakoutLayoutPref {
  if (!raw) return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
    }
    const rec = parsed as Record<string, unknown>;
    return {
      treeWidth: clampBreakoutTreeWidth(
        typeof rec.treeWidth === 'number' ? rec.treeWidth : DEFAULT_BREAKOUT_TREE_WIDTH,
      ),
      treeCollapsed: rec.treeCollapsed === true,
      zen: rec.zen === true,
    };
  } catch {
    return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  }
}

export function serializeBreakoutLayoutPref(pref: BreakoutLayoutPref): string {
  return JSON.stringify({
    treeWidth: clampBreakoutTreeWidth(pref.treeWidth),
    treeCollapsed: Boolean(pref.treeCollapsed),
    zen: Boolean(pref.zen),
  });
}

export function loadBreakoutLayoutPref(
  hostId: string,
  vaultId: string,
  storage: StorageLike | null = defaultLocalStorage(),
): BreakoutLayoutPref {
  if (!storage || !vaultId) return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  try {
    return parseBreakoutLayoutPref(storage.getItem(breakoutLayoutStorageKey(hostId, vaultId)));
  } catch {
    return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  }
}

export function saveBreakoutLayoutPref(
  hostId: string,
  vaultId: string,
  pref: BreakoutLayoutPref,
  storage: StorageLike | null = defaultLocalStorage(),
): void {
  if (!storage || !vaultId) return;
  try {
    storage.setItem(breakoutLayoutStorageKey(hostId, vaultId), serializeBreakoutLayoutPref(pref));
  } catch {
    /* private browsing or quota full — best effort only */
  }
}

/**
 * Toggles the breakout file tree (`Cmd/Ctrl+\`).
 *
 * When currently in Zen mode, asking to toggle the tree exits Zen and makes
 * the tree visible rather than silently flipping a hidden boolean.
 */
export function toggleBreakoutTree(pref: BreakoutLayoutPref): BreakoutLayoutPref {
  if (pref.zen) {
    return { ...pref, zen: false, treeCollapsed: false };
  }
  return { ...pref, treeCollapsed: !pref.treeCollapsed };
}

/**
 * Toggles Zen mode (`Cmd/Ctrl+Shift+\`), hiding the file tree and tab strip
 * while remembering the underlying `treeCollapsed` preference for when Zen exits.
 */
export function toggleBreakoutZen(pref: BreakoutLayoutPref): BreakoutLayoutPref {
  return { ...pref, zen: !pref.zen };
}
