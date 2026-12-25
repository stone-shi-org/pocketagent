import {
  DEFAULT_VAULT_KNOWLEDGE_FOLDERS,
  IMPORT_CATEGORY_SKIP,
  MAX_IMPORT_LIST_LIMIT,
  MAX_IMPORT_PUSH_ITEMS,
  MAX_VAULT_KNOWLEDGE_CATEGORY_DESCRIPTION_CHARS,
  MAX_VAULT_KNOWLEDGE_CATEGORY_LABEL_CHARS,
  RESERVED_VAULT_KNOWLEDGE_CATEGORY_IDS,
  VAULT_KNOWLEDGE_CATEGORY_ID_RE,
  isUnsafeConfigKey,
  validateVaultKnowledgeFolderPath,
  type BatchImportRefusalReason,
  type BatchUpdateVaultImportRefusal,
  type BatchUpdateVaultImportsResponse,
  type ListVaultImportsResponse,
  type ListVaultImportsStatusFilter,
  type PushVaultImportsRequest,
  type VaultImportItem,
  type VaultImportJobError,
  type VaultImportJobProgressResponse,
  type VaultImportJobSkippedItem,
  type VaultImportSelectionFilter,
  type VaultKnowledgeCategory,
  type VaultKnowledgeCategoryNoteType,
  type VaultKnowledgeFolders,
  type VaultKnowledgeSourceAuthority,
} from '@pocketagent/protocol';

/**
 * PA-345 (Knowledge Import, Phase 6): Pure client-side helpers for the Imports
 * & Triage view and Vault Settings category/routing management.
 */

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

const NON_REPO_GITHUB_ROUTES = new Set([
  'about',
  'account',
  'advisories',
  'apps',
  'billing',
  'codespaces',
  'collections',
  'contact',
  'customer-stories',
  'dashboard',
  'discussions',
  'edu',
  'enterprise',
  'events',
  'explore',
  'features',
  'feed',
  'gist',
  'gists',
  'import',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'mobile',
  'new',
  'nonprofit',
  'notifications',
  'open-source',
  'organizations',
  'orgs',
  'password_reset',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'solutions',
  'sponsors',
  'stars',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
]);

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

/** Returns true only for safe `http://` or `https://` URLs (prevents `javascript:` XSS). */
export function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Extracts canonical lowercase `owner/repo` from a GitHub URL, or `null` for non-repo paths. */
export function parseGithubRepoFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0]!;
  let repo = segments[1]!;
  if (NON_REPO_GITHUB_ROUTES.has(owner.toLowerCase())) return null;
  if (repo.endsWith('.git')) repo = repo.slice(0, -4);
  if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(repo)) return null;
  if (repo === '.' || repo === '..') return null;
  return `${owner}/${repo}`.toLowerCase();
}

/** Counts distinct `github.com/<owner>/<repo>` links attached to a queued import item. */
export function countGithubReposInItem(
  item: Pick<VaultImportItem, 'outboundUrls' | 'canonicalUrl'>,
): number {
  const seen = new Set<string>();
  const check = (url: string): void => {
    const repo = parseGithubRepoFromUrl(url);
    if (repo) seen.add(repo);
  };
  if (item.canonicalUrl) check(item.canonicalUrl);
  for (const url of item.outboundUrls) {
    check(url);
  }
  return seen.size;
}

/** Returns the effective category ID for an item (`chosenCategory` overrides `proposedCategory`). */
export function effectiveItemCategory(
  item: Pick<VaultImportItem, 'chosenCategory' | 'proposedCategory'>,
): string | null {
  return item.chosenCategory ?? item.proposedCategory ?? null;
}

/**
 * True when an item can be approved for materialization under PA-341 rework rules:
 * - `imported` items are terminal
 * - `deleted_upstream` items can never be approved or restored
 * - items without `raw_html` (purged `skipped` rows or restored `pending` rows
 *   awaiting `needsRefetch`) cannot be approved until a sync/push refills content
 */
export function canApproveImportItem(
  item: Pick<VaultImportItem, 'status' | 'hasRawHtml' | 'needsRefetch'>,
): boolean {
  if (item.status === 'imported' || item.status === 'deleted_upstream') return false;
  if (!item.hasRawHtml || item.needsRefetch === true) return false;
  return true;
}

/** True when an item can be restored back to `pending` via `restore: true`. */
export function canRestoreImportItem(item: Pick<VaultImportItem, 'status'>): boolean {
  return item.status === 'skipped';
}

/** True when a pending item has a non-skip LLM proposal meeting the confidence threshold and is approvable. */
export function isHighConfidenceProposal(
  item: Pick<
    VaultImportItem,
    'status' | 'proposedCategory' | 'chosenCategory' | 'confidence' | 'hasRawHtml' | 'needsRefetch'
  >,
  threshold = 0.8,
): boolean {
  if (item.status !== 'pending') return false;
  if (!canApproveImportItem(item)) return false;
  const target = item.chosenCategory ?? item.proposedCategory;
  if (!target || target === IMPORT_CATEGORY_SKIP) return false;
  return typeof item.confidence === 'number' && item.confidence >= threshold;
}

/** Groups high-confidence pending items by their target category for batched approval. */
export function groupHighConfidenceByCategory(
  items: readonly VaultImportItem[],
  validCategoryIds: ReadonlySet<string>,
  threshold = 0.8,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    if (!isHighConfidenceProposal(item, threshold)) continue;
    const catId = item.chosenCategory ?? item.proposedCategory;
    if (!catId || !validCategoryIds.has(catId)) continue;
    let bucket = groups.get(catId);
    if (!bucket) {
      bucket = [];
      groups.set(catId, bucket);
    }
    bucket.push(item.id);
  }
  return groups;
}

/** Derives a safe `VAULT_KNOWLEDGE_CATEGORY_ID_RE` slug from a user-entered label. */
export function slugifyCategoryId(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 56);
  if (!slug || RESERVED_VAULT_KNOWLEDGE_CATEGORY_IDS.has(slug) || isUnsafeConfigKey(slug)) {
    return 'custom-category';
  }
  return slug;
}

export interface CategoryDraft {
  id: string;
  label: string;
  description: string;
  folder: string;
  noteType: VaultKnowledgeCategoryNoteType;
  sourceTier: VaultKnowledgeSourceAuthority;
  downloadImages: boolean;
  extractGithubRepos: boolean;
}

export const EMPTY_CATEGORY_DRAFT: CategoryDraft = {
  id: '',
  label: '',
  description: '',
  folder: 'resources/custom',
  noteType: 'resource',
  sourceTier: 'commentary',
  downloadImages: false,
  extractGithubRepos: false,
};

/** Validates a category draft against protocol rules + uniqueness among existing categories. */
export function validateCategoryDraft(
  draft: CategoryDraft,
  existingCategories: readonly VaultKnowledgeCategory[],
  excludeIndex: number | null = null,
): { ok: true; category: VaultKnowledgeCategory } | { ok: false; error: string } {
  const label = draft.label.trim();
  if (!label) {
    return { ok: false, error: 'Category label is required.' };
  }
  if (label.length > MAX_VAULT_KNOWLEDGE_CATEGORY_LABEL_CHARS) {
    return {
      ok: false,
      error: `Category label must be at most ${MAX_VAULT_KNOWLEDGE_CATEGORY_LABEL_CHARS} characters.`,
    };
  }
  if (CONTROL_CHARS_RE.test(label)) {
    return { ok: false, error: 'Category label must be a single line without control characters.' };
  }

  const id = (draft.id.trim() || slugifyCategoryId(label)).trim();
  if (!VAULT_KNOWLEDGE_CATEGORY_ID_RE.test(id)) {
    return {
      ok: false,
      error:
        'Category ID must be 1–64 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
    };
  }
  if (RESERVED_VAULT_KNOWLEDGE_CATEGORY_IDS.has(id.toLowerCase()) || isUnsafeConfigKey(id)) {
    return {
      ok: false,
      error: 'Category ID cannot use reserved names "skip" or "auto".',
    };
  }
  const duplicate = existingCategories.some(
    (c, idx) => idx !== excludeIndex && c.id.toLowerCase() === id.toLowerCase(),
  );
  if (duplicate) {
    return { ok: false, error: `A category with ID "${id}" already exists.` };
  }

  const folderCheck = validateVaultKnowledgeFolderPath(draft.folder.trim(), 'Category folder');
  if (!folderCheck.ok) {
    return { ok: false, error: folderCheck.error };
  }

  const description = draft.description.trim();
  if (!description) {
    return {
      ok: false,
      error: 'Classifier rubric (1-line description) is required so LLM pre-classification knows what fits.',
    };
  }
  if (description.length > MAX_VAULT_KNOWLEDGE_CATEGORY_DESCRIPTION_CHARS) {
    return {
      ok: false,
      error: `Classifier rubric must be at most ${MAX_VAULT_KNOWLEDGE_CATEGORY_DESCRIPTION_CHARS} characters.`,
    };
  }
  if (CONTROL_CHARS_RE.test(description)) {
    return { ok: false, error: 'Classifier rubric must be a single line without control characters.' };
  }

  return {
    ok: true,
    category: {
      id,
      label,
      description,
      folder: folderCheck.value,
      noteType: draft.noteType,
      sourceTier: draft.sourceTier,
      downloadImages: draft.downloadImages,
      extractGithubRepos: draft.extractGithubRepos,
    },
  };
}

/**
 * Parses a local JSON Feed 1.1 file selected via "Import JSON…" into a valid
 * `PushVaultImportsRequest` payload, rejecting malformed or oversized files
 * cleanly before sending.
 */
export function parseUploadedJsonFeed(
  rawText: string,
  opts?: { sourceId?: string; sourceName?: string },
): { ok: true; payload: PushVaultImportsRequest; itemCount: number } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Selected file is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'JSON Feed file must be a JSON object containing an "items" array.',
    };
  }

  const obj = parsed as Record<string, unknown>;
  const feedObj =
    obj.feed && typeof obj.feed === 'object' && !Array.isArray(obj.feed)
      ? (obj.feed as Record<string, unknown>)
      : obj;

  if (!Array.isArray(feedObj.items)) {
    return {
      ok: false,
      error: 'JSON Feed file is missing a top-level "items" array.',
    };
  }

  if (feedObj.items.length === 0) {
    return { ok: false, error: 'JSON Feed file contains 0 items.' };
  }

  if (feedObj.items.length > MAX_IMPORT_PUSH_ITEMS) {
    return {
      ok: false,
      error: `JSON Feed contains ${feedObj.items.length} items, exceeding the ${MAX_IMPORT_PUSH_ITEMS}-item per-upload limit.`,
    };
  }

  const normalizedItems: Array<Record<string, unknown>> = [];
  for (const entry of feedObj.items) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      normalizedItems.push(entry as Record<string, unknown>);
    }
  }
  if (normalizedItems.length === 0) {
    return { ok: false, error: 'JSON Feed "items" array does not contain any valid item objects.' };
  }

  const payload: PushVaultImportsRequest = {
    ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}),
    ...(opts?.sourceName ? { sourceName: opts.sourceName } : {}),
    feed: {
      ...(typeof feedObj.version === 'string' ? { version: feedObj.version } : {}),
      ...(typeof feedObj.title === 'string' ? { title: feedObj.title } : {}),
      ...(typeof feedObj.home_page_url === 'string' ? { home_page_url: feedObj.home_page_url } : {}),
      ...(typeof feedObj.next_url === 'string' ? { next_url: feedObj.next_url } : {}),
      items: normalizedItems,
    },
  };

  return { ok: true, payload, itemCount: normalizedItems.length };
}

export interface PostImportCatalogLink {
  category: VaultKnowledgeCategory;
  indexPath: string;
  landedCount: number;
}

/**
 * Resolves `<folder>/index.md` catalog paths for any `extractGithubRepos: true`
 * categories that received materialized notes in the completed job.
 */
export function resolvePostImportCatalogLinks(
  landedPaths: readonly string[],
  categories: readonly VaultKnowledgeCategory[],
): PostImportCatalogLink[] {
  const links: PostImportCatalogLink[] = [];
  for (const cat of categories) {
    if (!cat.extractGithubRepos) continue;
    const prefix = `${cat.folder.replace(/^\/+|\/+$/g, '')}/`;
    const landedCount = landedPaths.filter((p) => p.startsWith(prefix)).length;
    if (landedCount > 0) {
      links.push({
        category: cat,
        indexPath: `${prefix}index.md`,
        landedCount,
      });
    }
  }
  return links;
}

/**
 * Filters materialized `landedPaths` down to notes that landed in a
 * `noteType === 'raw'` category so the UI can offer "Ingest in AI Chat".
 */
export function findLandedRawPaths(
  landedPaths: readonly string[],
  categories: readonly VaultKnowledgeCategory[],
): string[] {
  const rawPrefixes = categories
    .filter((c) => c.noteType === 'raw')
    .map((c) => `${c.folder.replace(/^\/+|\/+$/g, '')}/`);
  if (rawPrefixes.length === 0) return [];
  return landedPaths.filter((p) => rawPrefixes.some((prefix) => p.startsWith(prefix)));
}

/**
 * Builds a safe, path-only Pocket Agent ingest prompt for newly materialized
 * `raw/` notes (never interpolating untrusted external titles, excerpts, or URLs).
 */
export function buildIngestImportedRawPrompt(
  rawPaths: readonly string[],
  folders?: Partial<VaultKnowledgeFolders> | null,
): string {
  const wikiDir = folders?.wiki ?? DEFAULT_VAULT_KNOWLEDGE_FOLDERS.wiki;
  if (rawPaths.length === 1) {
    return (
      `Use the knowledge-wiki-mentor skill to ingest "${rawPaths[0]}" into "${wikiDir}/": ` +
      `extract key concepts and citations, link relevant curriculum lessons, update ${wikiDir}/index.md and ${wikiDir}/log.md, and set ingested: true.`
    );
  }
  const listed = rawPaths
    .slice(0, 10)
    .map((p) => `"${p}"`)
    .join(', ');
  const extra = rawPaths.length > 10 ? ` (and ${rawPaths.length - 10} more)` : '';
  return (
    `Use the knowledge-wiki-mentor skill to ingest the ${rawPaths.length} newly imported raw notes ` +
    `(${listed}${extra}) into "${wikiDir}/": extract key concepts and citations, link relevant curriculum lessons, ` +
    `update ${wikiDir}/index.md and ${wikiDir}/log.md, and set ingested: true on each processed raw file.`
  );
}

/** Formats an LLM confidence score (`0..1`) as a percentage pill string. */
export function formatConfidencePct(confidence: number | null | undefined): string {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return '';
  const pct = Math.round(Math.max(0, Math.min(1, confidence)) * 100);
  return `${pct}%`;
}

/** Formats compact vote counts (e.g. `1240` -> `1.2k`, `42` -> `42`). */
export function formatCompactCount(count: number | null | undefined): string {
  if (typeof count !== 'number' || !Number.isFinite(count)) return '';
  if (count >= 10_000) return `${(count / 1000).toFixed(0)}k`;
  if (count >= 1_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(count);
}

/** Formats a short human timestamp from epoch ms, or `"Never"` when unset. */
export function formatSyncTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'Never';
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return 'Synced';
  }
}

/* ============================================================================
 * PA-345 Rework Round 1: Offset pagination, filter-wide bulk confirmation,
 * PA-341 refusal reporting, and PA-342 materializer skipped/error classification
 * ============================================================================ */

export const IMPORT_TRIAGE_PAGE_SIZE = 50;
const MAX_REFETCH_PAGES_GUARD = 50;

export interface ImportPageWindow {
  limit: number;
  offset: number;
}

/** Clamps any requested page limit strictly inside `[1, MAX_IMPORT_LIST_LIMIT]` (200). */
export function clampImportPageLimit(rawLimit: number): number {
  if (!Number.isFinite(rawLimit)) return IMPORT_TRIAGE_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_IMPORT_LIST_LIMIT, Math.floor(rawLimit)));
}

/**
 * Computes the next `{ limit, offset }` request for "Load more", guaranteeing
 * `limit <= MAX_IMPORT_LIST_LIMIT` (200) regardless of how many items are loaded.
 */
export function computeNextPageRequest(
  fetchedOffset: number,
  total: number,
  pageSize: number = IMPORT_TRIAGE_PAGE_SIZE,
): ImportPageWindow | null {
  const safeOffset = Math.max(0, Math.floor(fetchedOffset));
  const safeTotal = Math.max(0, Math.floor(total));
  if (safeOffset >= safeTotal) return null;
  const safeLimit = clampImportPageLimit(pageSize);
  return { limit: safeLimit, offset: safeOffset };
}

/**
 * Plans the page-by-page `{ limit, offset }` requests needed to refresh a
 * previously loaded window of `loadedCount` items after a mutation while never
 * exceeding `MAX_IMPORT_LIST_LIMIT` (200) on any single HTTP request.
 */
export function planImportRefetchPages(
  loadedCount: number,
  pageSize: number = IMPORT_TRIAGE_PAGE_SIZE,
): ImportPageWindow[] {
  const safePageSize = clampImportPageLimit(pageSize);
  const safeLoaded = Math.max(0, Math.floor(loadedCount));
  const pageCount = Math.min(
    MAX_REFETCH_PAGES_GUARD,
    Math.max(1, Math.ceil(safeLoaded / safePageSize)),
  );
  const pages: ImportPageWindow[] = [];
  for (let i = 0; i < pageCount; i++) {
    pages.push({ limit: safePageSize, offset: i * safePageSize });
  }
  return pages;
}

/**
 * Merges a newly fetched page into the currently loaded queue snapshot:
 * - On replace (`replace: true` or empty `base`), keeps the new page's fresh facets
 *   (`byStatus`, `byCollection`, `byCategory`, `cursors`) and deduplicates by `id`.
 * - On append (`replace: false`), preserves `base`'s facets from the initial/refresh
 *   call, appends new items deduplicated by `id` (updating any overlapping `id` in
 *   place without shifting order), and propagates `total`, `offset`, `limit`, `hasMore`.
 */
export function mergeImportPages(
  base: ListVaultImportsResponse | null,
  nextPage: ListVaultImportsResponse,
  opts?: { replace?: boolean },
): ListVaultImportsResponse {
  if (opts?.replace || !base) {
    const seen = new Set<string>();
    const deduped: VaultImportItem[] = [];
    for (const item of nextPage.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      deduped.push(item);
    }
    return {
      ...nextPage,
      items: deduped,
    };
  }

  const indexById = new Map<string, number>();
  const merged: VaultImportItem[] = [];
  for (const item of base.items) {
    indexById.set(item.id, merged.length);
    merged.push(item);
  }
  for (const item of nextPage.items) {
    const existingIdx = indexById.get(item.id);
    if (existingIdx !== undefined) {
      merged[existingIdx] = item;
    } else {
      indexById.set(item.id, merged.length);
      merged.push(item);
    }
  }

  return {
    ...base,
    total: nextPage.total,
    limit: nextPage.limit,
    offset: nextPage.offset,
    hasMore: nextPage.hasMore && merged.length < nextPage.total,
    items: merged,
  };
}

const STATUS_DISPLAY_LABELS: Readonly<Record<ListVaultImportsStatusFilter, string>> = {
  all: 'All (non-imported)',
  pending: 'Pending',
  approved: 'Approved',
  imported: 'Imported',
  skipped: 'Skipped',
  deleted_upstream: 'Deleted upstream',
};

/** Builds a human-readable summary of an active triage filter for confirmation dialogs. */
export function describeImportFilter(
  filter: VaultImportSelectionFilter,
  opts?: {
    statusFilter?: ListVaultImportsStatusFilter;
    categoryLabels?: ReadonlyMap<string, string>;
    sourceNames?: ReadonlyMap<string, string>;
  },
): string {
  const parts: string[] = [];
  const effectiveStatus: ListVaultImportsStatusFilter =
    filter.status ?? opts?.statusFilter ?? 'all';
  parts.push(`Status: ${STATUS_DISPLAY_LABELS[effectiveStatus]}`);
  if (filter.sourceId) {
    const label = opts?.sourceNames?.get(filter.sourceId) ?? filter.sourceId;
    parts.push(`Source: ${label}`);
  }
  if (filter.collection) {
    parts.push(`Collection: ${filter.collection}`);
  }
  if (filter.itemType) {
    parts.push(`Type: ${filter.itemType}`);
  }
  if (filter.category) {
    const catLabel =
      filter.category === IMPORT_CATEGORY_SKIP
        ? 'Skip'
        : filter.category === 'uncategorized'
          ? 'Uncategorized'
          : (opts?.categoryLabels?.get(filter.category) ?? filter.category);
    parts.push(`Category: ${catLabel}`);
  }
  if (filter.q) {
    parts.push(`Search: "${filter.q}"`);
  }
  return parts.join(' · ');
}

export interface BulkCategoryActionPlan {
  scope: 'selection' | 'filter';
  requiresConfirmation: boolean;
  targetCount: number;
  targetCategoryId: string;
  targetLabel: string;
  isDestructiveSkip: boolean;
  filterSummary: string;
  warningMessage: string | null;
}

/**
 * Decides whether a "Set Category…" bulk action acts on an explicit ID selection
 * or on the active filter. Any filter-wide mutation ALWAYS requires an explicit
 * user confirmation showing the exact affected count and filter summary, with an
 * elevated destructive warning when the target is `'skip'` (which purges `raw_html`).
 */
export function planBulkCategoryAction(params: {
  selectedCount: number;
  filteredTotal: number;
  targetCategoryId: string;
  targetLabel: string;
  filter: VaultImportSelectionFilter;
  statusFilter: ListVaultImportsStatusFilter;
  categoryLabels?: ReadonlyMap<string, string>;
  sourceNames?: ReadonlyMap<string, string>;
}): BulkCategoryActionPlan | null {
  const isDestructiveSkip = params.targetCategoryId === IMPORT_CATEGORY_SKIP;
  const filterSummary = describeImportFilter(params.filter, {
    statusFilter: params.statusFilter,
    categoryLabels: params.categoryLabels,
    sourceNames: params.sourceNames,
  });

  if (params.selectedCount > 0) {
    return {
      scope: 'selection',
      requiresConfirmation: false,
      targetCount: params.selectedCount,
      targetCategoryId: params.targetCategoryId,
      targetLabel: params.targetLabel,
      isDestructiveSkip,
      filterSummary,
      warningMessage: null,
    };
  }

  const safeTotal = Math.max(0, Math.floor(params.filteredTotal));
  if (safeTotal === 0) return null;

  const itemNoun = safeTotal === 1 ? 'item' : 'items';
  const warningMessage = isDestructiveSkip
    ? `Skipping all ${safeTotal} filtered ${itemNoun} (${filterSummary}) permanently drops their cached HTML content. Skipped items cannot be approved directly and can only be restored to Pending and refilled via a future sync or JSON push.`
    : `Apply category "${params.targetLabel}" to all ${safeTotal} filtered ${itemNoun} (${filterSummary})?`;

  return {
    scope: 'filter',
    requiresConfirmation: true,
    targetCount: safeTotal,
    targetCategoryId: params.targetCategoryId,
    targetLabel: params.targetLabel,
    isDestructiveSkip,
    filterSummary,
    warningMessage,
  };
}

export function formatRefusalReasonLabel(reason: BatchImportRefusalReason): string {
  switch (reason) {
    case 'deleted_upstream':
      return 'deleted upstream (cannot be approved or restored)';
    case 'content_purged':
      return 'content purged (restore to Pending and re-sync before approving)';
    case 'already_imported':
      return 'already imported';
    case 'not_found':
      return 'not found';
  }
}

export interface BatchOutcomeSummary {
  updatedCount: number;
  refusedCount: number;
  refused: BatchUpdateVaultImportRefusal[];
  noticeMessage: string | null;
  refusalSummary: string | null;
}

/**
 * Aggregates one or more `PATCH /imports/batch` responses into user-facing
 * notice + refusal banners so refused items (`deleted_upstream`, `content_purged`,
 * `already_imported`, `not_found`) are never silently treated as success.
 */
export function summarizeBatchUpdateOutcome(
  responses: readonly BatchUpdateVaultImportsResponse[],
  actionPastTense: string,
): BatchOutcomeSummary {
  let updatedCount = 0;
  const refused: BatchUpdateVaultImportRefusal[] = [];

  for (const res of responses) {
    updatedCount += res.updatedCount;
    if (Array.isArray(res.refused) && res.refused.length > 0) {
      refused.push(...res.refused);
    }
  }

  const refusedCount = refused.length;
  let refusalSummary: string | null = null;
  if (refusedCount > 0) {
    const countsByReason = new Map<BatchImportRefusalReason, number>();
    for (const r of refused) {
      countsByReason.set(r.reason, (countsByReason.get(r.reason) ?? 0) + 1);
    }
    const reasonParts = Array.from(countsByReason.entries()).map(
      ([reason, count]) => `${count} ${formatRefusalReasonLabel(reason)}`,
    );
    refusalSummary = `${refusedCount} ${refusedCount === 1 ? 'item was' : 'items were'} refused: ${reasonParts.join('; ')}.`;
  }

  const noticeMessage =
    updatedCount > 0
      ? `${actionPastTense} ${updatedCount} ${updatedCount === 1 ? 'item' : 'items'}.`
      : null;

  return {
    updatedCount,
    refusedCount,
    refused,
    noticeMessage,
    refusalSummary,
  };
}

export interface MaterializeJobOutcomeSummary {
  skippedCount: number;
  skippedItems: VaultImportJobSkippedItem[];
  contentUnavailableErrors: VaultImportJobError[];
  otherErrors: VaultImportJobError[];
  hasWarnings: boolean;
}

/**
 * Extracts PA-342 rework `skipped` / `skippedItems` (`changed_during_job`) and
 * separates `content_unavailable` errors from general errors for clear display.
 */
export function classifyMaterializeJobOutcome(
  job: VaultImportJobProgressResponse,
): MaterializeJobOutcomeSummary {
  const skippedItems = Array.isArray(job.skippedItems) ? job.skippedItems : [];
  const skippedCount = Math.max(job.skipped ?? 0, skippedItems.length);
  const contentUnavailableErrors: VaultImportJobError[] = [];
  const otherErrors: VaultImportJobError[] = [];

  for (const err of job.errors) {
    if (err.message.toLowerCase().includes('content_unavailable')) {
      contentUnavailableErrors.push(err);
    } else {
      otherErrors.push(err);
    }
  }

  return {
    skippedCount,
    skippedItems,
    contentUnavailableErrors,
    otherErrors,
    hasWarnings: skippedCount > 0 || job.failed > 0 || job.errors.length > 0,
  };
}

export function formatMaterializeSkipReason(reason: string): string {
  if (reason === 'changed_during_job') {
    return 'Status or category changed while job was running';
  }
  return reason;
}

