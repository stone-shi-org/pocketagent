import { describe, expect, it } from 'vitest';
import {
  fallbackAfterClose,
  genericTabListReducer,
  tabIdFor,
  tabListReducer,
  tabsToCloseOnCloseAll,
  tabsToCloseOnCloseOthers,
  tabsToCloseOnCloseToRight,
  type BaseTabItem,
  type OpenTab,
} from './tab-list.js';
import { singleEntryNoteHistory } from '../notes/note-nav-history.js';
import type { NoteTab } from '../notes/note-tabs.js';

/** Every fixture is on this host unless a test says otherwise. */
const H = 'local';

const tabA: OpenTab = { id: 't:local:a', hostId: H, route: { name: 'terminal', sessionId: 'a' } };
const tabB: OpenTab = { id: 't:local:b', hostId: H, route: { name: 'terminal', sessionId: 'b' } };
const tabC: OpenTab = { id: 'c:local:c', hostId: H, route: { name: 'chat', conversationId: 'c' } };
const tabP: OpenTab = { id: 'p:local:p1', hostId: H, route: { name: 'planner-chat', chatId: 'p1' } };
const tabP2: OpenTab = { id: 'p:local:p2', hostId: H, route: { name: 'planner-chat', chatId: 'p2' } };
const tabAgents: OpenTab = { id: 'a:agents:local', hostId: H, route: { name: 'agents' } };
const tabS: OpenTab = { id: 's:settings:local', hostId: H, route: { name: 'settings' } };
const tabCron: OpenTab = { id: 's:settings:local', hostId: H, route: { name: 'cron' } };
const tabWebhooks: OpenTab = { id: 's:settings:local', hostId: H, route: { name: 'webhooks' } };
const tabWebhook: OpenTab = {
  id: 's:settings:local',
  hostId: H,
  route: { name: 'webhook', webhookId: 'w1' },
};
const tabPlanner: OpenTab = { id: 's:settings:local', hostId: H, route: { name: 'planner' } };

describe('tabIdFor', () => {
  it('namespaces every tabbable route kind so they can never collide', () => {
    expect(tabIdFor({ name: 'terminal', sessionId: 'x' }, H)).toBe('t:local:x');
    expect(tabIdFor({ name: 'chat', conversationId: 'x' }, H)).toBe('c:local:x');
    expect(tabIdFor({ name: 'planner-chat', chatId: 'x' }, H)).toBe('p:local:x');
    // Agents Kanban view is a dedicated singleton tab per host, separate from Settings.
    expect(tabIdFor({ name: 'agents' }, H)).toBe('a:agents:local');
    expect(tabIdFor({ name: 'agents' }, 'dev02')).toBe('a:agents:dev02');
    // PA-323: Chat Transcript Search is a dedicated singleton tab per host, separate from Settings & Agents.
    expect(tabIdFor({ name: 'search-chats' }, H)).toBe('q:search-chats:local');
    expect(tabIdFor({ name: 'search-chats', query: 'oauth' }, H)).toBe('q:search-chats:local');
    expect(tabIdFor({ name: 'search-chats' }, 'dev02')).toBe('q:search-chats:dev02');
    // Recycle bin is a dedicated singleton tab per host.
    expect(tabIdFor({ name: 'trash' }, H)).toBe('r:trash:local');
    expect(tabIdFor({ name: 'trash' }, 'dev02')).toBe('r:trash:dev02');
    // PA-178: a shared browser is its own tab, one per browser per host.
    expect(tabIdFor({ name: 'browser', browserId: 'pocket-a1' }, H)).toBe('b:local:pocket-a1');
    expect(tabIdFor({ name: 'browser', browserId: 'pocket-a1' }, 'dev02')).toBe('b:dev02:pocket-a1');
    // PA-188: each Notes vault is its own tab per host; switching notes inside it shares the tab.
    expect(tabIdFor({ name: 'notes-vault', vaultId: 'v1' }, H)).toBe('n:local:v1');
    expect(tabIdFor({ name: 'notes-vault', vaultId: 'v1', notePath: 'Welcome.md' }, H)).toBe('n:local:v1');
    expect(tabIdFor({ name: 'notes-vault', vaultId: 'v1' }, 'dev02')).toBe('n:dev02:v1');
  });

  it('maps every admin-page route to the same fixed sentinel id (PA-36 round 2)', () => {
    // The whole mechanism behind "Settings, Cron, Webhooks and Pocket Agents
    // all share one tab": dedup-by-id in `openPermanent`/`sync` does the
    // rest for free, exactly as it already did for Settings alone.
    expect(tabIdFor({ name: 'settings' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'providers' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'cron' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'cron-job', jobId: 'j1' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'webhooks' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'webhook', webhookId: 'w1' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'planner' }, H)).toBe('s:settings:local');
    expect(tabIdFor({ name: 'planner-agent', agentId: 'a1' }, H)).toBe('s:settings:local');
    // PA-178: the Browsers list is an admin page; each browser is not.
    expect(tabIdFor({ name: 'browsers' }, H)).toBe('s:settings:local');
  });

  it('opens a browser in its own tab beside a chat, and reopening it switches to it (PA-178)', () => {
    const browser = { name: 'browser', browserId: 'pocket-a1' } as const;
    let tabs = tabListReducer([tabP], { type: 'sync', route: browser, hostId: H });
    expect(tabs.map((t) => t.id)).toEqual(['p:local:p1', 'b:local:pocket-a1']);
    tabs = tabListReducer(tabs, { type: 'sync', route: { name: 'browser', browserId: 'pocket-a1' }, hostId: H });
    expect(tabs).toHaveLength(2);
  });
});

describe('tabIdFor: host qualification (PA-67)', () => {
  it('never collides across hosts for the same session id', () => {
    // The multi-host UI's sharpest bug, and one that typechecks perfectly:
    // two machines can hand out the same session id (or the same chat id),
    // and an unqualified `t:<sessionId>` renders one host's transcript in the
    // other host's tab.
    const route = { name: 'terminal', sessionId: 'same-id' } as const;
    expect(tabIdFor(route, 'local')).not.toBe(tabIdFor(route, 'dev02'));
  });

  it('gives each host its own admin tab', () => {
    // A cron job, a webhook and a Pocket Agent all belong to one machine, so
    // one global `s:settings` tab would show the wrong host's rows under the
    // right title.
    expect(tabIdFor({ name: 'settings' }, 'local')).toBe('s:settings:local');
    expect(tabIdFor({ name: 'cron' }, 'dev02')).toBe('s:settings:dev02');
    expect(tabIdFor({ name: 'settings' }, 'dev02')).not.toBe(
      tabIdFor({ name: 'settings' }, 'local'),
    );
  });

  it('keeps two hosts\' tabs for one session id open side by side', () => {
    const route = { name: 'terminal', sessionId: 'shared' } as const;
    let tabs = tabListReducer([], { type: 'openPermanent', route, hostId: 'local' });
    tabs = tabListReducer(tabs, { type: 'openPermanent', route, hostId: 'dev02' });
    expect(tabs).toHaveLength(2);
    expect(tabs.map((t) => t.hostId)).toEqual(['local', 'dev02']);
  });

  it('closes only the tab belonging to the host that asked', () => {
    const route = { name: 'terminal', sessionId: 'shared' } as const;
    let tabs = tabListReducer([], { type: 'openPermanent', route, hostId: 'local' });
    tabs = tabListReducer(tabs, { type: 'openPermanent', route, hostId: 'dev02' });
    tabs = tabListReducer(tabs, { type: 'close', id: tabIdFor(route, 'local') });
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.hostId).toBe('dev02');
  });
});

describe('tabListReducer: sync', () => {
  it('appends the routed tab when it is not already open', () => {
    const next = tabListReducer([tabA], { type: 'sync', route: tabB.route, hostId: H });
    expect(next).toEqual([tabA, tabB]);
  });

  it('returns the same array reference when the tab is already open', () => {
    const tabs = [tabA, tabB];
    const next = tabListReducer(tabs, { type: 'sync', route: tabA.route, hostId: H });
    expect(next).toBe(tabs);
  });

  it('ignores a non-tabbable route (compose/list)', () => {
    const tabs = [tabA];
    expect(tabListReducer(tabs, { type: 'sync', route: { name: 'list' }, hostId: H })).toBe(tabs);
    expect(tabListReducer(tabs, { type: 'sync', route: { name: 'compose' }, hostId: H })).toBe(tabs);
  });

  it('opens the Agents Kanban view in its own per-host singleton tab beside chats and admin tabs', () => {
    let tabs = tabListReducer([tabA, tabS], { type: 'sync', route: tabAgents.route, hostId: H });
    expect(tabs).toEqual([tabA, tabS, tabAgents]);

    // Syncing/opening Agents again does not duplicate the tab or disturb Settings.
    expect(tabListReducer(tabs, { type: 'sync', route: tabAgents.route, hostId: H })).toBe(tabs);
    expect(tabListReducer(tabs, { type: 'openPermanent', route: tabAgents.route, hostId: H })).toBe(tabs);

    // Navigating to a webhook from Agents updates the Settings/admin tab without replacing Agents.
    tabs = tabListReducer(tabs, { type: 'sync', route: tabWebhook.route, hostId: H });
    expect(tabs).toEqual([tabA, tabWebhook, tabAgents]);

    // Each host gets its own Agents tab.
    tabs = tabListReducer(tabs, { type: 'sync', route: { name: 'agents' }, hostId: 'dev02' });
    expect(tabs.map((t) => t.id)).toEqual(['t:local:a', 's:settings:local', 'a:agents:local', 'a:agents:dev02']);

    // Closing the Agents tab removes only that host's Agents tab.
    tabs = tabListReducer(tabs, { type: 'close', id: tabAgents.id });
    expect(tabs.map((t) => t.id)).toEqual(['t:local:a', 's:settings:local', 'a:agents:dev02']);
  });

  it('opens Chat Transcript Search in its own per-host singleton tab and updates query in place (PA-323)', () => {
    let tabs = tabListReducer([tabA, tabS], {
      type: 'sync',
      route: { name: 'search-chats', query: 'alpha' },
      hostId: H,
    });
    expect(tabs.map((t) => t.id)).toEqual(['t:local:a', 's:settings:local', 'q:search-chats:local']);
    tabs = tabListReducer(tabs, {
      type: 'sync',
      route: { name: 'search-chats', query: 'beta' },
      hostId: H,
    });
    expect(tabs).toHaveLength(3);
    expect(tabs[2]?.route).toEqual({ name: 'search-chats', query: 'beta' });
  });

  it('appends a Pocket Agent chat opened some other way (e.g. a webhook editor link)', () => {
    const next = tabListReducer([tabA], { type: 'sync', route: tabP.route, hostId: H });
    expect(next).toEqual([tabA, tabP]);
  });

  it('appends the singleton settings tab, and syncing it again is a no-op', () => {
    const withSettings = tabListReducer([tabA], { type: 'sync', route: tabS.route, hostId: H });
    expect(withSettings).toEqual([tabA, tabS]);
    expect(tabListReducer(withSettings, { type: 'sync', route: tabS.route, hostId: H })).toBe(withSettings);
  });

  it('navigating from one admin page to another updates the one shared tab in place, rather than opening a second one (PA-36 round 2)', () => {
    // The exact scenario the reporter asked for: Settings, Cron, Webhooks
    // and Pocket Agents share one tab, and switching between them has to
    // change what that tab shows — `sync` finding the id already open must
    // not, unlike every other tab kind, treat that as a no-op.
    let tabs: OpenTab[] = [tabA];
    tabs = tabListReducer(tabs, { type: 'sync', route: tabS.route, hostId: H });
    expect(tabs).toEqual([tabA, tabS]);

    tabs = tabListReducer(tabs, { type: 'sync', route: tabCron.route, hostId: H });
    expect(tabs).toEqual([tabA, tabCron]);
    expect(tabs.filter((t) => t.id === 's:settings:local')).toHaveLength(1);

    tabs = tabListReducer(tabs, { type: 'sync', route: tabWebhook.route, hostId: H });
    expect(tabs).toEqual([tabA, tabWebhook]);

    tabs = tabListReducer(tabs, { type: 'sync', route: tabPlanner.route, hostId: H });
    expect(tabs).toEqual([tabA, tabPlanner]);
  });

  it('re-syncing the exact same route object for the shared admin tab is still a true no-op', () => {
    // Selecting an already-active tab from the tab bar re-dispatches `sync`
    // with that tab's own stored route (same object, not a fresh one built
    // from a navigation) — this must not spuriously "update" anything, which
    // is what keeps `DesktopShell`'s reconcile effect from firing on every
    // render once the tab settles.
    const tabs: OpenTab[] = [tabA, tabWebhooks];
    expect(tabListReducer(tabs, { type: 'sync', route: tabWebhooks.route, hostId: H })).toBe(tabs);
  });
});

describe('tabListReducer: openPreview', () => {
  it('appends a new tab marked preview when none is open yet', () => {
    const next = tabListReducer([], { type: 'openPreview', route: tabA.route, hostId: H });
    expect(next).toEqual([{ ...tabA, preview: true }]);
  });

  it('reuses the existing preview tab\'s own slot for a different chat', () => {
    const tabs: OpenTab[] = [tabB, { ...tabA, preview: true }];
    const next = tabListReducer(tabs, { type: 'openPreview', route: tabC.route, hostId: H });
    expect(next).toEqual([tabB, { ...tabC, preview: true }]);
  });

  it('is a no-op for a chat that is already open, preview or not', () => {
    const tabs: OpenTab[] = [tabA, { ...tabB, preview: true }];
    expect(tabListReducer(tabs, { type: 'openPreview', route: tabA.route, hostId: H })).toBe(tabs);
    expect(tabListReducer(tabs, { type: 'openPreview', route: tabB.route, hostId: H })).toBe(tabs);
  });

  it('appends rather than replacing when nothing is currently a preview tab', () => {
    const tabs: OpenTab[] = [tabA, tabB];
    expect(tabListReducer(tabs, { type: 'openPreview', route: tabC.route, hostId: H })).toEqual([
      tabA,
      tabB,
      { ...tabC, preview: true },
    ]);
  });
});

describe('tabListReducer: openPermanent', () => {
  it('appends a normal (non-preview) tab when the chat is not open yet', () => {
    expect(tabListReducer([], { type: 'openPermanent', route: tabA.route, hostId: H })).toEqual([tabA]);
  });

  it('keeps the preview tab open for good, in the same slot', () => {
    const tabs: OpenTab[] = [tabB, { ...tabA, preview: true }];
    expect(tabListReducer(tabs, { type: 'openPermanent', route: tabA.route, hostId: H })).toEqual([tabB, tabA]);
  });

  it('is a no-op for a tab that is already permanent', () => {
    const tabs: OpenTab[] = [tabA, tabB];
    expect(tabListReducer(tabs, { type: 'openPermanent', route: tabA.route, hostId: H })).toBe(tabs);
  });

  it('double-clicking a preview tab and then opening a new chat by single click does not evict the now-permanent tab', () => {
    // The scenario the whole feature is for: preview B, "keep" it with a
    // double click, then single-click a third chat — C should open as the
    // new preview without disturbing B, which is no longer a preview tab.
    let tabs: OpenTab[] = [tabA];
    tabs = tabListReducer(tabs, { type: 'openPreview', route: tabB.route, hostId: H });
    tabs = tabListReducer(tabs, { type: 'openPermanent', route: tabB.route, hostId: H });
    tabs = tabListReducer(tabs, { type: 'openPreview', route: tabC.route, hostId: H });
    expect(tabs).toEqual([tabA, tabB, { ...tabC, preview: true }]);
  });

  it('opens a Pocket Agent chat as a normal permanent tab', () => {
    expect(tabListReducer([tabA], { type: 'openPermanent', route: tabP.route, hostId: H })).toEqual([tabA, tabP]);
  });

  it('never opens a second settings tab, no matter how many times it is requested (PA-36)', () => {
    let tabs: OpenTab[] = [tabA];
    tabs = tabListReducer(tabs, { type: 'openPermanent', route: tabS.route, hostId: H });
    tabs = tabListReducer(tabs, { type: 'openPermanent', route: tabS.route, hostId: H });
    tabs = tabListReducer(tabs, { type: 'openPermanent', route: tabS.route, hostId: H });
    expect(tabs).toEqual([tabA, tabS]);
  });

  it('requesting a different admin page while the shared tab is already open under a different sub-route is a no-op here too — sync (not openPermanent) is what updates it', () => {
    // `openPermanent`'s own "already open and not preview: nothing to do"
    // rule is unchanged by PA-36 round 2 — `DesktopShell`'s menu actions
    // still resolve correctly because the `route` prop change that follows
    // is picked up by the very next `sync`, not because this action itself
    // switched the content. See the `sync` tests above for that half.
    const tabs: OpenTab[] = [tabA, tabCron];
    expect(tabListReducer(tabs, { type: 'openPermanent', route: tabS.route, hostId: H })).toBe(tabs);
  });
});

describe('tabListReducer: replace', () => {
  it('promotes a preview tab in place to a permanent tab under a new session (PA-46)', () => {
    const previewTabA: OpenTab = { ...tabA, preview: true };
    const tabs: OpenTab[] = [tabB, previewTabA, tabC];
    const newSessionTab: OpenTab = {
      id: 't:local:new1',
      hostId: H,
      route: { name: 'terminal', sessionId: 'new1' },
    };

    const next = tabListReducer(tabs, { type: 'replace', id: tabA.id, route: newSessionTab.route, hostId: H });
    expect(next).toEqual([tabB, newSessionTab, tabC]);
    expect(next[1]?.preview).toBeUndefined();
  });

  it('replaces a permanent tab in place when superseded (e.g. reattaching/resuming)', () => {
    const tabs: OpenTab[] = [tabA, tabB, tabC];
    const newSessionTab: OpenTab = {
      id: 't:local:new1',
      hostId: H,
      route: { name: 'terminal', sessionId: 'new1' },
    };

    const next = tabListReducer(tabs, { type: 'replace', id: tabB.id, route: newSessionTab.route, hostId: H });
    expect(next).toEqual([tabA, newSessionTab, tabC]);
  });

  it('appends as a permanent tab if the replaced tab id is not currently open', () => {
    const tabs: OpenTab[] = [tabA, tabB];
    const newSessionTab: OpenTab = {
      id: 't:local:new1',
      hostId: H,
      route: { name: 'terminal', sessionId: 'new1' },
    };

    const next = tabListReducer(tabs, { type: 'replace', id: 't:local:nonexistent', route: newSessionTab.route, hostId: H });
    expect(next).toEqual([tabA, tabB, newSessionTab]);
  });

  it('does not duplicate if the new route is already open when replacing a missing tab', () => {
    const tabs: OpenTab[] = [tabA, tabB];
    const next = tabListReducer(tabs, { type: 'replace', id: 't:local:nonexistent', route: tabB.route, hostId: H });
    expect(next).toBe(tabs);
  });
});

describe('tabListReducer: close', () => {
  it('removes exactly the closed tab', () => {
    expect(tabListReducer([tabA, tabB, tabC], { type: 'close', id: tabB.id })).toEqual([tabA, tabC]);
  });

  it('closes a Pocket Agent chat tab, e.g. once its `PlannerChatPage` discovers the chat is gone', () => {
    expect(tabListReducer([tabA, tabP], { type: 'close', id: tabP.id })).toEqual([tabA]);
  });

  it('closes planner chat tabs when removed via the sidebar X or cleared in batch (PA-58)', () => {
    // Single chat remove:
    expect(tabListReducer([tabA, tabP, tabP2], { type: 'close', id: tabP.id })).toEqual([tabA, tabP2]);
    // Batch clear (e.g. deleteAllChats for a workspace):
    const afterFirst = tabListReducer([tabA, tabP, tabP2], { type: 'close', id: tabP.id });
    const afterSecond = tabListReducer(afterFirst, { type: 'close', id: tabP2.id });
    expect(afterSecond).toEqual([tabA]);
  });

  it('closes the settings tab, freeing the singleton slot for a later re-open', () => {
    expect(tabListReducer([tabA, tabS], { type: 'close', id: tabS.id })).toEqual([tabA]);
  });

  it('closing the shared admin tab closes whichever of the seven sub-pages it currently shows (PA-36 round 2)', () => {
    expect(tabListReducer([tabA, tabWebhooks], { type: 'close', id: tabWebhooks.id })).toEqual([tabA]);
  });

  it('is a no-op for an id that is not open', () => {
    const tabs = [tabA];
    expect(tabListReducer(tabs, { type: 'close', id: 'nope' })).toEqual(tabs);
  });

  it('threads two closes dispatched in the same tick to the same end state as two sequential closes', () => {
    // This is the shape a real double-click (or closing a fallback tab before
    // React has re-rendered) produces: two actions applied back to back to
    // whatever the list actually is, never a value cached from before either
    // ran. Closing every open tab must end at `[]`, not resurrect one.
    const afterFirst = tabListReducer([tabA, tabB], { type: 'close', id: tabA.id });
    const afterSecond = tabListReducer(afterFirst, { type: 'close', id: tabB.id });
    expect(afterSecond).toEqual([]);
  });
});

describe('fallbackAfterClose', () => {
  it('prefers the tab that slides into the closed one\'s slot', () => {
    expect(fallbackAfterClose([tabA, tabB, tabC], tabA.id)).toEqual(tabB);
  });

  it('falls back to the previous tab when the closed one was last', () => {
    expect(fallbackAfterClose([tabA, tabB, tabC], tabC.id)).toEqual(tabB);
  });

  it('returns null when closing the only open tab', () => {
    expect(fallbackAfterClose([tabA], tabA.id)).toBeNull();
  });

  it('returns null for an id that is not open', () => {
    expect(fallbackAfterClose([tabA, tabB], 'nope')).toBeNull();
  });

  it('matches closing every tab in sequence, including the one just fallen back to', () => {
    // The exact scenario that used to resurrect a ghost tab: close the active
    // tab, get told to fall back to its neighbor, then immediately close that
    // neighbor too (before anything about "what's active" has caught up).
    let tabs: OpenTab[] = [tabA, tabB];
    const firstFallback = fallbackAfterClose(tabs, tabA.id);
    tabs = tabListReducer(tabs, { type: 'close', id: tabA.id });
    expect(firstFallback).toEqual(tabB);

    const secondFallback = fallbackAfterClose(tabs, firstFallback!.id);
    tabs = tabListReducer(tabs, { type: 'close', id: firstFallback!.id });
    expect(secondFallback).toBeNull();
    expect(tabs).toEqual([]);
  });
});

describe('tabListReducer: reorder', () => {
  it('reorders to match the given id order', () => {
    expect(
      tabListReducer([tabA, tabB, tabC], { type: 'reorder', orderedIds: [tabC.id, tabA.id, tabB.id] }),
    ).toEqual([tabC, tabA, tabB]);
  });

  it('reorders a mix of every tabbable route kind, including planner-chat and settings', () => {
    expect(
      tabListReducer([tabA, tabP, tabS], { type: 'reorder', orderedIds: [tabS.id, tabP.id, tabA.id] }),
    ).toEqual([tabS, tabP, tabA]);
  });

  it('appends anything missing from the given order rather than dropping it', () => {
    expect(tabListReducer([tabA, tabB, tabC], { type: 'reorder', orderedIds: [tabB.id] })).toEqual([
      tabB,
      tabA,
      tabC,
    ]);
  });

  it('keeps pinned tabs grouped ahead of unpinned tabs during reorder', () => {
    const pinnedA: OpenTab = { ...tabA, pinned: true };
    const pinnedB: OpenTab = { ...tabB, pinned: true };
    const next = tabListReducer([pinnedA, pinnedB, tabC, tabP], {
      type: 'reorder',
      orderedIds: [tabC.id, pinnedB.id, tabP.id, pinnedA.id],
    });
    expect(next).toEqual([pinnedB, pinnedA, tabC, tabP]);
  });
});

describe('tab pinning & close-all/except semantics', () => {
  it('moves a pinned tab to the front pinned group and clears preview', () => {
    const previewC: OpenTab = { ...tabC, preview: true };
    const afterPinC = tabListReducer([tabA, tabB, previewC], {
      type: 'setPinned',
      id: tabC.id,
      pinned: true,
    });
    expect(afterPinC).toEqual([{ ...tabC, pinned: true }, tabA, tabB]);

    const afterPinB = tabListReducer(afterPinC, {
      type: 'setPinned',
      id: tabB.id,
      pinned: true,
    });
    expect(afterPinB).toEqual([{ ...tabC, pinned: true }, { ...tabB, pinned: true }, tabA]);

    const afterUnpinC = tabListReducer(afterPinB, {
      type: 'setPinned',
      id: tabC.id,
      pinned: false,
    });
    expect(afterUnpinC).toEqual([{ ...tabB, pinned: true }, tabC, tabA]);
  });

  it('opens a pinned tree item directly as a pinned permanent tab at the front', () => {
    const previewB: OpenTab = { ...tabB, preview: true };
    const next = tabListReducer([tabA, previewB], {
      type: 'openPreview',
      route: tabC.route,
      hostId: H,
      pinned: true,
    });
    expect(next).toEqual([{ ...tabC, pinned: true }, tabA, previewB]);
  });

  it('preserves pin state across replace and reconciles via syncPinned', () => {
    const pinnedA: OpenTab = { ...tabA, pinned: true };
    const replaced = tabListReducer([pinnedA, tabB], {
      type: 'replace',
      id: tabA.id,
      route: tabC.route,
      hostId: H,
    });
    expect(replaced).toEqual([{ ...tabC, pinned: true }, tabB]);

    const synced = tabListReducer(replaced, {
      type: 'syncPinned',
      updates: new Map([
        [tabC.id, false],
        [tabB.id, true],
      ]),
    });
    expect(synced).toEqual([{ ...tabB, pinned: true }, tabC]);
    expect(
      tabListReducer(synced, {
        type: 'syncPinned',
        updates: new Map([[tabB.id, true]]),
      }),
    ).toBe(synced);
  });

  it('protects pinned tabs from Close All / Close Except invoked from other tabs, while allowing own Close All', () => {
    const p1: OpenTab = { ...tabA, pinned: true };
    const p2: OpenTab = { ...tabB, pinned: true };
    const list: OpenTab[] = [p1, p2, tabC, tabP];

    // Close All from an unpinned tab closes only unpinned tabs
    expect(tabsToCloseOnCloseAll(list, tabC.id).map((t) => t.id)).toEqual([tabC.id, tabP.id]);
    // Close All from a pinned tab closes itself + unpinned tabs, leaving other pinned tabs
    expect(tabsToCloseOnCloseAll(list, p1.id).map((t) => t.id)).toEqual([p1.id, tabC.id, tabP.id]);
    // Close Except from an unpinned tab leaves pinned tabs + keepId open
    expect(tabsToCloseOnCloseOthers(list, tabC.id).map((t) => t.id)).toEqual([tabP.id]);
    // Close Except from a pinned tab leaves all pinned tabs open and closes unpinned tabs
    expect(tabsToCloseOnCloseOthers(list, p1.id).map((t) => t.id)).toEqual([tabC.id, tabP.id]);
  });
});

interface GenericStripCase<T extends BaseTabItem> {
  name: string;
  items: [Omit<T, 'preview' | 'pinned'>, Omit<T, 'preview' | 'pinned'>, Omit<T, 'preview' | 'pinned'>, Omit<T, 'preview' | 'pinned'>];
}

function runSharedGenericReducerSuite<T extends BaseTabItem>(strip: GenericStripCase<T>): void {
  const [a, b, c, d] = strip.items;

  describe(`genericTabListReducer (${strip.name})`, () => {
    it('reuses a single unpinned preview slot and promotes preview in place', () => {
      let tabs: T[] = [];
      tabs = genericTabListReducer(tabs, { type: 'openPreview', item: a });
      expect(tabs.map((t) => [t.id, Boolean(t.preview)])).toEqual([[a.id, true]]);

      tabs = genericTabListReducer(tabs, { type: 'openPreview', item: b });
      expect(tabs.map((t) => [t.id, Boolean(t.preview)])).toEqual([[b.id, true]]);

      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: b });
      expect(tabs.map((t) => [t.id, Boolean(t.preview)])).toEqual([[b.id, false]]);

      // Opening another preview appends without replacing the now-permanent tab
      tabs = genericTabListReducer(tabs, { type: 'openPreview', item: c });
      expect(tabs.map((t) => [t.id, Boolean(t.preview)])).toEqual([
        [b.id, false],
        [c.id, true],
      ]);
    });

    it('partitions pinned tabs first, clears preview on pin, and preserves pin groups on reorder', () => {
      let tabs: T[] = [];
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: a });
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: b });
      tabs = genericTabListReducer(tabs, { type: 'openPreview', item: c });
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: d });

      tabs = genericTabListReducer(tabs, { type: 'setPinned', id: c.id, pinned: true });
      expect(tabs.map((t) => [t.id, Boolean(t.pinned), Boolean(t.preview)])).toEqual([
        [c.id, true, false],
        [a.id, false, false],
        [b.id, false, false],
        [d.id, false, false],
      ]);

      tabs = genericTabListReducer(tabs, { type: 'setPinned', id: b.id, pinned: true });
      expect(tabs.map((t) => t.id)).toEqual([c.id, b.id, a.id, d.id]);

      // Drag reorder cannot move unpinned ahead of pinned
      tabs = genericTabListReducer(tabs, {
        type: 'reorder',
        orderedIds: [d.id, b.id, a.id, c.id],
      });
      expect(tabs.map((t) => t.id)).toEqual([b.id, c.id, d.id, a.id]);

      // Unpin moves tab to the front of the unpinned group
      tabs = genericTabListReducer(tabs, { type: 'setPinned', id: b.id, pinned: false });
      expect(tabs.map((t) => [t.id, Boolean(t.pinned)])).toEqual([
        [c.id, true],
        [b.id, false],
        [d.id, false],
        [a.id, false],
      ]);
    });

    it('enforces identical Close All, Close Others, Close to Right, and fallbackAfterClose semantics', () => {
      let tabs: T[] = [];
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: a, pinned: true });
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: b, pinned: true });
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: c });
      tabs = genericTabListReducer(tabs, { type: 'openPermanent', item: d });

      // Close All from unpinned closes only unpinned tabs
      expect(tabsToCloseOnCloseAll(tabs, c.id).map((t) => t.id)).toEqual([c.id, d.id]);
      // Close All from pinned closes itself + unpinned, keeping sibling pinned tabs
      expect(tabsToCloseOnCloseAll(tabs, a.id).map((t) => t.id)).toEqual([a.id, c.id, d.id]);
      // Close Others from unpinned keeps pinned + keepId
      expect(tabsToCloseOnCloseOthers(tabs, c.id).map((t) => t.id)).toEqual([d.id]);
      // Close Others from pinned keeps all pinned and closes unpinned
      expect(tabsToCloseOnCloseOthers(tabs, a.id).map((t) => t.id)).toEqual([c.id, d.id]);
      // Close to Right skips pinned tabs and closes only unpinned tabs strictly to the right
      expect(tabsToCloseOnCloseToRight(tabs, a.id).map((t) => t.id)).toEqual([c.id, d.id]);
      expect(tabsToCloseOnCloseToRight(tabs, c.id).map((t) => t.id)).toEqual([d.id]);
      expect(tabsToCloseOnCloseToRight(tabs, d.id)).toEqual([]);

      // Neighbor fallback after close
      expect(fallbackAfterClose(tabs, c.id)?.id).toBe(d.id);
      expect(fallbackAfterClose(tabs, d.id)?.id).toBe(c.id);
      expect(fallbackAfterClose([tabs[0]!], a.id)).toBeNull();
    });
  });
}

runSharedGenericReducerSuite<OpenTab>({
  name: 'outer workspace strip (OpenTab)',
  items: [
    { id: tabA.id, hostId: tabA.hostId, route: tabA.route },
    { id: tabB.id, hostId: tabB.hostId, route: tabB.route },
    { id: tabC.id, hostId: tabC.hostId, route: tabC.route },
    { id: tabP.id, hostId: tabP.hostId, route: tabP.route },
  ],
});

runSharedGenericReducerSuite<NoteTab>({
  name: 'inner note strip (NoteTab)',
  items: [
    { id: 'nt:1', path: 'Welcome.md', history: singleEntryNoteHistory('Welcome.md'), lastUsedAt: 1 },
    { id: 'nt:2', path: 'Topics/Architecture.md', history: singleEntryNoteHistory('Topics/Architecture.md'), lastUsedAt: 2 },
    { id: 'nt:3', path: 'Topics/Summary.md', history: singleEntryNoteHistory('Topics/Summary.md'), lastUsedAt: 3 },
    { id: 'nt:4', path: 'calendar', history: singleEntryNoteHistory('calendar'), lastUsedAt: 4 },
  ],
});
