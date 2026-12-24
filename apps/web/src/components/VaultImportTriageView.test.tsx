import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ClassifyVaultImportsResponse,
  ListVaultImportsResponse,
  VaultConfigResponse,
  VaultImportItem,
  VaultImportJobProgressResponse,
} from '@pocketagent/protocol';
import {
  buildIngestImportedRawPrompt,
  countGithubReposInItem,
  groupHighConfidenceByCategory,
  isSafeHttpUrl,
  parseGithubRepoFromUrl,
  parseUploadedJsonFeed,
  resolvePostImportCatalogLinks,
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
      ],
      new Set(['knowledge', 'github-repos', 'reading']),
      0.8,
    );
    expect(grouped.get('github-repos')).toEqual(['a']);
    expect(grouped.has('skip')).toBe(false);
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
});
