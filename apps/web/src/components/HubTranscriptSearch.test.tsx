import type * as ReactModule from 'react';
import type * as HubApiModule from '../api/hub.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  detectVersionDrift,
  type HubTranscriptSearchHit,
  type HubTranscriptSearchResponse,
} from '@pocketagent/protocol';
import { DEFAULT_HOST, hostEndpoint } from '../api/host.js';
import type { HostRecord } from '../hosts/host-status.js';
import {
  buildHubTranscriptSearchRequest,
  DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS,
  groupHubTranscriptResultsByHost,
  hasActiveHubTranscriptFilters,
  HubTranscriptSearch,
  resolveHubHitRoutingTarget,
  type HubTranscriptSearchProps,
} from './HubTranscriptSearch.js';
import { HubAllHostsChatsLink, SearchTranscriptsAction } from './ProjectList.js';
import { HubSidebar } from '../pages/DesktopShell.js';

const hookHarness = {
  enabled: false,
  cursor: { state: 0, ref: 0, effect: 0, callback: 0, memo: 0 },
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{
    deps: readonly unknown[] | undefined;
    pending: (() => void | (() => void)) | null;
    cleanup: (() => void) | null;
  }>,
  callbacks: [] as Array<{ deps: readonly unknown[] | undefined; fn: unknown }>,
  memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
};

const hubSearchMock = {
  enabled: false,
  searchHubTranscripts: vi.fn(),
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHarness(): void {
  for (const eff of hookHarness.effects) {
    eff.cleanup?.();
  }
  hookHarness.cursor = { state: 0, ref: 0, effect: 0, callback: 0, memo: 0 };
  hookHarness.states = [];
  hookHarness.refs = [];
  hookHarness.effects = [];
  hookHarness.callbacks = [];
  hookHarness.memos = [];
}

function flushEffects(): void {
  for (const eff of hookHarness.effects) {
    if (eff.pending) {
      const fn = eff.pending;
      eff.pending = null;
      eff.cleanup?.();
      eff.cleanup = null;
      const ret = fn();
      if (typeof ret === 'function') eff.cleanup = ret;
    }
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (!hookHarness.enabled) return actual.useState(initial);
      const idx = hookHarness.cursor.state++;
      if (idx >= hookHarness.states.length) {
        hookHarness.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookHarness.states[idx] as T;
        hookHarness.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [hookHarness.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      if (!hookHarness.enabled) return actual.useRef(initial);
      const idx = hookHarness.cursor.ref++;
      if (idx >= hookHarness.refs.length) hookHarness.refs.push({ current: initial });
      return hookHarness.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      if (!hookHarness.enabled) return actual.useCallback(fn, deps ?? []);
      const idx = hookHarness.cursor.callback++;
      const entry = hookHarness.callbacks[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        hookHarness.callbacks[idx] = { deps, fn };
      }
      return hookHarness.callbacks[idx]!.fn as T;
    },
    useMemo: <T,>(fn: () => T, deps?: readonly unknown[]) => {
      if (!hookHarness.enabled) return actual.useMemo(fn, deps ?? []);
      const idx = hookHarness.cursor.memo++;
      const entry = hookHarness.memos[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        hookHarness.memos[idx] = { deps, value: fn() };
      }
      return hookHarness.memos[idx]!.value as T;
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      if (!hookHarness.enabled) return actual.useEffect(fn, deps);
      const idx = hookHarness.cursor.effect++;
      const entry = hookHarness.effects[idx];
      if (!entry) {
        hookHarness.effects[idx] = { deps, pending: fn, cleanup: null };
      } else if (depsChanged(entry.deps, deps)) {
        entry.deps = deps;
        entry.pending = fn;
      }
    },
  };
});

vi.mock('../api/hub.js', async () => {
  const actual = await vi.importActual<typeof HubApiModule>('../api/hub.js');
  return {
    ...actual,
    searchHubTranscripts: (...args: Parameters<typeof actual.searchHubTranscripts>) =>
      hubSearchMock.enabled
        ? hubSearchMock.searchHubTranscripts(...args)
        : actual.searchHubTranscripts(...args),
  };
});

function makeHost(
  overrides: Partial<HostRecord> & { hubHostId: string; label: string; isDefault?: boolean },
): HostRecord {
  const { hubHostId, label, isDefault = false, ...rest } = overrides;
  return {
    endpoint: isDefault ? DEFAULT_HOST : hostEndpoint(hubHostId, `/h/${hubHostId}`),
    label,
    reportedName: label,
    status: 'online',
    compatibility: null,
    message: null,
    runningSessions: 1,
    version: '1.0.0',
    aliases: isDefault ? [hubHostId] : [],
    isDefault,
    canRemove: true,
    hubBound: true,
    hubHostId,
    hubBaseUrl: `http://${hubHostId}:8787`,
    drift: detectVersionDrift('1.0.0', '1.0.0'),
    capabilities: null,
    ...rest,
  };
}

const SAMPLE_HOSTS: HostRecord[] = [
  makeHost({ hubHostId: 'dev01', label: 'Dev Box', isDefault: true }),
  makeHost({ hubHostId: 'mac01', label: 'Mac Runner' }),
];

function makeHit(overrides: Partial<HubTranscriptSearchHit> = {}): HubTranscriptSearchHit {
  return {
    host: 'dev01',
    hostLabel: 'Dev Box',
    deepLink: '/#/h/dev01/chat/conv-1?turn=2&event=ev-2',
    sourceKey: 'coding:claude:conv-1',
    kind: 'coding',
    agent: 'claude',
    agentDisplayName: 'Claude Code',
    title: 'Fix OAuth token refresh',
    sessionId: null,
    conversationId: 'conv-1',
    plannerChatId: null,
    plannerWorkspaceId: null,
    plannerWorkspaceName: null,
    cwd: '/data/repos/pocketagent',
    workspaceLabel: 'pocketagent',
    gitBranch: 'feat/auth',
    live: false,
    turnIndex: 2,
    eventId: 'ev-2',
    turnAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
    snippet: 'Updated <mark>OAuth</mark> refresh token flow safely',
    toolSummary: 'edit_file: auth.ts',
    score: 0.92,
    matchType: 'hybrid',
    additionalMatches: 1,
    ...overrides,
  };
}

function makeResponse(
  overrides: Partial<HubTranscriptSearchResponse> = {},
): HubTranscriptSearchResponse {
  return {
    query: 'OAuth',
    hits: [
      makeHit(),
      makeHit({
        host: 'mac01',
        hostLabel: 'Mac Runner',
        deepLink: '/#/h/mac01/planner/pchat-9?turn=1&event=msg-1',
        sourceKey: 'planner:planner:pchat-9',
        kind: 'planner',
        agent: 'planner',
        agentDisplayName: 'Pocket Agent',
        title: 'Mac Release Ops',
        sessionId: null,
        conversationId: null,
        plannerChatId: 'pchat-9',
        plannerWorkspaceId: 'ws-ops',
        plannerWorkspaceName: 'Release Ops',
        cwd: null,
        workspaceLabel: null,
        gitBranch: null,
        turnIndex: 1,
        eventId: 'msg-1',
        turnAt: 1_750_000_500_000,
        updatedAt: 1_750_000_500_000,
        snippet: 'Checked <mark>OAuth</mark> credentials on macOS runner',
        toolSummary: null,
        score: 0.88,
        matchType: 'semantic',
        additionalMatches: 0,
      }),
    ],
    unsupported: [],
    errors: [],
    hostsSearched: [
      { host: 'dev01', label: 'Dev Box', status: 'ok', hitCount: 1, searchMode: 'hybrid' },
      { host: 'mac01', label: 'Mac Runner', status: 'ok', hitCount: 1, searchMode: 'keyword' },
    ],
    ...overrides,
  };
}

function findElement(
  node: unknown,
  predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
): { type: unknown; props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (el.props && predicate({ type: el.type, props: el.props })) {
    return { type: el.type, props: el.props };
  }
  if (el.props && 'children' in el.props) {
    return findElement(el.props.children, predicate);
  }
  return null;
}

describe('HubTranscriptSearch pure helpers (PA-324)', () => {
  it('builds Hub transcript search requests with hosts, kind, agents, dateFrom, sort, and includeHidden', () => {
    const nowMs = 1_750_000_000_000;
    expect(
      buildHubTranscriptSearchRequest('  cutover  ', DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS, {
        nowMs,
      }),
    ).toEqual({
      query: 'cutover',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 30,
    });
    expect(hasActiveHubTranscriptFilters(DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS)).toBe(false);

    const codingFilters = {
      hosts: ['mac01'],
      kind: 'coding' as const,
      agents: ['claude', 'codex'],
      dateRange: '7d' as const,
      sort: 'recent' as const,
      includeHidden: true,
    };
    expect(hasActiveHubTranscriptFilters(codingFilters)).toBe(true);
    expect(buildHubTranscriptSearchRequest('cutover', codingFilters, { nowMs })).toEqual({
      query: 'cutover',
      hosts: ['mac01'],
      kind: 'coding',
      agents: ['claude', 'codex'],
      dateFrom: nowMs - 7 * 86_400_000,
      sort: 'recent',
      includeHidden: true,
      groupByChat: true,
      limit: 30,
    });

    // Pocket Agents scope omits coding agent filter
    const plannerPayload = buildHubTranscriptSearchRequest(
      'cutover',
      {
        ...DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS,
        kind: 'planner',
        agents: ['claude'],
      },
      { nowMs },
    );
    expect(plannerPayload.kind).toBe('planner');
    expect(plannerPayload.agents).toBeUndefined();
  });

  it('groups results by host for both relevance and recent sort modes', () => {
    const hits = makeResponse().hits;
    // Relevance: dev01 (0.92) ahead of mac01 (0.88)
    const byRelevance = groupHubTranscriptResultsByHost(hits, 'relevance');
    expect(byRelevance.map((g) => g.host)).toEqual(['dev01', 'mac01']);

    // Recent: mac01 (1_750_000_500_000) ahead of dev01 (1_750_000_000_000)
    const byRecent = groupHubTranscriptResultsByHost(hits, 'recent');
    expect(byRecent.map((g) => g.host)).toEqual(['mac01', 'dev01']);
  });

  it('resolves routingHostId via hubHostId alias for default host and preserves turn/event params', () => {
    const devHit = makeHit({ host: 'dev01', conversationId: 'conv-1', turnIndex: 2, eventId: 'ev-2' });
    expect(resolveHubHitRoutingTarget(SAMPLE_HOSTS, devHit)).toEqual({
      routingHostId: 'local',
      route: { name: 'chat', conversationId: 'conv-1', turn: 2, event: 'ev-2' },
    });

    const macHit = makeResponse().hits[1]!;
    expect(resolveHubHitRoutingTarget(SAMPLE_HOSTS, macHit)).toEqual({
      routingHostId: 'mac01',
      route: { name: 'planner-chat', chatId: 'pchat-9', turn: 1, event: 'msg-1' },
    });
  });
});

describe('HubTranscriptSearch rendering: host-grouped vs ranked, notices, and safe highlights (PA-324)', () => {
  const render = (props: Partial<HubTranscriptSearchProps> = {}): string =>
    renderToStaticMarkup(
      <HubTranscriptSearch
        hosts={SAMPLE_HOSTS}
        onOpenHit={() => {}}
        onApiError={() => {}}
        {...props}
      />,
    );

  it('renders host chips, type tags, agent pills, grouping toggle, host-grouped results, [Host] pills, match badges, and safely escaped highlights', () => {
    const xssRes = makeResponse({
      hits: [
        makeHit({
          snippet: 'Safe <mark>OAuth</mark> <script>alert(1)</script> snippet',
        }),
        makeResponse().hits[1]!,
      ],
    });
    const html = render({
      initialQuery: 'OAuth',
      initialResponse: xssRes,
      initialGrouping: 'host',
    });

    expect(html).toContain('All hosts (2)');
    expect(html).toContain('Dev Box');
    expect(html).toContain('Mac Runner');
    expect(html).toContain('Coding Agents');
    expect(html).toContain('Pocket Agents');
    expect(html).toContain('Grouped by host');
    expect(html).toContain('Ranked');

    // Host-grouped sections present
    expect(html).toContain('data-testid="hub-ts-grouped-results"');
    expect(html).toContain('data-hub-ts-host="dev01"');
    expect(html).toContain('data-hub-ts-host="mac01"');
    expect(html).not.toContain('data-testid="hub-ts-ranked-results"');

    // Result cards include [Host] pill, [Agent / Pocket Agent] type tag, project/workspace label, match badge, deep links
    expect(html).toContain('data-testid="hub-ts-hit-host-pill"');
    expect(html).toContain('Pocket Agent · Release Ops');
    expect(html).toContain('pocketagent');
    expect(html).toContain('Hybrid');
    expect(html).toContain('Semantic');
    expect(html).toContain('href="/#/h/dev01/chat/conv-1?turn=2&amp;event=ev-2"');
    expect(html).toContain('href="/#/h/mac01/planner/pchat-9?turn=1&amp;event=msg-1"');

    // Highlighted snippet renders <mark> while escaping raw HTML tags
    expect(html).toContain('<mark class="ts-snippet-mark">OAuth</mark>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('renders flat ranked results when grouping is set to ranked', () => {
    const html = render({
      initialQuery: 'OAuth',
      initialResponse: makeResponse(),
      initialGrouping: 'ranked',
    });

    expect(html).toContain('data-testid="hub-ts-ranked-results"');
    expect(html).not.toContain('data-testid="hub-ts-grouped-results"');
    expect(html).toContain('Fix OAuth token refresh');
    expect(html).toContain('Mac Release Ops');
  });

  it('renders calm inline notices for offline/errored and unsupported hosts while still displaying healthy host hits', () => {
    const html = render({
      initialQuery: 'OAuth',
      initialResponse: makeResponse({
        hits: [makeHit()],
        errors: [{ host: 'mac01', label: 'Mac Runner', error: 'Mac Runner did not answer within 5s.' }],
        unsupported: [
          {
            host: 'legacy01',
            label: 'Legacy Box',
            reason: 'Legacy Box does not support chat transcript search (upgrade host).',
          },
        ],
        hostsSearched: [
          { host: 'dev01', label: 'Dev Box', status: 'ok', hitCount: 1, searchMode: 'keyword' },
          {
            host: 'mac01',
            label: 'Mac Runner',
            status: 'error',
            hitCount: 0,
            reason: 'Mac Runner did not answer within 5s.',
          },
          {
            host: 'legacy01',
            label: 'Legacy Box',
            status: 'unsupported',
            hitCount: 0,
            reason: 'Legacy Box does not support chat transcript search (upgrade host).',
          },
        ],
      }),
    });

    expect(html).toContain('data-testid="hub-ts-errors"');
    expect(html).toContain('Mac Runner did not answer within 5s.');
    expect(html).toContain('data-testid="hub-ts-unsupported"');
    expect(html).toContain('Legacy Box does not support chat transcript search (upgrade host).');
    // Healthy dev01 hit still rendered!
    expect(html).toContain('Fix OAuth token refresh');
    expect(html).toContain('data-hub-ts-host="dev01"');
  });
});

describe('HubTranscriptSearch interactive filtering, grouping toggle, abort, and click-through (PA-324)', () => {
  beforeEach(() => {
    hookHarness.enabled = true;
    hubSearchMock.enabled = true;
    resetHarness();
    hubSearchMock.searchHubTranscripts.mockReset();
  });

  afterEach(() => {
    resetHarness();
    hookHarness.enabled = false;
    hubSearchMock.enabled = false;
  });

  const renderTree = (props: Partial<HubTranscriptSearchProps> = {}) => {
    hookHarness.cursor = { state: 0, ref: 0, effect: 0, callback: 0, memo: 0 };
    const tree = HubTranscriptSearch({
      hosts: SAMPLE_HOSTS,
      onOpenHit: () => {},
      onApiError: () => {},
      ...props,
    });
    flushEffects();
    return tree;
  };

  it('re-queries on host chip, type tag, agent pill, and sort changes; toggles grouping client-side without extra fetch', async () => {
    hubSearchMock.searchHubTranscripts.mockResolvedValue(makeResponse());

    let tree = renderTree({ initialQuery: 'OAuth' });
    expect(hubSearchMock.searchHubTranscripts).toHaveBeenCalledTimes(1);

    // Filter to mac01 host chip
    const macChip = findElement(tree, (el) => el.props['data-testid'] === 'hub-ts-host-mac01');
    (macChip!.props.onClick as () => void)();
    expect(hubSearchMock.searchHubTranscripts).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'OAuth', hosts: ['mac01'] }),
      expect.any(AbortSignal),
    );

    // Switch type to Coding Agents + pick Codex agent pill
    tree = renderTree({ initialQuery: 'OAuth' });
    const codingPill = findElement(tree, (el) => el.props['data-testid'] === 'hub-ts-scope-coding');
    (codingPill!.props.onClick as () => void)();
    expect(hubSearchMock.searchHubTranscripts).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'OAuth', hosts: ['mac01'], kind: 'coding' }),
      expect.any(AbortSignal),
    );

    tree = renderTree({ initialQuery: 'OAuth' });
    const codexPill = findElement(tree, (el) => el.props['data-testid'] === 'hub-ts-agent-codex');
    (codexPill!.props.onClick as () => void)();
    expect(hubSearchMock.searchHubTranscripts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: 'OAuth',
        hosts: ['mac01'],
        kind: 'coding',
        agents: ['codex'],
      }),
      expect.any(AbortSignal),
    );

    // Reset back to All hosts
    tree = renderTree({ initialQuery: 'OAuth' });
    const allHostsBtn = findElement(tree, (el) => el.props['data-testid'] === 'hub-ts-host-all');
    (allHostsBtn!.props.onClick as () => void)();
    const afterAllHosts = hubSearchMock.searchHubTranscripts.mock.calls.at(-1)?.[0] as Record<
      string,
      unknown
    >;
    expect(afterAllHosts.hosts).toBeUndefined();

    // Switch grouping to Ranked -> zero extra network call!
    const callCountBeforeGrouping = hubSearchMock.searchHubTranscripts.mock.calls.length;
    await Promise.resolve();
    tree = renderTree({ initialQuery: 'OAuth' });
    const rankedBtn = findElement(tree, (el) => el.props['data-testid'] === 'hub-ts-group-ranked');
    (rankedBtn!.props.onClick as () => void)();
    tree = renderTree({ initialQuery: 'OAuth' });
    expect(hubSearchMock.searchHubTranscripts).toHaveBeenCalledTimes(callCountBeforeGrouping);
    expect(
      findElement(tree, (el) => el.props['data-testid'] === 'hub-ts-ranked-results'),
    ).not.toBeNull();
  });

  it('aborts prior in-flight Hub search on re-query and navigates with resolved host routing id on hit click', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: HubTranscriptSearchResponse) => void> = [];
    hubSearchMock.searchHubTranscripts.mockImplementation(
      (_body: unknown, signal?: AbortSignal) =>
        new Promise<HubTranscriptSearchResponse>((resolve) => {
          if (signal) signals.push(signal);
          resolvers.push(resolve);
        }),
    );

    const onOpenHit = vi.fn();
    let tree = renderTree({ initialQuery: 'alpha', onOpenHit });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Submit "beta" before "alpha" resolves -> first signal aborted!
    const input = findElement(
      tree,
      (el) => el.props['data-testid'] === 'hub-transcript-search-input',
    );
    (input!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'beta' },
    });
    tree = renderTree({ initialQuery: 'alpha', onOpenHit });
    const form = findElement(tree, (el) => el.type === 'form');
    (form!.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);

    resolvers[1]!(makeResponse({ query: 'beta' }));
    await Promise.resolve();
    tree = renderTree({ initialQuery: 'alpha', onOpenHit });

    const devCard = findElement(
      tree,
      (el) => el.props['data-testid'] === 'hub-ts-hit-card' && el.props['data-hub-hit-host'] === 'dev01',
    );
    expect(devCard).not.toBeNull();
    const preventDefault = vi.fn();
    (devCard!.props.onClick as (e: Record<string, unknown>) => void)({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenHit).toHaveBeenCalledWith(
      'local',
      { name: 'chat', conversationId: 'conv-1', turn: 2, event: 'ev-2' },
      expect.objectContaining({ host: 'dev01', conversationId: 'conv-1' }),
    );
  });
});

describe('HubSidebar & multi-host home chat search entry points (PA-324)', () => {
  it('renders Search chats right next to Search notes in HubSidebar and highlights active state on hub-chats-search', () => {
    const html = renderToStaticMarkup(
      <HubSidebar
        route={{ name: 'hub-chats-search', query: 'oauth' }}
        hosts={SAMPLE_HOSTS}
        fleet={null}
        onOverview={() => {}}
        onAgentsDashboard={() => {}}
        onTemplates={() => {}}
        onNotesSearch={() => {}}
        onChatsSearch={() => {}}
        onOpenHost={() => {}}
        onAddHost={() => {}}
        canManage={true}
      />,
    );

    const notesIdx = html.indexOf('Search notes');
    const chatsIdx = html.indexOf('Search chats');
    expect(notesIdx).toBeGreaterThan(-1);
    expect(chatsIdx).toBeGreaterThan(notesIdx);
    expect(html).toContain('class="hub-nav-item active" data-testid="hub-nav-search-chats"');
    // Overview must NOT be active while on hub-chats-search
    expect(html).not.toMatch(/class="hub-nav-item active"[^>]*>[^<]*<svg[^>]*>[\s\S]*?<\/svg>Overview/);
  });

  it('renders compact multi-host all-hosts chat search links without disturbing standalone SearchTranscriptsAction', () => {
    const compactLink = renderToStaticMarkup(
      <HubAllHostsChatsLink query="" onOpen={() => {}} />,
    );
    expect(compactLink).toContain('data-testid="hub-home-search-chats-link"');
    expect(compactLink).toContain('Search chats across all hosts');

    const withQuery = renderToStaticMarkup(
      <SearchTranscriptsAction
        query="cutover"
        onSelect={() => {}}
        onSearchAllHosts={() => {}}
      />,
    );
    expect(withQuery).toContain('data-testid="search-transcripts-action"');
    expect(withQuery).toContain('data-testid="search-all-hosts-transcripts-action"');
    expect(withQuery).toContain('Search all hosts for “cutover”');
  });
});
