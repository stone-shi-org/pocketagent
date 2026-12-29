import type { Route } from '../hooks/useHashRoute.js';
import { DESKTOP_QUERY } from '../hooks/useMediaQuery.js';
import {
  NATIVE_SURFACE_LIGHT,
  NATIVE_SURFACE_TERMINAL,
  type NativeThemeSurfacePayload,
} from '../native-bridge.js';
import { getLayoutModePref, resolveIsDesktop } from './layout-mode-pref.js';

export type NavTransitionDirection = 'push' | 'pop' | null;
export type SwipeBackPolicy = 'enabled' | 'disabled' | 'by-session-transport';
export type ActiveSessionTransport = 'structured' | 'terminal' | null;

/**
 * Classifies a route's navigation depth in the single-column iOS stack:
 * - 0: top-level home screens (`list`, `hub`)
 * - 1: detail views reached from home (chat, agents, settings, providers, search, lists, notes)
 * - 2: nested detail editors reached from a depth-1 list (cron-job, webhook, planner-agent, hub-template, browser)
 */
export function routeNavigationDepth(route: Route): 0 | 1 | 2 {
  switch (route.name) {
    case 'list':
    case 'hub':
      return 0;
    case 'cron-job':
    case 'webhook':
    case 'planner-agent':
    case 'hub-template':
    case 'browser':
      return 2;
    default:
      return 1;
  }
}

function isNotesOrInkRoute(name: Route['name']): boolean {
  return name === 'notes-vault' || name === 'notes-breakout' || name === 'ink-breakout';
}

/**
 * Resolves whether a hash route change should animate with an iOS push/pop
 * View Transition (`'push' | 'pop'`) or stay instantaneous (`null`).
 *
 * Internal tab switches, desktop/iPad split-pane switches, Notes tree selection
 * (`notes-vault -> notes-vault`), breakout toggles, in-place chat resume, and
 * same-depth lateral jumps always return `null`.
 */
export function getViewTransitionDirection(
  from: Route,
  to: Route,
  opts?: { desktop?: boolean },
): NavTransitionDirection {
  if (opts?.desktop) return null;
  if (from.name === to.name) return null;
  // Keep Notes/Ink mode hops and in-place chat -> live session resume instantaneous.
  if (isNotesOrInkRoute(from.name) && isNotesOrInkRoute(to.name)) return null;
  if (from.name === 'chat' && to.name === 'terminal') return null;

  const fromDepth = routeNavigationDepth(from);
  const toDepth = routeNavigationDepth(to);
  if (toDepth > fromDepth) return 'push';
  if (toDepth < fromDepth) return 'pop';
  return null;
}

/**
 * Determines whether the native left-edge swipe-back gesture should be enabled
 * on `route`.
 *
 * Strictly disabled on Notes vaults (sidebar swipe), Ink notebooks/breakouts,
 * `/code/`, top-level home screens, and `xterm.js` terminals (resolved via
 * `'by-session-transport'`, which only enables swipe-back once `SessionRoute`
 * confirms `transport === 'structured'`).
 */
export function getRouteSwipeBackPolicy(route: Route, pathname?: string): SwipeBackPolicy {
  if (pathname && pathname.startsWith('/code')) return 'disabled';
  switch (route.name) {
    case 'list':
    case 'hub':
    case 'notes-vault':
    case 'notes-breakout':
    case 'ink-breakout':
      return 'disabled';
    case 'terminal':
      return 'by-session-transport';
    case 'chat':
    case 'planner-chat':
    case 'compose':
    case 'agents':
    case 'hub-agents':
    case 'planner':
    case 'planner-agent':
    case 'settings':
    case 'providers':
    case 'cron':
    case 'cron-job':
    case 'webhooks':
    case 'webhook':
    case 'hub-templates':
    case 'hub-template':
    case 'search-chats':
    case 'trash':
    case 'hub-chats-search':
    case 'hub-notes-search':
    case 'browsers':
    case 'browser':
      return 'enabled';
  }
}

export function resolveEffectiveSwipeBackEnabled(
  route: Route,
  activeSessionTransport: ActiveSessionTransport,
  pathname?: string,
): boolean {
  const policy = getRouteSwipeBackPolicy(route, pathname);
  if (policy === 'enabled') return true;
  if (policy === 'by-session-transport' && route.name === 'terminal') {
    return activeSessionTransport === 'structured';
  }
  return false;
}

/**
 * PA-346: Resolves the native iOS/iPadOS surface palette & status bar theme for
 * the current view. Single-column `TerminalPage` (`transport === 'terminal'`)
 * uses the dark terminal surface (`#0b0e13`); desktop/iPad split-pane layouts,
 * `/code/`, Chat, Notes, Settings, and home views stay on the light surface.
 */
export function resolveNativeThemeSurface(
  route: Route,
  activeSessionTransport: ActiveSessionTransport,
  opts?: { desktop?: boolean; pathname?: string },
): NativeThemeSurfacePayload {
  if (opts?.pathname?.startsWith('/code')) return NATIVE_SURFACE_LIGHT;
  if (opts?.desktop) return NATIVE_SURFACE_LIGHT;
  if (route.name === 'terminal' && activeSessionTransport === 'terminal') {
    return NATIVE_SURFACE_TERMINAL;
  }
  return NATIVE_SURFACE_LIGHT;
}

/**
 * Returns the logical parent route navigated to when the native left-edge
 * swipe-back gesture commits (`pocketagent:navigate` with `action: 'back'`),
 * or `null` when back navigation is not applicable on `route`.
 */
export function resolveSwipeBackRoute(
  route: Route,
): { route: Route; hostId?: string | null } | null {
  switch (route.name) {
    case 'list':
    case 'hub':
    case 'notes-vault':
    case 'notes-breakout':
    case 'ink-breakout':
      return null;
    case 'cron-job':
      return { route: { name: 'cron' } };
    case 'webhook':
      return { route: { name: 'webhooks' } };
    case 'planner-agent':
      return { route: { name: 'planner' } };
    case 'hub-template':
      return { route: { name: 'hub-templates' }, hostId: null };
    case 'hub-templates':
    case 'hub-agents':
      return { route: { name: 'hub' }, hostId: null };
    case 'hub-notes-search':
    case 'hub-chats-search':
      return { route: { name: 'list' }, hostId: null };
    case 'browser':
      return { route: { name: 'browsers' } };
    case 'terminal':
    case 'chat':
    case 'planner-chat':
    case 'compose':
    case 'agents':
    case 'planner':
    case 'settings':
    case 'providers':
    case 'cron':
    case 'webhooks':
    case 'search-chats':
    case 'trash':
    case 'browsers':
      return { route: { name: 'list' } };
  }
}

interface ViewTransitionLike {
  finished?: Promise<unknown>;
  skipTransition?: () => void;
}

export interface RunIosViewTransitionOptions {
  /** Called once the transition finishes, skips, or fails. */
  onSettle?: () => void;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

let activeViewTransitionSeq = 0;
let activeViewTransition: ViewTransitionLike | null = null;

/**
 * Cancels any currently active native View Transition and clears the navigation
 * direction attributes on `document.documentElement`.
 */
export function cancelActiveIosViewTransition(): void {
  activeViewTransitionSeq += 1;
  const current = activeViewTransition;
  activeViewTransition = null;
  if (typeof document !== 'undefined' && document.documentElement) {
    delete document.documentElement.dataset.iosNavDirection;
    delete document.documentElement.dataset.nativeNavDirection;
  }
  try {
    current?.skipTransition?.();
  } catch {
    // Ignore errors from already-settled or non-standard transitions.
  }
}

/**
 * Checks whether the current runtime environment should animate a route change
 * with `document.startViewTransition`.
 *
 * Strictly gated on `html.ios-native` or `html.android-native`,
 * `'startViewTransition' in document`, `prefers-reduced-motion: no-preference`,
 * and single-column (non-desktop) layout so regular browsers and desktop/tablet
 * split-pane tabs incur zero delay (PA-347 / PA-374).
 */
export function canRunIosViewTransition(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  const root = document.documentElement;
  const isNativeShell =
    Boolean(root?.classList?.contains('ios-native')) ||
    Boolean(root?.classList?.contains('android-native'));
  if (!isNativeShell) return false;
  if (!('startViewTransition' in document)) return false;
  const doc = document as DocumentWithViewTransition;
  if (typeof doc.startViewTransition !== 'function') return false;
  if (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return false;
  }
  const desktopMedia =
    typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP_QUERY).matches : false;
  if (resolveIsDesktop(getLayoutModePref(), desktopMedia)) return false;
  return true;
}

/**
 * Wraps `commit` in `document.startViewTransition` when `direction` is `'push'`
 * or `'pop'` and `canRunIosViewTransition()` is true; otherwise executes
 * `commit` synchronously with zero overhead.
 */
export function runIosViewTransition(
  direction: NavTransitionDirection,
  commit: () => void,
  options?: RunIosViewTransitionOptions,
): boolean {
  if (!direction || !canRunIosViewTransition()) {
    commit();
    return false;
  }
  const root = document.documentElement;
  const doc = document as DocumentWithViewTransition;
  const startViewTransition = doc.startViewTransition;
  if (!root || typeof startViewTransition !== 'function') {
    commit();
    return false;
  }

  const seq = ++activeViewTransitionSeq;
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    if (activeViewTransitionSeq === seq) {
      activeViewTransition = null;
      if (root.dataset.iosNavDirection === direction) {
        delete root.dataset.iosNavDirection;
      }
      if (root.dataset.nativeNavDirection === direction) {
        delete root.dataset.nativeNavDirection;
      }
    }
    options?.onSettle?.();
  };

  let hasFinishedPromise = false;
  let callbackCompleted = false;
  const wrappedCommit = (): void => {
    try {
      commit();
    } finally {
      callbackCompleted = true;
      if (!hasFinishedPromise) {
        queueMicrotask(settle);
      }
    }
  };

  root.dataset.iosNavDirection = direction;
  root.dataset.nativeNavDirection = direction;
  let transition: ViewTransitionLike | undefined;
  try {
    transition = startViewTransition.call(doc, wrappedCommit);
  } catch {
    if (activeViewTransitionSeq === seq) {
      activeViewTransition = null;
      delete root.dataset.iosNavDirection;
      delete root.dataset.nativeNavDirection;
    }
    if (!callbackCompleted) {
      commit();
    }
    settle();
    return false;
  }

  activeViewTransition = transition ?? null;
  if (transition && typeof transition.finished?.then === 'function') {
    hasFinishedPromise = true;
    void transition.finished.then(settle, settle);
  } else if (callbackCompleted) {
    queueMicrotask(settle);
  }
  return true;
}

export const canRunNativeViewTransition = canRunIosViewTransition;
export const runNativeViewTransition = runIosViewTransition;
export const cancelActiveNativeViewTransition = cancelActiveIosViewTransition;

// ---- Active session transport registry (structured chat vs xterm.js) ------

let activeSessionEntry: { sessionId: string; transport: ActiveSessionTransport } | null = null;
const transportListeners = new Set<() => void>();

function notifyTransportListeners(): void {
  for (const listener of [...transportListeners]) {
    listener();
  }
}

export function reportActiveSessionTransport(
  sessionId: string,
  transport: ActiveSessionTransport,
): void {
  if (
    activeSessionEntry?.sessionId === sessionId &&
    activeSessionEntry.transport === transport
  ) {
    return;
  }
  activeSessionEntry = transport === null ? { sessionId, transport: null } : { sessionId, transport };
  notifyTransportListeners();
}

export function clearActiveSessionTransport(sessionId: string): void {
  if (!activeSessionEntry || activeSessionEntry.sessionId !== sessionId) return;
  activeSessionEntry = null;
  notifyTransportListeners();
}

export function getActiveSessionTransport(sessionId: string | null): ActiveSessionTransport {
  if (!sessionId || !activeSessionEntry || activeSessionEntry.sessionId !== sessionId) {
    return null;
  }
  return activeSessionEntry.transport;
}

export function subscribeActiveSessionTransport(listener: () => void): () => void {
  transportListeners.add(listener);
  return () => {
    transportListeners.delete(listener);
  };
}

export function resetActiveSessionTransport(): void {
  activeSessionEntry = null;
  transportListeners.clear();
}
