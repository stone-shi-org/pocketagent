import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ClassifyVaultImportsResponse,
  ListVaultImportsResponse,
  VaultConfigResponse,
  VaultImportItem,
  VaultImportJobProgressResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import {
  IMPORT_TRIAGE_PAGE_SIZE,
  buildIngestImportedRawPrompt,
  canApproveImportItem,
  canRestoreImportItem,
  clampImportPageLimit,
  classifyMaterializeJobOutcome,
  computeNextPageRequest,
  countGithubReposInItem,
  describeImportFilter,
  groupHighConfidenceByCategory,
  isSafeHttpUrl,
  mergeImportPages,
  parseGithubRepoFromUrl,
  parseUploadedJsonFeed,
  planBulkCategoryAction,
  planImportRefetchPages,
  resolvePostImportCatalogLinks,
  summarizeBatchUpdateOutcome,
  validateCategoryDraft,
} from '../notes/import-triage-helpers.js';

/**
 * PA-345 (Knowledge Import, Phase 6): Unit tests for `VaultImportTriageView`
 * and `import-triage-helpers` running in Node without jsdom (`renderToStaticMarkup`).
 */

interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState, mockApi } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as EffectEntry[],
    memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
    cursor: { state: 0, ref: 0, effect: 0, memo: 0 },
  },
  mockApi: {
    listVaultImports: vi.fn(),
    syncVaultImports: vi.fn(),
    pushVaultImports: vi.fn(),
    batchUpdateVaultImports: vi.fn(),
    classifyVaultImports: vi.fn(),
    materializeVaultImports: vi.fn(),
    getVaultImportJob: vi.fn(),
    patchVaultConfig: vi.fn(),
  },
}));

function resetHooks(): void {
  for (const eff of hookState.effects) eff.cleanup?.();
  hookState.states = [];
  hookState.refs = [];
  hookState.effects = [];
  hookState.memos = [];
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flushEffects(): void {
  for (const eff of hookState.effects) {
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

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor.state++;
      if (idx >= hookState.states.length) {
        hookState.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.states[idx] =
          typeof next === 'function'
            ? (next as (prev: T) => T)(hookState.states[idx] as T)
            : next;
      };
      return [hookState.states[idx], setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor.ref++;
      if (idx >= hookState.refs.length) hookState.refs.push({ current: initial });
      return hookState.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookState.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.effect++;
      const existing = hookState.effects[idx];
      if (!existing) {
        hookState.effects.push({ deps, pending: fn, cleanup: null });
      } else if (depsChanged(existing.deps, deps)) {
        existing.deps = deps;
        existing.pending = fn;
      }
    },
  };
});

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
  useHostEndpoint: () => ({ id: 'local', basePath: '' }),
}));

import { VaultImportTriageView, type VaultImportTriageViewProps } from './VaultImportTriageView.js';

interface ReactNodeLike {
  props?: Record<string, unknown> & { children?: unknown };
}

function findElement(
  node: unknown,
  predicate: (el: ReactNodeLike) => boolean,
): ReactNodeLike | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactNodeLike;
  if (predicate(el)) return el;
  return findElement(el.props?.children, predicate);
}

function makeConfig(): VaultConfigResponse {
  return {
    vaultId: 'vault-imp-1',
    exists: true,
    version: 'cfg-sha-imp-1',
    tier: 'full',
    sectionTiers: { knowledge: 'full' },
    malformed: false,
    error: null,
    readOnly: false,
    readOnlySections: [],
    requiredFormatVersion: null,
    requiredRelease: null,
    raw: null,
    config: {
      formatVersion: '1.0',
      minReaderVersion: '1.0',
      folderIcons: {},
      dashboards: {},
      knowledge: {
        formatVersion: '1.0',
        minReaderVersion: '1.0',
        enabled: true,
        folders: {
          raw: 'raw',
          wiki: 'wiki',
          curriculum: 'curriculum',
          inbox: 'inbox',
          labs: 'labs',
        },
        staleDays: 90,
        sources: [
          {
            id: 'zhihu-fav',
            name: 'Zhihu Favorites',
            kind: 'json_feed',
            urlOrQuery: 'http://zhihu-bridge:8090/feeds/all.json',
            tier: 'triage',
            authority: 'commentary',
            maxItemsPerFetch: 20,
            enabled: true,
            adminUrl: 'https://zhihu-bridge.example.com/auth',
            hasAuthToken: true,
          },
        ],
        categories: [
          {
            id: 'knowledge',
            label: 'Knowledge',
            description: 'Deep technical explanations worth compiling into wiki.',
            folder: 'raw',
            noteType: 'raw',
            sourceTier: 'commentary',
            downloadImages: true,
            extractGithubRepos: false,
          },
          {
            id: 'github-repos',
            label: 'GitHub Repos',
            description: 'Open-source tools and GitHub repository recommendations.',
            folder: 'resources/github-repos',
            noteType: 'resource',
            sourceTier: 'commentary',
            downloadImages: false,
            extractGithubRepos: true,
          },
          {
            id: 'reading',
            label: 'Reading Archive',
            description: 'Long-form essays and reflections.',
            folder: 'archive/reading',
            noteType: 'reading',
            sourceTier: 'commentary',
            downloadImages: true,
            extractGithubRepos: false,
          },
        ],
      },
    },
  };
}

function makeItem(overrides: Partial<VaultImportItem> = {}): VaultImportItem {
  return {
    id: 'imp_1',
    vaultId: 'vault-imp-1',
    sourceId: 'zhihu-fav',
    externalId: 'zhihu:answer:101',
    canonicalUrl: 'https://www.zhihu.com/question/1/answer/101',
    collectionName: 'AI Engineering',
    itemType: 'answer',
    title: 'Awesome vLLM & FlashAttention Open-Source Stack',
    author: 'Linus ML',
    voteupCount: 1240,
    publishedAt: '2026-12-20T08:00:00Z',
    excerpt: 'Comparison of inference engines with GitHub repos and benchmarks.',
    outboundUrls: [
      'https://github.com/vllm-project/vllm',
      'https://github.com/Dao-AILab/flash-attention/issues/12',
      'https://github.com/topics/llm',
    ],
    outboundHosts: ['github.com'],
    status: 'pending',
    proposedCategory: 'github-repos',
    chosenCategory: null,
    confidence: 0.92,
    reason: 'Highlights two core open-source LLM inference repositories.',
    landedPath: null,
    hasRawHtml: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function makeQueueResponse(
  overrides: Partial<ListVaultImportsResponse> = {},
): ListVaultImportsResponse {
  return {
    vaultId: 'vault-imp-1',
    total: 2,
    limit: 50,
    offset: 0,
    hasMore: false,
    items: [
      makeItem(),
      makeItem({
        id: 'imp_2',
        externalId: 'zhihu:article:202',
        collectionName: 'Systems Deep Dive',
        itemType: 'article',
        title: 'Understanding KV Cache Quantization Math',
        author: 'Ada Researcher',
        voteupCount: 540,
        excerpt: 'Explains INT4 KV cache quantization error bounds.',
        outboundUrls: [],
        outboundHosts: [],
        proposedCategory: 'knowledge',
        confidence: 0.88,
        reason: 'Deep technical concept note.',
      }),
    ],
    byStatus: {
      pending: 2,
      approved: 1,
      imported: 0,
      skipped: 0,
      deleted_upstream: 0,
    },
    byCollection: {
      'AI Engineering': 1,
      'Systems Deep Dive': 1,
    },
    byCategory: {
      'github-repos': 1,
      knowledge: 1,
    },
    cursors: [
      {
        vaultId: 'vault-imp-1',
        sourceId: 'zhihu-fav',
        backfillNextUrl: 'http://zhihu-bridge:8090/feeds/all.json?cursor=page2',
        backfillCompleted: false,
        lastSyncAt: 1_700_000_100_000,
        lastSyncMode: 'backfill',
        authRequired: false,
        lastError: null,
        adminUrl: 'https://zhihu-bridge.example.com/auth',
      },
    ],
    ...overrides,
  };
}

function renderView(props: VaultImportTriageViewProps): JSX.Element {
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
  return VaultImportTriageView(props);
}

describe('import-triage-helpers (PA-345)', () => {
  it('extracts unique GitHub repos while excluding non-repo routes', () => {
    expect(parseGithubRepoFromUrl('https://github.com/vllm-project/vllm.git')).toBe(
      'vllm-project/vllm',
    );
    expect(parseGithubRepoFromUrl('https://github.com/topics/machine-learning')).toBeNull();
    expect(parseGithubRepoFromUrl('https://github.com/settings/tokens')).toBeNull();

    expect(
      countGithubReposInItem({
        canonicalUrl: 'https://www.zhihu.com/p/1',
        outboundUrls: [
          'https://github.com/vllm-project/vllm',
          'https://github.com/vllm-project/vllm/pulls',
          'https://github.com/Dao-AILab/flash-attention',
          'https://github.com/explore/trending',
        ],
      }),
    ).toBe(2);
  });

  it('validates custom category drafts and blocks unsafe folders and reserved IDs', () => {
    const existing = makeConfig().config.knowledge!.categories!;
    expect(
      validateCategoryDraft(
        {
          id: 'skip',
          label: 'Skip',
          description: 'Reserved',
          folder: 'resources/skip',
          noteType: 'resource',
          sourceTier: 'commentary',
          downloadImages: false,
          extractGithubRepos: false,
        },
        existing,
      ).ok,
    ).toBe(false);

    expect(
      validateCategoryDraft(
        {
          id: 'bad-path',
          label: 'Bad Path',
          description: 'Traversal test',
          folder: '../outside',
          noteType: 'resource',
          sourceTier: 'commentary',
          downloadImages: false,
          extractGithubRepos: false,
        },
        existing,
      ).ok,
    ).toBe(false);

    const good = validateCategoryDraft(
      {
        id: 'ai-tools',
        label: 'AI Tools',
        description: 'Practical AI developer tools and CLI utilities.',
        folder: 'resources/ai-tools',
        noteType: 'resource',
        sourceTier: 'commentary',
        downloadImages: true,
        extractGithubRepos: true,
      },
      existing,
    );
    expect(good.ok).toBe(true);
  });

  it('parses uploaded JSON Feed 1.1 files and validates safe URLs & path-only ingest prompts', () => {
    const okFeed = parseUploadedJsonFeed(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Exported Favorites',
        items: [{ id: 'a1', title: 'Hello', url: 'https://example.com/a1' }],
      }),
    );
    expect(okFeed.ok).toBe(true);
    expect(parseUploadedJsonFeed('{bad json').ok).toBe(false);
    expect(isSafeHttpUrl('https://zhihu-bridge.example.com/auth')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);

    const cats = makeConfig().config.knowledge!.categories!;
    const catalogs = resolvePostImportCatalogLinks(
      ['resources/github-repos/2026-12-20-vllm.md', 'raw/2026-12-20-kv-cache.md'],
      cats,
    );
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]?.indexPath).toBe('resources/github-repos/index.md');

    const prompt = buildIngestImportedRawPrompt(['raw/2026-12-20-kv-cache.md']);
    expect(prompt).toContain('raw/2026-12-20-kv-cache.md');
    expect(prompt).toContain('wiki/');

    const grouped = groupHighConfidenceByCategory(
      [
        makeItem({ id: 'a', proposedCategory: 'github-repos', confidence: 0.91 }),
        makeItem({ id: 'b', proposedCategory: 'github-repos', confidence: 0.55 }),
        makeItem({ id: 'c', proposedCategory: 'skip', confidence: 0.99 }),
        makeItem({
          id: 'd',
          status: 'deleted_upstream',
          proposedCategory: 'github-repos',
          confidence: 0.98,
        }),
        makeItem({
          id: 'e',
          hasRawHtml: false,
          needsRefetch: true,
          proposedCategory: 'github-repos',
          confidence: 0.96,
        }),
      ],
      new Set(['knowledge', 'github-repos', 'reading']),
      0.8,
    );
    expect(grouped.get('github-repos')).toEqual(['a']);
    expect(grouped.has('skip')).toBe(false);
  });

  it('computes offset-based pagination windows strictly <= 200 and merges pages preserving page-1 facets', () => {
    expect(clampImportPageLimit(0)).toBe(1);
    expect(clampImportPageLimit(50)).toBe(50);
    expect(clampImportPageLimit(250)).toBe(200);
    expect(clampImportPageLimit(Number.NaN)).toBe(IMPORT_TRIAGE_PAGE_SIZE);

    expect(computeNextPageRequest(0, 260, 50)).toEqual({ limit: 50, offset: 0 });
    expect(computeNextPageRequest(200, 260, 50)).toEqual({ limit: 50, offset: 200 });
    expect(computeNextPageRequest(200, 260, 500)).toEqual({ limit: 200, offset: 200 });
    expect(computeNextPageRequest(260, 260, 50)).toBeNull();

    for (const loadedCount of [0, 50, 200, 250, 650]) {
      const plan = planImportRefetchPages(loadedCount, 50);
      expect(plan.length).toBeGreaterThanOrEqual(1);
      for (let i = 0; i < plan.length; i++) {
        expect(plan[i]!.limit).toBeGreaterThanOrEqual(1);
        expect(plan[i]!.limit).toBeLessThanOrEqual(200);
        expect(plan[i]!.offset).toBe(i * 50);
      }
      expect(plan.length * 50).toBeGreaterThanOrEqual(loadedCount);
    }
    // Even if caller passes oversized pageSize, every planned request stays <= 200
    const clampedPlan = planImportRefetchPages(450, 500);
    expect(clampedPlan).toEqual([
      { limit: 200, offset: 0 },
      { limit: 200, offset: 200 },
      { limit: 200, offset: 400 },
    ]);

    const page1 = makeQueueResponse({
      total: 4,
      limit: 2,
      offset: 0,
      hasMore: true,
      items: [makeItem({ id: 'imp_1' }), makeItem({ id: 'imp_2' })],
      byCollection: { 'AI Engineering': 3, 'Systems Deep Dive': 1 },
    });
    const page2 = makeQueueResponse({
      total: 4,
      limit: 2,
      offset: 2,
      hasMore: false,
      items: [
        makeItem({ id: 'imp_2', title: 'Updated Overlap Title' }),
        makeItem({ id: 'imp_3' }),
        makeItem({ id: 'imp_4' }),
      ],
      byCollection: {}, // Later pages may omit or differ in facets; page-1 facets must be preserved
    });

    const merged = mergeImportPages(page1, page2);
    expect(merged.items.map((i) => i.id)).toEqual(['imp_1', 'imp_2', 'imp_3', 'imp_4']);
    expect(merged.items[1]?.title).toBe('Updated Overlap Title');
    expect(merged.byCollection).toEqual({ 'AI Engineering': 3, 'Systems Deep Dive': 1 });
    expect(merged.offset).toBe(2);
    expect(merged.hasMore).toBe(false);
  });

  it('requires explicit confirmation for filter-wide bulk mutations and warns on destructive Skip', () => {
    const filterSummary = describeImportFilter(
      { status: 'pending', collection: 'AI Engineering', q: 'vllm' },
      { statusFilter: 'pending' },
    );
    expect(filterSummary).toContain('Status: Pending');
    expect(filterSummary).toContain('Collection: AI Engineering');
    expect(filterSummary).toContain('Search: "vllm"');

    // Explicit selection does not require a filter-wide confirmation dialog
    const selPlan = planBulkCategoryAction({
      selectedCount: 3,
      filteredTotal: 120,
      targetCategoryId: 'knowledge',
      targetLabel: 'Knowledge',
      filter: { status: 'pending' },
      statusFilter: 'pending',
    });
    expect(selPlan).toMatchObject({
      scope: 'selection',
      requiresConfirmation: false,
      targetCount: 3,
    });

    // Empty selection + empty filter -> null
    expect(
      planBulkCategoryAction({
        selectedCount: 0,
        filteredTotal: 0,
        targetCategoryId: 'knowledge',
        targetLabel: 'Knowledge',
        filter: { status: 'pending' },
        statusFilter: 'pending',
      }),
    ).toBeNull();

    // Filter-wide category update requires confirmation with exact count and filter
    const filterCatPlan = planBulkCategoryAction({
      selectedCount: 0,
      filteredTotal: 42,
      targetCategoryId: 'knowledge',
      targetLabel: 'Knowledge',
      filter: { status: 'pending', collection: 'AI Engineering' },
      statusFilter: 'pending',
    });
    expect(filterCatPlan).toMatchObject({
      scope: 'filter',
      requiresConfirmation: true,
      targetCount: 42,
      isDestructiveSkip: false,
    });
    expect(filterCatPlan?.warningMessage).toContain('42 filtered items');
    expect(filterCatPlan?.warningMessage).toContain('Collection: AI Engineering');

    // Filter-wide Skip warns explicitly about dropping cached HTML & refetch restore
    const filterSkipPlan = planBulkCategoryAction({
      selectedCount: 0,
      filteredTotal: 120,
      targetCategoryId: 'skip',
      targetLabel: 'Skip',
      filter: { status: 'pending' },
      statusFilter: 'pending',
    });
    expect(filterSkipPlan).toMatchObject({
      scope: 'filter',
      requiresConfirmation: true,
      targetCount: 120,
      isDestructiveSkip: true,
    });
    expect(filterSkipPlan?.warningMessage).toContain('120 filtered items');
    expect(filterSkipPlan?.warningMessage).toContain('Status: Pending');
    expect(filterSkipPlan?.warningMessage).toContain('cached HTML content');
    expect(filterSkipPlan?.warningMessage).toContain('restored to Pending');
  });

  it('enforces PA-341 approval/restore guards, summarizes refusals, and classifies PA-342 job outcomes', () => {
    expect(canApproveImportItem(makeItem({ status: 'pending', hasRawHtml: true }))).toBe(true);
    expect(canApproveImportItem(makeItem({ status: 'deleted_upstream', hasRawHtml: true }))).toBe(false);
    expect(canApproveImportItem(makeItem({ status: 'skipped', hasRawHtml: false }))).toBe(false);
    expect(canApproveImportItem(makeItem({ status: 'pending', hasRawHtml: false, needsRefetch: true }))).toBe(false);
    expect(canApproveImportItem(makeItem({ status: 'imported', hasRawHtml: true }))).toBe(false);

    expect(canRestoreImportItem(makeItem({ status: 'skipped' }))).toBe(true);
    expect(canRestoreImportItem(makeItem({ status: 'deleted_upstream' }))).toBe(false);
    expect(canRestoreImportItem(makeItem({ status: 'pending' }))).toBe(false);

    const outcome = summarizeBatchUpdateOutcome(
      [
        {
          ok: true,
          vaultId: 'vault-imp-1',
          updatedCount: 0,
          updated: [],
          refused: [
            { id: 'imp_1', reason: 'content_purged', message: 'HTML purged' },
            { id: 'imp_2', reason: 'deleted_upstream', message: 'Deleted upstream' },
          ],
        },
      ],
      'Approved',
    );
    expect(outcome.noticeMessage).toBeNull();
    expect(outcome.refusedCount).toBe(2);
    expect(outcome.refusalSummary).toContain('2 items were refused');
    expect(outcome.refusalSummary).toContain('content purged');
    expect(outcome.refusalSummary).toContain('deleted upstream');

    const jobOutcome = classifyMaterializeJobOutcome({
      jobId: 'job-2',
      vaultId: 'vault-imp-1',
      status: 'completed',
      total: 3,
      processed: 3,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      skippedItems: [{ itemId: 'imp_7', reason: 'changed_during_job' }],
      downloadedImages: 0,
      reusedImages: 0,
      missingImages: 0,
      landedPaths: ['raw/note.md'],
      errors: [{ itemId: 'imp_8', message: 'content_unavailable: raw_html purged' }],
      commitShas: [],
      startedAt: 1_700_000_000_000,
      finishedAt: 1_700_000_005_000,
    });
    expect(jobOutcome.skippedCount).toBe(1);
    expect(jobOutcome.skippedItems).toEqual([{ itemId: 'imp_7', reason: 'changed_during_job' }]);
    expect(jobOutcome.contentUnavailableErrors).toHaveLength(1);
    expect(jobOutcome.otherErrors).toHaveLength(0);
    expect(jobOutcome.hasWarnings).toBe(true);
  });
});

describe('VaultImportTriageView (PA-345)', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    mockApi.listVaultImports.mockResolvedValue(makeQueueResponse());
    mockApi.batchUpdateVaultImports.mockResolvedValue({
      ok: true,
      vaultId: 'vault-imp-1',
      updatedCount: 1,
    });
  });

  afterEach(() => {
    resetHooks();
  });

  it('renders sync header, auth_required Re-authenticate banner, and triage cards with badges', () => {
    const queue = makeQueueResponse({
      cursors: [
        {
          vaultId: 'vault-imp-1',
          sourceId: 'zhihu-fav',
          backfillNextUrl: 'http://zhihu-bridge:8090/feeds/all.json?cursor=page2',
          backfillCompleted: false,
          lastSyncAt: 1_700_000_100_000,
          lastSyncMode: 'backfill',
          authRequired: true,
          lastError: 'Upstream Zhihu session expired (503).',
          adminUrl: 'https://zhihu-bridge.example.com/auth',
        },
      ],
    });

    const html = renderToStaticMarkup(
      renderView({
        vaultId: 'vault-imp-1',
        vaultConfig: makeConfig(),
        refreshNonce: 0,
        onNavigateNote: vi.fn(),
        onApiError: vi.fn(),
        initialData: queue,
      }),
    );

    expect(html).toContain('data-testid="import-auth-banner"');
    expect(html).toContain('Re-authenticate →');
    expect(html).toContain('https://zhihu-bridge.example.com/auth');
    expect(html).toContain('Zhihu Favorites');
    expect(html).toContain('Sync New');
    expect(html).toContain('Continue Backfill');
    expect(html).toContain('Import JSON…');

    // Card badges: title, collection, type, author, votes, github repo count, LLM proposal + confidence
    expect(html).toContain('Awesome vLLM &amp; FlashAttention Open-Source Stack');
    expect(html).toContain('AI Engineering');
    expect(html).toContain('answer');
    expect(html).toContain('Linus ML');
    expect(html).toContain('1.2k');
    expect(html).toContain('2 GitHub repos');
    expect(html).toContain('GitHub Repos · 92%');
    expect(html).toContain('data-testid="import-chip-imp_1-github-repos"');
    expect(html).toContain('data-testid="import-chip-new-cat-imp_1"');
  });

  it('triggers Sync New, Continue Backfill, one-tap category chips, and Approve High-Confidence', async () => {
    mockApi.syncVaultImports.mockResolvedValue({
      ok: true,
      vaultId: 'vault-imp-1',
      sourceId: 'zhihu-fav',
      mode: 'backfill',
      pagesFetched: 2,
      itemsSeen: 20,
      insertedCount: 18,
      autoSkippedCount: 2,
      dedupedCount: 0,
      stoppedEarly: false,
      backfillCompleted: false,
      nextUrl: 'http://zhihu-bridge:8090/feeds/all.json?cursor=page3',
      authRequired: false,
      adminUrl: 'https://zhihu-bridge.example.com/auth',
      error: null,
      cursor: makeQueueResponse().cursors[0]!,
    });

    const props: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote: vi.fn(),
      onApiError: vi.fn(),
      initialData: makeQueueResponse(),
    };

    let tree = renderView(props);
    const syncBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-sync-new-zhihu-fav');
    (syncBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.syncVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      sourceId: 'zhihu-fav',
      mode: 'incremental',
    });

    tree = renderView(props);
    const backfillBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-backfill-zhihu-fav');
    (backfillBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.syncVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      sourceId: 'zhihu-fav',
      mode: 'backfill',
    });

    // One-tap category chip assigns category and approves item
    tree = renderView(props);
    const chipBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-chip-imp_1-github-repos');
    (chipBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.batchUpdateVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      ids: ['imp_1'],
      chosenCategory: 'github-repos',
      status: 'approved',
    });

    // Approve High-Confidence (>= 0.8) groups items by proposed category
    mockApi.batchUpdateVaultImports.mockClear();
    tree = renderView(props);
    const hiConfBtn = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'import-bulk-approve-high-conf-btn',
    );
    (hiConfBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.batchUpdateVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      ids: ['imp_1'],
      chosenCategory: 'github-repos',
      status: 'approved',
    });
    expect(mockApi.batchUpdateVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      ids: ['imp_2'],
      chosenCategory: 'knowledge',
      status: 'approved',
    });
  });

  it('creates a custom category inline via + New Category and persists it straight to vault.json', async () => {
    const onVaultConfigUpdated = vi.fn();
    const updatedCfg = makeConfig();
    mockApi.patchVaultConfig.mockResolvedValue(updatedCfg);

    const props: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onVaultConfigUpdated,
      onNavigateNote: vi.fn(),
      onApiError: vi.fn(),
      initialData: makeQueueResponse(),
      initialNewCategoryOpen: true,
    };

    let tree = renderView(props);
    const labelInput = findElement(tree, (el) => el.props?.['data-testid'] === 'new-cat-label');
    (labelInput!.props!.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'AI Tools' },
    });

    tree = renderView(props);
    const descInput = findElement(tree, (el) => el.props?.['data-testid'] === 'new-cat-description');
    (descInput!.props!.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Developer CLI utilities and AI workflow tools.' },
    });

    tree = renderView(props);
    const extractToggle = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'new-cat-extract-github',
    );
    (extractToggle!.props!.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });

    tree = renderView(props);
    const saveBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'new-cat-save-btn');
    (saveBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(mockApi.patchVaultConfig).toHaveBeenCalledWith(
      'vault-imp-1',
      expect.objectContaining({
        baseVersion: 'cfg-sha-imp-1',
        patch: {
          knowledge: {
            categories: expect.arrayContaining([
              expect.objectContaining({
                id: 'ai-tools',
                label: 'AI Tools',
                folder: 'resources/ai-tools',
                extractGithubRepos: true,
              }),
            ]),
          },
        },
      }),
    );
    expect(onVaultConfigUpdated).toHaveBeenCalledWith(updatedCfg);
  });

  it('runs Auto-Classify Pending and Materialize Approved with live progress, catalog link, and Ingest in AI Chat', async () => {
    const classifyRes: ClassifyVaultImportsResponse = {
      ok: true,
      vaultId: 'vault-imp-1',
      model: 'demo-fast-llm',
      batchesRun: 1,
      attemptedCount: 2,
      classifiedCount: 2,
      fallbackCount: 0,
      skippedCount: 0,
      errors: [],
    };
    const jobRes: VaultImportJobProgressResponse = {
      jobId: 'job-imp-1',
      vaultId: 'vault-imp-1',
      status: 'completed',
      total: 2,
      processed: 2,
      succeeded: 2,
      failed: 0,
      downloadedImages: 3,
      reusedImages: 1,
      missingImages: 0,
      landedPaths: [
        'resources/github-repos/2026-12-20-awesome-vllm.md',
        'raw/2026-12-20-kv-cache-quantization.md',
      ],
      errors: [],
      commitShas: ['a1b2c3d4e5f6'],
      startedAt: 1_700_000_200_000,
      finishedAt: 1_700_000_205_000,
    };
    mockApi.classifyVaultImports.mockResolvedValue(classifyRes);
    mockApi.materializeVaultImports.mockResolvedValue({
      ok: true,
      vaultId: 'vault-imp-1',
      jobId: 'job-imp-1',
      total: 2,
      status: 'running',
    });
    mockApi.getVaultImportJob.mockResolvedValue(jobRes);

    const onNavigateNote = vi.fn();
    const onTriggerChatPrompt = vi.fn();
    const onRefreshTree = vi.fn().mockResolvedValue(undefined);

    const props: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote,
      onTriggerChatPrompt,
      onRefreshTree,
      onApiError: vi.fn(),
      initialData: makeQueueResponse(),
    };

    let tree = renderView(props);
    const classifyBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-classify-btn');
    (classifyBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.classifyVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      onlyUnclassified: true,
    });

    tree = renderView(props);
    const materializeBtn = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'import-materialize-btn',
    );
    (materializeBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    flushEffects();
    await flushMicrotasks();

    expect(mockApi.materializeVaultImports).toHaveBeenCalledWith('vault-imp-1', {});
    expect(mockApi.getVaultImportJob).toHaveBeenCalledWith('vault-imp-1', 'job-imp-1');
    expect(onRefreshTree).toHaveBeenCalledTimes(1);

    tree = renderView(props);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('Classified 2/2');
    expect(html).toContain('demo-fast-llm');
    expect(html).toContain('2 notes written');
    expect(html).toContain('3 images downloaded');
    expect(html).toContain('a1b2c3d');
    expect(html).toContain('Open resources/github-repos/index.md');
    expect(html).toContain('Ingest in AI Chat (1 raw note)');

    // Clicking catalog link navigates to index.md; clicking Ingest in AI Chat prefills safe path-only prompt
    const catalogBtn = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'import-catalog-link-github-repos',
    );
    (catalogBtn!.props!.onClick as () => void)();
    expect(onNavigateNote).toHaveBeenCalledWith('resources/github-repos/index.md');

    const ingestBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-ingest-raw-btn');
    (ingestBtn!.props!.onClick as () => void)();
    expect(onTriggerChatPrompt).toHaveBeenCalledWith(
      expect.stringContaining('raw/2026-12-20-kv-cache-quantization.md'),
      { mode: 'prefill', kind: 'pocket' },
    );
  });

  it('loads pages past 200 items using offset <= 200 and refetches multi-page windows without exceeding limit 200', async () => {
    const first200 = Array.from({ length: 200 }, (_, i) =>
      makeItem({ id: `imp_${i + 1}`, externalId: `ext:${i + 1}`, title: `Item ${i + 1}` }),
    );
    const page5Items = Array.from({ length: 50 }, (_, i) =>
      makeItem({
        id: `imp_${201 + i}`,
        externalId: `ext:${201 + i}`,
        title: `Item ${201 + i}`,
      }),
    );

    const initialQueue = makeQueueResponse({
      total: 260,
      limit: 50,
      offset: 0,
      hasMore: true,
      items: first200,
      byCollection: { 'AI Engineering': 260 },
    });

    mockApi.listVaultImports.mockResolvedValueOnce(
      makeQueueResponse({
        total: 260,
        limit: 50,
        offset: 200,
        hasMore: true,
        items: page5Items,
        byCollection: {},
      }),
    );

    const props: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote: vi.fn(),
      onApiError: vi.fn(),
      initialData: initialQueue,
    };

    let tree = renderView(props);
    const loadMoreBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-load-more-btn');
    expect(loadMoreBtn).toBeTruthy();
    (loadMoreBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    // 5th page must request offset: 200 with fixed limit: 50 (never limit > 200)
    expect(mockApi.listVaultImports).toHaveBeenCalledWith(
      'vault-imp-1',
      expect.objectContaining({ limit: 50, offset: 200 }),
    );

    tree = renderView(props);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('Showing 250 of 260');
    expect(html).toContain('Item 250');
    expect(html).toContain('AI Engineering (260)');

    // After a mutation on the 250-item loaded window, refetch pages sequentially with limit <= 200
    mockApi.listVaultImports.mockReset();
    mockApi.listVaultImports.mockImplementation(
      async (_vaultId: string, query?: { limit?: number; offset?: number }) => {
        const offset = query?.offset ?? 0;
        const limit = query?.limit ?? 50;
        const count = Math.min(limit, Math.max(0, 260 - offset));
        return makeQueueResponse({
          total: 260,
          limit,
          offset,
          hasMore: offset + count < 260,
          items: Array.from({ length: count }, (_, idx) =>
            makeItem({ id: `imp_${offset + idx + 1}`, title: `Item ${offset + idx + 1}` }),
          ),
        });
      },
    );

    const chipBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-chip-imp_1-knowledge');
    (chipBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(mockApi.listVaultImports).toHaveBeenCalledTimes(5);
    for (let i = 0; i < 5; i++) {
      const req = mockApi.listVaultImports.mock.calls[i]?.[1] as { limit: number; offset: number };
      expect(req.limit).toBeLessThanOrEqual(200);
      expect(req.limit).toBe(50);
      expect(req.offset).toBe(i * 50);
    }
  });

  it('requires explicit confirmation before filter-wide Set Category / Skip and renders destructive warning', async () => {
    const props: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote: vi.fn(),
      onApiError: vi.fn(),
      initialData: makeQueueResponse({ total: 12 }),
    };

    // Switch bulk target to "skip" with nothing selected and click Set Category
    let tree = renderView(props);
    const catSelect = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'import-bulk-category-select',
    );
    (catSelect!.props!.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'skip' },
    });

    tree = renderView(props);
    const setCatBtn = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'import-bulk-set-category-btn',
    );
    (setCatBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    // Must NEVER fire an unconfirmed filter-wide mutation
    expect(mockApi.batchUpdateVaultImports).not.toHaveBeenCalled();

    tree = renderView(props);
    const confirmHtml = renderToStaticMarkup(tree);
    expect(confirmHtml).toContain('data-testid="import-bulk-confirm-dialog"');
    expect(confirmHtml).toContain('is-destructive');
    expect(confirmHtml).toContain('Skip all 12 filtered items');
    expect(confirmHtml).toContain('Status: Pending');
    expect(confirmHtml).toContain('permanently drops their cached HTML content');
    expect(confirmHtml).toContain('restored to Pending');

    // Cancel dismisses dialog without mutating
    const cancelBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-bulk-cancel-btn');
    (cancelBtn!.props!.onClick as () => void)();
    tree = renderView(props);
    expect(renderToStaticMarkup(tree)).not.toContain('data-testid="import-bulk-confirm-dialog"');
    expect(mockApi.batchUpdateVaultImports).not.toHaveBeenCalled();

    // Re-open and confirm -> now sends filter-wide mutation
    const setCatBtn2 = findElement(
      tree,
      (el) => el.props?.['data-testid'] === 'import-bulk-set-category-btn',
    );
    (setCatBtn2!.props!.onClick as () => void)();
    tree = renderView(props);
    const confirmBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-bulk-confirm-btn');
    (confirmBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(mockApi.batchUpdateVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      filter: { status: 'pending' },
      chosenCategory: 'skip',
      status: 'skipped',
    });
  });

  it('hides Approve for deleted_upstream & purged skipped items, restores skipped items via restore: true, and displays refused[] reasons', async () => {
    const queue = makeQueueResponse({
      total: 3,
      items: [
        makeItem({
          id: 'imp_del',
          status: 'deleted_upstream',
          hasRawHtml: true,
          title: 'Removed Upstream Answer',
        }),
        makeItem({
          id: 'imp_skip',
          status: 'skipped',
          hasRawHtml: false,
          title: 'Purged Skipped Article',
        }),
        makeItem({
          id: 'imp_refetch',
          status: 'pending',
          hasRawHtml: false,
          needsRefetch: true,
          title: 'Restored Waiting For Resync',
        }),
      ],
    });

    const props: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote: vi.fn(),
      onApiError: vi.fn(),
      initialData: queue,
      initialStatusFilter: 'all',
    };

    let tree = renderView(props);
    const html = renderToStaticMarkup(tree);
    // Deleted upstream & purged skipped & needsRefetch must NOT render approve category chips
    expect(html).toContain('data-testid="import-card-deleted-imp_del"');
    expect(html).not.toContain('data-testid="import-chip-imp_del-knowledge"');
    expect(html).not.toContain('data-testid="import-restore-imp_del"');

    expect(html).not.toContain('data-testid="import-chip-imp_skip-knowledge"');
    expect(html).toContain('data-testid="import-restore-imp_skip"');
    expect(html).toContain('Restore to Pending');

    expect(html).toContain('data-testid="import-card-needs-refetch-imp_refetch"');
    expect(html).toContain('Needs re-sync');
    expect(html).not.toContain('data-testid="import-chip-imp_refetch-knowledge"');

    // Clicking Restore to Pending sends { ids, status: 'pending', restore: true }
    mockApi.batchUpdateVaultImports.mockResolvedValueOnce({
      ok: true,
      vaultId: 'vault-imp-1',
      updatedCount: 1,
      updated: ['imp_skip'],
      refused: [],
    });
    const restoreBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'import-restore-imp_skip');
    (restoreBtn!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.batchUpdateVaultImports).toHaveBeenCalledWith('vault-imp-1', {
      ids: ['imp_skip'],
      status: 'pending',
      restore: true,
    });

    // Server refusals (content_purged / deleted_upstream) render refusal banner instead of silent success
    resetHooks();
    mockApi.batchUpdateVaultImports.mockResolvedValueOnce({
      ok: true,
      vaultId: 'vault-imp-1',
      updatedCount: 0,
      updated: [],
      refused: [
        { id: 'imp_1', reason: 'content_purged', message: 'Cached HTML purged' },
        { id: 'imp_del', reason: 'deleted_upstream', message: 'Deleted upstream' },
      ],
    });
    const refProps: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote: vi.fn(),
      onApiError: vi.fn(),
      initialData: makeQueueResponse(),
    };
    tree = renderView(refProps);
    const chip = findElement(tree, (el) => el.props?.['data-testid'] === 'import-chip-imp_1-knowledge');
    (chip!.props!.onClick as () => void)();
    await flushMicrotasks();

    const refusalHtml = renderToStaticMarkup(renderView(refProps));
    expect(refusalHtml).toContain('data-testid="import-batch-refusals"');
    expect(refusalHtml).toContain('2 items were refused');
    expect(refusalHtml).toContain('content purged');
    expect(refusalHtml).toContain('deleted upstream');
    expect(refusalHtml).not.toContain('data-testid="import-notice-box"');
  });

  it('renders PA-342 skippedItems & content_unavailable errors and recovers cleanly from 404 job polling', async () => {
    const jobWithWarnings: VaultImportJobProgressResponse = {
      jobId: 'job-warn-1',
      vaultId: 'vault-imp-1',
      status: 'completed',
      total: 3,
      processed: 3,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      skippedItems: [{ itemId: 'imp_7', reason: 'changed_during_job' }],
      downloadedImages: 0,
      reusedImages: 0,
      missingImages: 0,
      landedPaths: ['raw/2026-12-20-note.md'],
      errors: [
        { itemId: 'imp_8', message: 'content_unavailable: HTML was purged before materialization' },
      ],
      commitShas: [],
      startedAt: 1_700_000_200_000,
      finishedAt: 1_700_000_203_000,
    };

    const warnHtml = renderToStaticMarkup(
      renderView({
        vaultId: 'vault-imp-1',
        vaultConfig: makeConfig(),
        refreshNonce: 0,
        onNavigateNote: vi.fn(),
        onApiError: vi.fn(),
        initialData: makeQueueResponse(),
        initialJob: jobWithWarnings,
      }),
    );
    expect(warnHtml).toContain('data-testid="import-job-skipped-metric"');
    expect(warnHtml).toContain('1 skipped (changed during job)');
    expect(warnHtml).toContain('data-testid="import-job-skipped-list"');
    expect(warnHtml).toContain('imp_7');
    expect(warnHtml).toContain('data-testid="import-job-content-unavailable"');
    expect(warnHtml).toContain('imp_8');
    expect(warnHtml).toContain('content_unavailable');

    // 404 recovery when polling a running job that disappeared (e.g. server restart)
    resetHooks();
    vi.clearAllMocks();
    mockApi.listVaultImports.mockResolvedValue(makeQueueResponse());
    mockApi.getVaultImportJob.mockRejectedValueOnce(new ApiError('Job not found', 404, 'not_found'));
    const onRefreshTree = vi.fn().mockResolvedValue(undefined);
    const onApiError = vi.fn();

    const runningProps: VaultImportTriageViewProps = {
      vaultId: 'vault-imp-1',
      vaultConfig: makeConfig(),
      refreshNonce: 0,
      onNavigateNote: vi.fn(),
      onRefreshTree,
      onApiError,
      initialData: makeQueueResponse(),
      initialJob: {
        ...jobWithWarnings,
        jobId: 'job-gone-404',
        status: 'running',
        finishedAt: null,
      },
    };

    renderView(runningProps);
    flushEffects();
    await flushMicrotasks();

    expect(mockApi.getVaultImportJob).toHaveBeenCalledWith('vault-imp-1', 'job-gone-404');
    expect(onApiError).not.toHaveBeenCalled();
    expect(onRefreshTree).toHaveBeenCalledTimes(1);

    const recoveredHtml = renderToStaticMarkup(renderView(runningProps));
    expect(recoveredHtml).toContain('data-testid="import-job-gone-notice"');
    expect(recoveredHtml).toContain('no longer available');
    expect(recoveredHtml).not.toContain('data-testid="import-job-panel"');
  });
});
