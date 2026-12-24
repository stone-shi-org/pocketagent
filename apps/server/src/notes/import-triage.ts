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
 * - Incremental sync stops immediately once a full page or consecutive
 *   watermark hits already-known `external_id` / `canonical_url` rows (or
 *   already-clipped `note_knowledge_meta.source_url`), and NEVER overwrites an
 *   in-progress backfill cursor.
 * - Backfill sync saves `backfill_next_url` page-by-page so upstream
 *   `auth_required` pauses or restarts never lose cursor state or already
 *   fetched items.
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
export function extractHtmlHrefValuesLinear(html: string, maxLinks = MAX_OUTBOUND_URLS_PER_ITEM * 2): string[] {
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

interface DedupSets {
  existingByExternalId: Map<string, { id: string; status: NoteImportItemStatusValue }>;
  existingCanonicalUrls: Set<string>;
  clippedUrls: Set<string>;
}

interface IngestBatchStats {
  insertedCount: number;
  autoSkippedCount: number;
  dedupedCount: number;
  knownCount: number;
  consecutiveKnown: number;
}

export class NotesImportTriageService {
  private readonly db: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly notesFeedScout: NotesFeedScoutService;
  private readonly logger?: NotesImportTriageServiceOptions['logger'];
  private readonly now: () => number;
  private readonly incrementalWatermark: number;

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
    const existingByExternalId = new Map<string, { id: string; status: NoteImportItemStatusValue }>();
    const existingCanonicalUrls = new Set<string>();

    const rows = this.db
      .prepare(
        `SELECT id, source_id, external_id, canonical_url, status
           FROM note_import_items
          WHERE vault_id = ?`,
      )
      .all(vaultId) as Array<{
      id: string;
      source_id: string;
      external_id: string;
      canonical_url: string;
      status: NoteImportItemStatusValue;
    }>;

    for (const row of rows) {
      if (row.source_id === sourceId) {
        existingByExternalId.set(row.external_id, { id: row.id, status: row.status });
      }
      if (row.canonical_url) {
        const canonical = tryCanonicalizeFeedUrl(row.canonical_url);
        if (canonical) {
          for (const key of buildUrlDedupKeys(canonical)) {
            existingCanonicalUrls.add(key);
          }
        } else {
          existingCanonicalUrls.add(row.canonical_url.trim());
        }
      }
    }

    const clippedUrls = this.loadClippedSourceUrls(vaultId);
    return { existingByExternalId, existingCanonicalUrls, clippedUrls };
  }

  private getCursorRow(vaultId: string, sourceId: string): NoteImportCursorRow | null {
    const row = this.db
      .prepare(
        `SELECT vault_id, source_id, backfill_next_url, backfill_completed,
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
           last_sync_at, last_sync_mode, auth_required, last_error
         ) VALUES (
           @vault_id, @source_id, @backfill_next_url, @backfill_completed,
           @last_sync_at, @last_sync_mode, @auth_required, @last_error
         )
         ON CONFLICT (vault_id, source_id) DO UPDATE SET
           backfill_next_url = excluded.backfill_next_url,
           backfill_completed = excluded.backfill_completed,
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
         chosen_category, confidence, reason, landed_path, created_at, updated_at
       ) VALUES (
         @id, @vault_id, @source_id, @external_id, @canonical_url, @collection_name,
         @item_type, @title, @author, @voteup_count, @published_at, @excerpt,
         @raw_html, @outbound_urls_json, @status, @proposed_category,
         @chosen_category, @confidence, @reason, @landed_path, @created_at, @updated_at
       )`,
    );
    const markDeletedUpstreamStmt = this.db.prepare(
      `UPDATE note_import_items
          SET status = 'deleted_upstream',
              raw_html = NULL,
              updated_at = ?
        WHERE id = ? AND vault_id = ? AND status = 'pending'`,
    );

    const runTx = this.db.transaction((): IngestBatchStats => {
      let insertedCount = 0;
      let autoSkippedCount = 0;
      let dedupedCount = 0;
      let knownCount = 0;
      let consecutiveKnown = params.startingConsecutiveKnown;

      for (const item of params.items) {
        const externalId = (item.id || item.itemKey).trim().slice(0, MAX_EXTERNAL_ID_CHARS);
        if (!externalId) continue;

        const canonicalUrl = item.url.trim().slice(0, MAX_OUTBOUND_URL_CHARS);
        const urlDedupKeys = canonicalUrl ? buildUrlDedupKeys(canonicalUrl) : [];

        const existingExt = params.dedup.existingByExternalId.get(externalId);
        if (existingExt) {
          if (item.bridge?.deletedUpstream === true && existingExt.status === 'pending') {
            markDeletedUpstreamStmt.run(now, existingExt.id, params.vaultId);
            existingExt.status = 'deleted_upstream';
          }
          dedupedCount++;
          knownCount++;
          consecutiveKnown++;
          if (
            params.stopAtWatermark !== undefined &&
            consecutiveKnown >= params.stopAtWatermark
          ) {
            break;
          }
          continue;
        }

        const isKnownUrl = urlDedupKeys.some(
          (key) => params.dedup.existingCanonicalUrls.has(key) || params.dedup.clippedUrls.has(key),
        );
        if (isKnownUrl) {
          dedupedCount++;
          knownCount++;
          consecutiveKnown++;
          if (
            params.stopAtWatermark !== undefined &&
            consecutiveKnown >= params.stopAtWatermark
          ) {
            break;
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

        const resolvedHtml =
          item.rawHtml !== null
            ? item.rawHtml
            : item.contentText
              ? plainTextToSimpleHtml(item.contentText) || null
              : null;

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
          created_at: now,
          updated_at: now,
        });

        if (info.changes > 0) {
          insertedCount++;
          params.dedup.existingByExternalId.set(externalId, { id, status });
          for (const key of urlDedupKeys) {
            params.dedup.existingCanonicalUrls.add(key);
          }
        } else {
          dedupedCount++;
        }
      }

      return {
        insertedCount,
        autoSkippedCount,
        dedupedCount,
        knownCount,
        consecutiveKnown,
      };
    });

    return runTx();
  }

  /**
   * Syncs items from a configured `json_feed` or `rss` source into the durable
   * SQLite triage queue (`note_import_items`) and updates `note_import_cursors`.
   */
  async syncSource(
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

    const existingCursor = this.getCursorRow(vaultId, source.id);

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
    let currentBackfillCompleted: number =
      mode === 'backfill' && req.resetCursor
        ? 0
        : (existingCursor?.backfill_completed ?? 0);

    let nextPageUrl: string | undefined =
      mode === 'backfill' && !req.resetCursor && existingCursor?.backfill_next_url
        ? existingCursor.backfill_next_url
        : undefined;

    const dedup = this.loadVaultDedupSets(vaultId, source.id);
    const visitedUrls = new Set<string>();

    let pagesFetched = 0;
    let itemsSeen = 0;
    let insertedCount = 0;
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
          currentBackfillCompleted = 1;
          latestCursorRow = this.upsertCursorRow({
            vault_id: vaultId,
            source_id: source.id,
            backfill_next_url: null,
            backfill_completed: 1,
            last_sync_at: this.now(),
            last_sync_mode: mode,
            auth_required: 0,
            last_error: null,
          });
        }
        break;
      }
      visitedUrls.add(targetUrl);

      const page = await this.notesFeedScout.fetchFullContentSource(
        vaultId,
        source,
        nextPageUrl !== undefined ? { pageUrl: nextPageUrl } : {},
      );

      if (!page.ok) {
        ok = false;
        authRequired = page.authRequired;
        lastError = (page.error ?? page.authReason ?? 'Feed sync failed.').slice(0, MAX_ERROR_CHARS);
        // Preserve `currentBackfillNextUrl` and `currentBackfillCompleted` so
        // auth pauses or transient failures resume cleanly from the failed page.
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: page.authRequired ? 1 : 0,
          last_error: lastError,
        });
        break;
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
      autoSkippedCount += batchStats.autoSkippedCount;
      dedupedCount += batchStats.dedupedCount;
      consecutiveKnown = batchStats.consecutiveKnown;

      if (page.authRequired) {
        ok = false;
        authRequired = true;
        lastError = (
          page.authReason ??
          page.error ??
          'Upstream feed bridge requires re-authentication.'
        ).slice(0, MAX_ERROR_CHARS);
        if (mode === 'backfill') {
          if (page.nextUrl && !visitedUrls.has(page.nextUrl)) {
            currentBackfillNextUrl = page.nextUrl;
          }
          // Do not mark backfill completed while upstream requires re-login.
          currentBackfillCompleted = 0;
        }
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: 1,
          last_error: lastError,
        });
        break;
      }

      const nextIsCycle = page.nextUrl !== null && visitedUrls.has(page.nextUrl);
      const validNextUrl = nextIsCycle ? null : page.nextUrl;

      if (mode === 'backfill') {
        currentBackfillNextUrl = validNextUrl;
        currentBackfillCompleted = validNextUrl === null ? 1 : 0;
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: 0,
          last_error: null,
        });
        if (!validNextUrl) break;
        nextPageUrl = validNextUrl;
      } else {
        // Incremental mode strictly preserves any in-progress backfill cursor.
        latestCursorRow = this.upsertCursorRow({
          vault_id: vaultId,
          source_id: source.id,
          backfill_next_url: currentBackfillNextUrl,
          backfill_completed: currentBackfillCompleted,
          last_sync_at: this.now(),
          last_sync_mode: mode,
          auth_required: 0,
          last_error: null,
        });

        const fullPageAlreadyKnown = page.items.length > 0 && batchStats.insertedCount === 0;
        const watermarkHit = consecutiveKnown >= this.incrementalWatermark;
        if (page.items.length === 0 || fullPageAlreadyKnown || watermarkHit) {
          stoppedEarly = fullPageAlreadyKnown || watermarkHit;
          break;
        }
        if (!validNextUrl) break;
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
      autoSkippedCount,
      dedupedCount,
      stoppedEarly,
      backfillCompleted: latestCursorRow.backfill_completed === 1,
      nextUrl: latestCursorRow.backfill_next_url,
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
      name: req.sourceName ?? (typeof feedDoc.title === 'string' && feedDoc.title.trim() ? feedDoc.title.trim().slice(0, 160) : sourceId),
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
                CASE WHEN raw_html IS NOT NULL AND raw_html != '' THEN '1' ELSE NULL END AS raw_html,
                outbound_urls_json, status, proposed_category, chosen_category,
                confidence, reason, landed_path, created_at, updated_at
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
   * Bulk-updates `status` (`pending` / `approved` / `skipped`) and/or
   * `chosenCategory` by explicit item IDs or filtered selection.
   * Automatically clears `raw_html` when transitioning to `'skipped'`.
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

    const effectiveStatus =
      req.status ?? (req.chosenCategory === IMPORT_CATEGORY_SKIP ? 'skipped' : undefined);

    if (req.chosenCategory === IMPORT_CATEGORY_SKIP && effectiveStatus === 'approved') {
      throw new ImportTriageError(
        'Cannot set status to "approved" when chosenCategory is "skip".',
        'bad_request',
        400,
      );
    }

    const setClauses: string[] = ['updated_at = ?'];
    const setParams: unknown[] = [this.now()];

    if (effectiveStatus !== undefined) {
      setClauses.push('status = ?');
      setParams.push(effectiveStatus);
      if (effectiveStatus === 'skipped') {
        setClauses.push('raw_html = NULL');
      }
    }
    if (req.chosenCategory !== undefined) {
      setClauses.push('chosen_category = ?');
      setParams.push(req.chosenCategory);
    }

    let whereSql: string;
    let whereParams: unknown[];

    if (req.ids && req.ids.length > 0) {
      const uniqueIds = Array.from(new Set(req.ids));
      const placeholders = uniqueIds.map(() => '?').join(', ');
      whereSql = `vault_id = ? AND status != 'imported' AND id IN (${placeholders})`;
      whereParams = [vaultId, ...uniqueIds];
    } else {
      const filter: VaultImportSelectionFilter = req.filter ?? {};
      const built = buildFilterWhereClauses(vaultId, filter, {
        excludeImportedWhenStatusOmitted: true,
      });
      whereSql =
        filter.status === 'imported'
          ? `${built.sql} AND status != 'imported'`
          : built.sql;
      whereParams = built.params;
    }

    const info = this.db
      .prepare(`UPDATE note_import_items SET ${setClauses.join(', ')} WHERE ${whereSql}`)
      .run(...setParams, ...whereParams);

    this.logger?.info?.(
      {
        vaultId,
        updatedCount: info.changes,
        targetStatus: effectiveStatus ?? null,
        hasChosenCategory: req.chosenCategory !== undefined,
        selectionKind: req.ids ? 'ids' : 'filter',
      },
      'vault import items batch updated',
    );

    return {
      ok: true,
      vaultId,
      updatedCount: info.changes,
    };
  }

  /**
   * Marks an item as `'imported'` with its landed vault-relative path and
   * clears `raw_html` so SQLite retains only lightweight dedup metadata.
   */
  markItemImported(vaultId: string, itemId: string, landedPath: string): boolean {
    this.assertNotesVault(vaultId);
    const info = this.db
      .prepare(
        `UPDATE note_import_items
            SET status = 'imported',
                landed_path = ?,
                raw_html = NULL,
                updated_at = ?
          WHERE vault_id = ? AND id = ?`,
      )
      .run(landedPath, this.now(), vaultId, itemId);
    return info.changes > 0;
  }
}
