/**
 * Per-vault Notes split-view layout preferences stored in `localStorage`.
 *
 * Mirrors `outline-panel-pref.ts`: degrades silently when storage is unavailable
 * and clamps persisted split ratios on read so stale values never collapse a pane.
 */

export type SplitEditorMode = 'source' | 'live';
export type SplitEditorSide = 'left' | 'right';
export type SplitViewStorageScope = 'main' | 'breakout' | 'ink-breakout';

export interface SplitViewPref {
  open: boolean;
  /** Editor mode inside the split editor pane (`source` or `live`). */
  editorMode: SplitEditorMode;
  /** Which side renders the editor pane; the opposite side always renders Read preview. */
  editorSide: SplitEditorSide;
  /** Fraction of split container width allocated to the left pane (clamped 0.25..0.75). */
  ratio: number;
  /** When true, scrolling either pane aligns the companion pane via source-line anchors. */
  scrollSync: boolean;
}

export const SPLIT_VIEW_MIN_RATIO = 0.25;
export const SPLIT_VIEW_MAX_RATIO = 0.75;
export const SPLIT_VIEW_DEFAULT_RATIO = 0.5;
/** Minimum content-pane width (px) required to display side-by-side panes comfortably. */
export const SPLIT_VIEW_MIN_CONTAINER_WIDTH = 640;

export const DEFAULT_SPLIT_VIEW_PREF: SplitViewPref = {
  open: false,
  editorMode: 'source',
  editorSide: 'left',
  ratio: SPLIT_VIEW_DEFAULT_RATIO,
  scrollSync: true,
};

const PREF_KEY_PREFIX = 'pocketagent:vault-split-view:';

function prefKey(
  hostId: string,
  vaultId: string,
  scope: SplitViewStorageScope = 'main',
): string {
  const scopePart = scope === 'main' ? '' : `${scope}:`;
  return `${PREF_KEY_PREFIX}${scopePart}${hostId}:${vaultId}`;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_VIEW_DEFAULT_RATIO;
  const clamped = Math.min(SPLIT_VIEW_MAX_RATIO, Math.max(SPLIT_VIEW_MIN_RATIO, ratio));
  return Math.round(clamped * 1000) / 1000;
}

export function parseSplitViewPref(raw: string | null | undefined): SplitViewPref {
  if (!raw) return { ...DEFAULT_SPLIT_VIEW_PREF };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_SPLIT_VIEW_PREF };
    }
    const rec = parsed as Record<string, unknown>;
    return {
      open: rec.open === true,
      editorMode: rec.editorMode === 'live' ? 'live' : 'source',
      editorSide: rec.editorSide === 'right' ? 'right' : 'left',
      ratio: clampSplitRatio(typeof rec.ratio === 'number' ? rec.ratio : SPLIT_VIEW_DEFAULT_RATIO),
      scrollSync: rec.scrollSync !== false,
    };
  } catch {
    return { ...DEFAULT_SPLIT_VIEW_PREF };
  }
}

export function serializeSplitViewPref(pref: SplitViewPref): string {
  const payload: SplitViewPref = {
    open: Boolean(pref.open),
    editorMode: pref.editorMode === 'live' ? 'live' : 'source',
    editorSide: pref.editorSide === 'right' ? 'right' : 'left',
    ratio: clampSplitRatio(pref.ratio),
    scrollSync: Boolean(pref.scrollSync),
  };
  return JSON.stringify(payload);
}

export function loadSplitViewPref(
  hostId: string,
  vaultId: string,
  scope: SplitViewStorageScope = 'main',
): SplitViewPref {
  try {
    return parseSplitViewPref(localStorage.getItem(prefKey(hostId, vaultId, scope)));
  } catch {
    return { ...DEFAULT_SPLIT_VIEW_PREF };
  }
}

export function saveSplitViewPref(
  hostId: string,
  vaultId: string,
  pref: SplitViewPref,
  scope: SplitViewStorageScope = 'main',
): void {
  try {
    localStorage.setItem(prefKey(hostId, vaultId, scope), serializeSplitViewPref(pref));
  } catch {
    // Ignore quota / private-mode storage errors.
  }
}

/**
 * Transitions into Split view with smart defaults:
 * - From `live` or `source`, preserve that edit mode in the editor pane.
 * - From `read`, keep the user's preferred/last split `editorMode` (defaults to `source`).
 */
export function enterSplitPref(
  prev: SplitViewPref,
  currentSingleMode: 'read' | 'live' | 'source',
): SplitViewPref {
  return {
    ...prev,
    open: true,
    editorMode: currentSingleMode === 'read' ? prev.editorMode : currentSingleMode,
  };
}

/**
 * Swaps editor and preview sides while mirroring `ratio` so each pane keeps
 * its visual width after flipping left ↔ right.
 */
export function swapSplitSides(prev: SplitViewPref): SplitViewPref {
  return {
    ...prev,
    editorSide: prev.editorSide === 'left' ? 'right' : 'left',
    ratio: clampSplitRatio(1 - prev.ratio),
  };
}
