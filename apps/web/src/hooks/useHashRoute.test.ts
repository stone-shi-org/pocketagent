import { describe, expect, it, vi } from 'vitest';
import { hashForCurrentHost, locationToHash, parseLocation, type Route } from './useHashRoute.js';
import { DEFAULT_HOST, resolveHostEndpoint } from '../api/host.js';

/**
 * Every route shape, with the hash `toHash` emits for it. The table drives both
 * directions so a new `Route` variant that forgets one of them shows up here.
 */
const ROUTES: { hash: string; route: Route }[] = [
  { hash: '#/', route: { name: 'list' } },
  { hash: '#/s/abc', route: { name: 'terminal', sessionId: 'abc' } },
  { hash: '#/c/conv-1', route: { name: 'chat', conversationId: 'conv-1' } },
  { hash: '#/new', route: { name: 'compose' } },
  { hash: '#/new/%2Fhome%2Fme%2Fsrc', route: { name: 'compose', cwd: '/home/me/src' } },
  { hash: '#/agents', route: { name: 'agents' } },
  { hash: '#/search/chats', route: { name: 'search-chats' } },
  { hash: '#/search/chats/auth%20token', route: { name: 'search-chats', query: 'auth token' } },
  { hash: '#/trash', route: { name: 'trash' } },
  { hash: '#/settings', route: { name: 'settings' } },
  { hash: '#/providers', route: { name: 'providers' } },
  { hash: '#/cron', route: { name: 'cron' } },
  { hash: '#/cron/job-1', route: { name: 'cron-job', jobId: 'job-1' } },
  { hash: '#/hooks', route: { name: 'webhooks' } },
  { hash: '#/hooks/hook-1', route: { name: 'webhook', webhookId: 'hook-1' } },
  { hash: '#/planner', route: { name: 'planner' } },
  { hash: '#/planner/chat-1', route: { name: 'planner-chat', chatId: 'chat-1' } },
  { hash: '#/planner/agent/agent-1', route: { name: 'planner-agent', agentId: 'agent-1' } },
  // PA-178: a shared browser's live view.
  { hash: '#/browser/pocket-agent-1', route: { name: 'browser', browserId: 'pocket-agent-1' } },
  { hash: '#/browsers', route: { name: 'browsers' } },
  // PA-188: Notes vaults and optional deep-linked note paths.
  { hash: '#/notes/vault-1', route: { name: 'notes-vault', vaultId: 'vault-1' } },
  {
    hash: '#/notes/vault-1/Topics%2FArchitecture.md',
    route: { name: 'notes-vault', vaultId: 'vault-1', notePath: 'Topics/Architecture.md' },
  },
  // PA-255: Notes breakout routes (bare and with note path).
  { hash: '#/breakout/notes/vault-1', route: { name: 'notes-breakout', vaultId: 'vault-1' } },
  {
    hash: '#/breakout/notes/vault-1/Topics%2FArchitecture.md',
    route: { name: 'notes-breakout', vaultId: 'vault-1', notePath: 'Topics/Architecture.md' },
  },
  // PA-110: the Hub's own home. `#/hub` must never be read as a host segment
  // (`HOST_SEGMENT` needs `#/h/`), which this row checks in both directions.
  { hash: '#/hub', route: { name: 'hub' } },
  { hash: '#/hub/agents', route: { name: 'hub-agents' } },
  { hash: '#/hub/notes', route: { name: 'hub-notes-search' } },
  { hash: '#/hub/notes/nebula%20sync', route: { name: 'hub-notes-search', query: 'nebula sync' } },
  { hash: '#/hub/chats', route: { name: 'hub-chats-search' } },
  { hash: '#/hub/chats/nebula%20cutover', route: { name: 'hub-chats-search', query: 'nebula cutover' } },
  { hash: '#/hub/templates', route: { name: 'hub-templates' } },
  { hash: '#/hub/templates/tpl-1', route: { name: 'hub-template', templateId: 'tpl-1' } },
];

// The acceptance criterion that matters most: PA-60 is a pure refactor, so a
// URL with no host segment has to behave exactly as it did before it landed.
describe('parseLocation: a bare hash is unchanged', () => {
  it.each(ROUTES)('parses $hash with no host', ({ hash, route }) => {
    expect(parseLocation(hash)).toEqual({ hostId: null, route });
  });

  it.each(ROUTES)('renders $hash back byte-identically', ({ hash, route }) => {
    expect(locationToHash(route, null)).toBe(hash);
  });

  it('falls back to the list for an unrecognised hash, as before', () => {
    expect(parseLocation('#/nonsense')).toEqual({ hostId: null, route: { name: 'list' } });
    expect(parseLocation('')).toEqual({ hostId: null, route: { name: 'list' } });
  });

  it('resolves a missing host segment to the host that served the bundle', () => {
    expect(resolveHostEndpoint(parseLocation('#/s/abc').hostId)).toEqual(DEFAULT_HOST);
  });
});

describe('parseLocation: an explicit host segment', () => {
  it.each(ROUTES)('reaches the same view as the bare $hash', ({ hash, route }) => {
    const prefixed = hash === '#/' ? '#/h/local' : `#/h/local${hash.slice(1)}`;
    const parsed = parseLocation(prefixed);
    expect(parsed.route).toEqual(route);
    expect(parsed.hostId).toBe('local');
  });

  it('resolves the default host id to the default endpoint', () => {
    const parsed = parseLocation('#/h/local/s/abc');
    expect(resolveHostEndpoint(parsed.hostId)).toEqual(DEFAULT_HOST);
    expect(parsed.route).toEqual({ name: 'terminal', sessionId: 'abc' });
  });

  /**
   * A bookmark normally carries the server's own `HostInfo.id` — a sha256 this
   * bundle cannot predict — so an unknown id has to land on the default host
   * rather than erroring, or the one link shape the ticket asks for breaks.
   */
  it('resolves an id it has never seen to the default host rather than failing', () => {
    const parsed = parseLocation('#/h/Zm9vYmFyYmF6cXV4/planner/chat-1');
    expect(parsed.hostId).toBe('Zm9vYmFyYmF6cXV4');
    expect(resolveHostEndpoint(parsed.hostId)).toEqual(DEFAULT_HOST);
    expect(parsed.route).toEqual({ name: 'planner-chat', chatId: 'chat-1' });
  });

  it('treats a bare host segment, with or without a trailing slash, as the list', () => {
    expect(parseLocation('#/h/local')).toEqual({ hostId: 'local', route: { name: 'list' } });
    expect(parseLocation('#/h/local/')).toEqual({ hostId: 'local', route: { name: 'list' } });
  });

  it('round-trips a host id that needs encoding', () => {
    const hash = locationToHash({ name: 'terminal', sessionId: 'abc' }, 'host with/slash');
    expect(hash).toBe('#/h/host%20with%2Fslash/s/abc');
    expect(parseLocation(hash)).toEqual({
      hostId: 'host with/slash',
      route: { name: 'terminal', sessionId: 'abc' },
    });
  });

  it.each(ROUTES)('round-trips $hash through a host prefix', ({ route }) => {
    expect(parseLocation(locationToHash(route, 'h2'))).toEqual({ hostId: 'h2', route });
  });

  it('parses Hub-origin Notes deep links with slash-separated folder paths (PA-196)', () => {
    expect(parseLocation('#/h/dev01/notes/v-1/Projects/Q1%20Plan%20100%25.md')).toEqual({
      hostId: 'dev01',
      route: { name: 'notes-vault', vaultId: 'v-1', notePath: 'Projects/Q1 Plan 100%.md' },
    });
  });

  it('parses Hub-origin Notes breakout deep links with slash-separated folder paths (PA-255)', () => {
    expect(parseLocation('#/h/dev01/breakout/notes/v-1/Projects/Q1%20Plan%20100%25.md')).toEqual({
      hostId: 'dev01',
      route: { name: 'notes-breakout', vaultId: 'v-1', notePath: 'Projects/Q1 Plan 100%.md' },
    });
    expect(parseLocation('#/breakout/notes/v-1/')).toEqual({
      hostId: null,
      route: { name: 'notes-breakout', vaultId: 'v-1' },
    });
  });
});

/**
 * Scope item 4 on the ticket: the existing cascade relies on "detail route
 * before the generic one". The host prefix is stripped before that cascade
 * runs, so it cannot reorder anything — these pin that it stays true.
 */
describe('parseLocation: the host prefix does not disturb route ordering', () => {
  it('still prefers planner-agent over planner-chat under a host', () => {
    expect(parseLocation('#/h/local/planner/agent/a1').route).toEqual({
      name: 'planner-agent',
      agentId: 'a1',
    });
  });

  it('still prefers a cron job over the cron list under a host', () => {
    expect(parseLocation('#/h/local/cron/j1').route).toEqual({ name: 'cron-job', jobId: 'j1' });
    expect(parseLocation('#/h/local/cron').route).toEqual({ name: 'cron' });
  });

  it('still redirects the retired webhook history path under a host', () => {
    expect(parseLocation('#/h/local/hooks/history').route).toEqual({ name: 'webhooks' });
  });

  it('does not mistake a route that merely starts with h for a host segment', () => {
    // `#/hooks` is not `#/h/...`; without the separator the prefix pattern
    // would happily eat the first four characters of it.
    expect(parseLocation('#/hooks')).toEqual({ hostId: null, route: { name: 'webhooks' } });
    expect(parseLocation('#/hooks/hook-1')).toEqual({
      hostId: null,
      route: { name: 'webhook', webhookId: 'hook-1' },
    });
  });

  it('does not treat a nested h segment as a host', () => {
    // Only a *leading* `#/h/` is a host; `h` as a session id is still a session.
    expect(parseLocation('#/s/h/x')).toEqual({ hostId: null, route: { name: 'terminal', sessionId: 'h' } });
  });

  it('parses #/hub/agents before generic Hub and host agent routes (PA-251)', () => {
    expect(parseLocation('#/hub/agents')).toEqual({ hostId: null, route: { name: 'hub-agents' } });
    expect(parseLocation('#/hub')).toEqual({ hostId: null, route: { name: 'hub' } });
    expect(parseLocation('#/agents')).toEqual({ hostId: null, route: { name: 'agents' } });
    expect(parseLocation('#/h/dev01/agents')).toEqual({ hostId: 'dev01', route: { name: 'agents' } });
  });

  it('parses #/breakout/notes/... separately from #/notes/... with and without host prefix (PA-255)', () => {
    expect(parseLocation('#/breakout/notes/v-1/Welcome.md')).toEqual({
      hostId: null,
      route: { name: 'notes-breakout', vaultId: 'v-1', notePath: 'Welcome.md' },
    });
    expect(parseLocation('#/h/dev02/breakout/notes/v-1/Welcome.md')).toEqual({
      hostId: 'dev02',
      route: { name: 'notes-breakout', vaultId: 'v-1', notePath: 'Welcome.md' },
    });
    expect(parseLocation('#/notes/v-1/Welcome.md')).toEqual({
      hostId: null,
      route: { name: 'notes-vault', vaultId: 'v-1', notePath: 'Welcome.md' },
    });
  });
});

describe('hashForCurrentHost', () => {
  it('preserves the host the page is already on', () => {
    // The raw-assignment call site in `CronJobEditorPage` goes through this;
    // building the hash by hand there silently dropped the host segment.
    vi.stubGlobal('window', { location: { hash: '#/h/h2/cron/j1' } });
    expect(hashForCurrentHost({ name: 'planner-chat', chatId: 'chat-1' })).toBe(
      '#/h/h2/planner/chat-1',
    );
    vi.unstubAllGlobals();
  });

  it('emits a bare hash when the page carries no host segment', () => {
    vi.stubGlobal('window', { location: { hash: '#/cron/j1' } });
    expect(hashForCurrentHost({ name: 'planner-chat', chatId: 'chat-1' })).toBe('#/planner/chat-1');
    vi.unstubAllGlobals();
  });

  it('parses and formats ?date= and ?page= query params on notes-vault and notes-breakout (PA-297)', () => {
    expect(parseLocation('#/notes/v-1/2026%20Planner.ink.md?date=today')).toEqual({
      hostId: null,
      route: { name: 'notes-vault', vaultId: 'v-1', notePath: '2026 Planner.ink.md', date: 'today' },
    });
    expect(parseLocation('#/h/dev01/notes/v-1?date=2026-12-20&page=42')).toEqual({
      hostId: 'dev01',
      route: { name: 'notes-vault', vaultId: 'v-1', date: '2026-12-20', page: 42 },
    });
    expect(parseLocation('#/breakout/notes/v-1/Planner.ink.md?page=3')).toEqual({
      hostId: null,
      route: { name: 'notes-breakout', vaultId: 'v-1', notePath: 'Planner.ink.md', page: 3 },
    });
    expect(
      locationToHash(
        { name: 'notes-vault', vaultId: 'v-1', notePath: 'Planner.ink.md', date: '2026-12-20', page: 5 },
        null,
      ),
    ).toBe('#/notes/v-1/Planner.ink.md?date=2026-12-20&page=5');
  });

  it('parses and formats ?highlight= query param on notes-vault and notes-breakout (PA-298)', () => {
    expect(parseLocation('#/notes/v-1/Planner.ink.md?page=2&highlight=g_a1b2c3d4e5f6')).toEqual({
      hostId: null,
      route: {
        name: 'notes-vault',
        vaultId: 'v-1',
        notePath: 'Planner.ink.md',
        page: 2,
        highlight: 'g_a1b2c3d4e5f6',
      },
    });
    expect(
      parseLocation('#/h/dev01/breakout/notes/v-1/Planner.ink.md?page=4&highlight=g_deadbeef1234'),
    ).toEqual({
      hostId: 'dev01',
      route: {
        name: 'notes-breakout',
        vaultId: 'v-1',
        notePath: 'Planner.ink.md',
        page: 4,
        highlight: 'g_deadbeef1234',
      },
    });
    expect(
      locationToHash(
        {
          name: 'notes-vault',
          vaultId: 'v-1',
          notePath: 'Planner.ink.md',
          page: 2,
          highlight: 'g_a1b2c3d4e5f6',
        },
        null,
      ),
    ).toBe('#/notes/v-1/Planner.ink.md?page=2&highlight=g_a1b2c3d4e5f6');
  });

  it('parses and formats ?ingest=1 query param on notes-vault for extension Clip & Ingest deep links', () => {
    expect(parseLocation('#/notes/v-1/raw%2F2026-12-23-post.md?ingest=1')).toEqual({
      hostId: null,
      route: {
        name: 'notes-vault',
        vaultId: 'v-1',
        notePath: 'raw/2026-12-23-post.md',
        ingest: true,
      },
    });
    expect(parseLocation('#/h/agent02/notes/v-1/raw%2Fpost.md?ingest=true')).toEqual({
      hostId: 'agent02',
      route: {
        name: 'notes-vault',
        vaultId: 'v-1',
        notePath: 'raw/post.md',
        ingest: true,
      },
    });
    expect(
      locationToHash(
        {
          name: 'notes-vault',
          vaultId: 'v-1',
          notePath: 'raw/2026-12-23-post.md',
          ingest: true,
        },
        'agent02',
      ),
    ).toBe('#/h/agent02/notes/v-1/raw%2F2026-12-23-post.md?ingest=1');
  });

  it('parses and formats dedicated ink-breakout routes with host prefix and deep-link params (PA-303)', () => {
    expect(parseLocation('#/breakout/ink/v-1')).toEqual({
      hostId: null,
      route: { name: 'ink-breakout', vaultId: 'v-1' },
    });
    expect(parseLocation('#/breakout/ink/v-1/Planners%2F2027%20Daily.ink.md')).toEqual({
      hostId: null,
      route: { name: 'ink-breakout', vaultId: 'v-1', notePath: 'Planners/2027 Daily.ink.md' },
    });
    expect(
      parseLocation(
        '#/h/dev02/breakout/ink/v-1/Planner.ink.md?date=2027-07-30&page=3&highlight=g_abc123',
      ),
    ).toEqual({
      hostId: 'dev02',
      route: {
        name: 'ink-breakout',
        vaultId: 'v-1',
        notePath: 'Planner.ink.md',
        date: '2027-07-30',
        page: 3,
        highlight: 'g_abc123',
      },
    });
    expect(
      locationToHash(
        {
          name: 'ink-breakout',
          vaultId: 'v-1',
          notePath: 'Planners/2027 Daily.ink.md',
          date: 'today',
          page: 7,
          highlight: 'g_xyz',
        },
        'dev02',
      ),
    ).toBe('#/h/dev02/breakout/ink/v-1/Planners%2F2027%20Daily.ink.md?date=today&page=7&highlight=g_xyz');
    expect(locationToHash({ name: 'ink-breakout', vaultId: 'v-1' }, null)).toBe(
      '#/breakout/ink/v-1',
    );
  });

  it('parses and formats ?turn= and ?event= jump params on session, chat, and planner routes (PA-323)', () => {
    expect(parseLocation('#/s/sess-1?turn=3&event=ev_42')).toEqual({
      hostId: null,
      route: { name: 'terminal', sessionId: 'sess-1', turn: 3, event: 'ev_42' },
    });
    expect(parseLocation('#/c/conv-9?turn=0&event=hist_1')).toEqual({
      hostId: null,
      route: { name: 'chat', conversationId: 'conv-9', turn: 0, event: 'hist_1' },
    });
    // `#/chat/<id>` alias parses cleanly into the `chat` route
    expect(parseLocation('#/chat/conv-9?turn=2&event=hist_2')).toEqual({
      hostId: null,
      route: { name: 'chat', conversationId: 'conv-9', turn: 2, event: 'hist_2' },
    });
    expect(parseLocation('#/h/dev02/planner/pchat-1?turn=5&event=msg-9')).toEqual({
      hostId: 'dev02',
      route: { name: 'planner-chat', chatId: 'pchat-1', turn: 5, event: 'msg-9' },
    });
    // PA-324: Hub-origin chat transcript search deep links for all three chat kinds
    expect(parseLocation('#/h/dev01/s/sess-1?turn=3&event=ev_42')).toEqual({
      hostId: 'dev01',
      route: { name: 'terminal', sessionId: 'sess-1', turn: 3, event: 'ev_42' },
    });
    expect(parseLocation('#/h/dev01/chat/conv-9?turn=2&event=hist_2')).toEqual({
      hostId: 'dev01',
      route: { name: 'chat', conversationId: 'conv-9', turn: 2, event: 'hist_2' },
    });
    expect(parseLocation('#/h/mac01/planner/pchat-1?turn=5&event=msg-9')).toEqual({
      hostId: 'mac01',
      route: { name: 'planner-chat', chatId: 'pchat-1', turn: 5, event: 'msg-9' },
    });
    expect(
      locationToHash({ name: 'terminal', sessionId: 'sess-1', turn: 3, event: 'ev_42' }, null),
    ).toBe('#/s/sess-1?turn=3&event=ev_42');
    expect(
      locationToHash({ name: 'chat', conversationId: 'conv-9', turn: 0, event: 'hist_1' }, 'dev02'),
    ).toBe('#/h/dev02/c/conv-9?turn=0&event=hist_1');
    expect(
      locationToHash({ name: 'planner-chat', chatId: 'pchat-1', turn: 5, event: 'msg-9' }, null),
    ).toBe('#/planner/pchat-1?turn=5&event=msg-9');
  });
});
