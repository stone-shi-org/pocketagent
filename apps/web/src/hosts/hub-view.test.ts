import { describe, expect, it } from 'vitest';
import { hubViewActive, isHubRoute, overflowMenuItems, type MenuItemId } from './hub-view.js';

const HUB_ONLY: MenuItemId[] = [
  'hub-overview',
  'hub-agents',
  'hub-add-host',
  'hub-templates',
  'hub-notes-search',
  'hub-chats-search',
];
const SERVER_ONLY: MenuItemId[] = [
  'search-chats',
  'shell',
  'hidden',
  'running',
  'agents',
  'cron',
  'webhooks',
  'browsers',
  'planner',
  'providers',
  'advanced',
  'settings',
];

const ids = (items: { id: MenuItemId }[]): MenuItemId[] => items.map((item) => item.id);

describe('hub view (PA-110)', () => {
  it('never exists without a Hub, whatever the route or host count', () => {
    expect(hubViewActive('local', 0, { name: 'list' })).toBe(false);
    expect(hubViewActive('local', 1, { name: 'hub' })).toBe(false);
  });

  it('is the home screen of a Hub with no hosts — the reported bug', () => {
    for (const route of [
      { name: 'list' },
      { name: 'settings' },
      { name: 'compose' },
      { name: 'notes-breakout', vaultId: 'v-1' },
      { name: 'ink-breakout', vaultId: 'v-1' },
    ] as const) {
      expect(hubViewActive('hub', 0, route)).toBe(true);
    }
  });

  it('is selected by a Hub route once hosts exist, and only then', () => {
    expect(hubViewActive('hub', 2, { name: 'hub' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-agents' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-notes-search' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-notes-search', query: 'roadmap' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-chats-search' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-chats-search', query: 'oauth' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-templates' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'hub-template', templateId: 'x' })).toBe(true);
    expect(hubViewActive('hub', 2, { name: 'list' })).toBe(false);
    expect(hubViewActive('hub', 2, { name: 'settings' })).toBe(false);
  });

  it('knows which routes are the Hub’s', () => {
    expect(isHubRoute({ name: 'hub' })).toBe(true);
    expect(isHubRoute({ name: 'hub-agents' })).toBe(true);
    expect(isHubRoute({ name: 'hub-notes-search' })).toBe(true);
    expect(isHubRoute({ name: 'hub-chats-search' })).toBe(true);
    expect(isHubRoute({ name: 'hub-chats-search', query: 'nebula' })).toBe(true);
    expect(isHubRoute({ name: 'settings' })).toBe(false);
  });
});

describe('overflow menu (PA-110)', () => {
  it('offers only Hub items while the Hub is selected', () => {
    for (const layout of ['phone', 'desktop'] as const) {
      const menu = ids(overflowMenuItems({ view: 'hub', source: 'hub', layout }));
      expect(menu).toEqual(expect.arrayContaining(HUB_ONLY));
      for (const id of [...SERVER_ONLY, 'hosts' as const]) expect(menu).not.toContain(id);
    }
  });

  it('offers only server items while a host is selected behind a Hub', () => {
    for (const layout of ['phone', 'desktop'] as const) {
      const menu = ids(overflowMenuItems({ view: 'host', source: 'hub', layout }));
      for (const id of [...HUB_ONLY, 'hosts' as const]) expect(menu).not.toContain(id);
      expect(menu).toContain('settings');
      expect(menu).toContain('cron');
    }
  });

  it('keeps "Hosts…" on a standalone install, where no Hub tile exists to reach it', () => {
    expect(ids(overflowMenuItems({ view: 'host', source: 'local', layout: 'desktop' }))).toContain('hosts');
  });

  it('offers the fleet view on the phone only, and signing out everywhere', () => {
    const phone = ids(overflowMenuItems({ view: 'host', source: 'local', layout: 'phone' }));
    const desktop = ids(overflowMenuItems({ view: 'host', source: 'local', layout: 'desktop' }));
    expect(phone).toContain('agents');
    expect(desktop).not.toContain('agents');
    for (const menu of [phone, desktop, ids(overflowMenuItems({ view: 'hub', source: 'hub', layout: 'phone' }))]) {
      expect(menu.at(-1)).toBe('signout');
    }
  });

  it('counts running sessions into the label', () => {
    const running = overflowMenuItems({ view: 'host', source: 'local', layout: 'phone', runningCount: 3 }).find(
      (item) => item.id === 'running',
    );
    expect(running?.label).toBe('Active sessions (3)…');
  });

  it('includes a layout toggle item before sign out reflecting current override', () => {
    const autoPhone = overflowMenuItems({ view: 'host', source: 'local', layout: 'phone', layoutMode: 'auto' });
    expect(autoPhone.at(-2)).toEqual({ id: 'layout', label: 'Layout: Auto (→ Desktop)' });
    expect(autoPhone.at(-1)?.id).toBe('signout');

    const forcedDesktop = overflowMenuItems({
      view: 'hub',
      source: 'hub',
      layout: 'desktop',
      layoutMode: 'desktop',
    });
    expect(forcedDesktop.at(-2)).toEqual({ id: 'layout', label: 'Layout: Desktop (→ Auto)' });
  });

  it('places Approve a device prominently in both Hub and host overflow menus (PA-224)', () => {
    for (const view of ['hub', 'host'] as const) {
      for (const layout of ['phone', 'desktop'] as const) {
        const items = overflowMenuItems({ view, source: view === 'hub' ? 'hub' : 'local', layout });
        expect(items[1]).toEqual({ id: 'approve-device', label: 'Approve a device…' });
      }
    }
  });

  it('offers "Search chats…" in host overflow menus for both desktop and phone, and Hub-wide "Search chats…" in Hub menu (PA-323 / PA-324)', () => {
    for (const layout of ['phone', 'desktop'] as const) {
      const hostItems = overflowMenuItems({ view: 'host', source: 'local', layout });
      expect(hostItems).toContainEqual({ id: 'search-chats', label: 'Search chats…' });
      expect(ids(hostItems)).not.toContain('hub-chats-search');
      const hubItems = overflowMenuItems({ view: 'hub', source: 'hub', layout });
      expect(ids(hubItems)).not.toContain('search-chats');
      expect(hubItems).toContainEqual({ id: 'hub-chats-search', label: 'Search chats…' });
    }
  });
});
