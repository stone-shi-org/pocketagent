import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  getLayoutModePref,
  resolveIsDesktop,
  setLayoutModePref,
  subscribeLayoutModePref,
  type LayoutModeOverride,
} from '../agent/layout-mode-pref.js';

/**
 * Layout decisions, made from what the browser can actually do — with an
 * optional per-browser override (`Auto | Desktop | Mobile`).
 *
 * Deliberately not user-agent sniffing. UA strings lie by design — every
 * browser claims to be several others — the platform parts are being frozen in
 * favour of Client Hints, and none of it answers the question that matters
 * anyway: two side-by-side laptop windows (~640–756px wide, `pointer: fine`)
 * want desktop tabs and CodeMirror live preview with a collapsed floating
 * sidebar, whereas a phone (`pointer: coarse`, short side < 700px) wants the
 * single-pane touch layout, and an iPad wants the desktop one.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => read(query));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = (): void => setMatches(list.matches);
    // Re-read on subscribe: the query can have changed between render and
    // effect, and a resize during that window would otherwise be missed.
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);

  return matches;
}

/**
 * Desktop shell & editor eligibility:
 *
 * - `pointer: fine` (laptop / desktop with mouse or trackpad): stays in desktop
 *   mode down to 500px so two side-by-side browser windows on a 13"–15" laptop
 *   (~640–756px each) keep desktop tabs, floating sidebar, and CodeMirror 6
 *   live preview. Below `SIDEBAR_DOCK_QUERY` (900px), `DesktopShell`
 *   auto-collapses the sidebar into the floating panel so the main pane keeps
 *   full width.
 * - `pointer: coarse` (touchscreen): unchanged phone-vs-tablet split. Requiring
 *   both min-width and min-height at 700px passes every iPad in both
 *   orientations and keeps every phone (portrait and landscape) in the mobile
 *   single-pane layout.
 */
export const DESKTOP_QUERY =
  '(min-width: 500px) and (pointer: fine), (min-width: 700px) and (min-height: 700px) and (pointer: coarse)';

/**
 * Wide enough to dock the full left sidebar beside the main workspace pane.
 * Below this width in desktop mode, `DesktopShell` automatically collapses the
 * sidebar into the floating panel (and expands it as an overlay drawer on
 * demand) without overwriting the user's wide-screen collapsed preference.
 */
export const SIDEBAR_DOCK_QUERY = '(min-width: 900px)';

/**
 * Wide enough for full-text toolbar button labels and a side-by-side right
 * inspector dock in `NotesVaultPage`. Below this width in desktop mode, labels
 * collapse to compact icons and the right dock overlays the note pane instead
 * of squeezing the editor.
 */
export const WIDE_PANE_QUERY = '(min-width: 820px)';

export function useLayoutMode(): [LayoutModeOverride, (mode: LayoutModeOverride) => void] {
  const mode = useSyncExternalStore<LayoutModeOverride>(
    subscribeLayoutModePref,
    getLayoutModePref,
    () => 'auto',
  );
  const setMode = useCallback((next: LayoutModeOverride) => {
    setLayoutModePref(next);
  }, []);
  return [mode, setMode];
}

export function useIsDesktop(): boolean {
  const mediaMatches = useMediaQuery(DESKTOP_QUERY);
  const [override] = useLayoutMode();
  return resolveIsDesktop(override, mediaMatches);
}

export function useCanDockSidebar(): boolean {
  return useMediaQuery(SIDEBAR_DOCK_QUERY);
}

export function useIsWidePane(): boolean {
  return useMediaQuery(WIDE_PANE_QUERY);
}

function read(query: string): boolean {
  // `matchMedia` is missing in non-browser test environments; assume compact,
  // which is the layout that works everywhere.
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}
