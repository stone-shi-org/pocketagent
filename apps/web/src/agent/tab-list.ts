import type { Route } from '../hooks/useHashRoute.js';

/**
 * A tab is a live/finished terminal session, a read-only chat preview, a
 * Pocket Agent chat (PA-36), the per-host Agents Kanban view (`agents`), a
 * shared browser (`browser`), or one of the "full screen" admin pages —
 * Settings, Cron, Webhooks, Pocket Agents (the `planner` route — the agent
 * *list*, not a `planner-chat`), Browsers list and each one's own detail/editor
 * sub-route (PA-36 round 2, reporter: "'Setting' tab concept should also apply
 * to webhook, pocket agent, cron ... all those share one tab"). These are the
 * only route kinds that open beside the sidebar rather than replacing the
 * whole workspace pane.
 */
export type TabRoute = Extract<
  Route,
  | { name: 'terminal' }
  | { name: 'chat' }
  | { name: 'planner-chat' }
  | { name: 'agents' }
  // PA-323: dedicated per-host singleton tab for Chat Transcript Search so results stay mounted beside opened chats.
  | { name: 'search-chats' }
  // Dedicated per-host singleton tab for the chat recycle bin.
  | { name: 'trash' }
  | { name: 'settings' }
  | { name: 'providers' }
  | { name: 'cron' }
  | { name: 'cron-job' }
  | { name: 'webhooks' }
  | { name: 'webhook' }
  | { name: 'planner' }
  | { name: 'planner-agent' }
  // PA-178: one tab per shared browser, and the list in the admin tab.
  | { name: 'browser' }
  | { name: 'browsers' }
  // PA-188: one tab per Notes vault per host; switching notes stays in the same vault tab.
  | { name: 'notes-vault' }
>;

/**
 * Minimal shape shared by every tab strip (the outer desktop workspace strip
 * and the nested per-vault note tab strip).
 */
export interface BaseTabItem {
  id: string;
  /** VS Code's name for the one tab a single click in the explorer reuses,
      rather than piling up a new tab per click — see `genericTabListReducer`'s
      `openPreview`/`openPermanent` cases. Absent (not `false`) for a tab
      opened any other way, same as `dragging` on `TabBar`'s own tab state. */
  preview?: boolean;
  /** Pinned tabs stay grouped at the front of the tab strip and are immune to
      "Close All" / "Close all except this one" triggered from other tabs. */
  pinned?: boolean;
}

export interface OpenTab extends BaseTabItem {
  /**
   * Which host this tab's route belongs to (PA-67).
   *
   * Carried on the tab rather than inside `TabRoute` for the same reason the
   * hash carries it alongside `Route` rather than inside every variant: a
   * session id means nothing without a machine, but none of the ~42
   * `navigate({ ... })` call sites should have to thread one. Here it is
   * mandatory, because a tab without a host cannot be rendered — the pane has
   * to know who to ask.
   */
  hostId: string;
  route: TabRoute;
}

export function isTabRoute(route: Route): route is TabRoute {
  return (
    route.name === 'terminal' ||
    route.name === 'chat' ||
    route.name === 'planner-chat' ||
    route.name === 'agents' ||
    route.name === 'search-chats' ||
    route.name === 'trash' ||
    route.name === 'settings' ||
    route.name === 'providers' ||
    route.name === 'cron' ||
    route.name === 'cron-job' ||
    route.name === 'webhooks' ||
    route.name === 'webhook' ||
    route.name === 'planner' ||
    route.name === 'planner-agent' ||
    route.name === 'browser' ||
    route.name === 'browsers' ||
    route.name === 'notes-vault'
  );
}

/**
 * Every admin-page route kind (`settings`/`providers`/`cron`/`cron-job`/
 * `webhooks`/`webhook`/`planner`/`planner-agent`/`browsers`) maps to one
 * sentinel id per host — `s:settings:<hostId>`. Within a host that gives the
 * whole group "only one tab, ever, showing whichever of the admin pages you're
 * currently on" for free: `openPermanent`/`sync` already dedup by id, so
 * navigating from Cron to Webhooks just updates the one existing tab's route
 * (see `sync`'s own comment on why it has to, unlike every other tab kind)
 * rather than opening a second tab.
 *
 * The Agents Kanban board (`agents`) gets its own per-host singleton id
 * (`a:agents:<hostId>`) rather than sharing `s:settings:<hostId>`, so it stays
 * open beside both chat tabs and admin pages (for example, opening a queued
 * webhook from the Agents board never overwrites the board tab).
 *
 * **Every id is host-qualified since PA-67, and it has to be.** A cron job, a
 * webhook and a Pocket Agent all belong to one machine, so a single global
 * `s:settings` tab would show host B's jobs under a title that still said host
 * A — and `t:<sessionId>` would collide outright for two hosts that happen to
 * share a session id, silently rendering one machine's transcript in the
 * other's tab. Both failures typecheck perfectly, which is why this is the
 * riskiest change in the multi-host UI and why `tab-list.test.ts` pins it.
 * Persisted ids from before PA-67 carry no host: `open-tabs-pref.ts` migrates
 * them onto the default host at load rather than discarding the tab strip.
 */
export function tabIdFor(route: TabRoute, hostId: string): string {
  switch (route.name) {
    case 'terminal':
      return `t:${hostId}:${route.sessionId}`;
    case 'chat':
      return `c:${hostId}:${route.conversationId}`;
    case 'planner-chat':
      return `p:${hostId}:${route.chatId}`;
    case 'agents':
      return `a:agents:${hostId}`;
    case 'search-chats':
      return `q:search-chats:${hostId}`;
    case 'trash':
      return `r:trash:${hostId}`;
    case 'browser':
      return `b:${hostId}:${route.browserId}`;
    case 'notes-vault':
      return `n:${hostId}:${route.vaultId}`;
    case 'settings':
    case 'providers':
    case 'cron':
    case 'cron-job':
    case 'webhooks':
    case 'webhook':
    case 'planner':
    case 'planner-agent':
    case 'browsers':
      return `s:settings:${hostId}`;
  }
}

export type GenericTabListAction<T extends BaseTabItem> =
  | { type: 'openPreview'; item: Omit<T, 'preview' | 'pinned'>; pinned?: boolean }
  | { type: 'openPermanent'; item: Omit<T, 'preview' | 'pinned'>; pinned?: boolean }
  | { type: 'replace'; id: string; item: Omit<T, 'preview' | 'pinned'>; pinned?: boolean }
  | { type: 'setPinned'; id: string; pinned: boolean }
  | { type: 'syncPinned'; updates: ReadonlyMap<string, boolean> }
  | { type: 'close'; id: string }
  | { type: 'reorder'; orderedIds: string[] };

export type TabListAction =
  | { type: 'sync'; route: Route; hostId: string; pinned?: boolean }
  | { type: 'openPreview'; route: TabRoute; hostId: string; pinned?: boolean }
  | { type: 'openPermanent'; route: TabRoute; hostId: string; pinned?: boolean }
  | { type: 'replace'; id: string; route: TabRoute; hostId: string; pinned?: boolean }
  | { type: 'setPinned'; id: string; pinned: boolean }
  | { type: 'syncPinned'; updates: ReadonlyMap<string, boolean> }
  | { type: 'close'; id: string }
  | { type: 'reorder'; orderedIds: string[] };

function withoutTabFlags<T extends BaseTabItem>(item: T | Omit<T, 'preview' | 'pinned'>): Omit<T, 'preview' | 'pinned'> {
  const { preview: _preview, pinned: _pinned, ...rest } = item as T;
  return rest;
}

function asPermanentTab<T extends BaseTabItem>(item: T | Omit<T, 'preview' | 'pinned'>): T {
  return withoutTabFlags(item) as T;
}

function asPreviewTab<T extends BaseTabItem>(item: T | Omit<T, 'preview' | 'pinned'>): T {
  return { ...withoutTabFlags(item), preview: true } as T;
}

function asPinnedTab<T extends BaseTabItem>(item: T | Omit<T, 'preview' | 'pinned'>): T {
  return { ...withoutTabFlags(item), pinned: true } as T;
}

/** Keeps every pinned tab ahead of every unpinned tab while preserving relative order in each group. */
export function partitionPinned<T extends BaseTabItem>(tabs: readonly T[]): T[] {
  const pinned: T[] = [];
  const unpinned: T[] = [];
  for (const tab of tabs) {
    if (tab.pinned) pinned.push(tab);
    else unpinned.push(tab);
  }
  return [...pinned, ...unpinned];
}

/** Inserts a pinned tab at the end of the front pinned block (immediately before the first unpinned tab). */
export function insertAtEndOfPinned<T extends BaseTabItem>(tabs: readonly T[], tab: T): T[] {
  const firstUnpinned = tabs.findIndex((t) => !t.pinned);
  if (firstUnpinned === -1) return [...tabs, tab];
  return [...tabs.slice(0, firstUnpinned), tab, ...tabs.slice(firstUnpinned)];
}

/** Inserts an unpinned tab at the start of the unpinned block (immediately after the last pinned tab). */
export function insertAtStartOfUnpinned<T extends BaseTabItem>(tabs: readonly T[], tab: T): T[] {
  const firstUnpinned = tabs.findIndex((t) => !t.pinned);
  if (firstUnpinned === -1) return [...tabs, tab];
  return [...tabs.slice(0, firstUnpinned), tab, ...tabs.slice(firstUnpinned)];
}

/**
 * Pure, item-agnostic tab strip reducer shared by both the outer desktop
 * workspace strip (`OpenTab`) and the nested per-vault note strip (`NoteTab`).
 *
 * Owns pin partitioning, VS Code-style single-slot preview replacement,
 * promotion to permanent, in-place replacement, close, and pinned-preserving
 * reorder so both strips behave identically and share one test suite.
 */
export function genericTabListReducer<T extends BaseTabItem>(
  tabs: T[],
  action: GenericTabListAction<T>,
): T[] {
  switch (action.type) {
    case 'openPreview': {
      // A single click on a tree row: an already-open tab just switches to it,
      // untouched. A new item replaces whichever tab is *currently* marked
      // preview, in that tab's own slot, rather than appending — there is only
      // ever one preview tab, exactly like VS Code's explorer.
      // When the item is already pinned, opening it lands directly as a pinned
      // permanent tab at the front instead of preview.
      const id = action.item.id;
      if (action.pinned) {
        const index = tabs.findIndex((t) => t.id === id);
        if (index === -1) {
          return insertAtEndOfPinned(tabs, asPinnedTab(action.item));
        }
        const existing = tabs[index]!;
        if (existing.pinned && !existing.preview) return tabs;
        const rest = tabs.filter((_, i) => i !== index);
        return insertAtEndOfPinned(rest, asPinnedTab(existing));
      }
      if (tabs.some((t) => t.id === id)) return tabs;
      const previewIndex = tabs.findIndex((t) => t.preview && !t.pinned);
      if (previewIndex === -1) {
        return [...tabs, asPreviewTab(action.item)];
      }
      const next = tabs.slice();
      next[previewIndex] = asPreviewTab(action.item);
      return next;
    }
    case 'openPermanent': {
      // A double click (or explicit open): an item not open yet gets a normal,
      // non-preview tab. One already open as this strip's preview tab is "kept"
      // in place — same slot, just no longer liable to be replaced by the next
      // single click elsewhere. Already open and not preview: nothing to do.
      const id = action.item.id;
      const index = tabs.findIndex((t) => t.id === id);
      if (action.pinned) {
        if (index === -1) {
          return insertAtEndOfPinned(tabs, asPinnedTab(action.item));
        }
        const existing = tabs[index]!;
        if (existing.pinned && !existing.preview) return tabs;
        const rest = tabs.filter((_, i) => i !== index);
        return insertAtEndOfPinned(rest, asPinnedTab(existing));
      }
      if (index === -1) return [...tabs, asPermanentTab(action.item)];
      const existing = tabs[index]!;
      if (!existing.preview) return tabs;
      const next = tabs.slice();
      next[index] = asPermanentTab(existing);
      return next;
    }
    case 'replace': {
      // Replaces an existing tab in-place in its same slot, cleared of the
      // `preview` flag while preserving pin state.
      const newId = action.item.id;
      const index = tabs.findIndex((t) => t.id === action.id);
      if (index === -1) {
        if (tabs.some((t) => t.id === newId)) return tabs;
        if (action.pinned) {
          return insertAtEndOfPinned(tabs, asPinnedTab(action.item));
        }
        return [...tabs, asPermanentTab(action.item)];
      }
      const existing = tabs[index]!;
      const existingNew = tabs.find((t, i) => i !== index && t.id === newId);
      const pinned = Boolean(existing.pinned || existingNew?.pinned || action.pinned);
      const filtered = tabs.filter((t, i) => i === index || t.id !== newId);
      const filteredIndex = filtered.findIndex((t) => t.id === action.id);
      const next = filtered.slice();
      next[filteredIndex] = pinned ? asPinnedTab(action.item) : asPermanentTab(action.item);
      return pinned ? partitionPinned(next) : next;
    }
    case 'setPinned': {
      const index = tabs.findIndex((t) => t.id === action.id);
      if (index === -1) return tabs;
      const current = tabs[index]!;
      if (Boolean(current.pinned) === action.pinned && (!action.pinned || !current.preview)) {
        return tabs;
      }
      const rest = tabs.filter((_, i) => i !== index);
      if (action.pinned) {
        return insertAtEndOfPinned(rest, asPinnedTab(current));
      }
      return insertAtStartOfUnpinned(rest, asPermanentTab(current));
    }
    case 'syncPinned': {
      let changed = false;
      const next = tabs.map((tab) => {
        const desired = action.updates.get(tab.id);
        if (desired === undefined) return tab;
        const currentlyPinned = Boolean(tab.pinned);
        if (desired === currentlyPinned && (!desired || !tab.preview)) return tab;
        changed = true;
        if (desired) {
          return asPinnedTab(tab);
        }
        return tab.preview ? asPreviewTab(tab) : asPermanentTab(tab);
      });
      return changed ? partitionPinned(next) : tabs;
    }
    case 'close':
      return tabs.filter((t) => t.id !== action.id);
    case 'reorder': {
      const byId = new Map(tabs.map((t) => [t.id, t]));
      const next = action.orderedIds.map((id) => byId.get(id)).filter((t): t is T => t !== undefined);
      // Anything not present in `orderedIds` shouldn't happen, but stays
      // appended rather than silently dropped if it ever does.
      const missing = tabs.filter((t) => !action.orderedIds.includes(t.id));
      return partitionPinned([...next, ...missing]);
    }
    default:
      return tabs;
  }
}

/**
 * The open-tab list as a pure reducer, deliberately free of side effects.
 *
 * `DesktopShell` used to manage this with a `setState` updater that also
 * called `onNavigate` (a side effect on a *different* component's state)
 * from inside itself, keyed off a `activeTabId` value captured in a
 * `useCallback` closure. That closure only refreshes once a render commits —
 * so closing two tabs back to back (a fast double-click, or closing the very
 * tab a first close just fell back to) had the second call check the closed
 * tab's id against a *stale* `activeTabId` still naming the first tab, silently
 * skip the fallback navigation, and leave the route pointing at a tab that no
 * longer existed. The next render then saw that route "missing" from the list
 * and added it right back — a closed tab resurrected as an inert, unreachable
 * ghost in the strip. A pure reducer can't drift out of sync with itself like
 * that: every action is applied to whatever the list actually is, in the order
 * dispatched, with nothing keyed off a value that might be stale. Whatever
 * navigation is still needed after a close is `DesktopShell`'s job, computed
 * from this same function's return value at the moment of the call — see its
 * own doc comment for how it stays correct across rapid, same-tick closes too.
 */
export function tabListReducer(tabs: OpenTab[], action: TabListAction): OpenTab[] {
  switch (action.type) {
    case 'sync': {
      if (!isTabRoute(action.route)) return tabs;
      const id = tabIdFor(action.route, action.hostId);
      const index = tabs.findIndex((t) => t.id === id);
      const existing = tabs[index];
      if (index === -1 || !existing) {
        if (action.pinned) {
          return insertAtEndOfPinned(tabs, { id, hostId: action.hostId, route: action.route, pinned: true });
        }
        return [...tabs, { id, hostId: action.hostId, route: action.route }];
      }
      // A terminal/chat/planner-chat tab's own id already encodes the only
      // field its route carries, so re-syncing the same session/chat is
      // always a true no-op. The shared admin-page tab (PA-36 round 2) is
      // the one place that isn't true: `settings`, `cron`, `webhook`, ... all
      // collapse to the fixed `s:settings` id, so navigating from Cron to
      // Webhooks re-syncs *the same* tab id with a genuinely different
      // route, and that has to overwrite what's stored or the tab would
      // freeze on whichever of the seven pages it was first opened to. The
      // reference check (rather than a deep-equal) is enough: every real
      // navigation — a hash change, a click — constructs a fresh route
      // object, so this only ever short-circuits the truly-unchanged case
      // (e.g. re-selecting a tab that's already active), which is what keeps
      // this returning the exact same array reference for that case, same as
      // before this route ever needed updating.
      const shouldPin = Boolean(action.pinned) && !existing.pinned;
      if (existing.route === action.route && !shouldPin) return tabs;
      if (shouldPin) {
        const rest = tabs.filter((_, i) => i !== index);
        return insertAtEndOfPinned(rest, {
          id: existing.id,
          hostId: existing.hostId,
          route: action.route,
          pinned: true,
        });
      }
      const next = tabs.slice();
      next[index] = { ...existing, route: action.route };
      return next;
    }
    case 'openPreview':
      return genericTabListReducer(tabs, {
        type: 'openPreview',
        item: { id: tabIdFor(action.route, action.hostId), hostId: action.hostId, route: action.route },
        ...(action.pinned !== undefined ? { pinned: action.pinned } : {}),
      });
    case 'openPermanent':
      return genericTabListReducer(tabs, {
        type: 'openPermanent',
        item: { id: tabIdFor(action.route, action.hostId), hostId: action.hostId, route: action.route },
        ...(action.pinned !== undefined ? { pinned: action.pinned } : {}),
      });
    case 'replace':
      return genericTabListReducer(tabs, {
        type: 'replace',
        id: action.id,
        item: { id: tabIdFor(action.route, action.hostId), hostId: action.hostId, route: action.route },
        ...(action.pinned !== undefined ? { pinned: action.pinned } : {}),
      });
    case 'setPinned':
    case 'syncPinned':
    case 'close':
    case 'reorder':
      return genericTabListReducer(tabs, action);
    default:
      return tabs;
  }
}

/**
 * The tab a browser-style "closing a tab focuses a neighbor" affordance would
 * land on: the one that slides into the closed tab's slot, else the one
 * before it, else nothing is left to show.
 */
export function fallbackAfterClose<T extends BaseTabItem>(
  tabsBeforeClose: readonly T[],
  closedId: string,
): T | null {
  const index = tabsBeforeClose.findIndex((t) => t.id === closedId);
  if (index === -1) return null;
  const next = genericTabListReducer([...tabsBeforeClose], { type: 'close', id: closedId });
  return next[index] ?? next[index - 1] ?? null;
}

/**
 * Which tabs "Close All" should close when invoked from `sourceTabId`.
 * Pinned tabs are unaffected by "Close All" from any other tab, while a pinned
 * tab still closes when "Close All" is invoked on itself.
 */
export function tabsToCloseOnCloseAll<T extends BaseTabItem>(
  tabs: readonly T[],
  sourceTabId?: string,
): T[] {
  return tabs.filter((tab) => !tab.pinned || (sourceTabId !== undefined && tab.id === sourceTabId));
}

/**
 * Which tabs "Close all except this one" should close when keeping `keepId`.
 * Pinned tabs are always kept regardless of which tab triggered the action.
 */
export function tabsToCloseOnCloseOthers<T extends BaseTabItem>(
  tabs: readonly T[],
  keepId: string,
): T[] {
  return tabs.filter((tab) => !tab.pinned && tab.id !== keepId);
}

/**
 * Which tabs "Close tabs to the right" should close relative to `sourceTabId`.
 * Pinned tabs are never closed by this action.
 */
export function tabsToCloseOnCloseToRight<T extends BaseTabItem>(
  tabs: readonly T[],
  sourceTabId: string,
): T[] {
  const index = tabs.findIndex((t) => t.id === sourceTabId);
  if (index === -1) return [];
  return tabs.slice(index + 1).filter((tab) => !tab.pinned);
}
