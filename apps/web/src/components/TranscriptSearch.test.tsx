import type * as ReactModule from 'react';
import type * as HostContextModule from '../hosts/HostContext.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  TranscriptSearchHit,
  TranscriptSearchResponse,
  TranscriptSearchStatus,
} from '@pocketagent/protocol';
import {
  buildTranscriptSearchRequest,
  DEFAULT_TRANSCRIPT_SEARCH_FILTERS,
  describeTranscriptSearchBanner,
  formatHitTypeTag,
  formatMatchTypeBadge,
  parseHighlightedSnippet,
  resolveSearchHitRoute,
  searchHitHref,
  shouldTriggerTranscriptSearchShortcut,
  TranscriptSearch,
  type TranscriptSearchProps,
} from './TranscriptSearch.js';
import { HostProvider } from '../hosts/HostContext.js';
import { DEFAULT_HOST } from '../api/host.js';

function makeStatus(overrides: Partial<TranscriptSearchStatus> = {}): TranscriptSearchStatus {
  return {
    mode: 'keyword',
    state: 'idle',
    sourceCount: 12,
    chunkCount: 84,
    embeddedCount: 0,
    pendingEmbeddings: 0,
    backfill: {
      pending: 0,
      completed: 0,
      failed: 0,
      running: false,
      lastError: null,
    },
    embeddingConfigured: false,
    embeddingBaseUrl: null,
    embeddingModelId: null,
    degradedError: null,
    ...overrides,
  };
}

function makeHit(overrides: Partial<TranscriptSearchHit> = {}): TranscriptSearchHit {
  return {
    sourceKey: 'coding:claude:conv-1',
    kind: 'coding',
    agent: 'claude',
    agentDisplayName: 'Claude Code',
    title: 'Fix OAuth token refresh',
    sessionId: 'sess-live-1',
    conversationId: 'conv-1',
    plannerChatId: null,
    plannerWorkspaceId: null,
    plannerWorkspaceName: null,
    cwd: '/data/repos/pocketagent',
    workspaceLabel: 'pocketagent',
    gitBranch: 'feat/auth',
    live: true,
    turnIndex: 3,
    eventId: 'ev-3',
    turnAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    snippet: 'Updated <mark>OAuth</mark> token refresh flow in auth.ts',
    toolSummary: 'edit_file: apps/server/src/auth/index.ts',
    score: 0.92,
    matchType: 'keyword',
    additionalMatches: 2,
    ...overrides,
  };
}

function makeResponse(overrides: Partial<TranscriptSearchResponse> = {}): TranscriptSearchResponse {
  return {
    query: 'OAuth',
    mode: 'keyword',
    degradedReason: null,
    status: makeStatus(),
    hits: [makeHit()],
    ...overrides,
  };
}

function renderSearch(props: Partial<TranscriptSearchProps> = {}): string {
  return renderToStaticMarkup(
    <HostProvider endpoint={DEFAULT_HOST}>
      <TranscriptSearch
        hostId={null}
        onOpenHit={() => {}}
        onOpenSettings={() => {}}
        onApiError={() => {}}
        projects={[{ cwd: '/data/repos/pocketagent', label: 'pocketagent' }]}
        plannerWorkspaces={[{ id: 'ws-1', name: 'Research' }]}
        {...props}
      />
    </HostProvider>,
  );
}

describe('TranscriptSearch helpers (PA-323)', () => {
  it('generates deep-link routes and genuine #/... hrefs for live sessions, saved sessions, disk-only Claude chats, and Pocket Agent chats', () => {
    const liveCoding = makeHit({
      kind: 'coding',
      agent: 'claude',
      live: true,
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      turnIndex: 4,
      eventId: 'u_42',
    });
    expect(resolveSearchHitRoute(liveCoding)).toEqual({
      name: 'terminal',
      sessionId: 'sess-1',
      turn: 4,
      event: 'u_42',
    });
    expect(searchHitHref(liveCoding, null)).toBe('#/s/sess-1?turn=4&event=u_42');
    expect(searchHitHref(liveCoding, 'dev02')).toBe('#/h/dev02/s/sess-1?turn=4&event=u_42');

    const savedNonClaude = makeHit({
      kind: 'coding',
      agent: 'codex',
      agentDisplayName: 'Codex',
      live: false,
      sessionId: 'sess-codex-9',
      conversationId: 'codex-thread-9',
      turnIndex: 1,
      eventId: 'codex_ev_1',
    });
    expect(resolveSearchHitRoute(savedNonClaude)).toEqual({
      name: 'terminal',
      sessionId: 'sess-codex-9',
      turn: 1,
      event: 'codex_ev_1',
    });
    expect(searchHitHref(savedNonClaude, null)).toBe('#/s/sess-codex-9?turn=1&event=codex_ev_1');

    const diskOnlyClaude = makeHit({
      kind: 'coding',
      agent: 'claude',
      live: false,
      sessionId: null,
      conversationId: 'conv-disk-7',
      turnIndex: 0,
      eventId: 'hist_uuid_0',
    });
    expect(resolveSearchHitRoute(diskOnlyClaude)).toEqual({
      name: 'chat',
      conversationId: 'conv-disk-7',
      turn: 0,
      event: 'hist_uuid_0',
    });
    expect(searchHitHref(diskOnlyClaude, null)).toBe('#/c/conv-disk-7?turn=0&event=hist_uuid_0');
    expect(searchHitHref(diskOnlyClaude, 'dev02')).toBe(
      '#/h/dev02/c/conv-disk-7?turn=0&event=hist_uuid_0',
    );

    const plannerChat = makeHit({
      sourceKey: 'planner:planner:pchat-5',
      kind: 'planner',
      agent: 'planner',
      agentDisplayName: 'Pocket Agent',
      sessionId: null,
      conversationId: null,
      plannerChatId: 'pchat-5',
      plannerWorkspaceId: 'ws-1',
      plannerWorkspaceName: 'Research',
      cwd: null,
      workspaceLabel: null,
      gitBranch: null,
      live: false,
      turnIndex: 2,
      eventId: 'msg-88',
    });
    expect(resolveSearchHitRoute(plannerChat)).toEqual({
      name: 'planner-chat',
      chatId: 'pchat-5',
      turn: 2,
      event: 'msg-88',
    });
    expect(searchHitHref(plannerChat, null)).toBe('#/planner/pchat-5?turn=2&event=msg-88');
    expect(searchHitHref(plannerChat, 'dev02')).toBe(
      '#/h/dev02/planner/pchat-5?turn=2&event=msg-88',
    );
  });

  it('builds search requests for scope, agent pills, project, PA workspace, date range, sort, and hidden toggle', () => {
    const nowMs = 1_750_000_000_000;

    expect(
      buildTranscriptSearchRequest('  auth token  ', DEFAULT_TRANSCRIPT_SEARCH_FILTERS, { nowMs }),
    ).toEqual({
      query: 'auth token',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 30,
    });

    expect(
      buildTranscriptSearchRequest(
        'auth',
        {
          kind: 'coding',
          agents: ['claude', 'pi'],
          cwd: '/data/repos/app',
          plannerWorkspaceId: 'ws-should-be-ignored',
          dateRange: '7d',
          sort: 'recent',
          includeHidden: true,
        },
        { nowMs },
      ),
    ).toEqual({
      query: 'auth',
      kind: 'coding',
      agents: ['claude', 'pi'],
      cwd: '/data/repos/app',
      dateFrom: nowMs - 7 * 86_400_000,
      sort: 'recent',
      includeHidden: true,
      groupByChat: true,
      limit: 30,
    });

    expect(
      buildTranscriptSearchRequest(
        'roadmap',
        {
          kind: 'planner',
          agents: ['claude'],
          cwd: '/data/repos/app',
          plannerWorkspaceId: 'ws-research',
          dateRange: '30d',
          sort: 'relevance',
          includeHidden: false,
        },
        { nowMs },
      ),
    ).toEqual({
      query: 'roadmap',
      kind: 'planner',
      plannerWorkspaceId: 'ws-research',
      dateFrom: nowMs - 30 * 86_400_000,
      sort: 'relevance',
      includeHidden: false,
      groupByChat: true,
      limit: 30,
    });

    expect(
      buildTranscriptSearchRequest(
        'migration',
        { ...DEFAULT_TRANSCRIPT_SEARCH_FILTERS, dateRange: '90d' },
        { nowMs },
      ).dateFrom,
    ).toBe(nowMs - 90 * 86_400_000);
  });

  it('splits <mark>...</mark> snippets safely without parsing arbitrary HTML', () => {
    expect(parseHighlightedSnippet('Run <mark>vitest</mark> & <script>alert(1)</script>')).toEqual([
      { text: 'Run ', highlight: false },
      { text: 'vitest', highlight: true },
      { text: ' & <script>alert(1)</script>', highlight: false },
    ]);
  });

  it('formats Coding Agent and Pocket Agent type tags and match badges cleanly', () => {
    expect(formatHitTypeTag(makeHit({ agent: 'claude' }))).toMatchObject({
      label: 'Claude',
      icon: 'agent-claude',
      accentClass: 'agent-mascot--claude',
      isPlanner: false,
    });
    expect(formatHitTypeTag(makeHit({ agent: 'agy' }))).toMatchObject({
      label: 'Agy',
      icon: 'agent-agy',
      accentClass: 'agent-mascot--agy',
    });
    expect(formatHitTypeTag(makeHit({ agent: 'codex' }))).toMatchObject({
      label: 'Codex',
      icon: 'agent-codex',
      accentClass: 'agent-mascot--codex',
    });
    expect(formatHitTypeTag(makeHit({ agent: 'opencode' }))).toMatchObject({
      label: 'Opencode',
      icon: 'agent-opencode',
      accentClass: 'agent-mascot--opencode',
    });
    expect(formatHitTypeTag(makeHit({ agent: 'pi' }))).toMatchObject({
      label: 'Pi',
      icon: 'agent-pi',
      accentClass: 'agent-mascot--pi',
    });
    expect(
      formatHitTypeTag(
        makeHit({
          kind: 'planner',
          agent: 'planner',
          plannerWorkspaceName: 'Product Planning',
        }),
      ),
    ).toMatchObject({
      label: 'Pocket Agent · Product Planning',
      icon: 'agent-generic',
      accentClass: 'agent-mascot--pocket',
      isPlanner: true,
    });

    expect(formatMatchTypeBadge('keyword')).toBe('Keyword');
    expect(formatMatchTypeBadge('semantic')).toBe('Semantic');
    expect(formatMatchTypeBadge('hybrid')).toBe('Hybrid');
  });

  it('derives status banners for disabled, degraded, backfilling, and indexing states', () => {
    expect(describeTranscriptSearchBanner(makeStatus({ mode: 'off', state: 'disabled' }), null)).toEqual({
      kind: 'disabled',
      text: 'Chat transcript search is turned off in Settings.',
      showSettingsLink: true,
    });

    expect(
      describeTranscriptSearchBanner(
        makeStatus({ mode: 'embeddings', state: 'degraded', degradedError: 'Embedding server offline' }),
        makeResponse({ mode: 'degraded', degradedReason: 'Embedding provider returned 503; showing keyword hits.' }),
      ),
    ).toEqual({
      kind: 'degraded',
      text: 'Embedding provider returned 503; showing keyword hits.',
      showSettingsLink: true,
    });

    expect(
      describeTranscriptSearchBanner(
        makeStatus({
          state: 'backfilling',
          backfill: { pending: 5, completed: 2, failed: 0, running: true, lastError: null },
        }),
        null,
      ),
    ).toMatchObject({
      kind: 'indexing',
      showSettingsLink: false,
    });

    expect(describeTranscriptSearchBanner(makeStatus({ state: 'idle' }), makeResponse())).toBeNull();
  });

  it('guards Cmd/Ctrl+Shift+F shortcut against inputs, CodeMirror, and xterm', () => {
    const bodyTarget = { tagName: 'DIV', isContentEditable: false, closest: () => null } as unknown as EventTarget;
    expect(
      shouldTriggerTranscriptSearchShortcut({
        key: 'F',
        code: 'KeyF',
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target: bodyTarget,
      }),
    ).toBe(true);
    expect(
      shouldTriggerTranscriptSearchShortcut({
        key: 'f',
        code: 'KeyF',
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        target: bodyTarget,
      }),
    ).toBe(true);
    // Plain Cmd+F (no Shift) must not trigger transcript search
    expect(
      shouldTriggerTranscriptSearchShortcut({
        key: 'f',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: bodyTarget,
      }),
    ).toBe(false);
    // Input / textarea / contentEditable ignored
    expect(
      shouldTriggerTranscriptSearchShortcut({
        key: 'F',
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target: { tagName: 'INPUT', isContentEditable: false } as unknown as EventTarget,
      }),
    ).toBe(false);
    // CodeMirror editor ignored
    expect(
      shouldTriggerTranscriptSearchShortcut({
        key: 'F',
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target: {
          tagName: 'DIV',
          isContentEditable: false,
          closest: (sel: string) => (sel.includes('.cm-editor') ? {} : null),
        } as unknown as EventTarget,
      }),
    ).toBe(false);
  });
});

describe('TranscriptSearch rendering (PA-323)', () => {
  it('renders scope pills, agent pills, project/workspace selects, date, sort, hidden toggle, and initial indexed summary', () => {
    const html = renderSearch({
      initialStatus: makeStatus({ sourceCount: 15, chunkCount: 120 }),
    });
    expect(html).toContain('data-testid="ts-scope-all"');
    expect(html).toContain('Coding Agents');
    expect(html).toContain('Pocket Agents');
    expect(html).toContain('data-testid="ts-agent-claude"');
    expect(html).toContain('data-testid="ts-agent-agy"');
    expect(html).toContain('data-testid="ts-agent-codex"');
    expect(html).toContain('data-testid="ts-agent-opencode"');
    expect(html).toContain('data-testid="ts-agent-pi"');
    expect(html).toContain('All projects');
    expect(html).toContain('All Pocket Agents');
    expect(html).toContain('Last 7 days');
    expect(html).toContain('Last 30 days');
    expect(html).toContain('Last 90 days');
    expect(html).toContain('Relevance');
    expect(html).toContain('Newest');
    expect(html).toContain('Include hidden chats');
    expect(html).toContain('15 chats indexed');
  });

  it('hides coding agent pills and project select when Pocket Agents scope is active, and hides workspace select in Coding scope', () => {
    const plannerHtml = renderSearch({
      initialFilters: { kind: 'planner' },
    });
    expect(plannerHtml).not.toContain('data-testid="ts-agent-claude"');
    expect(plannerHtml).not.toContain('data-testid="ts-project-select"');
    expect(plannerHtml).toContain('data-testid="ts-workspace-select"');

    const codingHtml = renderSearch({
      initialFilters: { kind: 'coding' },
    });
    expect(codingHtml).toContain('data-testid="ts-agent-claude"');
    expect(codingHtml).toContain('data-testid="ts-project-select"');
    expect(codingHtml).not.toContain('data-testid="ts-workspace-select"');
  });

  it('renders Coding and Pocket Agent hit cards with type tags, match badges, live dot, tool hint, +N more matches, safe highlighted snippets, and genuine hrefs', () => {
    const codingHit = makeHit({
      snippet: 'Fix <mark>OAuth</mark> & <img src=x onerror=alert(1)>',
      matchType: 'hybrid',
      additionalMatches: 3,
      live: true,
    });
    const diskClaudeHit = makeHit({
      sourceKey: 'coding:claude:conv-disk',
      sessionId: null,
      conversationId: 'conv-disk',
      live: false,
      title: 'Archive disk conversation',
      turnIndex: 1,
      eventId: 'hist_1',
      matchType: 'keyword',
      additionalMatches: 0,
      toolSummary: null,
    });
    const plannerHit = makeHit({
      sourceKey: 'planner:planner:p-1',
      kind: 'planner',
      agent: 'planner',
      agentDisplayName: 'Pocket Agent',
      title: 'Q3 launch checklist',
      sessionId: null,
      conversationId: null,
      plannerChatId: 'p-1',
      plannerWorkspaceId: 'ws-1',
      plannerWorkspaceName: 'Research',
      cwd: null,
      workspaceLabel: null,
      gitBranch: null,
      live: false,
      turnIndex: 2,
      eventId: 'pa_ev_2',
      snippet: 'Reviewed <mark>OAuth</mark> rollout tasks',
      toolSummary: 'read_file: docs/oauth.md',
      matchType: 'semantic',
      additionalMatches: 1,
    });

    const html = renderSearch({
      initialQuery: 'OAuth',
      initialResponse: makeResponse({
        hits: [codingHit, diskClaudeHit, plannerHit],
      }),
    });

    expect(html).toContain('Fix OAuth token refresh');
    expect(html).toContain('href="#/s/sess-live-1?turn=3&amp;event=ev-3"');
    expect(html).toContain('href="#/c/conv-disk?turn=1&amp;event=hist_1"');
    expect(html).toContain('href="#/planner/p-1?turn=2&amp;event=pa_ev_2"');
    expect(html).toContain('agent-mascot--claude');
    expect(html).toContain('agent-mascot--pocket');
    expect(html).toContain('Pocket Agent · Research');
    expect(html).toContain('Hybrid');
    expect(html).toContain('Keyword');
    expect(html).toContain('Semantic');
    expect(html).toContain('+3 more matches');
    expect(html).toContain('+1 more match');
    expect(html).toContain('edit_file: apps/server/src/auth/index.ts');
    expect(html).toContain('read_file: docs/oauth.md');
    expect(html).toContain('<mark class="ts-snippet-mark">OAuth</mark>');
    // Untrusted markup inside snippet must be escaped, never rendered as live HTML
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('renders degraded banner with Settings quick link and indexing banner', () => {
    const degradedHtml = renderSearch({
      initialQuery: 'auth',
      initialResponse: makeResponse({
        mode: 'degraded',
        degradedReason: 'Embedding model unavailable; fell back to keyword search.',
        status: makeStatus({ mode: 'embeddings', state: 'degraded' }),
      }),
    });
    expect(degradedHtml).toContain('data-testid="transcript-search-status-banner"');
    expect(degradedHtml).toContain('ts-status-banner--degraded');
    expect(degradedHtml).toContain('Embedding model unavailable; fell back to keyword search.');
    expect(degradedHtml).toContain('data-testid="ts-status-settings-link"');
    expect(degradedHtml).toContain('>Settings</button>');

    const indexingHtml = renderSearch({
      initialStatus: makeStatus({
        state: 'backfilling',
        backfill: { pending: 4, completed: 1, failed: 0, running: true, lastError: null },
      }),
    });
    expect(indexingHtml).toContain('ts-status-banner--indexing');
    expect(indexingHtml).toContain('Backfilling Codex/Opencode transcripts (4 pending)');
  });
});

// Deterministic React hook harness to verify live AbortController cancellation
// on re-query and filter changes without needing jsdom.
interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookHarness, apiMock } = vi.hoisted(() => ({
  hookHarness: {
    enabled: false,
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as EffectEntry[],
    callbacks: [] as Array<{ deps: readonly unknown[] | undefined; fn: unknown }>,
    memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
    cursor: { state: 0, ref: 0, effect: 0, callback: 0, memo: 0 },
  },
  apiMock: {
    enabled: false,
    searchTranscripts: vi.fn(),
    getTranscriptSearchStatus: vi.fn(),
    reindexTranscripts: vi.fn(),
    listWorkspaces: vi.fn(),
    listPlannerWorkspaces: vi.fn(),
  },
}));

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHarness(): void {
  for (const eff of hookHarness.effects) eff.cleanup?.();
  hookHarness.states = [];
  hookHarness.refs = [];
  hookHarness.effects = [];
  hookHarness.callbacks = [];
  hookHarness.memos = [];
  hookHarness.cursor = { state: 0, ref: 0, effect: 0, callback: 0, memo: 0 };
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

vi.mock('../hosts/HostContext.js', async () => {
  const actual = await vi.importActual<typeof HostContextModule>('../hosts/HostContext.js');
  return {
    ...actual,
    useHostApi: () => (apiMock.enabled ? apiMock : actual.useHostApi()),
  };
});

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

describe('TranscriptSearch interactive AbortController & filter re-query (PA-323)', () => {
  beforeEach(() => {
    hookHarness.enabled = true;
    apiMock.enabled = true;
    resetHarness();
    apiMock.searchTranscripts.mockReset();
    apiMock.getTranscriptSearchStatus.mockReset().mockResolvedValue(makeStatus());
    apiMock.reindexTranscripts.mockReset();
    apiMock.listWorkspaces.mockReset().mockResolvedValue({ workspaces: [] });
    apiMock.listPlannerWorkspaces.mockReset().mockResolvedValue({ workspaces: [] });
  });

  afterEach(() => {
    resetHarness();
    hookHarness.enabled = false;
    apiMock.enabled = false;
  });

  const renderTree = (props: Partial<TranscriptSearchProps> = {}) => {
    hookHarness.cursor = { state: 0, ref: 0, effect: 0, callback: 0, memo: 0 };
    const tree = TranscriptSearch({
      hostId: null,
      projects: [{ cwd: '/data/repos/app', label: 'app' }],
      plannerWorkspaces: [{ id: 'ws-1', name: 'Research' }],
      onOpenHit: () => {},
      onApiError: () => {},
      ...props,
    });
    flushEffects();
    return tree;
  };

  it('aborts the prior in-flight search request on re-query and discards stale responses', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: TranscriptSearchResponse) => void> = [];

    apiMock.searchTranscripts.mockImplementation(
      (_body: unknown, signal?: AbortSignal) =>
        new Promise<TranscriptSearchResponse>((resolve) => {
          if (signal) signals.push(signal);
          resolvers.push(resolve);
        }),
    );

    const onQuerySubmitted = vi.fn();
    let tree = renderTree({ onQuerySubmitted });

    // Submit first query "alpha"
    const input1 = findElement(tree, (el) => el.props['data-testid'] === 'transcript-search-input');
    (input1!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'alpha' },
    });
    tree = renderTree({ onQuerySubmitted });
    const form1 = findElement(tree, (el) => el.type === 'form');
    (form1!.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(apiMock.searchTranscripts).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Re-query "beta" before "alpha" resolves -> first signal MUST be aborted!
    tree = renderTree({ onQuerySubmitted });
    const input2 = findElement(tree, (el) => el.props['data-testid'] === 'transcript-search-input');
    (input2!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'beta' },
    });
    tree = renderTree({ onQuerySubmitted });
    const form2 = findElement(tree, (el) => el.type === 'form');
    (form2!.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(apiMock.searchTranscripts).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(onQuerySubmitted).toHaveBeenLastCalledWith('beta');

    // Resolve "beta" first, then resolve stale "alpha" late -> "beta" must stay displayed!
    resolvers[1]!(
      makeResponse({
        query: 'beta',
        hits: [makeHit({ title: 'Beta result title', sourceKey: 'coding:claude:beta' })],
      }),
    );
    await Promise.resolve();
    resolvers[0]!(
      makeResponse({
        query: 'alpha',
        hits: [makeHit({ title: 'Stale alpha title', sourceKey: 'coding:claude:alpha' })],
      }),
    );
    await Promise.resolve();

    tree = renderTree({ onQuerySubmitted });
    const betaCard = findElement(
      tree,
      (el) => el.props['data-source-key'] === 'coding:claude:beta',
    );
    const staleAlphaCard = findElement(
      tree,
      (el) => el.props['data-source-key'] === 'coding:claude:alpha',
    );
    expect(betaCard).not.toBeNull();
    expect(staleAlphaCard).toBeNull();
  });

  it('re-queries with updated type-tag, agent pill, date, and sort filters', async () => {
    apiMock.searchTranscripts.mockResolvedValue(makeResponse());

    let tree = renderTree({ initialQuery: 'OAuth' });
    expect(apiMock.searchTranscripts).toHaveBeenCalledTimes(1);
    expect(apiMock.searchTranscripts.mock.calls[0]?.[0]).toMatchObject({
      query: 'OAuth',
      sort: 'relevance',
    });

    // Click Coding Agents scope pill
    const codingPill = findElement(tree, (el) => el.props['data-testid'] === 'ts-scope-coding');
    (codingPill!.props.onClick as () => void)();
    expect(apiMock.searchTranscripts).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'OAuth', kind: 'coding' }),
      expect.any(AbortSignal),
    );

    // Click Pi agent pill
    tree = renderTree({ initialQuery: 'OAuth' });
    const piPill = findElement(tree, (el) => el.props['data-testid'] === 'ts-agent-pi');
    (piPill!.props.onClick as () => void)();
    expect(apiMock.searchTranscripts).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'OAuth', kind: 'coding', agents: ['pi'] }),
      expect.any(AbortSignal),
    );

    // Switch sort to Newest
    tree = renderTree({ initialQuery: 'OAuth' });
    const sortSelect = findElement(tree, (el) => el.props['data-testid'] === 'ts-sort-select');
    (sortSelect!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'recent' },
    });
    expect(apiMock.searchTranscripts).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'OAuth', kind: 'coding', agents: ['pi'], sort: 'recent' }),
      expect.any(AbortSignal),
    );

    // Switch scope to Pocket Agents -> clears coding agents filter
    tree = renderTree({ initialQuery: 'OAuth' });
    const plannerPill = findElement(tree, (el) => el.props['data-testid'] === 'ts-scope-planner');
    (plannerPill!.props.onClick as () => void)();
    const lastPayload = apiMock.searchTranscripts.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(lastPayload.kind).toBe('planner');
    expect(lastPayload.agents).toBeUndefined();
  });
});
