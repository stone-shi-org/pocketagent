/**
 * An optional override for the terminal's font, typed into `SettingsPage`.
 *
 * `create-terminal.ts` bundles "JetBrainsMono Nerd Font Mono" as the default
 * so Powerline/Nerd Font glyphs in a tmux prompt render on any device this
 * app is opened from, a phone included, with nothing to install. This lets
 * someone who already has their own Nerd Font installed on *this specific
 * device* (their laptop's browser, say) use it instead — the same tradeoff
 * `adopted-size-prefs.ts` documents for its own preference: a real choice,
 * not a default worth shipping, so it lives in `localStorage` rather than
 * the server's `settings` table. A font a laptop has and a phone does not
 * would otherwise apply globally and silently fall back to `monospace` on
 * every other device.
 *
 * `localStorage` (not `sessionStorage`) so the choice survives a closed tab
 * or a relaunched app, not just a reload. Every call is wrapped so a
 * storage failure (private browsing, disabled storage, no `localStorage`
 * global at all outside a real browser) degrades to "no override" rather
 * than throwing.
 */
const KEY = 'pocketagent:terminal-font-override';
const FONT_SIZE_KEY = 'pocketagent:terminal-font-size';

/** Shared discrete terminal font size bounds (mirrored in `TerminalFontZoomConstants` on iOS). */
export const TERMINAL_FONT_SIZE_MIN = 9;
export const TERMINAL_FONT_SIZE_MAX = 28;

export function defaultTerminalFontSize(viewportWidth?: number): number {
  const width =
    typeof viewportWidth === 'number' && Number.isFinite(viewportWidth)
      ? viewportWidth
      : typeof window !== 'undefined' && typeof window.innerWidth === 'number'
        ? window.innerWidth
        : 800;
  return width < 480 ? 12 : 13;
}

export function clampTerminalFontSize(size: number, fallbackViewportWidth?: number): number {
  if (typeof size !== 'number' || !Number.isFinite(size)) {
    return defaultTerminalFontSize(fallbackViewportWidth);
  }
  const rounded = Math.round(size);
  return Math.max(TERMINAL_FONT_SIZE_MIN, Math.min(TERMINAL_FONT_SIZE_MAX, rounded));
}

export function stepTerminalFontSize(current: number, delta: number): number {
  const base = clampTerminalFontSize(current);
  const step = typeof delta === 'number' && Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return clampTerminalFontSize(base + step);
}

/** The persisted terminal font size in pt, or `null` when unset/invalid. */
export function getTerminalFontSize(): number | null {
  try {
    const raw = localStorage.getItem(FONT_SIZE_KEY);
    if (!raw || !raw.trim()) return null;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return null;
    return clampTerminalFontSize(parsed);
  } catch {
    return null;
  }
}

/** Persists a clamped terminal font size, or clears the preference when `null`. */
export function setTerminalFontSize(size: number | null): number | null {
  try {
    if (size === null) {
      localStorage.removeItem(FONT_SIZE_KEY);
      return null;
    }
    const clamped = clampTerminalFontSize(size);
    localStorage.setItem(FONT_SIZE_KEY, String(clamped));
    return clamped;
  } catch {
    return size === null ? null : clampTerminalFontSize(size);
  }
}

/** Resolves the persisted font size if present, else the responsive default. */
export function resolveInitialTerminalFontSize(viewportWidth?: number): number {
  return getTerminalFontSize() ?? defaultTerminalFontSize(viewportWidth);
}

/** The raw override string, or null when unset (use the bundled default). */
export function getTerminalFontOverride(): string | null {
  try {
    const value = localStorage.getItem(KEY);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/** Empty/whitespace clears the override, same as never having set one. */
export function setTerminalFontOverride(value: string): void {
  try {
    if (value.trim()) localStorage.setItem(KEY, value.trim());
    else localStorage.removeItem(KEY);
  } catch {
    /* private browsing, or no storage at all — best effort only */
  }
}
