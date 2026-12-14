import { DEFAULT_HOST_ID } from '../api/host.js';
import { clampPosition, type ViewportBounds } from './floating-panel.js';

/**
 * PA-204 (Notes v2): Per-vault Outline panel UI preferences stored in `localStorage`.
 *
 * Mirrors `chat-panel-pref.ts` — degrades silently when storage is unavailable
 * (private browsing, SSR/test mocks) and clamps persisted dimensions/positions on read.
 */

export type OutlineDockMode = 'docked' | 'floating';

export interface OutlinePanelPref {
  open: boolean;
  mode: OutlineDockMode;
  /** When floating, collapses the body down to a compact movable header pill. */
  collapsed: boolean;
  /** Viewport left (px) for the floating panel once dragged by the user. */
  x?: number;
  /** Viewport top (px) for the floating panel once dragged by the user. */
  y?: number;
  /** Panel width in px (used for both docked right column and floating box). */
  width: number;
  /** Panel max/explicit height in px when floating. */
  height: number;
}

export const OUTLINE_PANEL_MIN_WIDTH = 200;
export const OUTLINE_PANEL_MAX_WIDTH = 420;
export const OUTLINE_PANEL_DEFAULT_WIDTH = 264;

export const OUTLINE_PANEL_MIN_HEIGHT = 180;
export const OUTLINE_PANEL_DEFAULT_HEIGHT = 440;
export const OUTLINE_FLOATING_MARGIN = 16;

const PREF_KEY_PREFIX = 'pocketagent:vault-outline:';
const LEVEL_PREF_KEY_PREFIX = 'pocketagent:outline-level:';

/** PA-256: Persisted Outline heading-level selector choice (`1..6` or `'all'`). */
export type OutlineHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
export type OutlineLevelPref = OutlineHeadingLevel | 'all';

export const DEFAULT_OUTLINE_LEVEL_PREF: OutlineLevelPref = 'all';

export const DEFAULT_OUTLINE_PANEL_PREF: OutlinePanelPref = {
  open: false,
  mode: 'docked',
  collapsed: false,
  width: OUTLINE_PANEL_DEFAULT_WIDTH,
  height: OUTLINE_PANEL_DEFAULT_HEIGHT,
};

export type OutlinePanelStorageScope = 'main' | 'breakout' | 'ink-breakout';

function prefKey(
  hostId: string,
  vaultId: string,
  scope: OutlinePanelStorageScope = 'main',
): string {
  const scopePart = scope === 'main' ? '' : `${scope}:`;
  return `${PREF_KEY_PREFIX}${scopePart}${hostId}:${vaultId}`;
}

export function clampOutlineWidth(width: number): number {
  if (!Number.isFinite(width)) return OUTLINE_PANEL_DEFAULT_WIDTH;
  return Math.round(Math.min(OUTLINE_PANEL_MAX_WIDTH, Math.max(OUTLINE_PANEL_MIN_WIDTH, width)));
}

export function clampOutlineHeight(height: number, maxHeight = 900): number {
  if (!Number.isFinite(height)) return OUTLINE_PANEL_DEFAULT_HEIGHT;
  const upper = Math.max(OUTLINE_PANEL_MIN_HEIGHT, maxHeight);
  return Math.round(Math.min(upper, Math.max(OUTLINE_PANEL_MIN_HEIGHT, height)));
}

export function clampOutlinePrefPosition(
  pref: OutlinePanelPref,
  bounds: ViewportBounds,
): OutlinePanelPref {
  if (typeof pref.x !== 'number' || typeof pref.y !== 'number') return pref;
  const itemHeight = pref.collapsed ? 42 : pref.height;
  const clamped = clampPosition(pref.x, pref.y, pref.width, itemHeight, {
    ...bounds,
    margin: bounds.margin ?? OUTLINE_FLOATING_MARGIN,
  });
  if (clamped.x === pref.x && clamped.y === pref.y) return pref;
  return { ...pref, x: clamped.x, y: clamped.y };
}

export function parseOutlinePanelPref(
  raw: string | null | undefined,
  bounds?: ViewportBounds,
): OutlinePanelPref {
  if (!raw) return { ...DEFAULT_OUTLINE_PANEL_PREF };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_OUTLINE_PANEL_PREF };
    }
    const rec = parsed as Record<string, unknown>;
    const maxH = bounds
      ? Math.max(OUTLINE_PANEL_MIN_HEIGHT, bounds.height - (bounds.topInset ?? 0) - 2 * OUTLINE_FLOATING_MARGIN)
      : 900;
    const base: OutlinePanelPref = {
      open: rec.open === true,
      mode: rec.mode === 'floating' ? 'floating' : 'docked',
      collapsed: rec.collapsed === true,
      width: clampOutlineWidth(typeof rec.width === 'number' ? rec.width : OUTLINE_PANEL_DEFAULT_WIDTH),
      height: clampOutlineHeight(
        typeof rec.height === 'number' ? rec.height : OUTLINE_PANEL_DEFAULT_HEIGHT,
        maxH,
      ),
    };
    if (
      typeof rec.x === 'number' &&
      Number.isFinite(rec.x) &&
      typeof rec.y === 'number' &&
      Number.isFinite(rec.y)
    ) {
      base.x = Math.round(rec.x);
      base.y = Math.round(rec.y);
      return bounds ? clampOutlinePrefPosition(base, bounds) : base;
    }
    return base;
  } catch {
    return { ...DEFAULT_OUTLINE_PANEL_PREF };
  }
}

export function serializeOutlinePanelPref(pref: OutlinePanelPref): string {
  const payload: OutlinePanelPref = {
    open: Boolean(pref.open),
    mode: pref.mode === 'floating' ? 'floating' : 'docked',
    collapsed: Boolean(pref.collapsed),
    width: clampOutlineWidth(pref.width),
    height: clampOutlineHeight(pref.height),
  };
  if (
    typeof pref.x === 'number' &&
    Number.isFinite(pref.x) &&
    typeof pref.y === 'number' &&
    Number.isFinite(pref.y)
  ) {
    payload.x = Math.round(pref.x);
    payload.y = Math.round(pref.y);
  }
  return JSON.stringify(payload);
}

export function loadOutlinePanelPref(
  hostId: string,
  vaultId: string,
  bounds?: ViewportBounds,
  scope: OutlinePanelStorageScope = 'main',
): OutlinePanelPref {
  try {
    return parseOutlinePanelPref(localStorage.getItem(prefKey(hostId, vaultId, scope)), bounds);
  } catch {
    return { ...DEFAULT_OUTLINE_PANEL_PREF };
  }
}

export function saveOutlinePanelPref(
  hostId: string,
  vaultId: string,
  pref: OutlinePanelPref,
  scope: OutlinePanelStorageScope = 'main',
): void {
  try {
    localStorage.setItem(prefKey(hostId, vaultId, scope), serializeOutlinePanelPref(pref));
  } catch {
    /* private browsing */
  }
}

function levelPrefKey(hostId: string): string {
  return `${LEVEL_PREF_KEY_PREFIX}${hostId || DEFAULT_HOST_ID}`;
}

export function parseOutlineLevelPref(raw: string | null | undefined): OutlineLevelPref {
  if (!raw) return DEFAULT_OUTLINE_LEVEL_PREF;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'all') return 'all';
  if (/^[1-6]$/.test(trimmed)) {
    return Number(trimmed) as OutlineHeadingLevel;
  }
  return DEFAULT_OUTLINE_LEVEL_PREF;
}

/**
 * PA-256: Loads the global per-host Outline heading-level selector choice
 * (`1..6` or `'all'`). Applies across all notes and vaults on the same host.
 */
export function loadOutlineLevelPref(hostId: string): OutlineLevelPref {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_OUTLINE_LEVEL_PREF;
    return parseOutlineLevelPref(localStorage.getItem(levelPrefKey(hostId)));
  } catch {
    return DEFAULT_OUTLINE_LEVEL_PREF;
  }
}

/**
 * PA-256: Saves the global per-host Outline heading-level selector choice.
 * Only updated when the user explicitly selects a level button (`H1`..`H6` / `All`),
 * never overwritten by fallback display or manual individual heading folds.
 */
export function saveOutlineLevelPref(hostId: string, level: OutlineLevelPref): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(levelPrefKey(hostId), String(level));
  } catch {
    /* private browsing */
  }
}

export type ToolbarHeadingDepth = 1 | 2 | 3;

export const DEFAULT_TOOLBAR_HEADING_DEPTH: ToolbarHeadingDepth = 2;
const TOOLBAR_DEPTH_PREF_KEY = 'pocketagent:note-toolbar-depth:v1';
const toolbarDepthListeners = new Set<(depth: ToolbarHeadingDepth) => void>();

export function parseToolbarHeadingDepth(raw: string | null | undefined): ToolbarHeadingDepth {
  const trimmed = raw?.trim();
  if (trimmed === '1') return 1;
  if (trimmed === '2') return 2;
  if (trimmed === '3') return 3;
  return DEFAULT_TOOLBAR_HEADING_DEPTH;
}

/**
 * Loads the persisted note toolbar heading depth (`1` = L1 only, `2` = L1+L2 default, `3` = L1+L2+L3).
 */
export function loadToolbarHeadingDepth(): ToolbarHeadingDepth {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_TOOLBAR_HEADING_DEPTH;
    return parseToolbarHeadingDepth(localStorage.getItem(TOOLBAR_DEPTH_PREF_KEY));
  } catch {
    return DEFAULT_TOOLBAR_HEADING_DEPTH;
  }
}

/**
 * Persists the note toolbar heading depth and notifies all mounted note views
 * in the current window so switching vaults or tabs never shows a stale value.
 */
export function saveToolbarHeadingDepth(depth: ToolbarHeadingDepth): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TOOLBAR_DEPTH_PREF_KEY, String(depth));
    }
  } catch {
    /* private browsing */
  }
  for (const listener of toolbarDepthListeners) {
    listener(depth);
  }
}

/**
 * Subscribes to toolbar heading-depth changes across both mounted vault tabs in
 * the same window and other browser windows/tabs (e.g. breakout windows).
 */
export function subscribeToolbarHeadingDepth(
  listener: (depth: ToolbarHeadingDepth) => void,
): () => void {
  toolbarDepthListeners.add(listener);
  const onStorage = (e: StorageEvent): void => {
    if (e.key === TOOLBAR_DEPTH_PREF_KEY) {
      listener(parseToolbarHeadingDepth(e.newValue));
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    toolbarDepthListeners.delete(listener);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}
