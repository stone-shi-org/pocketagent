import {
  DEFAULT_VAULT_KNOWLEDGE_FOLDERS,
  IMPORT_CATEGORY_SKIP,
  MAX_IMPORT_PUSH_ITEMS,
  MAX_VAULT_KNOWLEDGE_CATEGORY_DESCRIPTION_CHARS,
  MAX_VAULT_KNOWLEDGE_CATEGORY_LABEL_CHARS,
  RESERVED_VAULT_KNOWLEDGE_CATEGORY_IDS,
  VAULT_KNOWLEDGE_CATEGORY_ID_RE,
  isUnsafeConfigKey,
  validateVaultKnowledgeFolderPath,
  type PushVaultImportsRequest,
  type VaultImportItem,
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

/** True when a pending item has a non-skip LLM proposal meeting the confidence threshold. */
export function isHighConfidenceProposal(
  item: Pick<VaultImportItem, 'status' | 'proposedCategory' | 'chosenCategory' | 'confidence'>,
  threshold = 0.8,
): boolean {
  if (item.status !== 'pending') return false;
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
