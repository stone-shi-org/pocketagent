import crypto from 'node:crypto';
import {
  DEFAULT_IMPORT_LIST_LIMIT,
  DEFAULT_IMPORT_SYNC_MAX_PAGES,
  IMPORT_CATEGORY_SKIP,
  IMPORT_COLLECTION_ROUTING_AUTO,
  MAX_IMPORT_LIST_LIMIT,
  MAX_IMPORT_PUSH_ITEMS,
  MAX_IMPORT_SYNC_PAGES,
  isUnsafeConfigKey,
  normalizeVaultKnowledgeConfig,
  type BatchUpdateImportStatus,
  type BatchUpdateVaultImportRefusal,
  type BatchUpdateVaultImportsRequest,
  type BatchUpdateVaultImportsResponse,
  type ListVaultImportsQuery,
  type ListVaultImportsResponse,
  type PushVaultImportsRequest,
  type PushVaultImportsResponse,
  type SyncVaultImportsRequest,
  type SyncVaultImportsResponse,
  type VaultImportCursor,
  type VaultImportItem,
  type VaultImportItemStatus,
  type VaultImportSelectionFilter,
  type VaultImportStatusCounts,
  type VaultImportSyncMode,
  type VaultKnowledgeCollectionRouting,
  type VaultKnowledgeSource,
} from '@pocketagent/protocol';
import type {
  Db,
  NoteImportCursorRow,
  NoteImportItemRow,
  NoteImportItemStatusValue,
} from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import {
  MAX_FEED_FULL_HTML_CHARS,
  buildUrlDedupKeys,
  decodeHtmlAndXmlEntities,
  parseJsonFeed11,
  tryCanonicalizeFeedUrl,
  type FullContentFeedItem,
  type NotesFeedScoutService,
} from './feed-scout.js';
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-341 (Knowledge Import, Phase 2): Durable SQLite triage queue, permanent
 * dedup ledger, resumable backfill / incremental sync, generic JSON Feed 1.1
 * push ingest, and bulk triage service.
 *
 * Security & durability invariants:
 * - `note_import_items` has NO 90-day TTL so skipped items never resurface on
 *   subsequent incremental or backfill syncs.
 * - `raw_html` is automatically nulled out whenever an item transitions to
 *   `'imported'` or `'skipped'` (both in service SQL and via SQLite triggers).
 * - Incremental sync persists a dedicated resume cursor (`incremental_next_url`,
 *   `incremental_pending`) whenever a run stops before reaching a known-item
 *   watermark (page cap, fetch error, or real auth pause with no usable items)
 *   so the next incremental run resumes from that exact cursor (strictly
 *   same-origin) with zero skipped items, while preserving any in-progress
 *   backfill cursor.
 * - When an upstream bridge returns HTTP 200 with usable cached items alongside
 *   an advisory auth-required signal (`X-Bridge-Auth-Required: 1` or
 *   `_bridge.authRequired`), sync records `auth_required = 1` for UI visibility
 *   while continuing to follow valid same-origin `next_url` pages; sync only
 *   pauses on real `auth_required` responses with no usable items.
 * - Concurrent syncs for the same `(vaultId, sourceId)` are serialized via an
 *   in-process mutex so cursors can never be rewound.
 * - Editing a source URL (origin or path change) resets its backfill and
 *   incremental cursors immediately.
 * - Purged items (`skipped` with `raw_html = NULL`, restored items awaiting
 *   refetch, and `deleted_upstream` items) cannot be approved directly:
 *   `deleted_upstream` is refused outright, and purged `skipped` items must be
 *   restored to `pending` (`needs_refetch = 1`) and refilled by sync/backfill/
 *   push before approval.
 * - NEVER writes vault files and NEVER logs item titles, URLs, excerpts, HTML,
 *   collection names, or search query text.
 */

export const DEFAULT_INCREMENTAL_CONSECUTIVE_WATERMARK = 5;
export const MAX_OUTBOUND_URLS_PER_ITEM = 50;
export const MAX_OUTBOUND_HOSTS_PER_ITEM = 20;
const MAX_OUTBOUND_URL_CHARS = 2048;
const MAX_HTML_LINK_SCAN_CHARS = MAX_FEED_FULL_HTML_CHARS;
const MAX_TEXT_LINK_SCAN_CHARS = 16_384;
const MAX_EXTERNAL_ID_CHARS = 512;
const MAX_COLLECTION_NAME_CHARS = 200;
const MAX_ITEM_TYPE_CHARS = 64;
const MAX_AUTHOR_CHARS = 200;
const MAX_EXCERPT_CHARS = 600;
const MAX_ERROR_CHARS = 400;

export type ImportTriageErrorCode =
  | 'bad_request'
  | 'source_not_found'
  | 'unsupported_source';

export class ImportTriageError extends Error {
  override readonly name = 'ImportTriageError';
  constructor(
    message: string,
    readonly code: ImportTriageErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface NotesImportTriageServiceOptions {
  db: Db;
  docWorkspaces: DocWorkspaceService;
  notesVaultConfig: NotesVaultConfigService;
  notesFeedScout: NotesFeedScoutService;
  logger?: {
    debug?: (obj: object, msg?: string) => void;
    info?: (obj: object, msg?: string) => void;
    warn: (obj: object, msg?: string) => void;
  };
  now?: () => number;
  incrementalWatermark?: number;
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plainTextToSimpleHtml(text: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return '';
  return paragraphs
    .map((p) => `<p>${escapeHtmlText(p).replace(/\n/g, '<br/>')}</p>`)
    .join('\n')
    .slice(0, MAX_FEED_FULL_HTML_CHARS);
}

function isSameOriginUrl(sourceUrl: string, candidateUrl: string): boolean {
  try {
    const a = new URL(sourceUrl.trim());
    const b = new URL(candidateUrl.trim());
    return (
      (a.protocol === 'http:' || a.protocol === 'https:') &&
      (b.protocol === 'http:' || b.protocol === 'https:') &&
      a.origin === b.origin
    );
  } catch {
    return false;
  }
}

/**
 * Normalizes a source's `http(s)://` URL to `<origin><pathname>` (ignoring
 * trailing slashes on non-root paths and query/hash) so editing a source's
 * origin or path deterministically invalidates stale pagination cursors.
 */
export function normalizeSourceUrlOriginAndPath(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const normPath =
      parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
    return `${parsed.origin}${normPath}`;
  } catch {
    return null;
  }
}

function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isAttrNameBoundary(code: number): boolean {
  return isAsciiWs(code) || code === 60 /* '<' */ || code === 47 /* '/' */ || code === 62 /* '>' */;
}

/**
 * Strictly O(N) linear scanner extracting `href` attribute values from HTML
 * without catastrophic regex backtracking.
 */
export function extractHtmlHrefValuesLinear(
  html: string,
  maxLinks = MAX_OUTBOUND_URLS_PER_ITEM * 2,
): string[] {
  if (!html) return [];
  const src = html.length > MAX_HTML_LINK_SCAN_CHARS ? html.slice(0, MAX_HTML_LINK_SCAN_CHARS) : html;
  const lower = src.toLowerCase();
  const len = src.length;
  const results: string[] = [];
  let pos = 0;

  while (pos < len && results.length < maxLinks) {
    const idx = lower.indexOf('href', pos);
    if (idx === -1) break;
    if (idx > 0 && !isAttrNameBoundary(src.charCodeAt(idx - 1))) {
      pos = idx + 4;
      continue;
    }
    let scan = idx + 4;
    while (scan < len && isAsciiWs(src.charCodeAt(scan))) scan++;
    if (scan >= len || src.charCodeAt(scan) !== 61 /* '=' */) {
      pos = idx + 4;
      continue;
    }
    scan++;
    while (scan < len && isAsciiWs(src.charCodeAt(scan))) scan++;
    if (scan >= len) break;

    const quote = src.charCodeAt(scan);
    let valStart: number;
    let valEnd: number;
    if (quote === 34 /* '"' */ || quote === 39 /* "'" */) {
      valStart = scan + 1;
      valEnd = src.indexOf(quote === 34 ? '"' : "'", valStart);
      if (valEnd === -1) break;
      pos = valEnd + 1;
    } else {
      valStart = scan;
      valEnd = scan;
      while (valEnd < len) {
        const ch = src.charCodeAt(valEnd);
        if (isAsciiWs(ch) || ch === 62 /* '>' */ || ch === 60 /* '<' */) break;
        valEnd++;
      }
      pos = valEnd;
    }

    if (valEnd > valStart && valEnd - valStart <= MAX_OUTBOUND_URL_CHARS * 2) {
      const decoded = decodeHtmlAndXmlEntities(src.slice(valStart, valEnd).trim(), {
        includeCoreXml: true,
        includeHtmlExtras: true,
      });
      if (decoded) {
        results.push(decoded);
      }
    }
  }
  return results;
}

const PLAIN_HTTP_URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;

function extractPlainTextHttpUrls(text: string, maxLinks: number): string[] {
  if (!text) return [];
  const bounded = text.length > MAX_TEXT_LINK_SCAN_CHARS ? text.slice(0, MAX_TEXT_LINK_SCAN_CHARS) : text;
  const out: string[] = [];
  PLAIN_HTTP_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_HTTP_URL_RE.exec(bounded)) !== null && out.length < maxLinks) {
    let url = match[0]!;
    while (url.length > 0 && /[.,;:!?]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (url.length <= MAX_OUTBOUND_URL_CHARS) {
      out.push(url);
    }
  }
  return out;
}

/**
 * Extracts canonicalized, deduplicated `http(s)://` outbound URLs from a
 * full-content feed item (`rawHtml`, `externalUrl`, `attachments`, and plain
 * text fallback), excluding the item's own canonical URL.
 */
export function extractOutboundUrlsFromItem(item: FullContentFeedItem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const selfCanon = item.url ? tryCanonicalizeFeedUrl(item.url) : null;

  const pushCandidate = (rawUrl: string): void => {
    if (out.length >= MAX_OUTBOUND_URLS_PER_ITEM) return;
    if (!rawUrl || rawUrl.length > MAX_OUTBOUND_URL_CHARS * 2) return;
    const canon = tryCanonicalizeFeedUrl(rawUrl, item.url || undefined);
    if (!canon || canon.length > MAX_OUTBOUND_URL_CHARS) return;
    if (selfCanon && canon === selfCanon) return;
    if (seen.has(canon)) return;
    seen.add(canon);
    out.push(canon);
  };

  if (item.externalUrl) {
    pushCandidate(item.externalUrl);
  }
  if (item.rawHtml) {
    for (const href of extractHtmlHrefValuesLinear(item.rawHtml)) {
      pushCandidate(href);
    }
  }
  if (item.contentText) {
    for (const url of extractPlainTextHttpUrls(item.contentText, MAX_OUTBOUND_URLS_PER_ITEM)) {
      pushCandidate(url);
    }
  } else if (!item.rawHtml && item.summary) {
    for (const url of extractPlainTextHttpUrls(item.summary, MAX_OUTBOUND_URLS_PER_ITEM)) {
      pushCandidate(url);
    }
  }
  for (const att of item.attachments) {
    if (att.url) pushCandidate(att.url);
  }

  return out;
}

/** Extracts deduplicated lowercase hostnames from a list of outbound URLs. */
export function extractUniqueOutboundHosts(
  urls: readonly string[],
  maxHosts = MAX_OUTBOUND_HOSTS_PER_ITEM,
): string[] {
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const raw of urls) {
    if (hosts.length >= maxHosts) break;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const host = parsed.hostname.toLowerCase();
      if (!host || seen.has(host)) continue;
      seen.add(host);
      hosts.push(host);
    } catch {
      // ignore malformed
    }
  }
  return hosts;
}

function parseOutboundUrlsJson(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && item.length <= MAX_OUTBOUND_URL_CHARS) {
        out.push(item);
        if (out.length >= MAX_OUTBOUND_URLS_PER_ITEM) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

type CollectionRoutingDecision =
  | { kind: 'skip' }
  | { kind: 'auto' }
  | { kind: 'category'; categoryId: string };

function lookupRouteInSourceMap(
  routes: Readonly<Record<string, string>> | undefined,
  candidates: readonly string[],
): string | null {
  if (!routes) return null;
  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(routes, candidate)) {
      return routes[candidate]!;
    }
  }
  const lowerMap = new Map<string, string>();
  for (const [key, val] of Object.entries(routes)) {
    const lower = key.toLowerCase();
    if (!lowerMap.has(lower)) lowerMap.set(lower, val);
  }
  for (const candidate of candidates) {
    const matched = lowerMap.get(candidate.toLowerCase());
    if (matched !== undefined) return matched;
  }
  return null;
}

function resolveCollectionRoutingDecision(
  routing: VaultKnowledgeCollectionRouting,
  sourceId: string,
  collectionName: string,
  tags: readonly string[],
  validCategoryIdsByLower: ReadonlyMap<string, string>,
): CollectionRoutingDecision {
  const candidates: string[] = [];
  const trimmedCollection = collectionName.trim();
  if (trimmedCollection) candidates.push(trimmedCollection);
  for (const t of tags) {
    const trimmed = t.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  }
  if (candidates.length === 0) return { kind: 'auto' };

  const rawTarget =
    lookupRouteInSourceMap(routing[sourceId], candidates) ??
    lookupRouteInSourceMap(routing['*'], candidates);

  if (!rawTarget || rawTarget === IMPORT_COLLECTION_ROUTING_AUTO) {
    return { kind: 'auto' };
  }
  if (rawTarget === IMPORT_CATEGORY_SKIP) {
    return { kind: 'skip' };
  }
  const canonicalCategoryId = validCategoryIdsByLower.get(rawTarget.toLowerCase());
  if (canonicalCategoryId) {
    return { kind: 'category', categoryId: canonicalCategoryId };
  }
  return { kind: 'auto' };
}

function mapImportRowToDto(row: NoteImportItemRow): VaultImportItem {
  const outboundUrls = parseOutboundUrlsJson(row.outbound_urls_json);
  return {
    id: row.id,
    vaultId: row.vault_id,
    sourceId: row.source_id,
    externalId: row.external_id,
    canonicalUrl: row.canonical_url,
    collectionName: row.collection_name,
    itemType: row.item_type,
    title: row.title,
    author: row.author,
    voteupCount: row.voteup_count,
    publishedAt: row.published_at,
    excerpt: row.excerpt,
    outboundUrls,
    outboundHosts: extractUniqueOutboundHosts(outboundUrls),
    status: row.status,
    proposedCategory: row.proposed_category,
    chosenCategory: row.chosen_category,
    confidence: row.confidence,
    reason: row.reason,
    landedPath: row.landed_path,
    hasRawHtml: row.raw_html !== null && row.raw_html.length > 0,
    needsRefetch: row.needs_refetch === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCursorRowToDto(
  row: NoteImportCursorRow,
  adminUrlBySourceId: ReadonlyMap<string, string | null>,
): VaultImportCursor {
  return {
    vaultId: row.vault_id,
    sourceId: row.source_id,
    backfillNextUrl: row.backfill_next_url,
    backfillCompleted: row.backfill_completed === 1,
    incrementalNextUrl: row.incremental_next_url,
    incrementalPending: row.incremental_pending === 1,
    lastSyncAt: row.last_sync_at,
    lastSyncMode: row.last_sync_mode,
    authRequired: row.auth_required === 1,
    lastError: row.last_error,
    adminUrl: adminUrlBySourceId.get(row.source_id) ?? null,
  };
}

function buildFilterWhereClauses(
  vaultId: string,
  filter: {
    status?: VaultImportItemStatus | 'all';
    sourceId?: string;
    collection?: string;
    category?: string;
    itemType?: string;
    q?: string;
  },
  opts?: { excludeImportedWhenStatusOmitted?: boolean },
): { sql: string; params: unknown[] } {
  const clauses: string[] = ['vault_id = ?'];
  const params: unknown[] = [vaultId];

  if (filter.status && filter.status !== 'all') {
    clauses.push('status = ?');
    params.push(filter.status);
  } else if (opts?.excludeImportedWhenStatusOmitted) {
    clauses.push("status != 'imported'");
  }

  if (filter.sourceId) {
    clauses.push('source_id = ?');
    params.push(filter.sourceId);
  }
  if (filter.collection) {
    clauses.push('collection_name = ?');
    params.push(filter.collection);
  }
  if (filter.category) {
    if (filter.category === 'uncategorized') {
      clauses.push('chosen_category IS NULL AND proposed_category IS NULL');
    } else {
      clauses.push('COALESCE(chosen_category, proposed_category) = ?');
      params.push(filter.category);
    }
  }
  if (filter.itemType) {
    clauses.push('item_type = ?');
    params.push(filter.itemType);
  }
  if (filter.q) {
    const pattern = `%${escapeSqlLike(filter.q)}%`;
    clauses.push(
      "(title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\' OR excerpt LIKE ? ESCAPE '\\' OR collection_name LIKE ? ESCAPE '\\' OR canonical_url LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern, pattern, pattern, pattern);
  }

  return { sql: clauses.join(' AND '), params };
}

interface ExistingDedupEntry {
  id: string;
  status: NoteImportItemStatusValue;
  hasRawHtml: boolean;
  needsRefetch: boolean;
}

interface DedupSets {
  existingByExternalId: Map<string, ExistingDedupEntry>;
  existingByCanonicalUrl: Map<string, ExistingDedupEntry>;
  clippedUrls: Set<string>;
}

interface IngestBatchStats {
  insertedCount: number;
  refilledCount: number;
  autoSkippedCount: number;
  dedupedCount: number;
  knownCount: number;
  consecutiveKnown: number;
  watermarkReached: boolean;
}

export class NotesImportTriageService {
  private readonly db: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly notesFeedScout: NotesFeedScoutService;
  private readonly logger?: NotesImportTriageServiceOptions['logger'];
  private readonly now: () => number;
  private readonly incrementalWatermark: number;
  private readonly syncLocks = new Map<string, Promise<unknown>>();

  constructor(opts: NotesImportTriageServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.notesFeedScout = opts.notesFeedScout;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => Date.now());
    this.incrementalWatermark = Math.max(
      1,
      opts.incrementalWatermark ?? DEFAULT_INCREMENTAL_CONSECUTIVE_WATERMARK,
    );
  }

  private async withSourceSyncLock<T>(
    vaultId: string,
    sourceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${vaultId}\0${sourceId}`;
    const prev = this.syncLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.syncLocks.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.syncLocks.get(key) === tail) {
        this.syncLocks.delete(key);
      }
    }
  }

  /**
   * Resets backfill and incremental cursors for `(vaultId, sourceId)`.
   * Called automatically when a source's URL origin or pathname changes.
   */
  resetCursorsForSource(
    vaultId: string,
    sourceId: string,
    nextSourceUrl?: string | null,
  ): void {
    if (nextSourceUrl === undefined) {
      this.db
        .prepare('DELETE FROM note_import_cursors WHERE vault_id = ? AND source_id = ?')
        .run(vaultId, sourceId);
      return;
    }
    this.db
      .prepare(
        `UPDATE note_import_cursors
            SET backfill_next_url = NULL,
                backfill_completed = 0,
                incremental_next_url = NULL,
                incremental_pending = 0,
                source_url = ?,
                auth_required = 0,
                last_error = NULL
          WHERE vault_id = ? AND source_id = ?`,
      )
      .run(nextSourceUrl, vaultId, sourceId);
  }

  /**
   * Compares previous and updated `knowledge.sources` arrays and clears
   * backfill + incremental cursors for any source removed or whose URL origin
   * or pathname changed.
   */
  resetCursorsForChangedSources(
    vaultId: string,
    prevSources: readonly VaultKnowledgeSource[],
    nextSources: readonly VaultKnowledgeSource[],
  ): void {
    const nextById = new Map<string, VaultKnowledgeSource>();
    for (const s of nextSources) {
      nextById.set(s.id, s);
    }
    for (const prev of prevSources) {
      const next = nextById.get(prev.id);
      if (!next) {
        this.resetCursorsForSource(vaultId, prev.id);
        continue;
      }
      const prevIdentity = normalizeSourceUrlOriginAndPath(prev.urlOrQuery);
      const nextIdentity = normalizeSourceUrlOriginAndPath(next.urlOrQuery);
      if (prev.kind !== next.kind || prevIdentity !== nextIdentity) {
        this.resetCursorsForSource(vaultId, prev.id, next.urlOrQuery);
      }
    }
  }

  private assertNotesVault(vaultId: string): void {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
  }

  private loadClippedSourceUrls(vaultId: string): Set<string> {
    const urls = new Set<string>();
    try {
      const table = this.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'note_knowledge_meta' LIMIT 1`,
        )
        .get() as { name: string } | undefined;
      if (!table) return urls;

      const rows = this.db
        .prepare(
          `SELECT source_url
             FROM note_knowledge_meta
            WHERE vault_id = ?
              AND source_url IS NOT NULL
              AND source_url != ''`,
        )
        .all(vaultId) as Array<{ source_url: string }>;

      for (const row of rows) {
        const canonical = tryCanonicalizeFeedUrl(row.source_url);
        if (canonical) {
          for (const key of buildUrlDedupKeys(canonical)) {
            urls.add(key);
          }
        } else {
          urls.add(row.source_url.trim());
        }
      }
    } catch {
      // best effort if table unavailable
    }
    return urls;
  }

  private loadVaultDedupSets(vaultId: string, sourceId: string): DedupSets {
    const existingByExternalId = new Map<string, ExistingDedupEntry>();
    const existingByCanonicalUrl = new Map<string, ExistingDedupEntry>();

    const rows = this.db
      .prepare(
        `SELECT id, source_id, external_id, canonical_url, status,
                CASE WHEN raw_html IS NOT NULL AND TRIM(raw_html) != '' THEN 1 ELSE 0 END AS has_raw_html,
                needs_refetch
           FROM note_import_items
          WHERE vault_id = ?`,
      )
      .all(vaultId) as Array<{
      id: string;
      source_id: string;
      external_id: string;
      canonical_url: string;
      status: NoteImportItemStatusValue;
      has_raw_html: number;
      needs_refetch: number;
    }>;

    for (const row of rows) {
      const entry: ExistingDedupEntry = {
        id: row.id,
        status: row.status,
        hasRawHtml: row.has_raw_html === 1,
        needsRefetch: row.needs_refetch === 1,
      };
      if (row.source_id === sourceId) {
        existingByExternalId.set(row.external_id, entry);
      }
      if (row.canonical_url) {
        const canonical = tryCanonicalizeFeedUrl(row.canonical_url);
        const keys = canonical ? buildUrlDedupKeys(canonical) : [row.canonical_url.trim()];
        for (const key of keys) {
          if (!existingByCanonicalUrl.has(key)) {
            existingByCanonicalUrl.set(key, entry);
          }
        }
      }
    }

    const clippedUrls = this.loadClippedSourceUrls(vaultId);
    return { existingByExternalId, existingByCanonicalUrl, clippedUrls };
  }

  private getCursorRow(vaultId: string, sourceId: string): NoteImportCursorRow | null {
    const row = this.db
      .prepare(
        `SELECT vault_id, source_id, backfill_next_url, backfill_completed,
                incremental_next_url, incremental_pending, source_url,
                last_sync_at, last_sync_mode, auth_required, last_error
           FROM note_import_cursors
          WHERE vault_id = ? AND source_id = ?
          LIMIT 1`,
      )
      .get(vaultId, sourceId) as NoteImportCursorRow | undefined;
    return row ?? null;
  }

  private upsertCursorRow(row: NoteImportCursorRow): NoteImportCursorRow {
    this.db
      .prepare(
        `INSERT INTO note_import_cursors (
           vault_id, source_id, backfill_next_url, backfill_completed,
           incremental_next_url, incremental_pending, source_url,
           last_sync_at, last_sync_mode, auth_required, last_error
         ) VALUES (
           @vault_id, @source_id, @backfill_next_url, @backfill_completed,
           @incremental_next_url, @incremental_pending, @source_url,
           @last_sync_at, @last_sync_mode, @auth_required, @last_error
         )
         ON CONFLICT (vault_id, source_id) DO UPDATE SET
           backfill_next_url = excluded.backfill_next_url,
           backfill_completed = excluded.backfill_completed,
           incremental_next_url = excluded.incremental_next_url,
           incremental_pending = excluded.incremental_pending,
           source_url = excluded.source_url,
           last_sync_at = excluded.last_sync_at,
           last_sync_mode = excluded.last_sync_mode,
           auth_required = excluded.auth_required,
           last_error = excluded.last_error`,
      )
      .run(row);
    return row;
  }

  private ingestFullContentItems(params: {
    vaultId: string;
    sourceId: string;
    items: readonly FullContentFeedItem[];
    dedup: DedupSets;
    collectionRouting: VaultKnowledgeCollectionRouting;
    validCategoryIdsByLower: ReadonlyMap<string, string>;
    startingConsecutiveKnown: number;
    stopAtWatermark?: number;
  }): IngestBatchStats {
    const now = this.now();
    const insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO note_import_items (
         id, vault_id, source_id, external_id, canonical_url, collection_name,
         item_type, title, author, voteup_count, published_at, excerpt,
         raw_html, outbound_urls_json, status, proposed_category,
         chosen_category, confidence, reason, landed_path, needs_refetch,
         created_at, updated_at
       ) VALUES (
         @id, @vault_id, @source_id, @external_id, @canonical_url, @collection_name,
         @item_type, @title, @author, @voteup_count, @published_at, @excerpt,
         @raw_html, @outbound_urls_json, @status, @proposed_category,
         @chosen_category, @confidence, @reason, @landed_path, @needs_refetch,
         @created_at, @updated_at
       )`,
    );
    const markDeletedUpstreamStmt = this.db.prepare(
      `UPDATE note_import_items
          SET status = 'deleted_upstream',
              raw_html = NULL,
              needs_refetch = 0,
              updated_at = ?
        WHERE id = ? AND vault_id = ? AND status = 'pending'`,
    );
    const refillHtmlStmt = this.db.prepare(
      `UPDATE note_import_items
          SET raw_html = ?,
              outbound_urls_json = ?,
              excerpt = CASE WHEN ? != '' THEN ? ELSE excerpt END,
              needs_refetch = 0,
              updated_at = ?
        WHERE id = ?
          AND vault_id = ?
          AND status IN ('pending', 'approved')
          AND (raw_html IS NULL OR TRIM(raw_html) = '' OR needs_refetch = 1)`,
    );

    const runTx = this.db.transaction((): IngestBatchStats => {
      let insertedCount = 0;
      let refilledCount = 0;
      let autoSkippedCount = 0;
      let dedupedCount = 0;
      let knownCount = 0;
      let consecutiveKnown = params.startingConsecutiveKnown;
      let watermarkReached =
        params.stopAtWatermark !== undefined && consecutiveKnown >= params.stopAtWatermark;

      const tryRefillExisting = (
        existing: ExistingDedupEntry,
        item: FullContentFeedItem,
        resolvedHtml: string | null,
      ): boolean => {
        if (item.bridge?.deletedUpstream === true) {
          if (existing.status === 'pending') {
            markDeletedUpstreamStmt.run(now, existing.id, params.vaultId);
            existing.status = 'deleted_upstream';
            existing.hasRawHtml = false;
            existing.needsRefetch = false;
          }
          return false;
        }
        if (
          (existing.status === 'pending' || existing.status === 'approved') &&
          (!existing.hasRawHtml || existing.needsRefetch) &&
          resolvedHtml !== null
        ) {
          const outboundUrls = extractOutboundUrlsFromItem(item);
          const excerpt = item.summary.trim().slice(0, MAX_EXCERPT_CHARS);
          const info = refillHtmlStmt.run(
            resolvedHtml,
            JSON.stringify(outboundUrls),
            excerpt,
            excerpt,
            now,
            existing.id,
            params.vaultId,
          );
          if (info.changes > 0) {
            existing.hasRawHtml = true;
            existing.needsRefetch = false;
            refilledCount++;
            consecutiveKnown = 0;
            return true;
          }
        }
        return false;
      };

      // Always scan every item on the already-fetched page: hitting the
      // consecutive-known watermark mid-page flags `watermarkReached = true`
      // to stop fetching subsequent pages, while still ingesting any remaining
      // unknown or refillable items already present on this page.
      for (const item of params.items) {
        const externalId = (item.id || item.itemKey).trim().slice(0, MAX_EXTERNAL_ID_CHARS);
        if (!externalId) continue;

        const canonicalUrl = item.url.trim().slice(0, MAX_OUTBOUND_URL_CHARS);
        const urlDedupKeys = canonicalUrl ? buildUrlDedupKeys(canonicalUrl) : [];

        const resolvedHtml =
          item.rawHtml !== null && item.rawHtml.trim().length > 0
            ? item.rawHtml
            : item.contentText && item.contentText.trim().length > 0
              ? plainTextToSimpleHtml(item.contentText) || null
              : null;

        const existingExt = params.dedup.existingByExternalId.get(externalId);
        if (existingExt) {
          if (tryRefillExisting(existingExt, item, resolvedHtml)) {
            continue;
          }
          dedupedCount++;
          knownCount++;
          consecutiveKnown++;
          if (
            params.stopAtWatermark !== undefined &&
            consecutiveKnown >= params.stopAtWatermark
          ) {
            watermarkReached = true;
          }
          continue;
        }

        let matchedExistingByUrl: ExistingDedupEntry | undefined;
        let isClippedUrl = false;
        for (const key of urlDedupKeys) {
          if (!matchedExistingByUrl) {
            matchedExistingByUrl = params.dedup.existingByCanonicalUrl.get(key);
          }
          if (params.dedup.clippedUrls.has(key)) {
            isClippedUrl = true;
          }
        }

        if (matchedExistingByUrl) {
          if (tryRefillExisting(matchedExistingByUrl, item, resolvedHtml)) {
            continue;
          }
          dedupedCount++;
          knownCount++;
          consecutiveKnown++;
          if (
            params.stopAtWatermark !== undefined &&
            consecutiveKnown >= params.stopAtWatermark
          ) {
            watermarkReached = true;
          }
          continue;
        }

        if (isClippedUrl) {
          dedupedCount++;
          knownCount++;
          consecutiveKnown++;
          if (
            params.stopAtWatermark !== undefined &&
            consecutiveKnown >= params.stopAtWatermark
          ) {
            watermarkReached = true;
          }
          continue;
        }

        consecutiveKnown = 0;

        const collectionName = (item.bridge?.collectionName ?? item.tags[0] ?? '')
          .trim()
          .slice(0, MAX_COLLECTION_NAME_CHARS);
        const itemType = (item.bridge?.itemType ?? '').trim().slice(0, MAX_ITEM_TYPE_CHARS);
        const author = item.authors.join(', ').trim().slice(0, MAX_AUTHOR_CHARS);
        const excerpt = item.summary.trim().slice(0, MAX_EXCERPT_CHARS);
        const outboundUrls = extractOutboundUrlsFromItem(item);

        let status: NoteImportItemStatusValue = 'pending';
        let proposedCategory: string | null = null;
        let reason: string | null = null;
        let storedRawHtml: string | null = resolvedHtml;

        if (item.bridge?.deletedUpstream === true) {
          status = 'deleted_upstream';
          storedRawHtml = null;
        } else {
          const routingDecision = resolveCollectionRoutingDecision(
            params.collectionRouting,
            params.sourceId,
            collectionName,
            item.tags,
            params.validCategoryIdsByLower,
          );
          if (routingDecision.kind === 'skip') {
            status = 'skipped';
            proposedCategory = IMPORT_CATEGORY_SKIP;
            reason = 'Routed by collection rule';
            storedRawHtml = null;
            autoSkippedCount++;
          } else if (routingDecision.kind === 'category') {
            status = 'pending';
            proposedCategory = routingDecision.categoryId;
            reason = 'Routed by collection rule';
          }
        }

        const id = `imp_${crypto.randomBytes(12).toString('hex')}`;
        const info = insertStmt.run({
          id,
          vault_id: params.vaultId,
          source_id: params.sourceId,
          external_id: externalId,
          canonical_url: canonicalUrl,
          collection_name: collectionName,
          item_type: itemType,
          title: item.title,
          author,
          voteup_count: item.bridge?.voteupCount ?? null,
          published_at: item.publishedAt ?? item.bridge?.savedAt ?? null,
          excerpt,
          raw_html: storedRawHtml,
          outbound_urls_json: JSON.stringify(outboundUrls),
          status,
          proposed_category: proposedCategory,
          chosen_category: null,
          confidence: null,
          reason,
          landed_path: null,
          needs_refetch: 0,
          created_at: now,
          updated_at: now,
        });

        if (info.changes > 0) {
          insertedCount++;
          const newEntry: ExistingDedupEntry = {
            id,
            status,
            hasRawHtml: storedRawHtml !== null && storedRawHtml.trim().length > 0,
            needsRefetch: false,
          };
          params.dedup.existingByExternalId.set(externalId, newEntry);
          for (const key of urlDedupKeys) {
            if (!params.dedup.existingByCanonicalUrl.has(key)) {
              params.dedup.existingByCanonicalUrl.set(key, newEntry);
            }
          }
        } else {
          dedupedCount++;
        }
      }

      return {
        insertedCount,
        refilledCount,
        autoSkippedCount,
        dedupedCount,
        knownCount,
        consecutiveKnown,
        watermarkReached,
      };
    });

    return runTx();
  }

  /**
   * Syncs items from a configured `json_feed` or `rss` source into the durable
   * SQLite triage queue (`note_import_items`) and updates `note_import_cursors`.
   * Serialized per `(vaultId, sourceId)` so concurrent sync calls never rewind
   * backfill or incremental cursors.
   */
  async syncSource(
    vaultId: string,
    req: SyncVaultImportsRequest,
  ): Promise<SyncVaultImportsResponse> {
    return this.withSourceSyncLock(vaultId, req.sourceId, () =>
      this.syncSourceUnlocked(vaultId, req),
    );
  }

  private async syncSourceUnlocked(
    vaultId: string,
    req: SyncVaultImportsRequest,
  ): Promise<SyncVaultImportsResponse> {
    this.assertNotesVault(vaultId);

    const cfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);
    const source = knowledge.sources.find((s) => s.id === req.sourceId);
    if (!source) {
      throw new ImportTriageError(
        `Source "${req.sourceId}" is not configured in vault.json knowledge.sources.`,
        'source_not_found',
        404,
      );
    }
    if (source.kind !== 'json_feed' && source.kind !== 'rss') {
      throw new ImportTriageError(
        `Import queue sync supports "json_feed" and "rss" sources only (got "${source.kind}").`,
        'unsupported_source',
        400,
      );
    }

    const mode: VaultImportSyncMode = req.mode ?? 'incremental';
    const maxPages = Math.max(
      1,
      Math.min(MAX_IMPORT_SYNC_PAGES, req.maxPages ?? DEFAULT_IMPORT_SYNC_MAX_PAGES),
    );
    const adminUrl = source.adminUrl ?? null;
    const adminMap = new Map<string, string | null>([[source.id, adminUrl]]);

    const validCategoryIdsByLower = new Map<string, string>();
    for (const cat of knowledge.categories) {
      validCategoryIdsByLower.set(cat.id.toLowerCase(), cat.id);
    }

    const rawExistingCursor = this.getCursorRow(vaultId, source.id);
    const prevIdentity = normalizeSourceUrlOriginAndPath(rawExistingCursor?.source_url);
    const currentIdentity = normalizeSourceUrlOriginAndPath(source.urlOrQuery);
    const sourceUrlChanged =
      rawExistingCursor !== null &&
      prevIdentity !== null &&
      currentIdentity !== null &&
      prevIdentity !== currentIdentity;

    if (sourceUrlChanged) {
      this.resetCursorsForSource(vaultId, source.id, source.urlOrQuery);
    }

    const existingCursor = sourceUrlChanged ? this.getCursorRow(vaultId, source.id) : rawExistingCursor;

    if (
      mode === 'backfill' &&
      !req.resetCursor &&
      existingCursor?.backfill_completed === 1 &&
      !existingCursor.backfill_next_url
    ) {
      return {
        ok: true,
        vaultId,
        sourceId: source.id,
        mode,
        pagesFetched: 0,
        itemsSeen: 0,
        insertedCount: 0,
        refilledCount: 0,
        autoSkippedCount: 0,
        dedupedCount: 0,
        stoppedEarly: false,
        backfillCompleted: true,
        nextUrl: null,
        authRequired: false,
        adminUrl,
        error: null,
        cursor: mapCursorRowToDto(existingCursor, adminMap),
      };
    }

    let currentBackfillNextUrl: string | null =
      mode === 'backfill' && req.resetCursor
        ? null
        : (existingCursor?.backfill_next_url ?? null);
    if (currentBackfillNextUrl && !isSameOriginUrl(source.urlOrQuery, currentBackfillNextUrl)) {
      currentBackfillNextUrl = null;
    }
    let currentBackfillCompleted: number =
      mode === 'backfill' && req.resetCursor
        ? 0
        : (existingCursor?.backfill_completed ?? 0);

    let currentIncrementalNextUrl: string | null =
      mode === 'incremental' && req.resetCursor
        ? null
        : (existingCursor?.incremental_next_url ?? null);
    if (
      currentIncrementalNextUrl &&
      !isSameOriginUrl(source.urlOrQuery, currentIncrementalNextUrl)
    ) {
      currentIncrementalNextUrl = null;
    }
    let currentIncrementalPending: number =
      mode === 'incremental' && req.resetCursor
        ? 0
        : (existingCursor?.incremental_pending ?? 0);

    let nextPageUrl: string | undefined;
    if (mode === 'backfill') {
      nextPageUrl = currentBackfillNextUrl ?? undefined;
    } else {
      nextPageUrl =
        currentIncrementalPending === 1 && currentIncrementalNextUrl
          ? currentIncrementalNextUrl
          : undefined;
    }

    const dedup = this.loadVaultDedupSets(vaultId, source.id);
    const visitedUrls = new Set<string>();

    let pagesFetched = 0;
    let itemsSeen = 0;
    let insertedCount = 0;
    let refilledCount = 0;
    let autoSkippedCount = 0;
    let dedupedCount = 0;
    let consecutiveKnown = 0;
    let stoppedEarly = false;
    let authRequired = false;
    let lastError: string | null = null;
    let ok = true;

    let latestCursorRow: NoteImportCursorRow = existingCursor ?? {
      vault_id: vaultId,
      source_id: source.id,
      backfill_next_url: currentBackfillNextUrl,
      backfill_completed: currentBackfillCompleted,
      incremental_next_url: currentIncrementalNextUrl,
      incremental_pending: currentIncrementalPending,
      source_url: source.urlOrQuery,
      last_sync_at: null,
      last_sync_mode: null,
      auth_required: 0,
      last_error: null,
    };

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const targetUrl = nextPageUrl ?? source.urlOrQuery;
      if (visitedUrls.has(targetUrl)) {
        if (mode === 'backfill') {
          currentBackfillNextUrl = null;
          currentBackfillCompleted = authRequired ? 0 : 1;
        } else {
          currentIncrementalNextUrl = null;
          currentIncrementalPending = 0;
        }
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          incremental_next_url: currentIncrementalNextUrl,
          incremental_pending: currentIncrementalPending,
          source_url: source.urlOrQuery,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: authRequired ? 1 : 0,
          last_error: lastError,
        });
        break;
      }
      visitedUrls.add(targetUrl);

      const page = await this.notesFeedScout.fetchFullContentSource(
        vaultId,
        source,
        nextPageUrl !== undefined ? { pageUrl: nextPageUrl } : {},
      );

      // Branch A: Fetch error or HTTP 401/503 auth failure -> preserve exact resume point.
      if (!page.ok) {
        ok = false;
        authRequired = authRequired || page.authRequired;
        lastError = (page.error ?? page.authReason ?? 'Feed sync failed.').slice(0, MAX_ERROR_CHARS);
        if (mode === 'incremental') {
          // Keep resume point at the failed page (or null for page 1) so the next
          // incremental run picks up right where this run was interrupted.
          currentIncrementalNextUrl = nextPageUrl ?? null;
          currentIncrementalPending = 1;
        }
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          incremental_next_url: currentIncrementalNextUrl,
          incremental_pending: currentIncrementalPending,
          source_url: source.urlOrQuery,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: authRequired ? 1 : 0,
          last_error: lastError,
        });
        break;
      }

      // Branch B: Real auth pause on HTTP 200 with NO usable items -> preserve resume point and stop.
      if (page.authRequired && page.items.length === 0) {
        ok = false;
        authRequired = true;
        lastError = (
          page.authReason ??
          page.error ??
          'Upstream feed bridge requires re-authentication.'
        ).slice(0, MAX_ERROR_CHARS);
        if (mode === 'backfill') {
          currentBackfillCompleted = 0;
        } else {
          currentIncrementalNextUrl = nextPageUrl ?? null;
          currentIncrementalPending = 1;
        }
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          incremental_next_url: currentIncrementalNextUrl,
          incremental_pending: currentIncrementalPending,
          source_url: source.urlOrQuery,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: 1,
          last_error: lastError,
        });
        break;
      }

      // Branch C: Usable page (including HTTP 200 cached pages with advisory authRequired).
      // Record advisory authRequired for UI visibility without interrupting pagination.
      if (page.authRequired) {
        authRequired = true;
        lastError = (
          page.authReason ??
          page.error ??
          'Upstream feed bridge requires re-authentication.'
        ).slice(0, MAX_ERROR_CHARS);
      }

      pagesFetched++;
      itemsSeen += page.items.length;

      const batchStats = this.ingestFullContentItems({
        vaultId,
        sourceId: source.id,
        items: page.items,
        dedup,
        collectionRouting: knowledge.collectionRouting,
        validCategoryIdsByLower,
        startingConsecutiveKnown: consecutiveKnown,
        ...(mode === 'incremental' ? { stopAtWatermark: this.incrementalWatermark } : {}),
      });

      insertedCount += batchStats.insertedCount;
      refilledCount += batchStats.refilledCount;
      autoSkippedCount += batchStats.autoSkippedCount;
      dedupedCount += batchStats.dedupedCount;
      consecutiveKnown = batchStats.consecutiveKnown;

      // Enforce strictly same-origin next_url before persisting or following.
      const nextIsSameOrigin =
        page.nextUrl !== null && isSameOriginUrl(source.urlOrQuery, page.nextUrl);
      const nextIsCycle = page.nextUrl !== null && visitedUrls.has(page.nextUrl);
      const validNextUrl = nextIsSameOrigin && !nextIsCycle ? page.nextUrl : null;

      if (mode === 'backfill') {
        currentBackfillNextUrl = validNextUrl;
        currentBackfillCompleted = validNextUrl === null && !authRequired ? 1 : 0;
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          incremental_next_url: currentIncrementalNextUrl,
          incremental_pending: currentIncrementalPending,
          source_url: source.urlOrQuery,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: authRequired ? 1 : 0,
          last_error: lastError,
        });
        if (!validNextUrl) break;
        nextPageUrl = validNextUrl;
      } else {
        // Incremental mode strictly preserves any in-progress backfill cursor.
        const fullPageAlreadyKnown =
          page.items.length > 0 &&
          batchStats.insertedCount === 0 &&
          batchStats.refilledCount === 0;
        const reachedKnownWatermark = fullPageAlreadyKnown || batchStats.watermarkReached;
        const reachedEndOfFeed = page.items.length === 0 || validNextUrl === null;

        if (reachedKnownWatermark || reachedEndOfFeed) {
          currentIncrementalNextUrl = null;
          currentIncrementalPending = 0;
          stoppedEarly = reachedKnownWatermark;
          latestCursorRow = this.upsertCursorRow({
            vault_id: vaultId,
            source_id: source.id,
            backfill_next_url: currentBackfillNextUrl,
            backfill_completed: currentBackfillCompleted,
            incremental_next_url: null,
            incremental_pending: 0,
            source_url: source.urlOrQuery,
            last_sync_at: this.now(),
            last_sync_mode: mode,
            auth_required: authRequired ? 1 : 0,
            last_error: lastError,
          });
          break;
        }

        // Still discovering new items before reaching known watermark: persist the
        // next page URL immediately so page cap, error, or auth pause resumes cleanly.
        currentIncrementalNextUrl = validNextUrl;
        currentIncrementalPending = 1;
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          incremental_next_url: currentIncrementalNextUrl,
          incremental_pending: 1,
          source_url: source.urlOrQuery,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: authRequired ? 1 : 0,
          last_error: lastError,
        });
        nextPageUrl = validNextUrl;
      }
    }

    // Privacy invariant: log IDs, mode, and counts only — NEVER item titles, URLs, excerpts, or HTML.
    this.logger?.info?.(
      {
        vaultId,
        sourceId: source.id,
        mode,
        pagesFetched,
        itemsSeen,
        insertedCount,
        refilledCount,
        autoSkippedCount,
        dedupedCount,
        stoppedEarly,
        authRequired,
        ok,
      },
      'vault import sync completed',
    );

    return {
      ok,
      vaultId,
      sourceId: source.id,
      mode,
      pagesFetched,
      itemsSeen,
      insertedCount,
      refilledCount,
      autoSkippedCount,
      dedupedCount,
      stoppedEarly,
      backfillCompleted: latestCursorRow.backfill_completed === 1,
      nextUrl:
        mode === 'backfill'
          ? latestCursorRow.backfill_next_url
          : latestCursorRow.incremental_next_url,
      authRequired,
      adminUrl,
      error: lastError,
      cursor: mapCursorRowToDto(latestCursorRow, adminMap),
    };
  }

  /**
   * Generic normalized JSON Feed 1.1 batch ingest feeding the exact same
   * SQLite triage queue and dedup ledger as live feed sync.
   */
  pushJsonFeed(
    vaultId: string,
    req: PushVaultImportsRequest,
  ): PushVaultImportsResponse {
    this.assertNotesVault(vaultId);

    const cfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);
    const sourceId = req.sourceId ?? 'manual-push';
    const feedDoc = req.feed ?? {
      version: req.version ?? 'https://jsonfeed.org/version/1.1',
      ...(req.title !== undefined ? { title: req.title } : {}),
      ...(req.home_page_url !== undefined ? { home_page_url: req.home_page_url } : {}),
      ...(req.next_url !== undefined ? { next_url: req.next_url } : {}),
      items: req.items ?? [],
    };

    if (!Array.isArray(feedDoc.items)) {
      throw new ImportTriageError('JSON Feed payload must include an "items" array.', 'bad_request', 400);
    }
    if (feedDoc.items.length > MAX_IMPORT_PUSH_ITEMS) {
      throw new ImportTriageError(
        `Push batch exceeds maximum of ${MAX_IMPORT_PUSH_ITEMS} items per request.`,
        'bad_request',
        400,
      );
    }

    const configuredSource = knowledge.sources.find((s) => s.id === sourceId);
    const syntheticSource: VaultKnowledgeSource = configuredSource ?? {
      id: sourceId,
      name:
        req.sourceName ??
        (typeof feedDoc.title === 'string' && feedDoc.title.trim()
          ? feedDoc.title.trim().slice(0, 160)
          : sourceId),
      kind: 'json_feed',
      urlOrQuery: 'https://import-push.local/feed.json',
      tier: 'triage',
      authority: 'commentary',
      maxItemsPerFetch: 50,
      enabled: true,
    };

    const baseUrl =
      typeof feedDoc.home_page_url === 'string' && /^https?:\/\//i.test(feedDoc.home_page_url.trim())
        ? feedDoc.home_page_url.trim()
        : undefined;

    const parsed = parseJsonFeed11(JSON.stringify(feedDoc), syntheticSource, {
      ...(baseUrl ? { baseUrl } : {}),
    });

    const receivedCount = feedDoc.items.length;
    const invalidCount = Math.max(0, receivedCount - parsed.items.length);

    const validCategoryIdsByLower = new Map<string, string>();
    for (const cat of knowledge.categories) {
      validCategoryIdsByLower.set(cat.id.toLowerCase(), cat.id);
    }

    const dedup = this.loadVaultDedupSets(vaultId, sourceId);
    const stats = this.ingestFullContentItems({
      vaultId,
      sourceId,
      items: parsed.items,
      dedup,
      collectionRouting: knowledge.collectionRouting,
      validCategoryIdsByLower,
      startingConsecutiveKnown: 0,
    });

    // Privacy invariant: log IDs and counts only — NEVER item titles, URLs, excerpts, or HTML.
    this.logger?.info?.(
      {
        vaultId,
        sourceId,
        receivedCount,
        insertedCount: stats.insertedCount,
        refilledCount: stats.refilledCount,
        autoSkippedCount: stats.autoSkippedCount,
        dedupedCount: stats.dedupedCount,
        invalidCount,
      },
      'vault import push ingested',
    );

    return {
      ok: true,
      vaultId,
      sourceId,
      receivedCount,
      insertedCount: stats.insertedCount,
      refilledCount: stats.refilledCount,
      autoSkippedCount: stats.autoSkippedCount,
      dedupedCount: stats.dedupedCount,
      invalidCount,
    };
  }

  /**
   * Lists paginated triage items with optional filters and returns vault-wide
   * facet counts (`byStatus`, `byCollection`, `byCategory`, `cursors`).
   */
  listImports(
    vaultId: string,
    query: ListVaultImportsQuery = {},
  ): ListVaultImportsResponse {
    this.assertNotesVault(vaultId);

    const limit = Math.max(1, Math.min(MAX_IMPORT_LIST_LIMIT, query.limit ?? DEFAULT_IMPORT_LIST_LIMIT));
    const offset = Math.max(0, query.offset ?? 0);

    const where = buildFilterWhereClauses(vaultId, query);

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM note_import_items WHERE ${where.sql}`)
      .get(...where.params) as { cnt: number };
    const total = countRow?.cnt ?? 0;

    const rows = this.db
      .prepare(
        `SELECT id, vault_id, source_id, external_id, canonical_url, collection_name,
                item_type, title, author, voteup_count, published_at, excerpt,
                CASE WHEN raw_html IS NOT NULL AND TRIM(raw_html) != '' THEN '1' ELSE NULL END AS raw_html,
                outbound_urls_json, status, proposed_category, chosen_category,
                confidence, reason, landed_path, needs_refetch, created_at, updated_at
           FROM note_import_items
          WHERE ${where.sql}
          ORDER BY updated_at DESC, created_at DESC, id DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...where.params, limit, offset) as NoteImportItemRow[];

    const byStatus: VaultImportStatusCounts = {
      pending: 0,
      approved: 0,
      imported: 0,
      skipped: 0,
      deleted_upstream: 0,
    };
    const statusRows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
           FROM note_import_items
          WHERE vault_id = ?
          GROUP BY status`,
      )
      .all(vaultId) as Array<{ status: VaultImportItemStatus; cnt: number }>;
    for (const r of statusRows) {
      if (Object.prototype.hasOwnProperty.call(byStatus, r.status)) {
        byStatus[r.status] = r.cnt;
      }
    }

    const byCollection: Record<string, number> = {};
    const collectionRows = this.db
      .prepare(
        `SELECT collection_name, COUNT(*) AS cnt
           FROM note_import_items
          WHERE vault_id = ? AND collection_name != ''
          GROUP BY collection_name
          ORDER BY cnt DESC, collection_name ASC`,
      )
      .all(vaultId) as Array<{ collection_name: string; cnt: number }>;
    for (const r of collectionRows) {
      if (!r.collection_name || isUnsafeConfigKey(r.collection_name)) continue;
      byCollection[r.collection_name] = r.cnt;
    }

    const byCategory: Record<string, number> = {};
    const categoryRows = this.db
      .prepare(
        `SELECT COALESCE(chosen_category, proposed_category, 'uncategorized') AS category_key,
                COUNT(*) AS cnt
           FROM note_import_items
          WHERE vault_id = ?
          GROUP BY category_key
          ORDER BY cnt DESC, category_key ASC`,
      )
      .all(vaultId) as Array<{ category_key: string; cnt: number }>;
    for (const r of categoryRows) {
      if (!r.category_key || isUnsafeConfigKey(r.category_key)) continue;
      byCategory[r.category_key] = r.cnt;
    }

    const cfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);
    const adminUrlBySourceId = new Map<string, string | null>();
    for (const s of knowledge.sources) {
      adminUrlBySourceId.set(s.id, s.adminUrl ?? null);
    }

    const cursorRows = this.db
      .prepare(
        `SELECT vault_id, source_id, backfill_next_url, backfill_completed,
                incremental_next_url, incremental_pending, source_url,
                last_sync_at, last_sync_mode, auth_required, last_error
           FROM note_import_cursors
          WHERE vault_id = ?
          ORDER BY source_id ASC`,
      )
      .all(vaultId) as NoteImportCursorRow[];

    const items = rows.map(mapImportRowToDto);

    return {
      vaultId,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
      items,
      byStatus,
      byCollection,
      byCategory,
      cursors: cursorRows.map((c) => mapCursorRowToDto(c, adminUrlBySourceId)),
    };
  }

  /**
   * Bulk-updates `status` (`pending` / `approved` / `skipped`), `restore`, and/or
   * `chosenCategory` by explicit item IDs or filtered selection.
   *
   * Safety & refusal rules:
   * - `imported` items are terminal and always refused (`already_imported`).
   * - `deleted_upstream` items cannot be approved or restored (`deleted_upstream`);
   *   they may only be dismissed to `skipped`.
   * - Items without `raw_html` (including purged `skipped` rows and restored
   *   `pending` rows awaiting refetch) cannot be approved (`content_purged`).
   * - Transitioning a purged `skipped` row to `pending` (or passing
   *   `restore: true`) sets `needs_refetch = 1` so the next sync/backfill/push
   *   refills `raw_html` rather than deduplicating it away.
   * - Transitioning to `skipped` automatically nulls `raw_html` and clears
   *   `needs_refetch`.
   */
  batchUpdateImports(
    vaultId: string,
    req: BatchUpdateVaultImportsRequest,
  ): BatchUpdateVaultImportsResponse {
    this.assertNotesVault(vaultId);

    const cfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);
    const validCategoryIds = new Set(knowledge.categories.map((c) => c.id));

    if (
      req.chosenCategory !== undefined &&
      req.chosenCategory !== null &&
      req.chosenCategory !== IMPORT_CATEGORY_SKIP &&
      !validCategoryIds.has(req.chosenCategory)
    ) {
      throw new ImportTriageError(
        `Unknown import category "${req.chosenCategory}". Configure it under knowledge.categories in vault.json first.`,
        'bad_request',
        400,
      );
    }

    const effectiveStatus: BatchUpdateImportStatus | undefined =
      req.restore === true
        ? 'pending'
        : (req.status ?? (req.chosenCategory === IMPORT_CATEGORY_SKIP ? 'skipped' : undefined));

    if (req.chosenCategory === IMPORT_CATEGORY_SKIP && effectiveStatus === 'approved') {
      throw new ImportTriageError(
        'Cannot set status to "approved" when chosenCategory is "skip".',
        'bad_request',
        400,
      );
    }

    interface CandidateRow {
      id: string;
      status: NoteImportItemStatusValue;
      proposed_category: string | null;
      chosen_category: string | null;
      has_raw_html: number;
    }

    const now = this.now();
    const updateRowStmt = this.db.prepare(
      `UPDATE note_import_items
          SET status = @status,
              chosen_category = @chosen_category,
              proposed_category = @proposed_category,
              raw_html = CASE WHEN @clear_html = 1 THEN NULL ELSE raw_html END,
              needs_refetch = @needs_refetch,
              updated_at = @updated_at
        WHERE vault_id = @vault_id AND id = @id`,
    );

    const runTx = this.db.transaction((): {
      updated: string[];
      refused: BatchUpdateVaultImportRefusal[];
    } => {
      const updated: string[] = [];
      const refused: BatchUpdateVaultImportRefusal[] = [];
      let candidates: Array<CandidateRow | { id: string; missing: true }>;

      if (req.ids && req.ids.length > 0) {
        const uniqueIds = Array.from(new Set(req.ids));
        const placeholders = uniqueIds.map(() => '?').join(', ');
        const fetched = this.db
          .prepare(
            `SELECT id, status, proposed_category, chosen_category,
                    CASE WHEN raw_html IS NOT NULL AND TRIM(raw_html) != '' THEN 1 ELSE 0 END AS has_raw_html
               FROM note_import_items
              WHERE vault_id = ? AND id IN (${placeholders})`,
          )
          .all(vaultId, ...uniqueIds) as CandidateRow[];
        const byId = new Map(fetched.map((r) => [r.id, r]));
        candidates = uniqueIds.map((requestedId) => byId.get(requestedId) ?? { id: requestedId, missing: true });
      } else {
        const filter: VaultImportSelectionFilter = req.filter ?? {};
        const built = buildFilterWhereClauses(vaultId, filter, {
          excludeImportedWhenStatusOmitted: true,
        });
        candidates = this.db
          .prepare(
            `SELECT id, status, proposed_category, chosen_category,
                    CASE WHEN raw_html IS NOT NULL AND TRIM(raw_html) != '' THEN 1 ELSE 0 END AS has_raw_html
               FROM note_import_items
              WHERE ${built.sql}
              ORDER BY updated_at DESC, created_at DESC, id DESC`,
          )
          .all(...built.params) as CandidateRow[];
      }

      for (const row of candidates) {
        if ('missing' in row) {
          refused.push({
            id: row.id,
            reason: 'not_found',
            message: 'Import item not found in this vault.',
          });
          continue;
        }

        const hasRawHtml = row.has_raw_html === 1;

        if (row.status === 'imported') {
          refused.push({
            id: row.id,
            reason: 'already_imported',
            message: 'Item has already been imported into the vault.',
          });
          continue;
        }

        if (row.status === 'deleted_upstream') {
          if (effectiveStatus !== 'skipped') {
            refused.push({
              id: row.id,
              reason: 'deleted_upstream',
              message: 'Item was deleted upstream and cannot be approved or restored.',
            });
            continue;
          }
          const nextChosen =
            req.chosenCategory !== undefined ? req.chosenCategory : row.chosen_category;
          updateRowStmt.run({
            vault_id: vaultId,
            id: row.id,
            status: 'skipped',
            chosen_category: nextChosen,
            proposed_category: row.proposed_category,
            clear_html: 1,
            needs_refetch: 0,
            updated_at: now,
          });
          updated.push(row.id);
          continue;
        }

        if (effectiveStatus === 'approved') {
          if (!hasRawHtml) {
            refused.push({
              id: row.id,
              reason: 'content_purged',
              message:
                'Full HTML content is unavailable or was purged; restore to pending and re-sync before approving.',
            });
            continue;
          }
          const nextChosen =
            req.chosenCategory !== undefined ? req.chosenCategory : row.chosen_category;
          updateRowStmt.run({
            vault_id: vaultId,
            id: row.id,
            status: 'approved',
            chosen_category: nextChosen,
            proposed_category: row.proposed_category,
            clear_html: 0,
            needs_refetch: 0,
            updated_at: now,
          });
          updated.push(row.id);
          continue;
        }

        if (effectiveStatus === 'pending') {
          const isRestore = row.status === 'skipped' || req.restore === true;
          const nextProposed =
            isRestore && row.proposed_category === IMPORT_CATEGORY_SKIP
              ? null
              : row.proposed_category;
          const nextChosen =
            req.chosenCategory !== undefined
              ? req.chosenCategory
              : isRestore && row.chosen_category === IMPORT_CATEGORY_SKIP
                ? null
                : row.chosen_category;
          updateRowStmt.run({
            vault_id: vaultId,
            id: row.id,
            status: 'pending',
            chosen_category: nextChosen,
            proposed_category: nextProposed,
            clear_html: 0,
            needs_refetch: hasRawHtml ? 0 : 1,
            updated_at: now,
          });
          updated.push(row.id);
          continue;
        }

        if (effectiveStatus === 'skipped') {
          const nextChosen =
            req.chosenCategory !== undefined ? req.chosenCategory : row.chosen_category;
          updateRowStmt.run({
            vault_id: vaultId,
            id: row.id,
            status: 'skipped',
            chosen_category: nextChosen,
            proposed_category: row.proposed_category,
            clear_html: 1,
            needs_refetch: 0,
            updated_at: now,
          });
          updated.push(row.id);
          continue;
        }

        // Category-only update (`effectiveStatus === undefined`) on pending/approved/skipped.
        const nextChosen =
          req.chosenCategory !== undefined ? req.chosenCategory : row.chosen_category;
        updateRowStmt.run({
          vault_id: vaultId,
          id: row.id,
          status: row.status,
          chosen_category: nextChosen,
          proposed_category: row.proposed_category,
          clear_html: 0,
          needs_refetch: row.status === 'pending' && !hasRawHtml ? 1 : 0,
          updated_at: now,
        });
        updated.push(row.id);
      }

      return { updated, refused };
    });

    const outcome = runTx();

    this.logger?.info?.(
      {
        vaultId,
        updatedCount: outcome.updated.length,
        refusedCount: outcome.refused.length,
        targetStatus: effectiveStatus ?? null,
        hasChosenCategory: req.chosenCategory !== undefined,
        selectionKind: req.ids ? 'ids' : 'filter',
      },
      'vault import items batch updated',
    );

    return {
      ok: true,
      vaultId,
      updatedCount: outcome.updated.length,
      updated: outcome.updated,
      refused: outcome.refused,
    };
  }

  /**
   * Marks an item as `'imported'` with its landed vault-relative path and
   * clears `raw_html` and `needs_refetch` so SQLite retains only lightweight
   * dedup metadata.
   *
   * Strictly conditional on `status = 'approved'` (and optional triage
   * snapshot `expectedChosenCategory` / `expectedProposedCategory`) so a
   * concurrent skip or recategorization during a materialization job is never
   * overwritten. Returns `false` when 0 rows matched.
   */
  markItemImported(
    vaultId: string,
    itemId: string,
    landedPath: string,
    opts?: {
      expectedChosenCategory?: string | null;
      expectedProposedCategory?: string | null;
    },
  ): boolean {
    this.assertNotesVault(vaultId);
    const whereClauses = ["vault_id = ?", "id = ?", "status = 'approved'"];
    const params: unknown[] = [landedPath, this.now(), vaultId, itemId];

    if (opts && Object.prototype.hasOwnProperty.call(opts, 'expectedChosenCategory')) {
      whereClauses.push('chosen_category IS ?');
      params.push(opts.expectedChosenCategory ?? null);
    }
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'expectedProposedCategory')) {
      whereClauses.push('proposed_category IS ?');
      params.push(opts.expectedProposedCategory ?? null);
    }

    const info = this.db
      .prepare(
        `UPDATE note_import_items
            SET status = 'imported',
                landed_path = ?,
                raw_html = NULL,
                needs_refetch = 0,
                updated_at = ?
          WHERE ${whereClauses.join(' AND ')}`,
      )
      .run(...params);
    return info.changes > 0;
  }
}
