import { isViewerNavigableUrl, type ScreencastMetadata } from '@pocketagent/protocol';

/**
 * PA-178: the live browser view's input rules, kept pure so they are tested
 * without a browser. A tap on the frame becomes a click at the matching page
 * coordinate; a drag becomes a scroll; the soft keyboard's text becomes
 * `insertText`; only the keys that type nothing are sent as key events.
 */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Where on the page a point on the frame image is, in the coordinates
 * `Input.dispatchMouseEvent` takes: the page's CSS px, clamped, because a
 * pointer can leave the image mid-drag.
 *
 * The frame is the viewport in device-independent px (`deviceWidth`), but
 * Chromium hit-tests input in *layout* CSS px, and the two differ by the
 * page's zoom (`pageScaleFactor`). Found on a real phone: Google serves its
 * desktop page to this browser's desktop user agent, a portrait phone viewer
 * lays it out at 980 px zoomed to ~0.4, and every tap landed at 40% of where
 * the finger was — the search box in the middle could not be tapped. A page
 * laid out for the phone's width has a factor of 1, which is why the demo's
 * own login page never showed it.
 */
export function framePointToPage(
  clientX: number,
  clientY: number,
  rect: Rect,
  meta: Pick<ScreencastMetadata, 'deviceWidth' | 'deviceHeight'> & Partial<Pick<ScreencastMetadata, 'pageScaleFactor'>>,
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  const scale = meta.pageScaleFactor && meta.pageScaleFactor > 0 ? meta.pageScaleFactor : 1;
  const fx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const fy = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  return {
    x: Math.round(((fx * meta.deviceWidth) / scale) * 10) / 10,
    y: Math.round(((fy * meta.deviceHeight) / scale) * 10) / 10,
  };
}

/** CDP's modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** True on macOS / iOS / iPadOS, where ⌘ (Meta) rather than Ctrl is the clipboard modifier. */
export function isApplePlatform(
  nav: { platform?: string; userAgent?: string } | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  if (!nav) return false;
  return /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent || '');
}

export type ClipboardShortcut = 'copy' | 'cut';

/**
 * PA-222: whether a captured keydown event is the client OS's copy or cut
 * shortcut. On macOS, only ⌘C / ⌘X match — Ctrl+C is left alone so a web
 * terminal in the shared browser still receives SIGINT without a spurious
 * "Nothing selected" notice. On Windows/Linux, Ctrl+C / Ctrl+X and Ctrl+Insert
 * match. Alt or Shift combinations (e.g. Ctrl+Shift+C) never match.
 */
export function clipboardShortcutFor(
  e: { key: string; code?: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  apple: boolean,
): ClipboardShortcut | null {
  if (e.altKey || e.shiftKey) return null;
  const primary = apple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primary) return null;
  const lower = e.key.toLowerCase();
  if (lower === 'c') return 'copy';
  if (lower === 'x') return 'cut';
  if (!apple && e.key === 'Insert') return 'copy';
  // Non-Latin keyboard layouts emit a non-ASCII `key` for physical C/X; fall
  // back to `code` only then so Dvorak/Colemak layouts are not misread.
  if (!/^[a-z]$/i.test(e.key)) {
    if (e.code === 'KeyC') return 'copy';
    if (e.code === 'KeyX') return 'cut';
  }
  return null;
}

/** Keys that type nothing and so must be sent as key events, with their Windows key codes. */
const SPECIAL_KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

export interface KeyFrame {
  type: 'key';
  event: 'keyDown' | 'keyUp';
  key: string;
  code: string;
  keyCode?: number;
  text?: string;
  modifiers?: number;
}

/**
 * The key frames for one key press, or null when the key should go as text
 * instead. With Ctrl or Meta held a printable key is a shortcut (select all,
 * copy), so it is sent as a key event too; on its own it is text.
 */
export function keyFramesFor(
  key: string,
  code: string,
  modifiers: number,
): { down: KeyFrame; up: KeyFrame } | null {
  const special = SPECIAL_KEYS[key];
  const shortcut = (modifiers & 6) !== 0 && key.length === 1;
  if (!special && !shortcut) return null;
  const base = {
    type: 'key' as const,
    key,
    code: special?.code ?? (code || key),
    ...(special ? { keyCode: special.keyCode } : key.length === 1 ? { keyCode: key.toUpperCase().charCodeAt(0) } : {}),
    ...(modifiers ? { modifiers } : {}),
  };
  return {
    down: { ...base, event: 'keyDown', ...(special?.text && !shortcut ? { text: special.text } : {}) },
    up: { ...base, event: 'keyUp' },
  };
}

/** A drag of `dy` CSS px on the phone scrolls the page the same way a finger would. */
export function wheelDeltaForDrag(dy: number, deviceHeight: number, imageHeight: number): number {
  if (imageHeight <= 0) return 0;
  return Math.round(-dy * (deviceHeight / imageHeight));
}

/** The movement past which a touch is a drag (a scroll), not a tap. */
export const TAP_SLOP_PX = 8;
/** Holding this long without moving starts a real mouse drag (selecting text, a slider). */
export const LONG_PRESS_MS = 500;

/** What the address bar does with what was typed. */
export interface OmniboxTarget {
  url: string;
  /** `search` when the text did not look like an address and became a web search. */
  kind: 'url' | 'search';
}

export const SEARCH_URL = 'https://www.google.com/search?q=';

/** Hosts a person reaches over plain HTTP: this machine, a LAN name, a bare IP. */
function isLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === 'localhost' ||
    h.startsWith('[') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
    /\.(localhost|local|lan|internal|home\.arpa)$/.test(h)
  );
}

/**
 * The address bar's rules, as an omnibox has them. An explicit scheme is kept
 * (and must be http(s), here and again on the server). Otherwise:
 * - text with a space, or one word with no dot, is a search;
 * - `localhost`, an IP or a `.local`-style name gets `http://` (a dev server or
 *   a router has no certificate), as does any `name:port`;
 * - anything else that looks like a domain gets `https://`.
 * `localhost:3000` is an address, not a URL with the scheme `localhost:`.
 */
export function resolveOmnibox(raw: string): OmniboxTarget | null {
  const text = raw.trim();
  if (text === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(about|javascript|data|file|chrome|view-source|mailto|blob):/i.test(text)) {
    return isViewerNavigableUrl(text) ? { url: text, kind: 'url' } : null;
  }
  const search = (): OmniboxTarget => ({ url: `${SEARCH_URL}${encodeURIComponent(text)}`, kind: 'search' });
  if (/\s/.test(text)) return search();
  const hostPort = text.split(/[/?#]/, 1)[0]!.replace(/^[^@]*@/, '');
  const portMatch = /^(.*?)(?::(\d{1,5}))?$/.exec(hostPort);
  const host = portMatch?.[1] ?? hostPort;
  const hasPort = portMatch?.[2] !== undefined;
  const looksLikeDomain = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(xn--[a-z0-9-]+|[a-z]{2,63})\.?$/i.test(host);
  let url: string | null = null;
  if (isLocalHost(host) || (hasPort && /^[a-z0-9.-]+$/i.test(host))) url = `http://${text}`;
  else if (looksLikeDomain) url = `https://${text}`;
  if (url === null || !isViewerNavigableUrl(url)) return search();
  return { url, kind: 'url' };
}

/** The URL the address bar opens for what was typed, or null for nothing (or a refused scheme). */
export function normalizeTypedUrl(raw: string): string | null {
  return resolveOmnibox(raw)?.url ?? null;
}
