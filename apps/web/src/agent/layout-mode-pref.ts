/**
 * Per-browser layout mode override (`auto` | `desktop` | `mobile`).
 *
 * `auto` delegates to `useMediaQuery(DESKTOP_QUERY)`. Choosing `desktop` or
 * `mobile` forces that layout regardless of viewport width or pointer type so
 * a user can keep desktop tabs/CodeMirror in a very narrow side-by-side window
 * or intentionally preview mobile layout on a desktop screen.
 */

export type LayoutModeOverride = 'auto' | 'desktop' | 'mobile';

export const LAYOUT_MODE_STORAGE_KEY = 'pocketagent:layout-mode.v1';

const listeners = new Set<() => void>();
let storageListenerAttached = false;

function notify(): void {
  for (const listener of listeners) listener();
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === null || e.key === LAYOUT_MODE_STORAGE_KEY) notify();
  });
}

export function parseLayoutMode(raw: string | null | undefined): LayoutModeOverride {
  if (raw === 'desktop' || raw === 'mobile' || raw === 'auto') return raw;
  return 'auto';
}

export function getLayoutModePref(): LayoutModeOverride {
  try {
    return parseLayoutMode(localStorage.getItem(LAYOUT_MODE_STORAGE_KEY));
  } catch {
    return 'auto';
  }
}

export function setLayoutModePref(mode: LayoutModeOverride): void {
  try {
    if (mode === 'auto') localStorage.removeItem(LAYOUT_MODE_STORAGE_KEY);
    else localStorage.setItem(LAYOUT_MODE_STORAGE_KEY, mode);
  } catch {
    /* private browsing or storage unavailable */
  }
  notify();
}

export function subscribeLayoutModePref(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Resolves effective desktop mode from the user override and media query match. */
export function resolveIsDesktop(override: LayoutModeOverride, mediaMatches: boolean): boolean {
  if (override === 'desktop') return true;
  if (override === 'mobile') return false;
  return mediaMatches;
}

/**
 * One-click toggle target for the overflow menu:
 * - While in `auto`, switches away from the currently active layout (`phone` -> `desktop`, `desktop` -> `mobile`).
 * - While explicitly forced (`desktop` or `mobile`), returns to `auto`.
 */
export function toggledLayoutMode(
  override: LayoutModeOverride,
  activeLayout: 'phone' | 'desktop',
): LayoutModeOverride {
  if (override !== 'auto') return 'auto';
  return activeLayout === 'phone' ? 'desktop' : 'mobile';
}

export function layoutToggleLabel(
  override: LayoutModeOverride,
  activeLayout: 'phone' | 'desktop',
): string {
  const next = toggledLayoutMode(override, activeLayout);
  const currentText =
    override === 'auto' ? 'Auto' : override === 'desktop' ? 'Desktop' : 'Mobile';
  const nextText = next === 'auto' ? 'Auto' : next === 'desktop' ? 'Desktop' : 'Mobile';
  return `Layout: ${currentText} (→ ${nextText})`;
}
