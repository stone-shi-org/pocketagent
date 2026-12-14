import { readWindowPref, writeWindowPref } from './window-storage.js';

/**
 * Remembers the user's preferred sidebar width and collapsed state in the
 * desktop environment.
 *
 * Stored per browser window in `sessionStorage` so multiple Chrome windows
 * open to the same PocketAgent keep independent left-panel widths and
 * docked/collapsed states across reloads, while `localStorage` serves as the
 * initial seed for brand-new windows.
 */

export const DEFAULT_SIDEBAR_WIDTH = 312;
export const MIN_SIDEBAR_WIDTH = 176;
export const MAX_SIDEBAR_WIDTH = 600;
/** Width at or below which the docked sidebar switches to tighter horizontal margins. */
export const COMPACT_SIDEBAR_THRESHOLD = 248;
/** Dragging the sidebar resizer narrower than this collapses into the floating panel (PA-219). */
export const SIDEBAR_COLLAPSE_THRESHOLD = 152;

const KEY = 'pocketagent:desktop-sidebar-width';
const COLLAPSED_KEY = 'pocketagent:desktop-sidebar-collapsed';

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(width)));
}

export function shouldCollapseSidebarOnDrag(draggedWidth: number): boolean {
  return Number.isFinite(draggedWidth) && draggedWidth < SIDEBAR_COLLAPSE_THRESHOLD;
}

export function isCompactSidebarWidth(width: number): boolean {
  return Number.isFinite(width) && width <= COMPACT_SIDEBAR_THRESHOLD;
}

export function getSidebarWidthPref(): number {
  const raw = readWindowPref(KEY, String(DEFAULT_SIDEBAR_WIDTH));
  if (!raw) return DEFAULT_SIDEBAR_WIDTH;
  const parsed = Number.parseInt(raw, 10);
  return clampSidebarWidth(parsed);
}

export function setSidebarWidthPref(width: number): void {
  const clamped = clampSidebarWidth(width);
  writeWindowPref(KEY, clamped.toString());
}

export function getSidebarCollapsedPref(): boolean {
  return readWindowPref(COLLAPSED_KEY, '0') === '1';
}

export function setSidebarCollapsedPref(collapsed: boolean): void {
  writeWindowPref(COLLAPSED_KEY, collapsed ? '1' : '0', { removeLocal: !collapsed });
}
