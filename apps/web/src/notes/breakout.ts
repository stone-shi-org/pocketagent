/**
 * PA-255: URL builders, popup targeting, opener navigation, and window title
 * helpers for Notes breakout mode.
 *
 * Breakout windows always run on the normal app shell (`/`), never `/embed/`,
 * so they retain `X-Frame-Options: DENY` and `frame-ancestors 'none'` while
 * sharing the existing origin and auth cookie.
 */

import type { HostEndpoint } from '../api/host.js';
import { locationToHash, type Route } from '../hooks/useHashRoute.js';
import { formatNoteNavLabel } from './note-nav-history.js';

export const BREAKOUT_WINDOW_FEATURES = 'popup,width=980,height=760';

export function breakoutWindowTarget(vaultId: string): string {
  return `pa-breakout-${vaultId}`;
}

/**
 * PA-303: Dedicated named popup window target for Ink Breakout so Markdown
 * Notes breakout (`pa-breakout-<vaultId>`) and Ink breakout can stay open
 * side-by-side on desktop.
 */
export function inkBreakoutWindowTarget(vaultId: string): string {
  return `pa-ink-breakout-${vaultId}`;
}

/**
 * Resolves the optional `#/h/<hostId>/` URL segment for a breakout window.
 *
 * Behind a Hub, always qualifies with the Hub registry host id (`hubHostId`)
 * so both default and named hosts stay pinned to the exact machine even if the
 * Hub's default host changes later. On standalone installs with a single host,
 * returns `null` so the URL stays bare (`#/breakout/notes/...`).
 */
export function breakoutHostSegment(
  endpoint: Pick<HostEndpoint, 'id' | 'basePath'>,
  hubHostId?: string,
): string | null {
  if (hubHostId) return hubHostId;
  if (endpoint.basePath !== '') return endpoint.id;
  return null;
}

/**
 * Returns the app shell base URL (`origin + pathname`), normalizing `/embed`
 * or `/embed/` back to `/` so breakouts never inherit the extension's relaxed
 * framing headers.
 */
export function buildAppBaseUrl(
  loc?: Pick<Location, 'origin' | 'pathname'>,
): string {
  const source = loc ?? (typeof window !== 'undefined' ? window.location : null);
  if (!source) return '/';
  const rawPath = source.pathname || '/';
  const pathname = rawPath === '/embed' || rawPath === '/embed/' ? '/' : rawPath;
  return `${source.origin}${pathname}`;
}

export function buildBreakoutHash(
  vaultId: string,
  notePath?: string,
  hostId: string | null = null,
): string {
  return locationToHash(
    notePath
      ? { name: 'notes-breakout', vaultId, notePath }
      : { name: 'notes-breakout', vaultId },
    hostId,
  );
}

export function buildBreakoutNoteUrl(opts: {
  vaultId: string;
  notePath?: string;
  hostId?: string | null;
  location?: Pick<Location, 'origin' | 'pathname'>;
}): string {
  return `${buildAppBaseUrl(opts.location)}${buildBreakoutHash(opts.vaultId, opts.notePath, opts.hostId ?? null)}`;
}

export interface BreakoutDeepLinkParams {
  date?: string;
  page?: number;
  highlight?: string;
}

export function buildInkBreakoutHash(
  vaultId: string,
  notePath?: string,
  hostId: string | null = null,
  deepLink?: BreakoutDeepLinkParams,
): string {
  return locationToHash(
    {
      name: 'ink-breakout',
      vaultId,
      ...(notePath ? { notePath } : {}),
      ...(deepLink?.date ? { date: deepLink.date } : {}),
      ...(deepLink?.page !== undefined ? { page: deepLink.page } : {}),
      ...(deepLink?.highlight ? { highlight: deepLink.highlight } : {}),
    },
    hostId,
  );
}

export function buildInkBreakoutNoteUrl(opts: {
  vaultId: string;
  notePath?: string;
  hostId?: string | null;
  date?: string;
  page?: number;
  highlight?: string;
  location?: Pick<Location, 'origin' | 'pathname'>;
}): string {
  const hash = buildInkBreakoutHash(opts.vaultId, opts.notePath, opts.hostId ?? null, {
    ...(opts.date ? { date: opts.date } : {}),
    ...(opts.page !== undefined ? { page: opts.page } : {}),
    ...(opts.highlight ? { highlight: opts.highlight } : {}),
  });
  return `${buildAppBaseUrl(opts.location)}${hash}`;
}

export function buildFullAppRouteHash(
  route: Route,
  hostId: string | null = null,
): string {
  return locationToHash(route, hostId);
}

export function buildFullAppRouteUrl(opts: {
  route: Route;
  hostId?: string | null;
  location?: Pick<Location, 'origin' | 'pathname'>;
}): string {
  return `${buildAppBaseUrl(opts.location)}${buildFullAppRouteHash(opts.route, opts.hostId ?? null)}`;
}

export function buildFullAppNoteHash(
  vaultId: string,
  notePath?: string,
  hostId: string | null = null,
): string {
  return buildFullAppRouteHash(
    notePath
      ? { name: 'notes-vault', vaultId, notePath }
      : { name: 'notes-vault', vaultId },
    hostId,
  );
}

export function buildFullAppNoteUrl(opts: {
  vaultId: string;
  notePath?: string;
  hostId?: string | null;
  location?: Pick<Location, 'origin' | 'pathname'>;
}): string {
  return `${buildAppBaseUrl(opts.location)}${buildFullAppNoteHash(opts.vaultId, opts.notePath, opts.hostId ?? null)}`;
}

export interface BreakoutWindowLike {
  location: Pick<Location, 'origin' | 'pathname' | 'hash'>;
  open: (url?: string | URL, target?: string, features?: string) => { focus?: () => void } | null;
}

export interface InkBreakoutEnvLike {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { standalone?: boolean };
  __pocketAgentNative?: { capabilities?: { multiWindow?: boolean } };
}

export interface InkBreakoutWindowLike extends BreakoutWindowLike, InkBreakoutEnvLike {}

/**
 * PA-303: Touch tablets (iPad) and installed PWAs (`display-mode: standalone`
 * or iOS `navigator.standalone`) navigate in-place into `#/breakout/ink/...`
 * rather than spawning an awkward popup sheet, keeping the URL bookmarkable
 * and Add-to-Home-Screen ready. Fine-pointer desktop browsers open a dedicated
 * named Ink popup window (`pa-ink-breakout-<vaultId>`).
 *
 * PA-335: Inside the native iPadOS app (`capabilities.multiWindow === true`),
 * prefer opening a real `UIWindowScene` via `window.open` instead of in-place.
 */
export function shouldOpenInkBreakoutInPlace(env?: InkBreakoutEnvLike): boolean {
  const target =
    env ??
    (typeof window !== 'undefined'
      ? (window as unknown as InkBreakoutEnvLike)
      : undefined);
  if (!target) return false;
  if (target.__pocketAgentNative?.capabilities?.multiWindow === true) return false;
  if (target.navigator?.standalone === true) return true;
  if (typeof target.matchMedia === 'function') {
    try {
      if (target.matchMedia('(pointer: coarse)').matches) return true;
      if (target.matchMedia('(display-mode: standalone)').matches) return true;
    } catch {
      /* ignore matchMedia errors in restricted environments */
    }
  }
  return false;
}

/**
 * PA-303: Launches dedicated GoodNotes-style Ink Breakout:
 * - On touch / iPad / PWA standalone (unless `newTab` is explicitly requested),
 *   navigates in-place to `#/breakout/ink/...`.
 * - On desktop (`pointer: fine`) with `newTab: true` (Shift/middle-click),
 *   opens a normal browser tab.
 * - On desktop (`pointer: fine`), opens or focuses the dedicated named window
 *   `pa-ink-breakout-<vaultId>` (separate from `pa-breakout-<vaultId>`).
 */
export function openInkBreakoutWindow(opts: {
  vaultId: string;
  notePath?: string;
  hostId?: string | null;
  date?: string;
  page?: number;
  highlight?: string;
  newTab?: boolean;
  onNavigateInPlace?: () => void;
  win?: InkBreakoutWindowLike;
}): 'in-place' | 'new-tab' | 'popup' | null {
  const win =
    opts.win ??
    (typeof window !== 'undefined'
      ? (window as unknown as InkBreakoutWindowLike)
      : undefined);
  if (!win) {
    if (opts.onNavigateInPlace) {
      opts.onNavigateInPlace();
      return 'in-place';
    }
    return null;
  }

  const deepLink: BreakoutDeepLinkParams = {
    ...(opts.date ? { date: opts.date } : {}),
    ...(opts.page !== undefined ? { page: opts.page } : {}),
    ...(opts.highlight ? { highlight: opts.highlight } : {}),
  };

  if (!opts.newTab && shouldOpenInkBreakoutInPlace(win)) {
    if (opts.onNavigateInPlace) {
      opts.onNavigateInPlace();
    } else {
      win.location.hash = buildInkBreakoutHash(
        opts.vaultId,
        opts.notePath,
        opts.hostId ?? null,
        deepLink,
      );
    }
    return 'in-place';
  }

  const url = buildInkBreakoutNoteUrl({
    vaultId: opts.vaultId,
    ...(opts.notePath ? { notePath: opts.notePath } : {}),
    hostId: opts.hostId ?? null,
    ...deepLink,
    location: win.location,
  });

  if (opts.newTab) {
    win.open(url, '_blank');
    return 'new-tab';
  }

  const popup = win.open(url, inkBreakoutWindowTarget(opts.vaultId), BREAKOUT_WINDOW_FEATURES);
  try {
    popup?.focus?.();
  } catch {
    /* ignore focus restrictions */
  }
  return 'popup';
}

/**
 * Opens (or focuses/renavigates) the named breakout popup for `vaultId`.
 * When `newTab` is true (Shift-click / middle-click), opens a normal tab instead.
 *
 * Intentionally omits `noopener` because the target is strictly same-origin and
 * the breakout's "Open in full app" button uses `window.opener` to renavigate
 * and focus the originating full-app window when still open.
 */
export function openBreakoutWindow(opts: {
  vaultId: string;
  notePath?: string;
  hostId?: string | null;
  newTab?: boolean;
  win?: BreakoutWindowLike;
}): { focus?: () => void } | null {
  const win = opts.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return null;
  const url = buildBreakoutNoteUrl({
    vaultId: opts.vaultId,
    ...(opts.notePath ? { notePath: opts.notePath } : {}),
    hostId: opts.hostId ?? null,
    location: win.location,
  });
  if (opts.newTab) {
    return win.open(url, '_blank');
  }
  const popup = win.open(url, breakoutWindowTarget(opts.vaultId), BREAKOUT_WINDOW_FEATURES);
  try {
    popup?.focus?.();
  } catch {
    /* ignore focus restrictions */
  }
  return popup;
}

export interface FullAppOpenerLike {
  closed?: boolean;
  location: { hash: string };
  focus?: () => void;
}

export interface FullAppWindowLike extends BreakoutWindowLike {
  opener?: FullAppOpenerLike | null;
}

/**
 * Navigates back to a full-app route from a breakout window (used by both
 * "Open in full app" and chat "Promote to full tab", PA-255 / PA-263):
 * - If the originating full-app window (`window.opener`) is still open,
 *   renavigates and focuses it.
 * - Otherwise on desktop, opens a new full-app tab (falling back to in-place
 *   navigation if blocked).
 * - On phone (no popup windows), navigates in place.
 */
export function openRouteInFullApp(opts: {
  route: Route;
  hostId?: string | null;
  isDesktop: boolean;
  onNavigateInPlace?: () => void;
  win?: FullAppWindowLike;
}): 'opener' | 'new-tab' | 'in-place' {
  const win = opts.win ?? (typeof window !== 'undefined' ? (window as unknown as FullAppWindowLike) : undefined);
  const fullHash = buildFullAppRouteHash(opts.route, opts.hostId ?? null);

  if (win) {
    try {
      const opener = win.opener;
      if (opener && !opener.closed) {
        opener.location.hash = fullHash;
        opener.focus?.();
        return 'opener';
      }
    } catch {
      /* opener may be inaccessible or closed — fall through */
    }

    if (opts.isDesktop) {
      const fullUrl = buildFullAppRouteUrl({
        route: opts.route,
        hostId: opts.hostId ?? null,
        location: win.location,
      });
      const opened = win.open(fullUrl, '_blank');
      if (opened) {
        try {
          opened.focus?.();
        } catch {
          /* ignore focus restrictions */
        }
        return 'new-tab';
      }
    }
  }

  if (opts.onNavigateInPlace) {
    opts.onNavigateInPlace();
  } else if (win) {
    win.location.hash = fullHash;
  }
  return 'in-place';
}

/**
 * Navigates back to the normal `#/notes/...` route from a breakout window.
 */
export function openNoteInFullApp(opts: {
  vaultId: string;
  notePath?: string;
  hostId?: string | null;
  isDesktop: boolean;
  onNavigateInPlace?: () => void;
  win?: FullAppWindowLike;
}): 'opener' | 'new-tab' | 'in-place' {
  return openRouteInFullApp({
    route: opts.notePath
      ? { name: 'notes-vault', vaultId: opts.vaultId, notePath: opts.notePath }
      : { name: 'notes-vault', vaultId: opts.vaultId },
    hostId: opts.hostId ?? null,
    isDesktop: opts.isDesktop,
    ...(opts.onNavigateInPlace ? { onNavigateInPlace: opts.onNavigateInPlace } : {}),
    ...(opts.win ? { win: opts.win } : {}),
  });
}

/**
 * Computes `document.title` for a breakout window: note name (without `.md`),
 * falling back to virtual view label, vault name, or `'Notes'`.
 */
export function breakoutDocumentTitle(opts: {
  notePath?: string | null;
  vaultName?: string | null;
  virtualLabel?: string | null;
}): string {
  if (opts.virtualLabel) return opts.virtualLabel;
  if (opts.notePath) {
    const label = formatNoteNavLabel(opts.notePath);
    if (label) return label;
  }
  if (opts.vaultName) return opts.vaultName;
  return 'Notes';
}
