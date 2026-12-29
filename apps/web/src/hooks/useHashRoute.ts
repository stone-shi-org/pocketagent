import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { resolveHostEndpoint, type HostEndpoint } from '../api/host.js';
import {
  cancelActiveIosViewTransition,
  canRunIosViewTransition,
  getViewTransitionDirection,
  runIosViewTransition,
} from '../agent/ios-navigation.js';

export type Route =
  | { name: 'list' }
  | { name: 'terminal'; sessionId: string; turn?: number; event?: string }
  /** A finished chat, opened to read — not yet resumed into a session. See
      `ChatPreviewPage`. */
  | { name: 'chat'; conversationId: string; turn?: number; event?: string }
  /** `cwd` preselects a workspace, e.g. when composing from a project header. */
  | { name: 'compose'; cwd?: string }
  /** The "Agents" fleet overview — every running agent, at a glance. */
  | { name: 'agents' }
  /** PA-323 (Epic PA-320): Standalone chat transcript search across coding agents and Pocket Agents. */
  | { name: 'search-chats'; query?: string }
  /** Per-host recycle bin of deleted Pocket Agent and removed coding-agent chats. */
  | { name: 'trash' }
  /** The full settings page — see `SettingsPage`. */
  | { name: 'settings' }
  /** Providers and Models settings (LLM endpoint, models, TTS/STT, Gemini Live) — see `ProvidersAndModelsPage`. */
  | { name: 'providers' }
  /** The list of scheduled jobs — see `CronJobsPage`. */
  | { name: 'cron' }
  /** One job's editor and run history. `jobId` is `'new'` for an unsaved one. */
  | { name: 'cron-job'; jobId: string }
  /** The list of inbound webhooks, and every webhook's call history — see `WebhooksPage`. */
  | { name: 'webhooks' }
  /** One webhook's editor and delivery history. `'new'` for an unsaved one. */
  | { name: 'webhook'; webhookId: string }
  /** The list of planner chats and agents — see `PlannerPage`. */
  | { name: 'planner' }
  /** One planner chat — see `PlannerChatPage`. */
  | { name: 'planner-chat'; chatId: string; turn?: number; event?: string }
  /** One agent's own editor (name, default model, tool subset, directory) —
      see `PlannerAgentEditorPage`. Always an existing agent's id; creating a
      new one is still the quick inline form on `PlannerPage` itself. */
  | { name: 'planner-agent'; agentId: string }
  /**
   * PA-178: the live view of one shared browser — a project's or a Pocket
   * Agent's. Host-scoped like a session: the browser runs on that machine, and
   * a pushed handoff arrives as `#/h/<host>/browser/<id>` through a Hub.
   */
  | { name: 'browser'; browserId: string }
  /** PA-178: every shared browser on the host — see `BrowsersPage`. */
  | { name: 'browsers' }
  /** PA-188 / PA-297 / PA-298: an Obsidian-style Notes vault, optionally deep-linked to a note/notebook page, date, highlighted ink group, or `?ingest=1` prompt trigger. */
  | {
      name: 'notes-vault';
      vaultId: string;
      notePath?: string;
      date?: string;
      page?: number;
      highlight?: string;
      ingest?: boolean;
    }
  /**
   * PA-255: distraction-free Notes breakout window (tree + note tabs + note only).
   * Served on the normal app shell (`/`), never `/embed/`, so `X-Frame-Options: DENY`
   * and `frame-ancestors 'none'` remain unchanged.
   */
  | { name: 'notes-breakout'; vaultId: string; notePath?: string; date?: string; page?: number; highlight?: string }
  /**
   * PA-303: dedicated GoodNotes-style Ink Breakout mode (slim document tab bar +
   * single-row ink toolbar + slide-over Library drawer, zero Markdown topbar chrome).
   * Served on the normal app shell (`/`), never `/embed/`.
   */
  | { name: 'ink-breakout'; vaultId: string; notePath?: string; date?: string; page?: number; highlight?: string }
  /**
   * The Hub's config templates (PA-70) — see `HubTemplatesPage`.
   *
   * Never carries a host segment, and that is the point: a template lives on
   * the Hub and describes something to *send* to a machine, so `#/h/<id>/`
   * in front of it would claim it belonged to one. Its callers navigate with
   * `{ hostId: null }` for that reason.
   */
  | { name: 'hub-templates' }
  /**
   * The Hub's own home (PA-110) — every registered host as a card, the ones
   * heard on the network, templates. Host-less for the same reason
   * `hub-templates` is, and the home screen of a Hub with no hosts at all.
   */
  | { name: 'hub' }
  /**
   * PA-196 (Notes 9): Hub-level Notes search across all bound machines.
   * Host-less like `#/hub` and `#/hub/templates`.
   */
  | { name: 'hub-notes-search'; query?: string }
  /**
   * PA-324 (Epic PA-320): Hub-level chat transcript search across all bound machines.
   * Host-less like `#/hub`, `#/hub/templates`, and `#/hub/notes`.
   */
  | { name: 'hub-chats-search'; query?: string }
  /**
   * PA-251 (Epic PA-249): Hub live Agents dashboard showing fleet totals and
   * one row per host. Host-less like `#/hub` and `#/hub/templates`.
   */
  | { name: 'hub-agents' }
  /** One template's editor and its instantiate flow. `newTemplateId(kind)`
      for an unsaved one — the kind cannot be changed later, so it has to be
      chosen before the form exists and rides in this segment. */
  | { name: 'hub-template'; templateId: string };

/**
 * A parsed hash: which host, and which view on it (PA-60).
 *
 * `hostId` is kept as the raw string from the URL — `null` when the hash had
 * no `#/h/<id>/` segment at all — rather than being eagerly resolved to a
 * `HostEndpoint`. That distinction is load-bearing: a bare URL has to keep
 * emitting bare hashes as the user navigates, and collapsing `null` into the
 * default host's id here would start rewriting every existing bookmark to
 * `#/h/local/...` on the first navigation.
 */
export interface HashLocation {
  hostId: string | null;
  route: Route;
}

/**
 * Leading `#/h/<hostId>`, and only when a path separator or the end of the
 * hash follows it — without that lookahead, a future top-level route starting
 * with `h` (`#/hooks`, say, if it were ever shortened) would be eaten as a
 * host segment.
 */
const HOST_SEGMENT = /^#\/h\/([^/?]+)(?=\/|$)/;

/**
 * Splits the optional host segment off the front, then hands the remainder to
 * the existing route cascade untouched.
 *
 * Stripping the prefix *before* `parse` runs is what keeps the "detail route
 * before the generic one" ordering inside it (`planner-agent` ahead of
 * `planner-chat`, per CLAUDE.md) relevant to exactly the strings it was
 * written for — the `h` prefix never enters that cascade, so it cannot
 * reorder or shadow anything in it.
 */
export function parseLocation(hash: string): HashLocation {
  const host = HOST_SEGMENT.exec(hash);
  if (!host?.[1]) return { hostId: null, route: parse(hash) };

  const rest = hash.slice(host[0].length);
  return {
    hostId: decodeURIComponent(host[1]),
    route: parse(rest === '' || rest === '/' ? '#/' : `#${rest}`),
  };
}

/** Inverse of `parseLocation`. A `null` host emits the pre-PA-60 hash exactly. */
export function locationToHash(route: Route, hostId: string | null): string {
  const tail = toHash(route);
  if (hostId === null) return tail;
  const prefix = `#/h/${encodeURIComponent(hostId)}`;
  // `toHash` renders the list route as `#/`; a bare prefix is the tidier
  // equivalent, and `parseLocation` reads both back as the same location.
  return tail === '#/' ? prefix : `${prefix}${tail.slice(1)}`;
}

/**
 * `locationToHash` for a caller with no `navigate` in scope, preserving
 * whichever host the URL is currently on.
 *
 * Exists because a raw `window.location.hash = '#/...'` assignment silently
 * drops the host segment, which typechecks and looks harmless right up until
 * it drops the user onto a different machine's view of the same id.
 */
export function hashForCurrentHost(route: Route): string {
  const hostId = typeof window === 'undefined' ? null : parseLocation(window.location.hash).hostId;
  return locationToHash(route, hostId);
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseJumpParams(hash: string): { turn?: number; event?: string } {
  const qIndex = hash.indexOf('?');
  if (qIndex === -1) return {};
  const qs = new URLSearchParams(hash.slice(qIndex + 1));
  const rawTurn = qs.get('turn');
  const turn =
    rawTurn !== null && /^\d+$/.test(rawTurn.trim())
      ? Number.parseInt(rawTurn.trim(), 10)
      : undefined;
  const event = qs.get('event')?.trim() || undefined;
  return {
    ...(turn !== undefined && Number.isSafeInteger(turn) && turn >= 0 ? { turn } : {}),
    ...(event ? { event } : {}),
  };
}

function appendJumpParams(base: string, route: { turn?: number; event?: string }): string {
  const qs = new URLSearchParams();
  if (route.turn !== undefined && Number.isInteger(route.turn) && route.turn >= 0) {
    qs.set('turn', String(route.turn));
  }
  if (route.event && route.event.trim().length > 0) {
    qs.set('event', route.event.trim());
  }
  const suffix = qs.toString();
  return suffix ? `${base}?${suffix}` : base;
}

function parse(hash: string): Route {
  const session = /^#\/s\/([^/?]+)/.exec(hash);
  if (session?.[1]) {
    return {
      name: 'terminal',
      sessionId: decodeURIComponent(session[1]),
      ...parseJumpParams(hash),
    };
  }

  // Canonical form is `#/c/<id>`; accept `#/chat/<id>` as a deep-link alias (PA-323).
  const chat = /^#\/(?:c|chat)\/([^/?]+)/.exec(hash);
  if (chat?.[1]) {
    return {
      name: 'chat',
      conversationId: decodeURIComponent(chat[1]),
      ...parseJumpParams(hash),
    };
  }

  const searchChats = /^#\/search\/chats(?:\/(.*))?$/.exec(hash);
  if (searchChats) {
    const query = searchChats[1] ? safeDecodeURIComponent(searchChats[1]) : '';
    return query ? { name: 'search-chats', query } : { name: 'search-chats' };
  }

  if (/^#\/trash$/.exec(hash)) return { name: 'trash' };

  const compose = /^#\/new(?:\/(.*))?$/.exec(hash);
  if (compose) {
    const cwd = compose[1] ? decodeURIComponent(compose[1]) : undefined;
    return cwd ? { name: 'compose', cwd } : { name: 'compose' };
  }

  // Before the bare `#/cron` check, or the list route would swallow `#/cron/x`.
  const cronJob = /^#\/cron\/([^/?]+)/.exec(hash);
  if (cronJob?.[1]) return { name: 'cron-job', jobId: decodeURIComponent(cronJob[1]) };

  if (/^#\/cron$/.exec(hash)) return { name: 'cron' };

  // `#/hooks/history` used to be its own route (a separate call-history page);
  // history is now a second section of the webhooks list itself, but this
  // redirect keeps an old bookmark/link landing somewhere sensible rather than
  // parsing `history` as a webhook id, which the generic pattern below would
  // otherwise do — a real id is a UUID, and this regex has no way to tell the
  // two apart.
  if (/^#\/hooks\/history$/.exec(hash)) return { name: 'webhooks' };
  const webhook = /^#\/hooks\/([^/?]+)/.exec(hash);
  if (webhook?.[1]) return { name: 'webhook', webhookId: decodeURIComponent(webhook[1]) };

  if (/^#\/hooks$/.exec(hash)) return { name: 'webhooks' };

  // Before the generic single-chat route below, since both start with
  // `#/planner/` — an agent id is a *second* path segment
  // (`#/planner/agent/<id>`), unlike a chat id, so this has to run first or
  // the literal segment `agent` would be misread as a chat id.
  const plannerAgent = /^#\/planner\/agent\/([^/?]+)/.exec(hash);
  if (plannerAgent?.[1]) return { name: 'planner-agent', agentId: decodeURIComponent(plannerAgent[1]) };

  // Before the bare `#/planner` check, same reason as `cronJob` above.
  const plannerChat = /^#\/planner\/([^/?]+)/.exec(hash);
  if (plannerChat?.[1]) {
    return {
      name: 'planner-chat',
      chatId: decodeURIComponent(plannerChat[1]),
      ...parseJumpParams(hash),
    };
  }

  if (/^#\/planner$/.exec(hash)) return { name: 'planner' };

  // Before the bare `#/hub/templates` check, same detail-before-generic
  // ordering as `cronJob` above. `HOST_SEGMENT` cannot eat the `#/hub/` prefix
  // — it requires a `/` straight after `h` — so these two never enter the
  // cascade with anything stripped off the front.
  const hubTemplate = /^#\/hub\/templates\/([^/?]+)/.exec(hash);
  if (hubTemplate?.[1]) {
    return { name: 'hub-template', templateId: decodeURIComponent(hubTemplate[1]) };
  }

  if (/^#\/hub\/templates$/.exec(hash)) return { name: 'hub-templates' };

  const hubNotesSearch = /^#\/hub\/notes(?:\/(.*))?$/.exec(hash);
  if (hubNotesSearch) {
    const query = hubNotesSearch[1] ? decodeURIComponent(hubNotesSearch[1]) : '';
    return query ? { name: 'hub-notes-search', query } : { name: 'hub-notes-search' };
  }

  const hubChatsSearch = /^#\/hub\/chats(?:\/(.*))?$/.exec(hash);
  if (hubChatsSearch) {
    const query = hubChatsSearch[1] ? safeDecodeURIComponent(hubChatsSearch[1]) : '';
    return query ? { name: 'hub-chats-search', query } : { name: 'hub-chats-search' };
  }

  // PA-251: before the bare `#/hub` check, same detail-before-generic ordering.
  if (/^#\/hub\/agents$/.exec(hash)) return { name: 'hub-agents' };

  if (/^#\/hub$/.exec(hash)) return { name: 'hub' };

  if (/^#\/browsers$/.exec(hash)) return { name: 'browsers' };

  const browser = /^#\/browser\/([^/?]+)/.exec(hash);
  if (browser?.[1]) return { name: 'browser', browserId: decodeURIComponent(browser[1]) };

  // PA-303: Dedicated GoodNotes-style Ink breakout route parsed before `notes-vault`.
  const inkBreakout = /^#\/breakout\/ink\/([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(hash);
  if (inkBreakout?.[1]) {
    const vaultId = decodeURIComponent(inkBreakout[1]);
    const rawNote = inkBreakout[2] ? decodeURIComponent(inkBreakout[2]) : '';
    const qs = inkBreakout[3] ? new URLSearchParams(inkBreakout[3]) : null;
    const dateParam = qs?.get('date')?.trim() || undefined;
    const rawPage = qs?.get('page');
    const pageNum = rawPage && /^[1-9]\d*$/.test(rawPage.trim()) ? Number(rawPage.trim()) : undefined;
    const highlightParam = qs?.get('highlight')?.trim() || undefined;
    return {
      name: 'ink-breakout',
      vaultId,
      ...(rawNote ? { notePath: rawNote } : {}),
      ...(dateParam ? { date: dateParam } : {}),
      ...(pageNum !== undefined ? { page: pageNum } : {}),
      ...(highlightParam ? { highlight: highlightParam } : {}),
    };
  }

  // PA-255 / PA-297: Detail breakout route parsed before the generic `notes-vault` route.
  const notesBreakout = /^#\/breakout\/notes\/([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(hash);
  if (notesBreakout?.[1]) {
    const vaultId = decodeURIComponent(notesBreakout[1]);
    const rawNote = notesBreakout[2] ? decodeURIComponent(notesBreakout[2]) : '';
    const qs = notesBreakout[3] ? new URLSearchParams(notesBreakout[3]) : null;
    const dateParam = qs?.get('date')?.trim() || undefined;
    const rawPage = qs?.get('page');
    const pageNum = rawPage && /^[1-9]\d*$/.test(rawPage.trim()) ? Number(rawPage.trim()) : undefined;
    const highlightParam = qs?.get('highlight')?.trim() || undefined;
    return {
      name: 'notes-breakout',
      vaultId,
      ...(rawNote ? { notePath: rawNote } : {}),
      ...(dateParam ? { date: dateParam } : {}),
      ...(pageNum !== undefined ? { page: pageNum } : {}),
      ...(highlightParam ? { highlight: highlightParam } : {}),
    };
  }

  const notesVault = /^#\/notes\/([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(hash);
  if (notesVault?.[1]) {
    const vaultId = decodeURIComponent(notesVault[1]);
    const rawNote = notesVault[2] ? decodeURIComponent(notesVault[2]) : '';
    const qs = notesVault[3] ? new URLSearchParams(notesVault[3]) : null;
    const dateParam = qs?.get('date')?.trim() || undefined;
    const rawPage = qs?.get('page');
    const pageNum = rawPage && /^[1-9]\d*$/.test(rawPage.trim()) ? Number(rawPage.trim()) : undefined;
    const highlightParam = qs?.get('highlight')?.trim() || undefined;
    const rawIngest = qs?.get('ingest')?.trim().toLowerCase();
    const ingestParam = rawIngest === '1' || rawIngest === 'true' ? true : undefined;
    return {
      name: 'notes-vault',
      vaultId,
      ...(rawNote ? { notePath: rawNote } : {}),
      ...(dateParam ? { date: dateParam } : {}),
      ...(pageNum !== undefined ? { page: pageNum } : {}),
      ...(highlightParam ? { highlight: highlightParam } : {}),
      ...(ingestParam ? { ingest: true } : {}),
    };
  }

  if (/^#\/agents$/.exec(hash)) return { name: 'agents' };

  if (/^#\/providers$/.exec(hash)) return { name: 'providers' };

  if (/^#\/settings$/.exec(hash)) return { name: 'settings' };

  return { name: 'list' };
}

function toHash(route: Route): string {
  switch (route.name) {
    case 'terminal':
      return appendJumpParams(`#/s/${encodeURIComponent(route.sessionId)}`, route);
    case 'chat':
      return appendJumpParams(`#/c/${encodeURIComponent(route.conversationId)}`, route);
    case 'compose':
      return route.cwd ? `#/new/${encodeURIComponent(route.cwd)}` : '#/new';
    case 'agents':
      return '#/agents';
    case 'search-chats':
      return route.query ? `#/search/chats/${encodeURIComponent(route.query)}` : '#/search/chats';
    case 'trash':
      return '#/trash';
    case 'settings':
      return '#/settings';
    case 'providers':
      return '#/providers';
    case 'cron':
      return '#/cron';
    case 'cron-job':
      return `#/cron/${encodeURIComponent(route.jobId)}`;
    case 'webhooks':
      return '#/hooks';
    case 'webhook':
      return `#/hooks/${encodeURIComponent(route.webhookId)}`;
    case 'planner':
      return '#/planner';
    case 'planner-chat':
      return appendJumpParams(`#/planner/${encodeURIComponent(route.chatId)}`, route);
    case 'planner-agent':
      return `#/planner/agent/${encodeURIComponent(route.agentId)}`;
    case 'browser':
      return `#/browser/${encodeURIComponent(route.browserId)}`;
    case 'browsers':
      return '#/browsers';
    case 'notes-vault': {
      const base = route.notePath
        ? `#/notes/${encodeURIComponent(route.vaultId)}/${encodeURIComponent(route.notePath)}`
        : `#/notes/${encodeURIComponent(route.vaultId)}`;
      const qs = new URLSearchParams();
      if (route.date) qs.set('date', route.date);
      if (route.page && Number.isInteger(route.page) && route.page >= 1) qs.set('page', String(route.page));
      if (route.highlight) qs.set('highlight', route.highlight);
      if (route.ingest) qs.set('ingest', '1');
      const suffix = qs.toString();
      return suffix ? `${base}?${suffix}` : base;
    }
    case 'notes-breakout': {
      const base = route.notePath
        ? `#/breakout/notes/${encodeURIComponent(route.vaultId)}/${encodeURIComponent(route.notePath)}`
        : `#/breakout/notes/${encodeURIComponent(route.vaultId)}`;
      const qs = new URLSearchParams();
      if (route.date) qs.set('date', route.date);
      if (route.page && Number.isInteger(route.page) && route.page >= 1) qs.set('page', String(route.page));
      if (route.highlight) qs.set('highlight', route.highlight);
      const suffix = qs.toString();
      return suffix ? `${base}?${suffix}` : base;
    }
    case 'ink-breakout': {
      const base = route.notePath
        ? `#/breakout/ink/${encodeURIComponent(route.vaultId)}/${encodeURIComponent(route.notePath)}`
        : `#/breakout/ink/${encodeURIComponent(route.vaultId)}`;
      const qs = new URLSearchParams();
      if (route.date) qs.set('date', route.date);
      if (route.page && Number.isInteger(route.page) && route.page >= 1) qs.set('page', String(route.page));
      if (route.highlight) qs.set('highlight', route.highlight);
      const suffix = qs.toString();
      return suffix ? `${base}?${suffix}` : base;
    }
    case 'hub':
      return '#/hub';
    case 'hub-agents':
      return '#/hub/agents';
    case 'hub-notes-search':
      return route.query ? `#/hub/notes/${encodeURIComponent(route.query)}` : '#/hub/notes';
    case 'hub-chats-search':
      return route.query ? `#/hub/chats/${encodeURIComponent(route.query)}` : '#/hub/chats';
    case 'hub-templates':
      return '#/hub/templates';
    case 'hub-template':
      return `#/hub/templates/${encodeURIComponent(route.templateId)}`;
    default:
      return '#/';
  }
}

/**
 * Hash routing rather than the History API: it needs no server-side rewrites
 * and, more importantly, reloading the page on a phone lands back on the same
 * session instead of the session list.
 */
export function useHashRoute(): [
  Route,
  (route: Route, opts?: { hostId?: string | null }) => void,
  HostEndpoint,
  /**
   * The raw host segment, `null` when the hash has none (PA-67).
   *
   * Returned alongside the resolved endpoint because the two answer different
   * questions and only one of them can be answered by an address: "no segment"
   * is what tells the aggregated home apart from one host's own home, and
   * `resolveHostEndpoint` deliberately collapses both onto the default host.
   * `resolveSelection` is what reads this.
   */
  string | null,
] {
  const [location, setLocation] = useState<HashLocation>(() => parseLocation(window.location.hash));
  const locationRef = useRef<HashLocation>(location);
  locationRef.current = location;
  // Tracks a View Transition target scheduled via `document.startViewTransition`
  // whose DOM commit is still deferred pending old-frame capture. Kept in its
  // own ref (separate from `locationRef`, which is overwritten on every render)
  // so the `hashchange` triggered by `navigate` updating `window.location.hash`
  // ignores the in-flight target instead of rendering the new route early.
  const inFlightTransitionRef = useRef<{
    hash: string;
    location: HashLocation;
    token: number;
  } | null>(null);
  const transitionTokenRef = useRef(0);
  const mountedRef = useRef(true);

  const commitLocation = useCallback((next: HashLocation) => {
    const inFlight = inFlightTransitionRef.current;
    const prev = inFlight?.location ?? locationRef.current;
    const prevHash = locationToHash(prev.route, prev.hostId);
    const nextHash = locationToHash(next.route, next.hostId);
    if (prevHash === nextHash) {
      return;
    }

    const renderedHash = locationToHash(locationRef.current.route, locationRef.current.hostId);
    if (inFlight !== null && nextHash === renderedHash) {
      // Navigating back to the already-rendered route before the in-flight
      // transition ever committed: abort the stale transition cleanly.
      transitionTokenRef.current += 1;
      inFlightTransitionRef.current = null;
      cancelActiveIosViewTransition();
      return;
    }

    const direction = getViewTransitionDirection(prev.route, next.route);
    const token = ++transitionTokenRef.current;

    if (!direction || !canRunIosViewTransition()) {
      if (inFlight !== null) {
        inFlightTransitionRef.current = null;
        cancelActiveIosViewTransition();
      }
      locationRef.current = next;
      setLocation(next);
      return;
    }

    let committed = false;
    inFlightTransitionRef.current = { hash: nextHash, location: next, token };

    const applyNext = (syncFlush: boolean): void => {
      if (committed || !mountedRef.current || transitionTokenRef.current !== token) {
        return;
      }
      committed = true;
      locationRef.current = next;
      if (inFlightTransitionRef.current?.token === token) {
        inFlightTransitionRef.current = null;
      }
      if (syncFlush) {
        try {
          flushSync(() => setLocation(next));
          return;
        } catch {
          // Fallback cleanly if invoked during an active React render/effect flush.
        }
      }
      setLocation(next);
    };

    const started = runIosViewTransition(direction, () => applyNext(true), {
      onSettle: () => {
        if (inFlightTransitionRef.current?.token === token) {
          inFlightTransitionRef.current = null;
        }
        // If the transition was skipped or aborted before the browser invoked
        // the update callback (and no newer navigation superseded us), commit
        // the target route so navigation can never get stuck on the old view.
        if (!committed && mountedRef.current && transitionTokenRef.current === token) {
          applyNext(false);
        }
      },
    });

    if (!started && inFlightTransitionRef.current?.token === token) {
      inFlightTransitionRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onChange = (): void => {
      const next = parseLocation(window.location.hash);
      const nextHash = locationToHash(next.route, next.hostId);
      if (inFlightTransitionRef.current?.hash === nextHash) {
        return;
      }
      commitLocation(next);
    };
    window.addEventListener('hashchange', onChange);
    return () => {
      mountedRef.current = false;
      inFlightTransitionRef.current = null;
      window.removeEventListener('hashchange', onChange);
    };
  }, [commitLocation]);

  const navigate = useCallback(
    (next: Route, opts?: { hostId?: string | null }) => {
      // Update state right away rather than waiting on `hashchange`, which the
      // browser fires as a separate, later task — not synchronously within this
      // call. A caller that reads its own props again in the same tick right
      // after calling `navigate` (e.g. `DesktopShell` closing a tab and falling
      // back to a neighbor) would otherwise still see the *old* route for one
      // more render, with nothing to say a new one is already on its way. The
      // `hashchange` listener still fires when the hash actually changes; it
      // just re-parses to the same route this already set, which is a harmless
      // no-op re-render.
      //
      // The host is preserved unless the caller explicitly names one. Carrying
      // it here rather than on every `Route` variant is deliberate: the
      // alternative makes all 42 `navigate({ ... })` call sites responsible for
      // threading a field they do not care about, and any one that forgot would
      // silently teleport the user back to the default host while still
      // typechecking. It is re-read from the URL rather than from state so that
      // this stays a pure `useCallback` with no dependency on the current
      // location — the hash is the authoritative copy either way.
      const hostId =
        opts && 'hostId' in opts ? (opts.hostId ?? null) : parseLocation(window.location.hash).hostId;
      commitLocation({ hostId, route: next });
      const hash = locationToHash(next, hostId);
      if (window.location.hash !== hash) window.location.hash = hash;
    },
    [commitLocation],
  );

  return [location.route, navigate, resolveHostEndpoint(location.hostId), location.hostId];
}
