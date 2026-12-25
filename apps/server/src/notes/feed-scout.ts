import crypto from 'node:crypto';
import {
  MAX_FEED_TEST_ITEMS,
  MAX_MARK_FEED_SEEN_TITLE_CHARS,
  MAX_MARK_FEED_SEEN_URL_CHARS,
  normalizeVaultKnowledgeConfig,
  type FetchVaultFeedsRequest,
  type FetchVaultFeedsResponse,
  type MarkVaultFeedsSeenRequest,
  type MarkVaultFeedsSeenResponse,
  type TestVaultFeedRequest,
  type TestVaultFeedResponse,
  type VaultFeedGroupedItems,
  type VaultFeedItem,
  type VaultFeedSourceError,
  type VaultKnowledgeSource,
  type VaultKnowledgeSourceAuthority,
  type VaultKnowledgeSourceKind,
  type VaultKnowledgeSourceTier,
} from '@pocketagent/protocol';
import {
  listNoteFeedSeenForVault,
  upsertNoteFeedSeen,
  type Db,
  type NoteFeedSeenRow,
} from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import {
  DEFAULT_SAFE_FETCH_MAX_BYTES,
  DEFAULT_SAFE_FETCH_TIMEOUT_MS,
  SafeFetchError,
  normalizeTrustedOrigin,
  safeFetch,
  type SafeFetchDnsLookup,
  type SafeFetchOptions,
  type SafeFetchResponse,
} from '../net/safe-fetch.js';
import { canonicalizeClipUrl, parseArxivUrl } from './clipper.js';
import {
  extractValidFeedOrigin,
  type NotesFeedSecretStore,
} from './feed-secrets.js';
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-331 (Notes Knowledge Studio, Phase 5): Deterministic, SSRF-safe feed
 * scout engine supporting RSS 2.0, Atom 1.0, Hugging Face Daily Papers JSON,
 * arXiv Atom API, and Hacker News Algolia Search.
 *
 * Design & security invariants:
 * - Every outbound request runs strictly through `net/safe-fetch.ts` (scheme
 *   allowlist, DNS+IP public-only validation, IP pinning, manual redirect
 *   re-validation, total deadline, and streaming wire + decompressed byte caps).
 * - XML parsing is implemented as a zero-dependency, linear-time, depth- and
 *   node-bounded scanner that rejects DOCTYPE internal subsets, external
 *   SYSTEM/PUBLIC DTDs, and ENTITY declarations (XXE / Billion Laughs safe)
 *   and never expands custom entities.
 * - Bounded concurrency (default 3 in-flight fetches per request) with strict
 *   per-source error isolation so one dead or hostile feed never breaks healthy
 *   sources.
 * - Deduplicates against both `note_feed_seen` and already-clipped
 *   `note_knowledge_meta.source_url` using the shared `canonicalizeClipUrl`
 *   canonicalizer (plus versionless arXiv ID normalization).
 * - Strictly separated from LLM wiki compilation: never writes vault files and
 *   never logs fetched titles, URLs, or summaries.
 */

export const DEFAULT_FEED_SCOUT_CONCURRENCY = 3;
export const DEFAULT_FEED_SCOUT_TIMEOUT_MS = DEFAULT_SAFE_FETCH_TIMEOUT_MS;
export const DEFAULT_HN_MIN_POINTS = 50;
export const MAX_FEED_TITLE_CHARS = 300;
export const MAX_FEED_SUMMARY_CHARS = 600;
export const MAX_FEED_ITEM_KEY_CHARS = 512;
export const MAX_FEED_AUTHORS = 12;
export const MAX_FEED_FULL_HTML_CHARS = 256 * 1024;
/**
 * PA-340: Wire and decompressed byte cap for full-content paginated feed reads
 * (`fetchFullContentSource`). Digest reads (`fetchVaultFeeds`, `testVaultFeed`)
 * keep the tighter 2 MiB `DEFAULT_SAFE_FETCH_MAX_BYTES` cap, while full-content
 * JSON Feed 1.1 / RSS `<content:encoded>` pages (e.g. 25-50 long articles) can
 * legitimately exceed 2 MiB. Strictly bounded to protect against OOM / zip bombs.
 */
export const FULL_CONTENT_FEED_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_FEED_JSON_ITEMS = 500;
export const MAX_FEED_ITEM_TAGS = 32;
export const MAX_FEED_ITEM_ATTACHMENTS = 32;
export const MAX_FEED_TAG_CHARS = 120;
const MAX_FEED_CONTROL_URL_CHARS = 4_096;
const MAX_AUTH_ERROR_JSON_BYTES = 4_096;
const URL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

/**
 * Bounded raw character budgets scanned before HTML stripping & entity decoding.
 * Summaries are truncated to 600 chars and titles to 300 chars, so scanning a
 * bounded prefix (on top of the linear O(N) stripper) guarantees fast,
 * constant-bounded work even on 2 MiB CDATA descriptions.
 */
const MAX_SUMMARY_CLEAN_INPUT_CHARS = 16_384;
const MAX_TITLE_CLEAN_INPUT_CHARS = 4_096;
const MAX_ISO_DATE_INPUT_CHARS = 128;

const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 50_000;
const MAX_XML_TAG_NAME_LEN = 256;
const MAX_XML_ATTRS_PER_TAG = 128;
const MAX_XML_DOCTYPE_LEN = 8_192;
const HF_DAILY_PAPERS_API_BASE = 'https://huggingface.co/api/daily_papers';
const ARXIV_API_BASE = 'https://export.arxiv.org/api/query';
const HN_ALGOLIA_API_BASE = 'https://hn.algolia.com/api/v1/search_by_date';

const XML_TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9._:-]*$/;
const HTML_BLOCK_TAGS: ReadonlySet<string> = new Set([
  'p',
  'div',
  'br',
  'hr',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'td',
  'th',
  'blockquote',
  'pre',
  'section',
  'article',
  'header',
  'footer',
]);
const HTML_RAWTEXT_DROP_TAGS: ReadonlySet<string> = new Set(['script', 'style', 'noscript']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ARXIV_FIELD_OR_OP_RE = /\b(?:cat|ti|au|abs|co|jr|rn|id|all):|\b(?:AND|OR|ANDNOT)\b/;
const ARXIV_CATEGORY_TOKEN_RE = /^[a-z-]+(?:\.[a-zA-Z-]+)?$/;

const XML_CORE_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const HTML_EXTRA_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  times: '\u00D7',
  middot: '\u00B7',
  bull: '\u2022',
  laquo: '\u00AB',
  raquo: '\u00BB',
  deg: '\u00B0',
  plusmn: '\u00B1',
  rarr: '\u2192',
  larr: '\u2190',
  apos: "'",
};

export type FeedScoutErrorCode =
  | 'invalid_source'
  | 'xxe_rejected'
  | 'malformed_feed'
  | 'blocked_url'
  | 'timeout'
  | 'response_too_large'
  | 'auth_required'
  | 'fetch_failed';

export class FeedScoutError extends Error {
  override readonly name = 'FeedScoutError';
  constructor(
    message: string,
    readonly code: FeedScoutErrorCode,
    readonly statusCode = 422,
  ) {
    super(message);
  }
}

export interface FeedAttachment {
  url: string;
  mimeType: string | null;
  title: string | null;
  sizeInBytes: number | null;
  durationInSeconds: number | null;
}

export interface FeedBridgeMetadata {
  collectionId?: string;
  collectionName?: string;
  itemType?: string;
  voteupCount?: number;
  savedAt?: string | null;
  deletedUpstream?: boolean;
}

export interface FullContentFeedItem {
  sourceId: string;
  sourceName: string;
  sourceKind: VaultKnowledgeSourceKind;
  tier: VaultKnowledgeSourceTier;
  authority: VaultKnowledgeSourceAuthority;
  /** Stable external identifier (`id` in JSON Feed 1.1, `guid`/`id` in RSS/Atom, or fallback key). */
  id: string;
  /** Stable deduplication key aligned with `VaultFeedItem.itemKey`. */
  itemKey: string;
  title: string;
  /** Canonicalized primary URL. */
  url: string;
  /** Optional canonicalized `external_url` (JSON Feed 1.1). */
  externalUrl: string | null;
  /** Bounded full HTML content (`content_html`, `<content:encoded>`, `<content>`), or `null` if absent. */
  rawHtml: string | null;
  /** True when `rawHtml` exceeded the configured per-item character cap and was truncated. */
  rawHtmlTruncated: boolean;
  /** Bounded plain-text content (`content_text`) when provided separately by JSON Feed 1.1. */
  contentText: string | null;
  /** Short plain-text digest summary (strictly capped at `MAX_FEED_SUMMARY_CHARS`). */
  summary: string;
  publishedAt: string | null;
  modifiedAt: string | null;
  authors: string[];
  tags: string[];
  attachments: FeedAttachment[];
  bridge?: FeedBridgeMetadata;
  arxivId?: string | null;
  pdfUrl?: string | null;
}

export interface ParsedFullContentFeed {
  title: string | null;
  homePageUrl: string | null;
  nextUrl: string | null;
  authRequired: boolean;
  authReason: string | null;
  items: FullContentFeedItem[];
}

export interface FetchFullContentFeedOptions {
  /** Optional explicit page URL (e.g. saved `nextUrl` pagination cursor). Must match the source's origin. Defaults to `source.urlOrQuery`. */
  pageUrl?: string;
  /** Maximum per-item `rawHtml` / `contentText` characters (default `MAX_FEED_FULL_HTML_CHARS`). */
  maxHtmlChars?: number;
  /** Optional wire/decompressed response byte cap override (clamped to `[1, fullContentMaxBytes]`, default `FULL_CONTENT_FEED_MAX_BYTES` = 16 MiB). */
  maxBytes?: number;
  /** Optional recency cutoff in epoch ms; items with a known `publishedAt` older than this are omitted. */
  sinceCutoffMs?: number | null;
}

export interface FetchFullContentFeedResult {
  ok: boolean;
  sourceId: string;
  sourceName: string;
  sourceKind: VaultKnowledgeSourceKind;
  finalUrl: string | null;
  feedTitle: string | null;
  homePageUrl: string | null;
  nextUrl: string | null;
  items: FullContentFeedItem[];
  authRequired: boolean;
  authReason: string | null;
  adminUrl: string | null;
  error: string | null;
}

export interface NotesFeedScoutServiceOptions {
  db: Db;
  docWorkspaces: DocWorkspaceService;
  notesVaultConfig: NotesVaultConfigService;
  /** PA-340: Optional encrypted per-source bearer token store (`note_feed_source_secrets`). */
  feedSecrets?: NotesFeedSecretStore;
  /** PA-340: Optional operator-configured exact `scheme://host[:port]` trusted feed origins. */
  trustedOrigins?: ReadonlySet<string> | readonly string[];
  logger?: {
    debug?: (obj: object, msg?: string) => void;
    info?: (obj: object, msg?: string) => void;
    warn: (obj: object, msg?: string) => void;
  };
  now?: () => number;
  safeFetchImpl?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  dnsLookup?: SafeFetchDnsLookup;
  fetchTimeoutMs?: number;
  /** Wire/decompressed byte cap for full-content feed pages (default `FULL_CONTENT_FEED_MAX_BYTES` = 16 MiB). */
  fullContentMaxBytes?: number;
  maxConcurrency?: number;
}

export interface XmlElement {
  name: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Direct text children (already XML-entity-decoded for non-CDATA nodes). */
  directText: string;
  /** True when any direct text node came from a `<![CDATA[...]]>` section. */
  hasCdata: boolean;
  /** Byte/char offset immediately after the opening tag `>` (in BOM-stripped XML source). */
  innerStart?: number;
  /** Byte/char offset of the matching closing tag `</...>` (in BOM-stripped XML source). */
  innerEnd?: number;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isHtmlTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 45 /* '-' */ || code === 58 /* ':' */;
}

/** Strips trailing arXiv version suffix (`2501.12345v2` -> `2501.12345`) in O(1) trailing chars. */
export function stripArxivVersion(arxivId: string): string {
  const trimmed = arxivId.trim();
  let pos = trimmed.length;
  while (pos > 0 && isAsciiDigit(trimmed.charCodeAt(pos - 1))) {
    pos--;
  }
  if (pos < trimmed.length && pos > 0) {
    const prev = trimmed.charCodeAt(pos - 1);
    if (prev === 118 /* 'v' */ || prev === 86 /* 'V' */) {
      return trimmed.slice(0, pos - 1);
    }
  }
  return trimmed;
}

/**
 * Resolves an optional relative link against `baseUrl` and canonicalizes it
 * using the exact same `canonicalizeClipUrl` helper from `notes/clipper.ts`.
 * Returns `null` for non-http(s) or malformed URLs (refusing `javascript:`,
 * `data:`, `file:`, etc.).
 */
export function tryCanonicalizeFeedUrl(rawUrl: string, baseUrl?: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (baseUrl && !/^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:/.test(trimmed.slice(0, 40))) {
    try {
      candidate = new URL(trimmed, baseUrl).toString();
    } catch {
      return null;
    }
  }
  try {
    return canonicalizeClipUrl(candidate);
  } catch {
    return null;
  }
}

/**
 * PA-340: Validates an `http://` or `https://` feed control URL (`next_url`,
 * `<link rel="next">`, `home_page_url`, `attachments[].url`), preserving query
 * parameters (such as pagination cursors) while strictly refusing non-`http(s)`
 * schemes, control characters, oversized values, and embedded credentials.
 */
export function tryValidateHttpFeedUrl(rawUrl: unknown, baseUrl?: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_FEED_CONTROL_URL_CHARS || URL_CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  return parsed.toString();
}

/**
 * Produces all canonical URL keys for deduplication: always includes the
 * canonicalized URL, plus the versionless arXiv abstract URL when the link
 * points to an arXiv paper (`v1`/`v2` PDF/abs/html variants all match).
 */
export function buildUrlDedupKeys(canonicalUrl: string): string[] {
  const keys = [canonicalUrl];
  const arxiv = parseArxivUrl(canonicalUrl);
  if (arxiv) {
    const baseId = stripArxivVersion(arxiv.arxivId);
    const versionless = `https://arxiv.org/abs/${baseId}`;
    if (versionless !== canonicalUrl) {
      keys.push(versionless);
    }
  }
  return keys;
}

function decodeNumericCodePoint(cp: number): string | null {
  if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff) return null;
  if (cp >= 0xd800 && cp <= 0xdfff) return null;
  // Reject non-whitespace C0 control characters.
  if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return null;
  try {
    return String.fromCodePoint(cp);
  } catch {
    return null;
  }
}

/**
 * Single-pass entity decoder that never expands custom/external XML entities
 * and never double-decodes `&amp;lt;` into `<`.
 */
export function decodeHtmlAndXmlEntities(
  text: string,
  opts?: { includeCoreXml?: boolean; includeHtmlExtras?: boolean },
): string {
  const includeCoreXml = opts?.includeCoreXml ?? true;
  const includeHtmlExtras = opts?.includeHtmlExtras ?? true;
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,15}));/g, (match, dec, hex, name) => {
    if (dec !== undefined) {
      const ch = decodeNumericCodePoint(Number.parseInt(dec, 10));
      return ch ?? match;
    }
    if (hex !== undefined) {
      const ch = decodeNumericCodePoint(Number.parseInt(hex, 16));
      return ch ?? match;
    }
    if (name !== undefined) {
      const lower = name.toLowerCase();
      if (includeCoreXml && Object.prototype.hasOwnProperty.call(XML_CORE_ENTITIES, lower)) {
        return XML_CORE_ENTITIES[lower]!;
      }
      if (includeHtmlExtras && Object.prototype.hasOwnProperty.call(HTML_EXTRA_ENTITIES, lower)) {
        return HTML_EXTRA_ENTITIES[lower]!;
      }
    }
    // Unknown / custom entity (e.g. `&xxe;`): never resolve or expand.
    return match;
  });
}

function decodeXmlOnlyEntities(text: string): string {
  return decodeHtmlAndXmlEntities(text, { includeCoreXml: true, includeHtmlExtras: false });
}

function collapseWhitespace(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}\u2026`;
}

function findRawtextClosingTagEnd(raw: string, start: number, tagNameLower: string): number {
  const len = raw.length;
  const tagLen = tagNameLower.length;
  let pos = start;
  while (pos < len) {
    const idx = raw.indexOf('</', pos);
    if (idx === -1) return -1;
    const nameStart = idx + 2;
    const nameEnd = nameStart + tagLen;
    if (nameEnd <= len && raw.slice(nameStart, nameEnd).toLowerCase() === tagNameLower) {
      let scan = nameEnd;
      while (scan < len && isAsciiWs(raw.charCodeAt(scan))) scan++;
      if (scan < len && raw.charCodeAt(scan) === 62 /* '>' */) {
        return scan + 1;
      }
    }
    pos = idx + 2;
  }
  return -1;
}

/**
 * Strictly O(N) single-pass HTML tag & script/style/noscript stripper using
 * monotonic `indexOf`/char-code scanning (zero regex backtracking).
 *
 * - Drops `<script>`, `<style>`, and `<noscript>` blocks (and stops at EOF if
 *   unclosed so repeated unclosed `<script>` tags never rescan).
 * - Strips HTML comments `<!-- ... -->` (stopping at EOF if unclosed).
 * - Replaces block-level tags with spaces when `blockAsSpace` is true and
 *   strips inline tags cleanly without splitting adjacent words.
 * - Preserves bare math inequalities such as `O(n) < O(n^2)` where `<` is not
 *   immediately followed by an HTML tag name.
 */
export function stripHtmlTagsLinear(raw: string, opts?: { blockAsSpace?: boolean }): string {
  if (!raw || !raw.includes('<')) return raw;
  const blockAsSpace = opts?.blockAsSpace ?? true;
  const len = raw.length;
  const out: string[] = [];
  let i = 0;

  while (i < len) {
    const lt = raw.indexOf('<', i);
    if (lt === -1) {
      out.push(raw.slice(i));
      break;
    }
    if (lt > i) {
      out.push(raw.slice(i, lt));
    }

    // HTML comment: <!-- ... -->
    if (raw.startsWith('<!--', lt)) {
      const end = raw.indexOf('-->', lt + 4);
      if (end === -1) {
        break;
      }
      i = end + 3;
      continue;
    }

    let pos = lt + 1;
    let isClosing = false;
    if (pos < len && raw.charCodeAt(pos) === 47 /* '/' */) {
      isClosing = true;
      pos++;
    }

    if (pos >= len || !isAsciiLetter(raw.charCodeAt(pos))) {
      out.push('<');
      i = lt + 1;
      continue;
    }

    const nameStart = pos;
    pos++;
    while (pos < len && isHtmlTagNameChar(raw.charCodeAt(pos))) {
      pos++;
    }
    const tagNameLower = raw.slice(nameStart, pos).toLowerCase();

    if (pos < len) {
      const afterName = raw.charCodeAt(pos);
      if (!isAsciiWs(afterName) && afterName !== 47 /* '/' */ && afterName !== 62 /* '>' */) {
        out.push(raw.slice(lt, pos));
        i = pos;
        continue;
      }
    }

    // Scan forward monotonically to closing `>` while respecting attribute quotes.
    // Abort on another unquoted `<` or EOF so every character is scanned once.
    let quote = 0;
    let tagEnd = -1;
    let abortedAtLt = -1;

    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (quote !== 0) {
        if (ch === quote) quote = 0;
        pos++;
        continue;
      }
      if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
        quote = ch;
        pos++;
        continue;
      }
      if (ch === 62 /* '>' */) {
        tagEnd = pos;
        break;
      }
      if (ch === 60 /* '<' */) {
        abortedAtLt = pos;
        break;
      }
      pos++;
    }

    if (tagEnd === -1) {
      if (abortedAtLt !== -1) {
        out.push(raw.slice(lt, abortedAtLt));
        i = abortedAtLt;
        continue;
      }
      out.push(raw.slice(lt));
      break;
    }

    const selfClosing = raw.charCodeAt(tagEnd - 1) === 47 /* '/' */;
    if (!isClosing && !selfClosing && HTML_RAWTEXT_DROP_TAGS.has(tagNameLower)) {
      const closeEnd = findRawtextClosingTagEnd(raw, tagEnd + 1, tagNameLower);
      out.push(' ');
      if (closeEnd === -1) {
        break;
      }
      i = closeEnd;
      continue;
    }

    if (blockAsSpace && HTML_BLOCK_TAGS.has(tagNameLower)) {
      out.push(' ');
    }
    i = tagEnd + 1;
  }

  return out.join('');
}

export function cleanHtmlToPlainText(raw: string, maxChars: number): string {
  if (!raw) return '';
  const inputBudget = Math.max(MAX_SUMMARY_CLEAN_INPUT_CHARS, maxChars * 16);
  const bounded = raw.length > inputBudget ? raw.slice(0, inputBudget) : raw;
  const stripped = stripHtmlTagsLinear(bounded, { blockAsSpace: true });
  const decoded = decodeHtmlAndXmlEntities(stripped, { includeCoreXml: true, includeHtmlExtras: true });
  return truncateText(collapseWhitespace(decoded), maxChars);
}

export function cleanTitleText(raw: string, opts?: { isHtml?: boolean }): string {
  if (!raw) return '';
  const bounded = raw.length > MAX_TITLE_CLEAN_INPUT_CHARS ? raw.slice(0, MAX_TITLE_CLEAN_INPUT_CHARS) : raw;
  if (opts?.isHtml) {
    return cleanHtmlToPlainText(bounded, MAX_FEED_TITLE_CHARS);
  }
  const stripped = stripHtmlTagsLinear(bounded, { blockAsSpace: false });
  // Decode HTML extra named entities (`&mdash;`, `&rsquo;`, `&nbsp;`, ...) without
  // re-decoding already-decoded core XML entities (`&lt;`, `&gt;`, `&amp;`).
  const decoded = decodeHtmlAndXmlEntities(stripped, { includeCoreXml: false, includeHtmlExtras: true });
  return truncateText(collapseWhitespace(decoded), MAX_FEED_TITLE_CHARS);
}

function normalizeIsoTimestamp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ISO_DATE_INPUT_CHARS) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function localTagName(rawName: string): string {
  const idx = rawName.indexOf(':');
  return (idx >= 0 ? rawName.slice(idx + 1) : rawName).toLowerCase();
}

/**
 * Scans an XML `<!DOCTYPE ...>` construct starting at `start` (pointing at `<`).
 * Always rejects internal subsets (`[...]`), `SYSTEM`, `PUBLIC`, or `<!ENTITY`
 * declarations to guarantee XXE and Billion Laughs safety.
 */
function scanDoctypeOrThrow(src: string, start: number): number {
  let i = start + 9; // after `<!DOCTYPE`
  const maxEnd = Math.min(src.length, start + MAX_XML_DOCTYPE_LEN);
  let quote = 0;
  const bodyStart = i;

  while (i < maxEnd) {
    const ch = src.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
      i++;
      continue;
    }
    if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === 91 /* '[' */) {
      // Any DOCTYPE internal subset (`[...]`) is immediately rejected as XXE/entity-expansion risk.
      throw new FeedScoutError(
        'Rejected XML feed containing forbidden DOCTYPE/ENTITY declaration.',
        'xxe_rejected',
        422,
      );
    }
    if (ch === 62 /* '>' */) {
      const inner = src.slice(bodyStart, i);
      if (
        /\b(?:SYSTEM|PUBLIC)\b/i.test(inner) ||
        /<!(?:ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i.test(inner)
      ) {
        throw new FeedScoutError(
          'Rejected XML feed containing forbidden DOCTYPE/ENTITY declaration.',
          'xxe_rejected',
          422,
        );
      }
      return i + 1;
    }
    i++;
  }
  throw new FeedScoutError('Malformed XML feed: unclosed or oversized DOCTYPE declaration.', 'malformed_feed', 422);
}

/**
 * Linear-time, zero-dependency, XXE-safe XML parser for RSS 2.0 / Atom 1.0 /
 * arXiv Atom feeds. Rejects external/internal DTD entity declarations, unclosed
 * or mismatched tags, excessive nesting depth, and excessive node counts.
 */
export function parseXmlSafe(rawXml: string): XmlElement {
  const src = rawXml.charCodeAt(0) === 0xfeff ? rawXml.slice(1) : rawXml;
  if (!src.trim()) {
    throw new FeedScoutError('Malformed XML feed: response body is empty.', 'malformed_feed', 422);
  }

  const stack: XmlElement[] = [];
  const roots: XmlElement[] = [];
  let nodeCount = 0;
  let i = 0;
  const len = src.length;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      const tail = src.slice(i);
      if (stack.length > 0) {
        stack[stack.length - 1]!.directText += decodeXmlOnlyEntities(tail);
      } else if (tail.trim().length > 0) {
        throw new FeedScoutError('Malformed XML feed: unexpected text outside root element.', 'malformed_feed', 422);
      }
      break;
    }

    if (lt > i) {
      const chunk = src.slice(i, lt);
      if (stack.length > 0) {
        stack[stack.length - 1]!.directText += decodeXmlOnlyEntities(chunk);
      } else if (chunk.trim().length > 0) {
        throw new FeedScoutError('Malformed XML feed: unexpected text outside root element.', 'malformed_feed', 422);
      }
    }

    // Comment: <!-- ... -->
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) {
        throw new FeedScoutError('Malformed XML feed: unclosed comment.', 'malformed_feed', 422);
      }
      i = end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) {
        throw new FeedScoutError('Malformed XML feed: unclosed CDATA section.', 'malformed_feed', 422);
      }
      if (stack.length === 0) {
        throw new FeedScoutError('Malformed XML feed: CDATA outside root element.', 'malformed_feed', 422);
      }
      const top = stack[stack.length - 1]!;
      top.directText += src.slice(lt + 9, end);
      top.hasCdata = true;
      i = end + 3;
      continue;
    }

    // Processing instruction: <? ... ?>
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) {
        throw new FeedScoutError('Malformed XML feed: unclosed processing instruction.', 'malformed_feed', 422);
      }
      i = end + 2;
      continue;
    }

    // Declaration: <!DOCTYPE ...> / <!ENTITY ...> / etc.
    if (src.startsWith('<!', lt)) {
      const upperPrefix = src.slice(lt, lt + 12).toUpperCase();
      if (upperPrefix.startsWith('<!DOCTYPE')) {
        i = scanDoctypeOrThrow(src, lt);
        continue;
      }
      if (
        upperPrefix.startsWith('<!ENTITY') ||
        upperPrefix.startsWith('<!ELEMENT') ||
        upperPrefix.startsWith('<!ATTLIST') ||
        upperPrefix.startsWith('<!NOTATION')
      ) {
        throw new FeedScoutError(
          'Rejected XML feed containing forbidden DTD/ENTITY declaration.',
          'xxe_rejected',
          422,
        );
      }
      throw new FeedScoutError('Malformed XML feed: unsupported markup declaration.', 'malformed_feed', 422);
    }

    // Closing tag: </name>
    if (src.startsWith('</', lt)) {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) {
        throw new FeedScoutError('Malformed XML feed: unclosed closing tag.', 'malformed_feed', 422);
      }
      if (gt - (lt + 2) > MAX_XML_TAG_NAME_LEN + 64) {
        throw new FeedScoutError('Malformed XML feed: oversized closing tag.', 'malformed_feed', 422);
      }
      const closeName = src.slice(lt + 2, gt).trim();
      if (closeName.length > MAX_XML_TAG_NAME_LEN || !XML_TAG_NAME_RE.test(closeName)) {
        throw new FeedScoutError('Malformed XML feed: invalid closing tag name.', 'malformed_feed', 422);
      }
      const expected = stack.pop();
      if (!expected || expected.name !== closeName) {
        throw new FeedScoutError(
          `Malformed XML feed: mismatched closing tag </${closeName}>.`,
          'malformed_feed',
          422,
        );
      }
      expected.innerEnd = lt;
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag: <name attr="val" ... />
    let pos = lt + 1;
    const tagNameLimit = Math.min(len, pos + MAX_XML_TAG_NAME_LEN + 1);
    while (pos < tagNameLimit) {
      const code = src.charCodeAt(pos);
      if (isAsciiWs(code) || code === 47 /* '/' */ || code === 62 /* '>' */) break;
      pos++;
    }
    const tagName = src.slice(lt + 1, pos);
    if (tagName.length === 0 || tagName.length > MAX_XML_TAG_NAME_LEN || !XML_TAG_NAME_RE.test(tagName)) {
      throw new FeedScoutError('Malformed XML feed: invalid opening tag name.', 'malformed_feed', 422);
    }

    const attrs: Record<string, string> = {};
    let attrCount = 0;
    let selfClosing = false;
    let foundEnd = false;

    while (pos < len) {
      while (pos < len && isAsciiWs(src.charCodeAt(pos))) pos++;
      if (pos >= len) break;
      const ch = src.charCodeAt(pos);
      if (ch === 62 /* '>' */) {
        pos++;
        foundEnd = true;
        break;
      }
      if (ch === 47 /* '/' */ && src.charCodeAt(pos + 1) === 62 /* '>' */) {
        selfClosing = true;
        pos += 2;
        foundEnd = true;
        break;
      }
      attrCount++;
      if (attrCount > MAX_XML_ATTRS_PER_TAG) {
        throw new FeedScoutError(
          `Malformed XML feed: attribute count exceeds safety limit in <${tagName}>.`,
          'malformed_feed',
          422,
        );
      }
      const attrStart = pos;
      const attrLimit = Math.min(len, attrStart + MAX_XML_TAG_NAME_LEN + 1);
      while (pos < attrLimit) {
        const code = src.charCodeAt(pos);
        if (isAsciiWs(code) || code === 61 /* '=' */ || code === 47 /* '/' */ || code === 62 /* '>' */) {
          break;
        }
        pos++;
      }
      const attrName = src.slice(attrStart, pos);
      if (!attrName || attrName.length > MAX_XML_TAG_NAME_LEN || !XML_TAG_NAME_RE.test(attrName)) {
        throw new FeedScoutError(`Malformed XML feed: invalid attribute in <${tagName}>.`, 'malformed_feed', 422);
      }
      while (pos < len && isAsciiWs(src.charCodeAt(pos))) pos++;
      if (src.charCodeAt(pos) !== 61 /* '=' */) {
        throw new FeedScoutError(`Malformed XML feed: missing "=" for attribute "${attrName}".`, 'malformed_feed', 422);
      }
      pos++;
      while (pos < len && isAsciiWs(src.charCodeAt(pos))) pos++;
      const quoteCode = src.charCodeAt(pos);
      if (quoteCode !== 34 /* '"' */ && quoteCode !== 39 /* "'" */) {
        throw new FeedScoutError(`Malformed XML feed: unquoted attribute "${attrName}".`, 'malformed_feed', 422);
      }
      const quote = quoteCode === 34 ? '"' : "'";
      pos++;
      const valStart = pos;
      const valEnd = src.indexOf(quote, valStart);
      if (valEnd === -1) {
        throw new FeedScoutError(`Malformed XML feed: unclosed attribute "${attrName}".`, 'malformed_feed', 422);
      }
      const rawVal = src.slice(valStart, valEnd);
      attrs[attrName.toLowerCase()] = decodeXmlOnlyEntities(rawVal);
      pos = valEnd + 1;
    }

    if (!foundEnd) {
      throw new FeedScoutError(`Malformed XML feed: unclosed opening tag <${tagName}>.`, 'malformed_feed', 422);
    }

    nodeCount++;
    if (nodeCount > MAX_XML_NODES) {
      throw new FeedScoutError('Malformed XML feed: element count exceeds safety limit.', 'malformed_feed', 422);
    }

    const element: XmlElement = {
      name: tagName,
      localName: localTagName(tagName),
      attrs,
      children: [],
      directText: '',
      hasCdata: false,
      ...(!selfClosing ? { innerStart: pos } : {}),
    };

    if (stack.length === 0) {
      if (roots.length > 0) {
        throw new FeedScoutError('Malformed XML feed: multiple root elements.', 'malformed_feed', 422);
      }
      roots.push(element);
    } else {
      stack[stack.length - 1]!.children.push(element);
    }

    if (!selfClosing) {
      if (stack.length + 1 > MAX_XML_DEPTH) {
        throw new FeedScoutError('Malformed XML feed: nesting depth exceeds safety limit.', 'malformed_feed', 422);
      }
      stack.push(element);
    }

    i = pos;
  }

  if (stack.length > 0) {
    throw new FeedScoutError(
      `Malformed XML feed: unclosed element <${stack[stack.length - 1]!.name}>.`,
      'malformed_feed',
      422,
    );
  }
  if (roots.length !== 1) {
    throw new FeedScoutError('Malformed XML feed: missing root element.', 'malformed_feed', 422);
  }
  return roots[0]!;
}

function findChild(el: XmlElement, localName: string): XmlElement | undefined {
  return el.children.find((c) => c.localName === localName);
}

function findChildren(el: XmlElement, localName: string): XmlElement[] {
  return el.children.filter((c) => c.localName === localName);
}

function findChildExactOrLocal(el: XmlElement, fullNameLower: string, localName: string): XmlElement | undefined {
  return (
    el.children.find((c) => c.name.toLowerCase() === fullNameLower) ??
    el.children.find((c) => c.localName === localName)
  );
}

function elementTextRecursive(el: XmlElement, maxChars?: number): string {
  if (el.children.length === 0) {
    return maxChars !== undefined && el.directText.length > maxChars
      ? el.directText.slice(0, maxChars)
      : el.directText;
  }
  const parts: string[] = [];
  let total = 0;
  const push = (chunk: string): boolean => {
    if (!chunk) return false;
    if (maxChars !== undefined) {
      const remaining = maxChars - total;
      if (remaining <= 0) return true;
      if (chunk.length > remaining) {
        parts.push(chunk.slice(0, remaining));
        total = maxChars;
        return true;
      }
    }
    parts.push(chunk);
    total += chunk.length;
    return false;
  };
  const visit = (node: XmlElement): boolean => {
    if (node.directText && (node.children.length === 0 || node.directText.trim().length > 0)) {
      if (push(node.directText)) return true;
    }
    for (const child of node.children) {
      if (visit(child)) return true;
    }
    return false;
  };
  visit(el);
  return parts.join(' ');
}

function makeFallbackItemKey(title: string, publishedAt: string | null, url: string): string {
  if (url) return url.slice(0, MAX_FEED_ITEM_KEY_CHARS);
  const hash = crypto
    .createHash('sha256')
    .update(`${title}\0${publishedAt ?? ''}`)
    .digest('hex')
    .slice(0, 32);
  return `hash:${hash}`;
}

function normalizeItemKey(rawKey: string | null | undefined, canonicalUrl: string, title: string, publishedAt: string | null): string {
  const trimmed = rawKey?.trim() ?? '';
  if (trimmed) {
    if (/^https?:\/\//i.test(trimmed)) {
      const canon = tryCanonicalizeFeedUrl(trimmed);
      if (canon) return canon.slice(0, MAX_FEED_ITEM_KEY_CHARS);
    }
    return trimmed.slice(0, MAX_FEED_ITEM_KEY_CHARS);
  }
  return makeFallbackItemKey(title, publishedAt, canonicalUrl);
}

function extractAtomAlternateLink(entry: XmlElement, baseUrl?: string): string | null {
  const links = findChildren(entry, 'link');
  const candidates: Array<{ href: string; priority: number }> = [];
  for (const link of links) {
    const rawHref = (link.attrs.href ?? link.directText).trim();
    if (!rawHref) continue;
    const rel = (link.attrs.rel ?? 'alternate').trim().toLowerCase();
    const type = (link.attrs.type ?? '').trim().toLowerCase();
    if (rel === 'self' || rel === 'hub' || rel === 'edit' || rel === 'replies') continue;
    let priority = 3;
    if (rel === 'alternate' && (!type || type.includes('html'))) priority = 0;
    else if (rel === 'alternate') priority = 1;
    else if (!link.attrs.rel) priority = 2;
    candidates.push({ href: rawHref, priority });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  for (const c of candidates) {
    const canonical = tryCanonicalizeFeedUrl(c.href, baseUrl);
    if (canonical) return canonical;
  }
  return null;
}

function extractXmlHtmlContent(
  el: XmlElement,
  maxChars: number,
  xmlSource: string,
): { html: string; truncated: boolean } {
  if (el.children.length === 0) {
    const raw = el.directText;
    if (raw.length > maxChars) {
      return { html: raw.slice(0, maxChars), truncated: true };
    }
    return { html: raw, truncated: false };
  }
  if (
    el.innerStart !== undefined &&
    el.innerEnd !== undefined &&
    el.innerEnd >= el.innerStart
  ) {
    const spanLen = el.innerEnd - el.innerStart;
    if (spanLen > maxChars) {
      return {
        html: xmlSource.slice(el.innerStart, el.innerStart + maxChars),
        truncated: true,
      };
    }
    return {
      html: xmlSource.slice(el.innerStart, el.innerEnd),
      truncated: false,
    };
  }
  const fallback = elementTextRecursive(el, maxChars + 1);
  if (fallback.length > maxChars) {
    return { html: fallback.slice(0, maxChars), truncated: true };
  }
  return { html: fallback, truncated: false };
}

/**
 * Extracts RFC 5005 `<link rel="next" href="..."/>` or `<atom:link rel="next" href="..."/>`
 * from an RSS `<channel>` or Atom `<feed>`, strictly validating `http(s)://`.
 */
function extractRfc5005NextLink(container: XmlElement, baseUrl?: string): string | null {
  for (const link of findChildren(container, 'link')) {
    const relTokens = (link.attrs.rel ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (!relTokens.includes('next')) continue;
    const rawHref = (link.attrs.href ?? link.directText).trim();
    const validated = tryValidateHttpFeedUrl(rawHref, baseUrl);
    if (validated) return validated;
  }
  return null;
}

/**
 * Restricts a parsed pagination `next_url` / `<link rel="next">` strictly to
 * the same exact `scheme://host[:port]` origin as `sourceUrlOrQuery`, so an
 * untrusted feed cannot direct backfill pagination to a different origin (such
 * as a private trusted sidecar origin or third-party host).
 */
function restrictNextUrlToSourceOrigin(
  nextUrl: string | null,
  sourceUrlOrQuery: string,
): string | null {
  if (!nextUrl) return null;
  const sourceOrigin = extractValidFeedOrigin(sourceUrlOrQuery);
  if (!sourceOrigin) return nextUrl;
  const nextOrigin = extractValidFeedOrigin(nextUrl);
  return nextOrigin === sourceOrigin ? nextUrl : null;
}

/**
 * Finds an unprefixed `<content>` or Atom `<atom:content>` child element,
 * strictly ignoring foreign-namespace elements such as Media RSS
 * `<media:content url="..." medium="image" />` so media metadata is never
 * mistaken for the RSS/Atom article body.
 */
function findBodyContentElement(el: XmlElement): XmlElement | undefined {
  return el.children.find((c) => {
    const lower = c.name.toLowerCase();
    return lower === 'content' || lower === 'atom:content';
  });
}

/**
 * Finds an unprefixed RSS `<description>` element (ignoring `<media:description>`
 * so Media RSS captions do not shadow the item's primary description).
 */
function findRssDescriptionElement(el: XmlElement): XmlElement | undefined {
  return el.children.find((c) => c.name.toLowerCase() === 'description');
}

function normalizeTagList(rawTags: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTags) {
    if (out.length >= MAX_FEED_ITEM_TAGS) break;
    const cleaned = truncateText(collapseWhitespace(raw), MAX_FEED_TAG_CHARS);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function parseFiniteNonNegInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^\d{1,15}$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function parseFiniteNonNegNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

/**
 * PA-340: Full-content RSS 2.0, RSS 1.0 (RDF), and Atom 1.0 parser supporting
 * `<content:encoded>` / `<content>`, RFC 5005 `<link rel="next">`, `<category>`
 * tags, and `<enclosure>` attachments with strictly bounded per-item HTML while
 * keeping `summary` capped at `MAX_FEED_SUMMARY_CHARS`.
 */
export function parseRssOrAtomFullContent(
  xml: string,
  source: VaultKnowledgeSource,
  opts?: { baseUrl?: string; maxHtmlChars?: number },
): ParsedFullContentFeed {
  const baseUrl = opts?.baseUrl;
  const maxHtmlChars = Math.max(1, Math.min(MAX_FEED_FULL_HTML_CHARS * 4, opts?.maxHtmlChars ?? MAX_FEED_FULL_HTML_CHARS));
  const xmlSource = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const root = parseXmlSafe(xmlSource);
  const items: FullContentFeedItem[] = [];

  if (root.localName === 'rss' || root.localName === 'rdf') {
    const channel = root.localName === 'rss' ? findChild(root, 'channel') : findChild(root, 'channel') ?? root;
    const rssItems = root.localName === 'rss' ? (channel ? findChildren(channel, 'item') : []) : findChildren(root, 'item');
    if (root.localName === 'rss' && !channel) {
      throw new FeedScoutError('Malformed RSS feed: missing <channel> element.', 'malformed_feed', 422);
    }

    const channelTitleEl = channel ? findChild(channel, 'title') : undefined;
    const feedTitle = channelTitleEl
      ? cleanTitleText(elementTextRecursive(channelTitleEl, MAX_TITLE_CLEAN_INPUT_CHARS), {
          isHtml: channelTitleEl.hasCdata === true,
        }) || null
      : null;
    const channelLinkEl = channel
      ? findChildren(channel, 'link').find((l) => !l.attrs.rel || l.attrs.rel.toLowerCase() === 'alternate')
      : undefined;
    const homePageUrl = channelLinkEl
      ? tryValidateHttpFeedUrl(channelLinkEl.directText.trim() || channelLinkEl.attrs.href?.trim() || '', baseUrl)
      : null;
    const nextUrl = restrictNextUrlToSourceOrigin(
      (channel ? extractRfc5005NextLink(channel, baseUrl) : null) ??
        extractRfc5005NextLink(root, baseUrl),
      source.urlOrQuery,
    );

    for (const itemEl of rssItems) {
      const titleEl = findChild(itemEl, 'title');
      const rawTitle = titleEl ? elementTextRecursive(titleEl, MAX_TITLE_CLEAN_INPUT_CHARS) : '';
      const title = cleanTitleText(rawTitle, { isHtml: titleEl?.hasCdata === true });

      const linkEl = findChild(itemEl, 'link');
      const rawLink = linkEl ? (linkEl.directText.trim() || linkEl.attrs.href?.trim() || '') : '';
      const guidEl = findChild(itemEl, 'guid');
      const rawGuid = guidEl ? guidEl.directText.trim() : '';
      const guidIsPermaLink =
        guidEl !== undefined && (guidEl.attrs.ispermalink ?? 'true').toLowerCase() !== 'false';

      const canonicalUrl =
        tryCanonicalizeFeedUrl(rawLink, baseUrl) ??
        extractAtomAlternateLink(itemEl, baseUrl) ??
        (guidIsPermaLink ? tryCanonicalizeFeedUrl(rawGuid, baseUrl) : null);

      if (!canonicalUrl || !title) continue;

      const pubEl =
        findChild(itemEl, 'pubdate') ??
        findChildExactOrLocal(itemEl, 'dc:date', 'date') ??
        findChild(itemEl, 'published') ??
        findChild(itemEl, 'updated');
      const publishedAt = normalizeIsoTimestamp(pubEl?.directText);
      const modifiedAt = normalizeIsoTimestamp(findChild(itemEl, 'updated')?.directText);

      const contentEncodedEl = findChildExactOrLocal(itemEl, 'content:encoded', 'encoded');
      const descEl = findRssDescriptionElement(itemEl);
      const summaryEl = descEl ?? contentEncodedEl ?? findChild(itemEl, 'summary');
      const summary = summaryEl
        ? cleanHtmlToPlainText(
            elementTextRecursive(summaryEl, MAX_SUMMARY_CLEAN_INPUT_CHARS),
            MAX_FEED_SUMMARY_CHARS,
          )
        : '';

      const fullEl =
        contentEncodedEl ?? findBodyContentElement(itemEl) ?? descEl ?? findChild(itemEl, 'summary');
      let rawHtml: string | null = null;
      let rawHtmlTruncated = false;
      if (fullEl) {
        const extracted = extractXmlHtmlContent(fullEl, maxHtmlChars, xmlSource);
        if (extracted.html.trim().length > 0) {
          rawHtml = extracted.html;
          rawHtmlTruncated = extracted.truncated;
        }
      }

      const authors: string[] = [];
      for (const child of itemEl.children) {
        if (child.localName === 'author' || child.localName === 'creator') {
          const nameEl = findChild(child, 'name');
          const authorName = cleanTitleText(
            nameEl
              ? nameEl.directText
              : elementTextRecursive(child, MAX_TITLE_CLEAN_INPUT_CHARS),
          );
          if (authorName && !authors.includes(authorName) && authors.length < MAX_FEED_AUTHORS) {
            authors.push(authorName);
          }
        }
      }

      const rawTags: string[] = [];
      for (const catEl of findChildren(itemEl, 'category')) {
        const val = (catEl.attrs.term ?? catEl.attrs.label ?? catEl.directText).trim();
        if (val) rawTags.push(val);
      }
      const tags = normalizeTagList(rawTags);

      const attachments: FeedAttachment[] = [];
      for (const encEl of findChildren(itemEl, 'enclosure')) {
        if (attachments.length >= MAX_FEED_ITEM_ATTACHMENTS) break;
        const attUrl = tryValidateHttpFeedUrl(encEl.attrs.url, baseUrl);
        if (!attUrl) continue;
        const mime = encEl.attrs.type?.trim().slice(0, 128) || null;
        attachments.push({
          url: attUrl,
          mimeType: mime,
          title: null,
          sizeInBytes: parseFiniteNonNegInt(encEl.attrs.length),
          durationInSeconds: null,
        });
      }

      const arxiv = parseArxivUrl(canonicalUrl);
      const baseArxivId = arxiv ? stripArxivVersion(arxiv.arxivId) : null;
      const itemKey = normalizeItemKey(rawGuid, canonicalUrl, title, publishedAt);

      items.push({
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        tier: source.tier,
        authority: source.authority,
        id: rawGuid || itemKey,
        itemKey,
        title,
        url: baseArxivId ? `https://arxiv.org/abs/${baseArxivId}` : canonicalUrl,
        externalUrl: null,
        rawHtml,
        rawHtmlTruncated,
        contentText: null,
        summary,
        publishedAt,
        modifiedAt,
        authors,
        tags,
        attachments,
        ...(baseArxivId
          ? { arxivId: baseArxivId, pdfUrl: `https://arxiv.org/pdf/${baseArxivId}.pdf` }
          : {}),
      });
    }

    return {
      title: feedTitle,
      homePageUrl,
      nextUrl,
      authRequired: false,
      authReason: null,
      items,
    };
  }

  if (root.localName === 'feed') {
    const feedTitleEl = findChild(root, 'title');
    const feedTitleType = (feedTitleEl?.attrs.type ?? 'text').toLowerCase();
    const feedTitle = feedTitleEl
      ? cleanTitleText(elementTextRecursive(feedTitleEl, MAX_TITLE_CLEAN_INPUT_CHARS), {
          isHtml: feedTitleEl.hasCdata || feedTitleType === 'html' || feedTitleType === 'xhtml',
        }) || null
      : null;
    const homePageUrl = extractAtomAlternateLink(root, baseUrl);
    const nextUrl = restrictNextUrlToSourceOrigin(
      extractRfc5005NextLink(root, baseUrl),
      source.urlOrQuery,
    );

    const entries = findChildren(root, 'entry');
    for (const entryEl of entries) {
      const titleEl = findChild(entryEl, 'title');
      const titleType = (titleEl?.attrs.type ?? 'text').toLowerCase();
      const title = titleEl
        ? cleanTitleText(elementTextRecursive(titleEl, MAX_TITLE_CLEAN_INPUT_CHARS), {
            isHtml: titleEl.hasCdata || titleType === 'html' || titleType === 'xhtml',
          })
        : '';

      const idEl = findChild(entryEl, 'id');
      const rawId = idEl ? idEl.directText.trim() : '';

      const canonicalUrl =
        extractAtomAlternateLink(entryEl, baseUrl) ?? tryCanonicalizeFeedUrl(rawId, baseUrl);

      if (!canonicalUrl || !title) continue;

      const pubEl = findChild(entryEl, 'published') ?? findChild(entryEl, 'updated');
      const publishedAt = normalizeIsoTimestamp(pubEl?.directText);
      const modifiedAt = normalizeIsoTimestamp(findChild(entryEl, 'updated')?.directText);

      const contentEl = findBodyContentElement(entryEl);
      const summaryEl = findChild(entryEl, 'summary') ?? contentEl;
      const summary = summaryEl
        ? cleanHtmlToPlainText(
            elementTextRecursive(summaryEl, MAX_SUMMARY_CLEAN_INPUT_CHARS),
            MAX_FEED_SUMMARY_CHARS,
          )
        : '';

      const fullEl = contentEl ?? findChild(entryEl, 'summary');
      let rawHtml: string | null = null;
      let rawHtmlTruncated = false;
      if (fullEl) {
        const extracted = extractXmlHtmlContent(fullEl, maxHtmlChars, xmlSource);
        if (extracted.html.trim().length > 0) {
          rawHtml = extracted.html;
          rawHtmlTruncated = extracted.truncated;
        }
      }

      const authors: string[] = [];
      for (const authorEl of findChildren(entryEl, 'author')) {
        const nameEl = findChild(authorEl, 'name');
        const authorName = cleanTitleText(
          nameEl
            ? nameEl.directText
            : elementTextRecursive(authorEl, MAX_TITLE_CLEAN_INPUT_CHARS),
        );
        if (authorName && !authors.includes(authorName) && authors.length < MAX_FEED_AUTHORS) {
          authors.push(authorName);
        }
      }

      const rawTags: string[] = [];
      for (const catEl of findChildren(entryEl, 'category')) {
        const val = (catEl.attrs.term ?? catEl.attrs.label ?? catEl.directText).trim();
        if (val) rawTags.push(val);
      }
      const tags = normalizeTagList(rawTags);

      const attachments: FeedAttachment[] = [];
      for (const linkEl of findChildren(entryEl, 'link')) {
        if (attachments.length >= MAX_FEED_ITEM_ATTACHMENTS) break;
        const rel = (linkEl.attrs.rel ?? '').trim().toLowerCase();
        if (rel !== 'enclosure') continue;
        const attUrl = tryValidateHttpFeedUrl(linkEl.attrs.href ?? linkEl.directText, baseUrl);
        if (!attUrl) continue;
        attachments.push({
          url: attUrl,
          mimeType: linkEl.attrs.type?.trim().slice(0, 128) || null,
          title: linkEl.attrs.title ? cleanTitleText(linkEl.attrs.title) || null : null,
          sizeInBytes: parseFiniteNonNegInt(linkEl.attrs.length),
          durationInSeconds: null,
        });
      }

      const arxiv = parseArxivUrl(canonicalUrl);
      const baseArxivId = arxiv ? stripArxivVersion(arxiv.arxivId) : null;
      const itemKey = normalizeItemKey(rawId, canonicalUrl, title, publishedAt);

      items.push({
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        tier: source.tier,
        authority: source.authority,
        id: rawId || itemKey,
        itemKey,
        title,
        url: baseArxivId ? `https://arxiv.org/abs/${baseArxivId}` : canonicalUrl,
        externalUrl: null,
        rawHtml,
        rawHtmlTruncated,
        contentText: null,
        summary,
        publishedAt,
        modifiedAt,
        authors,
        tags,
        attachments,
        ...(baseArxivId
          ? { arxivId: baseArxivId, pdfUrl: `https://arxiv.org/pdf/${baseArxivId}.pdf` }
          : {}),
      });
    }

    return {
      title: feedTitle,
      homePageUrl,
      nextUrl,
      authRequired: false,
      authReason: null,
      items,
    };
  }

  throw new FeedScoutError(
    `Unsupported XML feed root <${root.name}>; expected RSS <rss> or Atom <feed>.`,
    'malformed_feed',
    422,
  );
}

/**
 * PA-340: Deterministic JSON Feed 1.1 (`application/feed+json`) parser.
 *
 * Supports top-level `title`, `home_page_url`, `next_url` (validated `http(s)://`),
 * `items[]`, and optional `_bridge` status metadata, plus per-item `id`, `url`,
 * `external_url`, `title`, `content_html`, `content_text`, `summary`,
 * `date_published`, `date_modified`, `authors[]` (and v1 `author`), `tags[]`,
 * `attachments[]`, and optional `_bridge` item metadata (`collectionId`,
 * `collectionName`, `itemType`, `voteupCount`, `savedAt`, `deletedUpstream`).
 *
 * Strictly linear and bounded for adversarial large inputs: item count capped
 * at `MAX_FEED_JSON_ITEMS`, per-item HTML/text bounded to `maxHtmlChars`, and
 * digest summaries bounded to `MAX_FEED_SUMMARY_CHARS` (600 chars).
 */
export function parseJsonFeed11(
  rawJson: string,
  source: VaultKnowledgeSource,
  opts?: { baseUrl?: string; maxHtmlChars?: number },
): ParsedFullContentFeed {
  const baseUrl = opts?.baseUrl;
  const maxHtmlChars = Math.max(
    1,
    Math.min(MAX_FEED_FULL_HTML_CHARS * 4, opts?.maxHtmlChars ?? MAX_FEED_FULL_HTML_CHARS),
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new FeedScoutError('Malformed JSON Feed 1.1 response: invalid JSON.', 'malformed_feed', 422);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FeedScoutError(
      'Malformed JSON Feed 1.1 response: expected a JSON object at top level.',
      'malformed_feed',
      422,
    );
  }

  const doc = parsed as Record<string, unknown>;
  if (doc.version !== undefined && typeof doc.version !== 'string') {
    throw new FeedScoutError(
      'Malformed JSON Feed 1.1 response: "version" must be a string.',
      'malformed_feed',
      422,
    );
  }
  if (!Array.isArray(doc.items)) {
    throw new FeedScoutError(
      'Malformed JSON Feed 1.1 response: expected an "items" array.',
      'malformed_feed',
      422,
    );
  }

  const title = typeof doc.title === 'string' ? cleanTitleText(doc.title) || null : null;
  const homePageUrl = tryValidateHttpFeedUrl(doc.home_page_url, baseUrl);
  const nextUrl = restrictNextUrlToSourceOrigin(
    tryValidateHttpFeedUrl(doc.next_url, baseUrl),
    source.urlOrQuery,
  );

  let authRequired = false;
  let authReason: string | null = null;
  if (doc._bridge && typeof doc._bridge === 'object' && !Array.isArray(doc._bridge)) {
    const b = doc._bridge as Record<string, unknown>;
    if (b.authRequired === true || b.state === 'auth_required') {
      authRequired = true;
    }
    if (typeof b.authReason === 'string' && b.authReason.trim().length > 0) {
      authReason = cleanTitleText(b.authReason) || null;
    }
  }

  const items: FullContentFeedItem[] = [];
  const rawItems = doc.items;
  const limit = Math.min(rawItems.length, MAX_FEED_JSON_ITEMS);

  for (let idx = 0; idx < limit; idx++) {
    const rawItem = rawItems[idx];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const entry = rawItem as Record<string, unknown>;

    const rawId =
      typeof entry.id === 'string'
        ? entry.id.trim()
        : typeof entry.id === 'number' && Number.isFinite(entry.id)
          ? String(entry.id)
          : '';

    const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
    const rawExternalUrl = typeof entry.external_url === 'string' ? entry.external_url.trim() : '';
    const canonicalUrl = rawUrl ? tryCanonicalizeFeedUrl(rawUrl, baseUrl) : null;
    const canonicalExternalUrl = rawExternalUrl ? tryCanonicalizeFeedUrl(rawExternalUrl, baseUrl) : null;
    // Only fall back to `id` when `url` was omitted (not when `url` held an
    // explicit unsafe/malformed scheme like `javascript:`), and only when `id`
    // is itself an absolute `http(s)://` URL rather than an opaque slug.
    const canonicalIdUrl =
      !rawUrl && /^https?:\/\//i.test(rawId) ? tryCanonicalizeFeedUrl(rawId) : null;
    const primaryUrl = canonicalUrl ?? canonicalExternalUrl ?? canonicalIdUrl;
    if (!primaryUrl) continue;

    const rawContentHtml = typeof entry.content_html === 'string' ? entry.content_html : '';
    const rawContentText = typeof entry.content_text === 'string' ? entry.content_text : '';
    const rawSummary = typeof entry.summary === 'string' ? entry.summary : '';

    let rawHtml: string | null = null;
    let rawHtmlTruncated = false;
    if (rawContentHtml.length > 0) {
      rawHtmlTruncated = rawContentHtml.length > maxHtmlChars;
      rawHtml = rawHtmlTruncated ? rawContentHtml.slice(0, maxHtmlChars) : rawContentHtml;
    }

    let contentText: string | null = null;
    if (rawContentText.length > 0) {
      contentText = rawContentText.length > maxHtmlChars ? rawContentText.slice(0, maxHtmlChars) : rawContentText;
    }

    const summarySource = rawSummary || rawContentText || rawContentHtml;
    const summary = summarySource ? cleanHtmlToPlainText(summarySource, MAX_FEED_SUMMARY_CHARS) : '';

    const rawTitle = typeof entry.title === 'string' ? entry.title : '';
    let itemTitle = rawTitle ? cleanTitleText(rawTitle) : '';
    if (!itemTitle && summary) {
      itemTitle = truncateText(summary, 120);
    }
    if (!itemTitle) continue;

    const publishedAt = normalizeIsoTimestamp(
      typeof entry.date_published === 'string' ? entry.date_published : null,
    );
    const modifiedAt = normalizeIsoTimestamp(
      typeof entry.date_modified === 'string' ? entry.date_modified : null,
    );
    const effectivePublishedAt = publishedAt ?? modifiedAt;

    const authors: string[] = [];
    const pushAuthor = (candidate: unknown): void => {
      if (authors.length >= MAX_FEED_AUTHORS) return;
      const name =
        typeof candidate === 'string'
          ? candidate
          : candidate && typeof candidate === 'object' && typeof (candidate as { name?: unknown }).name === 'string'
            ? (candidate as { name: string }).name
            : '';
      const cleaned = cleanTitleText(name);
      if (cleaned && !authors.includes(cleaned)) {
        authors.push(cleaned);
      }
    };
    if (Array.isArray(entry.authors)) {
      for (const a of entry.authors) pushAuthor(a);
    } else if (entry.author !== undefined) {
      pushAuthor(entry.author);
    }

    const rawTags: string[] = [];
    if (Array.isArray(entry.tags)) {
      for (const t of entry.tags) {
        if (rawTags.length >= MAX_FEED_ITEM_TAGS * 2) break;
        if (typeof t === 'string' && t.trim().length > 0) {
          rawTags.push(t);
        }
      }
    }
    const tags = normalizeTagList(rawTags);

    const attachments: FeedAttachment[] = [];
    if (Array.isArray(entry.attachments)) {
      for (const rawAtt of entry.attachments) {
        if (attachments.length >= MAX_FEED_ITEM_ATTACHMENTS) break;
        if (!rawAtt || typeof rawAtt !== 'object' || Array.isArray(rawAtt)) continue;
        const att = rawAtt as Record<string, unknown>;
        const attUrl = tryValidateHttpFeedUrl(att.url, baseUrl);
        if (!attUrl) continue;
        attachments.push({
          url: attUrl,
          mimeType: typeof att.mime_type === 'string' ? att.mime_type.trim().slice(0, 128) || null : null,
          title: typeof att.title === 'string' ? cleanTitleText(att.title) || null : null,
          sizeInBytes: parseFiniteNonNegInt(att.size_in_bytes),
          durationInSeconds: parseFiniteNonNegNumber(att.duration_in_seconds),
        });
      }
    }

    let bridge: FeedBridgeMetadata | undefined;
    if (entry._bridge && typeof entry._bridge === 'object' && !Array.isArray(entry._bridge)) {
      const b = entry._bridge as Record<string, unknown>;
      const parsedBridge: FeedBridgeMetadata = {};
      if (typeof b.collectionId === 'string' && b.collectionId.trim().length > 0) {
        parsedBridge.collectionId = b.collectionId.trim().slice(0, 200);
      } else if (typeof b.collectionId === 'number' && Number.isFinite(b.collectionId)) {
        parsedBridge.collectionId = String(b.collectionId);
      }
      if (typeof b.collectionName === 'string' && b.collectionName.trim().length > 0) {
        parsedBridge.collectionName = truncateText(collapseWhitespace(b.collectionName), 200);
      }
      if (typeof b.itemType === 'string' && b.itemType.trim().length > 0) {
        parsedBridge.itemType = collapseWhitespace(b.itemType).slice(0, 64);
      }
      const voteupCount = parseFiniteNonNegInt(b.voteupCount);
      if (voteupCount !== null) {
        parsedBridge.voteupCount = voteupCount;
      }
      if (typeof b.savedAt === 'string') {
        parsedBridge.savedAt = normalizeIsoTimestamp(b.savedAt);
      }
      if (typeof b.deletedUpstream === 'boolean') {
        parsedBridge.deletedUpstream = b.deletedUpstream;
      }
      if (Object.keys(parsedBridge).length > 0) {
        bridge = parsedBridge;
      }
    }

    const arxiv = parseArxivUrl(primaryUrl);
    const baseArxivId = arxiv ? stripArxivVersion(arxiv.arxivId) : null;
    const itemKey = normalizeItemKey(rawId, primaryUrl, itemTitle, effectivePublishedAt);

    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      tier: source.tier,
      authority: source.authority,
      id: rawId || itemKey,
      itemKey,
      title: itemTitle,
      url: baseArxivId ? `https://arxiv.org/abs/${baseArxivId}` : primaryUrl,
      externalUrl: canonicalExternalUrl && canonicalExternalUrl !== primaryUrl ? canonicalExternalUrl : null,
      rawHtml,
      rawHtmlTruncated,
      contentText,
      summary,
      publishedAt: effectivePublishedAt,
      modifiedAt,
      authors,
      tags,
      attachments,
      ...(bridge ? { bridge } : {}),
      ...(baseArxivId
        ? { arxivId: baseArxivId, pdfUrl: `https://arxiv.org/pdf/${baseArxivId}.pdf` }
        : {}),
    });
  }

  return {
    title,
    homePageUrl,
    nextUrl,
    authRequired,
    authReason,
    items,
  };
}

/** Converts parsed full-content items into digest `VaultFeedItem` entries (600-char summary cap). */
export function fullContentItemsToDigestItems(
  items: readonly FullContentFeedItem[],
): VaultFeedItem[] {
  return items.map((item) => ({
    sourceId: item.sourceId,
    sourceName: item.sourceName,
    sourceKind: item.sourceKind,
    tier: item.tier,
    authority: item.authority,
    itemKey: item.itemKey,
    title: item.title,
    url: item.url,
    ...(item.arxivId ? { arxivId: item.arxivId } : {}),
    ...(item.pdfUrl ? { pdfUrl: item.pdfUrl } : {}),
    ...(item.authors.length > 0 ? { authors: item.authors } : {}),
    publishedAt: item.publishedAt,
    summary: item.summary,
    ...(item.tags.length > 0 ? { tags: item.tags } : {}),
    ...(item.bridge?.voteupCount !== undefined ? { score: item.bridge.voteupCount } : {}),
  }));
}

/**
 * PA-340: Detects whether an upstream feed response signals authentication /
 * re-login required:
 * - HTTP `401`
 * - HTTP `503` (or `403`) with `X-Bridge-Auth-Required: 1` (or `true`)
 * - HTTP `401` / `403` / `503` with JSON body `{ error: "auth_required" }`
 *   (or `{ code: "auth_required" }` / `{ authRequired: true }`)
 * - HTTP `2xx` carrying `X-Bridge-Auth-Required: 1` (e.g. a sidecar serving
 *   cached items while its upstream cookie session expired) or a bare JSON
 *   `{ error: "auth_required" }` payload without `items`.
 */
export function detectUpstreamAuthRequired(response: SafeFetchResponse): {
  authRequired: boolean;
  reason: string | null;
} {
  const headerVal = (response.headers['x-bridge-auth-required'] ?? '').trim().toLowerCase();
  const hasAuthHeader = headerVal === '1' || headerVal === 'true';

  const inspectSmallJsonError = (): { isAuthError: boolean; reason: string | null } => {
    if (response.body.length === 0) return { isAuthError: false, reason: null };
    const slice = response.body
      .subarray(0, Math.min(response.body.length, MAX_AUTH_ERROR_JSON_BYTES))
      .toString('utf8')
      .trim();
    if (!slice.startsWith('{')) return { isAuthError: false, reason: null };
    try {
      const parsed = JSON.parse(slice) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { isAuthError: false, reason: null };
      }
      const errField = typeof parsed.error === 'string' ? parsed.error.trim().toLowerCase() : '';
      const codeField = typeof parsed.code === 'string' ? parsed.code.trim().toLowerCase() : '';
      const isAuthError =
        errField === 'auth_required' ||
        codeField === 'auth_required' ||
        parsed.authRequired === true;
      const rawReason =
        (typeof parsed.authReason === 'string' ? parsed.authReason : null) ??
        (typeof parsed.reason === 'string' ? parsed.reason : null) ??
        (typeof parsed.message === 'string' ? parsed.message : null);
      const reason = rawReason ? cleanTitleText(rawReason) || null : null;
      return { isAuthError, reason };
    } catch {
      return { isAuthError: false, reason: null };
    }
  };

  if (response.status === 401) {
    const jsonInfo = inspectSmallJsonError();
    return {
      authRequired: true,
      reason: jsonInfo.reason ?? 'Upstream feed returned HTTP 401 (authentication required).',
    };
  }

  if (response.status === 503 || response.status === 403) {
    const jsonInfo = inspectSmallJsonError();
    if (hasAuthHeader || jsonInfo.isAuthError) {
      return {
        authRequired: true,
        reason:
          jsonInfo.reason ??
          `Upstream feed requires re-authentication (HTTP ${response.status}).`,
      };
    }
    return { authRequired: false, reason: null };
  }

  if (response.status >= 200 && response.status < 300) {
    if (hasAuthHeader) {
      return {
        authRequired: true,
        reason: 'Upstream feed bridge requires re-authentication.',
      };
    }
    if (response.contentType === 'application/json' || response.contentType === 'application/feed+json') {
      const jsonInfo = inspectSmallJsonError();
      if (jsonInfo.isAuthError) {
        return {
          authRequired: true,
          reason: jsonInfo.reason ?? 'Upstream feed reported auth_required.',
        };
      }
    }
  }

  return { authRequired: false, reason: null };
}

/**
 * Parses an RSS 2.0, RSS 1.0 (RDF), or Atom 1.0 XML feed into normalized
 * `VaultFeedItem` records using the XXE-safe XML parser.
 */
export function parseRssOrAtomFeed(
  xml: string,
  source: VaultKnowledgeSource,
  baseUrl?: string,
): VaultFeedItem[] {
  const root = parseXmlSafe(xml);
  const items: VaultFeedItem[] = [];

  if (root.localName === 'rss' || root.localName === 'rdf') {
    const channel = root.localName === 'rss' ? findChild(root, 'channel') : findChild(root, 'channel') ?? root;
    const rssItems = root.localName === 'rss' ? (channel ? findChildren(channel, 'item') : []) : findChildren(root, 'item');
    if (root.localName === 'rss' && !channel) {
      throw new FeedScoutError('Malformed RSS feed: missing <channel> element.', 'malformed_feed', 422);
    }

    for (const itemEl of rssItems) {
      const titleEl = findChild(itemEl, 'title');
      const rawTitle = titleEl ? elementTextRecursive(titleEl, MAX_TITLE_CLEAN_INPUT_CHARS) : '';
      const title = cleanTitleText(rawTitle, { isHtml: titleEl?.hasCdata === true });

      const linkEl = findChild(itemEl, 'link');
      const rawLink = linkEl ? (linkEl.directText.trim() || linkEl.attrs.href?.trim() || '') : '';
      const guidEl = findChild(itemEl, 'guid');
      const rawGuid = guidEl ? guidEl.directText.trim() : '';
      const guidIsPermaLink =
        guidEl !== undefined && (guidEl.attrs.ispermalink ?? 'true').toLowerCase() !== 'false';

      const canonicalUrl =
        tryCanonicalizeFeedUrl(rawLink, baseUrl) ??
        extractAtomAlternateLink(itemEl, baseUrl) ??
        (guidIsPermaLink ? tryCanonicalizeFeedUrl(rawGuid, baseUrl) : null);

      if (!canonicalUrl || !title) continue;

      const pubEl =
        findChild(itemEl, 'pubdate') ??
        findChildExactOrLocal(itemEl, 'dc:date', 'date') ??
        findChild(itemEl, 'published') ??
        findChild(itemEl, 'updated');
      const publishedAt = normalizeIsoTimestamp(pubEl?.directText);

      const descEl =
        findRssDescriptionElement(itemEl) ??
        findChildExactOrLocal(itemEl, 'content:encoded', 'encoded') ??
        findChild(itemEl, 'summary');
      const summary = descEl
        ? cleanHtmlToPlainText(
            elementTextRecursive(descEl, MAX_SUMMARY_CLEAN_INPUT_CHARS),
            MAX_FEED_SUMMARY_CHARS,
          )
        : '';

      const authors: string[] = [];
      for (const child of itemEl.children) {
        if (child.localName === 'author' || child.localName === 'creator') {
          const nameEl = findChild(child, 'name');
          const authorName = cleanTitleText(
            nameEl
              ? nameEl.directText
              : elementTextRecursive(child, MAX_TITLE_CLEAN_INPUT_CHARS),
          );
          if (authorName && !authors.includes(authorName) && authors.length < MAX_FEED_AUTHORS) {
            authors.push(authorName);
          }
        }
      }

      const arxiv = parseArxivUrl(canonicalUrl);
      const baseArxivId = arxiv ? stripArxivVersion(arxiv.arxivId) : null;
      const itemKey = normalizeItemKey(rawGuid, canonicalUrl, title, publishedAt);

      items.push({
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        tier: source.tier,
        authority: source.authority,
        itemKey,
        title,
        url: baseArxivId ? `https://arxiv.org/abs/${baseArxivId}` : canonicalUrl,
        ...(baseArxivId
          ? { arxivId: baseArxivId, pdfUrl: `https://arxiv.org/pdf/${baseArxivId}.pdf` }
          : {}),
        ...(authors.length > 0 ? { authors } : {}),
        publishedAt,
        summary,
      });
    }
    return items;
  }

  if (root.localName === 'feed') {
    const entries = findChildren(root, 'entry');
    for (const entryEl of entries) {
      const titleEl = findChild(entryEl, 'title');
      const titleType = (titleEl?.attrs.type ?? 'text').toLowerCase();
      const title = titleEl
        ? cleanTitleText(elementTextRecursive(titleEl, MAX_TITLE_CLEAN_INPUT_CHARS), {
            isHtml: titleEl.hasCdata || titleType === 'html' || titleType === 'xhtml',
          })
        : '';

      const idEl = findChild(entryEl, 'id');
      const rawId = idEl ? idEl.directText.trim() : '';

      const canonicalUrl =
        extractAtomAlternateLink(entryEl, baseUrl) ?? tryCanonicalizeFeedUrl(rawId, baseUrl);

      if (!canonicalUrl || !title) continue;

      const pubEl = findChild(entryEl, 'published') ?? findChild(entryEl, 'updated');
      const publishedAt = normalizeIsoTimestamp(pubEl?.directText);

      const summaryEl = findChild(entryEl, 'summary') ?? findBodyContentElement(entryEl);
      const summary = summaryEl
        ? cleanHtmlToPlainText(
            elementTextRecursive(summaryEl, MAX_SUMMARY_CLEAN_INPUT_CHARS),
            MAX_FEED_SUMMARY_CHARS,
          )
        : '';

      const authors: string[] = [];
      for (const authorEl of findChildren(entryEl, 'author')) {
        const nameEl = findChild(authorEl, 'name');
        const authorName = cleanTitleText(
          nameEl
            ? nameEl.directText
            : elementTextRecursive(authorEl, MAX_TITLE_CLEAN_INPUT_CHARS),
        );
        if (authorName && !authors.includes(authorName) && authors.length < MAX_FEED_AUTHORS) {
          authors.push(authorName);
        }
      }

      const arxiv = parseArxivUrl(canonicalUrl);
      const baseArxivId = arxiv ? stripArxivVersion(arxiv.arxivId) : null;
      const itemKey = normalizeItemKey(rawId, canonicalUrl, title, publishedAt);

      items.push({
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        tier: source.tier,
        authority: source.authority,
        itemKey,
        title,
        url: baseArxivId ? `https://arxiv.org/abs/${baseArxivId}` : canonicalUrl,
        ...(baseArxivId
          ? { arxivId: baseArxivId, pdfUrl: `https://arxiv.org/pdf/${baseArxivId}.pdf` }
          : {}),
        ...(authors.length > 0 ? { authors } : {}),
        publishedAt,
        summary,
      });
    }
    return items;
  }

  throw new FeedScoutError(
    `Unsupported XML feed root <${root.name}>; expected RSS <rss> or Atom <feed>.`,
    'malformed_feed',
    422,
  );
}

/**
 * Builds the Hugging Face Daily Papers request URL (and optional local keyword
 * filter) from `source.urlOrQuery`.
 */
export function buildHfDailyPapersRequestUrl(urlOrQuery: string): {
  url: string;
  filterKeyword: string | null;
} {
  const trimmed = urlOrQuery.trim();
  if (!trimmed || /^(?:daily|latest|all)$/i.test(trimmed)) {
    return { url: HF_DAILY_PAPERS_API_BASE, filterKeyword: null };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { url: trimmed, filterKeyword: null };
  }
  if (ISO_DATE_RE.test(trimmed)) {
    return {
      url: `${HF_DAILY_PAPERS_API_BASE}?date=${encodeURIComponent(trimmed)}`,
      filterKeyword: null,
    };
  }
  if (/^(?:date|limit|week|month)=/i.test(trimmed)) {
    const params = new URLSearchParams(trimmed);
    const u = new URL(HF_DAILY_PAPERS_API_BASE);
    for (const [k, v] of params.entries()) {
      if (k === 'date' || k === 'limit' || k === 'week' || k === 'month') {
        u.searchParams.set(k, v);
      }
    }
    return { url: u.toString(), filterKeyword: null };
  }
  return { url: HF_DAILY_PAPERS_API_BASE, filterKeyword: trimmed.toLowerCase() };
}

/**
 * Parses Hugging Face Daily Papers JSON (`/api/daily_papers`) into normalized
 * `VaultFeedItem` entries with arXiv abs/PDF URLs, upvotes, authors, and abstract.
 */
export function parseHfDailyPapersJson(
  rawJson: string,
  source: VaultKnowledgeSource,
  filterKeyword?: string | null,
): VaultFeedItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new FeedScoutError('Malformed Hugging Face Daily Papers JSON response.', 'malformed_feed', 422);
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { papers?: unknown }).papers)
      ? (parsed as { papers: unknown[] }).papers
      : null;

  if (!list) {
    throw new FeedScoutError(
      'Malformed Hugging Face Daily Papers response: expected a JSON array of papers.',
      'malformed_feed',
      422,
    );
  }

  const items: VaultFeedItem[] = [];
  for (const rawEntry of list) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const paper =
      entry.paper && typeof entry.paper === 'object' && !Array.isArray(entry.paper)
        ? (entry.paper as Record<string, unknown>)
        : entry;

    const rawId = typeof paper.id === 'string' ? paper.id.trim() : '';
    const rawTitle =
      (typeof paper.title === 'string' ? paper.title : null) ??
      (typeof entry.title === 'string' ? entry.title : null) ??
      '';
    const title = cleanTitleText(rawTitle);
    if (!rawId || !title) continue;

    const rawSummary =
      (typeof paper.summary === 'string' ? paper.summary : null) ??
      (typeof entry.summary === 'string' ? entry.summary : null) ??
      (typeof paper.ai_summary === 'string' ? paper.ai_summary : null) ??
      '';
    const summary = cleanHtmlToPlainText(rawSummary, MAX_FEED_SUMMARY_CHARS);

    if (filterKeyword) {
      const hay = `${title} ${summary}`.toLowerCase();
      if (!hay.includes(filterKeyword)) continue;
    }

    const baseId = stripArxivVersion(rawId);
    const arxivCandidateUrl = `https://arxiv.org/abs/${baseId}`;
    const arxivMatch = parseArxivUrl(arxivCandidateUrl);
    const url = arxivMatch
      ? `https://arxiv.org/abs/${stripArxivVersion(arxivMatch.arxivId)}`
      : tryCanonicalizeFeedUrl(
          typeof paper.url === 'string' ? paper.url : `https://huggingface.co/papers/${encodeURIComponent(baseId)}`,
        );
    if (!url) continue;

    const pdfUrl = arxivMatch ? `https://arxiv.org/pdf/${stripArxivVersion(arxivMatch.arxivId)}.pdf` : null;
    const discussionUrl = `https://huggingface.co/papers/${encodeURIComponent(baseId)}`;

    const rawUpvotes =
      typeof paper.upvotes === 'number'
        ? paper.upvotes
        : typeof entry.upvotes === 'number'
          ? entry.upvotes
          : null;
    const score =
      rawUpvotes !== null && Number.isFinite(rawUpvotes) && rawUpvotes >= 0
        ? Math.floor(rawUpvotes)
        : null;

    const rawComments =
      typeof entry.numComments === 'number'
        ? entry.numComments
        : typeof paper.numComments === 'number'
          ? paper.numComments
          : null;
    const commentCount =
      rawComments !== null && Number.isFinite(rawComments) && rawComments >= 0
        ? Math.floor(rawComments)
        : null;

    const publishedAt = normalizeIsoTimestamp(
      (typeof entry.publishedAt === 'string' ? entry.publishedAt : null) ??
        (typeof paper.publishedAt === 'string' ? paper.publishedAt : null),
    );

    const authors: string[] = [];
    if (Array.isArray(paper.authors)) {
      for (const a of paper.authors) {
        const name =
          typeof a === 'string'
            ? a
            : a && typeof a === 'object' && typeof (a as { name?: unknown }).name === 'string'
              ? (a as { name: string }).name
              : '';
        const cleaned = cleanTitleText(name);
        if (cleaned && !authors.includes(cleaned) && authors.length < MAX_FEED_AUTHORS) {
          authors.push(cleaned);
        }
      }
    }

    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      tier: source.tier,
      authority: source.authority,
      itemKey: `hf:${baseId}`.slice(0, MAX_FEED_ITEM_KEY_CHARS),
      title,
      url,
      ...(pdfUrl ? { pdfUrl } : {}),
      ...(arxivMatch ? { arxivId: stripArxivVersion(arxivMatch.arxivId) } : {}),
      ...(authors.length > 0 ? { authors } : {}),
      publishedAt,
      summary,
      score,
      ...(commentCount !== null ? { commentCount } : {}),
      discussionUrl,
    });
  }

  return items;
}

/**
 * Builds the `export.arxiv.org/api/query` URL sorted by `submittedDate`
 * descending for configured categories or keywords.
 */
export function buildArxivQueryUrl(urlOrQuery: string, maxResults: number): string {
  const trimmed = urlOrQuery.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  let searchQuery = trimmed;
  if (!ARXIV_FIELD_OR_OP_RE.test(trimmed)) {
    const commaParts = trimmed
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (commaParts.length > 0 && commaParts.every((p) => ARXIV_CATEGORY_TOKEN_RE.test(p))) {
      searchQuery = commaParts.map((c) => `cat:${c}`).join(' OR ');
    } else {
      searchQuery = `all:${trimmed}`;
    }
  }

  const u = new URL(ARXIV_API_BASE);
  u.searchParams.set('search_query', searchQuery);
  u.searchParams.set('sortBy', 'submittedDate');
  u.searchParams.set('sortOrder', 'descending');
  u.searchParams.set('start', '0');
  u.searchParams.set('max_results', String(Math.max(1, Math.min(50, Math.floor(maxResults)))));
  return u.toString();
}

/**
 * Parses an arXiv Atom API XML response into normalized `VaultFeedItem` entries
 * with canonical versionless arXiv IDs, authors, abstracts, and abs/PDF URLs.
 */
export function parseArxivAtomFeed(xml: string, source: VaultKnowledgeSource): VaultFeedItem[] {
  const root = parseXmlSafe(xml);
  if (root.localName !== 'feed') {
    throw new FeedScoutError(
      `Malformed arXiv Atom response: expected <feed> root, got <${root.name}>.`,
      'malformed_feed',
      422,
    );
  }

  const items: VaultFeedItem[] = [];
  for (const entry of findChildren(root, 'entry')) {
    const rawId = findChild(entry, 'id')?.directText.trim() ?? '';
    const titleEl = findChild(entry, 'title');
    const title = titleEl ? cleanTitleText(elementTextRecursive(titleEl, MAX_TITLE_CLEAN_INPUT_CHARS)) : '';
    const summaryEl = findChild(entry, 'summary');
    const summary = summaryEl
      ? cleanHtmlToPlainText(
          elementTextRecursive(summaryEl, MAX_SUMMARY_CLEAN_INPUT_CHARS),
          MAX_FEED_SUMMARY_CHARS,
        )
      : '';

    // arXiv returns errors inside an Atom <entry> pointing at `arxiv.org/api/errors#...`.
    if (rawId.includes('/api/errors') || (title.toLowerCase() === 'error' && !parseArxivUrl(rawId))) {
      throw new FeedScoutError(
        `arXiv API error: ${summary || title || 'query rejected'}`,
        'fetch_failed',
        502,
      );
    }

    const arxivFromId = parseArxivUrl(rawId);
    let arxivFromLink = arxivFromId;
    for (const link of findChildren(entry, 'link')) {
      const href = link.attrs.href?.trim() ?? '';
      if (!href) continue;
      if (!arxivFromLink) {
        const parsedLink = parseArxivUrl(href);
        if (parsedLink) arxivFromLink = parsedLink;
      }
    }

    if (!arxivFromLink || !title) continue;

    const baseId = stripArxivVersion(arxivFromLink.arxivId);
    const absUrl = `https://arxiv.org/abs/${baseId}`;
    const pdfUrl = `https://arxiv.org/pdf/${baseId}.pdf`;

    const authors: string[] = [];
    for (const authorEl of findChildren(entry, 'author')) {
      const nameEl = findChild(authorEl, 'name');
      const authorName = cleanTitleText(
        nameEl
          ? nameEl.directText
          : elementTextRecursive(authorEl, MAX_TITLE_CLEAN_INPUT_CHARS),
      );
      if (authorName && !authors.includes(authorName) && authors.length < MAX_FEED_AUTHORS) {
        authors.push(authorName);
      }
    }

    const publishedAt = normalizeIsoTimestamp(
      findChild(entry, 'published')?.directText ?? findChild(entry, 'updated')?.directText,
    );

    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      tier: source.tier,
      authority: source.authority,
      itemKey: `arxiv:${baseId}`,
      title,
      url: absUrl,
      pdfUrl,
      arxivId: baseId,
      ...(authors.length > 0 ? { authors } : {}),
      publishedAt,
      summary,
    });
  }

  return items;
}

function extractPointsFilterFromNumericFilters(nf: string): number | null {
  for (const rawClause of nf.split(',')) {
    const clause = rawClause.trim();
    if (!clause || !clause.toLowerCase().startsWith('points')) continue;
    let pos = 6;
    while (pos < clause.length && isAsciiWs(clause.charCodeAt(pos))) pos++;
    let strictGt = false;
    if (clause.startsWith('>=', pos)) {
      pos += 2;
    } else if (clause.charCodeAt(pos) === 62 /* '>' */) {
      strictGt = true;
      pos += 1;
    } else {
      continue;
    }
    while (pos < clause.length && isAsciiWs(clause.charCodeAt(pos))) pos++;
    const digits = clause.slice(pos);
    if (/^\d{1,9}$/.test(digits)) {
      const n = Number.parseInt(digits, 10);
      if (Number.isFinite(n) && n >= 0) {
        return strictGt ? n + 1 : n;
      }
    }
  }
  return null;
}


/**
 * Parses an HN `urlOrQuery` into an Algolia Search URL and minimum points
 * threshold in linear time (token-based, zero backtracking regexes). Supports:
 * - Full Algolia `http(s)://` URLs
 * - Inline point filters such as `LLM minPoints:100`, `AI points>=80`,
 *   `transformer points>50`, or `query=LLM&minPoints=100`
 * - Plain keyword queries (defaulting to `DEFAULT_HN_MIN_POINTS = 50`).
 */
export function parseHnUrlOrQuery(
  urlOrQuery: string,
  maxResults: number,
  sinceCutoffSec: number | null,
): { url: string; minPoints: number | null } {
  const trimmed = urlOrQuery.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let minPoints: number | null = null;
    try {
      const parsed = new URL(trimmed);
      const nf = parsed.searchParams.get('numericFilters') ?? '';
      minPoints = extractPointsFilterFromNumericFilters(nf);
    } catch {
      // let safeFetch validate
    }
    return { url: trimmed, minPoints };
  }

  let query = trimmed;
  let minPoints = DEFAULT_HN_MIN_POINTS;

  // Support query-string style `query=...&minPoints=100`
  if (/^(?:query|minPoints|min_points)=/i.test(trimmed)) {
    const params = new URLSearchParams(trimmed);
    query = (params.get('query') ?? '').trim();
    const rawPts = params.get('minPoints') ?? params.get('min_points');
    if (rawPts !== null && /^\d{1,9}$/.test(rawPts.trim())) {
      minPoints = Number.parseInt(rawPts.trim(), 10);
    }
  } else {
    // Token-based linear scan for `minPoints:100`, `min_points=100`, `points>=100`, `points > 99`
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const kept: string[] = [];
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx]!;
      const next = tokens[idx + 1];
      const next2 = tokens[idx + 2];

      const singleMin = /^min[_-]?points[:=](\d{1,9})$/i.exec(tok);
      if (singleMin) {
        minPoints = Number.parseInt(singleMin[1]!, 10);
        continue;
      }
      const singlePts = /^points(>=|>)(\d{1,9})$/i.exec(tok);
      if (singlePts) {
        const n = Number.parseInt(singlePts[2]!, 10);
        minPoints = singlePts[1] === '>' ? n + 1 : n;
        continue;
      }
      if (/^min[_-]?points[:=]$/i.test(tok) && next !== undefined && /^\d{1,9}$/.test(next)) {
        minPoints = Number.parseInt(next, 10);
        idx += 1;
        continue;
      }
      if (/^min[_-]?points$/i.test(tok)) {
        if (next !== undefined && /^[:=](\d{1,9})$/.test(next)) {
          minPoints = Number.parseInt(next.slice(1), 10);
          idx += 1;
          continue;
        }
        if ((next === ':' || next === '=') && next2 !== undefined && /^\d{1,9}$/.test(next2)) {
          minPoints = Number.parseInt(next2, 10);
          idx += 2;
          continue;
        }
      }
      const splitPtsOp = /^points(>=|>)$/i.exec(tok);
      if (splitPtsOp && next !== undefined && /^\d{1,9}$/.test(next)) {
        const n = Number.parseInt(next, 10);
        minPoints = splitPtsOp[1] === '>' ? n + 1 : n;
        idx += 1;
        continue;
      }
      if (/^points$/i.test(tok)) {
        const nextPts = next !== undefined ? /^(>=|>)(\d{1,9})$/.exec(next) : null;
        if (nextPts) {
          const n = Number.parseInt(nextPts[2]!, 10);
          minPoints = nextPts[1] === '>' ? n + 1 : n;
          idx += 1;
          continue;
        }
        if ((next === '>=' || next === '>') && next2 !== undefined && /^\d{1,9}$/.test(next2)) {
          const n = Number.parseInt(next2, 10);
          minPoints = next === '>' ? n + 1 : n;
          idx += 2;
          continue;
        }
      }

      kept.push(tok);
    }
    query = kept.join(' ');
  }

  const u = new URL(HN_ALGOLIA_API_BASE);
  if (query) {
    u.searchParams.set('query', query);
  }
  u.searchParams.set('tags', 'story');
  const numericFilters: string[] = [];
  if (minPoints > 0) {
    numericFilters.push(`points>=${minPoints}`);
  }
  if (sinceCutoffSec !== null) {
    numericFilters.push(`created_at_i>=${sinceCutoffSec}`);
  }
  if (numericFilters.length > 0) {
    u.searchParams.set('numericFilters', numericFilters.join(','));
  }
  u.searchParams.set('hitsPerPage', String(Math.max(1, Math.min(50, Math.floor(maxResults)))));
  return { url: u.toString(), minPoints };
}

/**
 * Parses an HN Algolia JSON response into normalized `VaultFeedItem` entries.
 * Authority defaults to `'commentary'` unless explicitly configured otherwise.
 */
export function parseHnAlgoliaJson(
  rawJson: string,
  source: VaultKnowledgeSource,
  minPoints?: number | null,
): VaultFeedItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new FeedScoutError('Malformed Hacker News Algolia JSON response.', 'malformed_feed', 422);
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { hits?: unknown }).hits)) {
    throw new FeedScoutError(
      'Malformed Hacker News Algolia response: expected an object with a "hits" array.',
      'malformed_feed',
      422,
    );
  }

  const hits = (parsed as { hits: unknown[] }).hits;
  const authority: VaultKnowledgeSourceAuthority = source.authority ?? 'commentary';
  const items: VaultFeedItem[] = [];

  for (const rawHit of hits) {
    if (!rawHit || typeof rawHit !== 'object' || Array.isArray(rawHit)) continue;
    const hit = rawHit as Record<string, unknown>;
    const objectId =
      typeof hit.objectID === 'string'
        ? hit.objectID.trim()
        : typeof hit.objectID === 'number'
          ? String(hit.objectID)
          : '';
    const rawTitle =
      (typeof hit.title === 'string' ? hit.title : null) ??
      (typeof hit.story_title === 'string' ? hit.story_title : null) ??
      '';
    const title = cleanTitleText(rawTitle);
    if (!objectId || !title) continue;

    const rawPoints = typeof hit.points === 'number' && Number.isFinite(hit.points) ? Math.floor(hit.points) : null;
    if (minPoints !== null && minPoints !== undefined && minPoints > 0) {
      if (rawPoints === null || rawPoints < minPoints) continue;
    }

    const discussionUrl = `https://news.ycombinator.com/item?id=${encodeURIComponent(objectId)}`;
    const rawUrl =
      (typeof hit.url === 'string' ? hit.url.trim() : '') ||
      (typeof hit.story_url === 'string' ? hit.story_url.trim() : '');
    const canonicalExternal = rawUrl ? tryCanonicalizeFeedUrl(rawUrl) : null;
    const url = canonicalExternal ?? discussionUrl;

    const rawComments =
      typeof hit.num_comments === 'number' && Number.isFinite(hit.num_comments) && hit.num_comments >= 0
        ? Math.floor(hit.num_comments)
        : null;

    const publishedAt =
      normalizeIsoTimestamp(typeof hit.created_at === 'string' ? hit.created_at : null) ??
      (typeof hit.created_at_i === 'number' && Number.isFinite(hit.created_at_i)
        ? new Date(hit.created_at_i * 1000).toISOString()
        : null);

    const author = typeof hit.author === 'string' ? cleanTitleText(hit.author) : '';
    const storyText = typeof hit.story_text === 'string' ? hit.story_text : '';
    const summary = storyText ? cleanHtmlToPlainText(storyText, MAX_FEED_SUMMARY_CHARS) : '';

    const arxiv = parseArxivUrl(url);
    const baseArxivId = arxiv ? stripArxivVersion(arxiv.arxivId) : null;

    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      tier: source.tier,
      authority,
      itemKey: `hn:${objectId}`.slice(0, MAX_FEED_ITEM_KEY_CHARS),
      title,
      url: baseArxivId ? `https://arxiv.org/abs/${baseArxivId}` : url,
      ...(baseArxivId
        ? { arxivId: baseArxivId, pdfUrl: `https://arxiv.org/pdf/${baseArxivId}.pdf` }
        : {}),
      ...(author ? { authors: [author] } : {}),
      publishedAt,
      summary,
      score: rawPoints !== null && rawPoints >= 0 ? rawPoints : null,
      ...(rawComments !== null ? { commentCount: rawComments } : {}),
      discussionUrl,
    });
  }

  return items;
}

function formatSafeErrorMessage(err: unknown): string {
  if (err instanceof FeedScoutError) return err.message;
  if (err instanceof SafeFetchError) {
    switch (err.code) {
      case 'blocked_ip':
      case 'blocked_scheme':
        return `Blocked feed URL: ${err.message}`;
      case 'timeout':
        return `Feed fetch timed out: ${err.message}`;
      case 'response_too_large':
        return `Feed response exceeded size cap: ${err.message}`;
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : 'Feed fetch failed.';
}

function emptyGrouped(): VaultFeedGroupedItems {
  return {
    vip: { primary: [], commentary: [] },
    triage: { primary: [], commentary: [] },
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(maxConcurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export class NotesFeedScoutService {
  private readonly db: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly feedSecrets?: NotesFeedSecretStore;
  private readonly trustedOrigins: ReadonlySet<string>;
  private readonly logger?: NotesFeedScoutServiceOptions['logger'];
  private readonly now: () => number;
  private readonly safeFetchImpl: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  private readonly dnsLookup?: SafeFetchDnsLookup;
  private readonly fetchTimeoutMs: number;
  private readonly fullContentMaxBytes: number;
  private readonly maxConcurrency: number;

  constructor(opts: NotesFeedScoutServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.feedSecrets = opts.feedSecrets;
    const normalizedOrigins = new Set<string>();
    if (opts.trustedOrigins) {
      for (const origin of opts.trustedOrigins) {
        normalizedOrigins.add(normalizeTrustedOrigin(origin));
      }
    }
    this.trustedOrigins = normalizedOrigins;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => Date.now());
    this.safeFetchImpl = opts.safeFetchImpl ?? safeFetch;
    this.dnsLookup = opts.dnsLookup;
    this.fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FEED_SCOUT_TIMEOUT_MS;
    this.fullContentMaxBytes = Math.max(
      1,
      Math.floor(opts.fullContentMaxBytes ?? FULL_CONTENT_FEED_MAX_BYTES),
    );
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? DEFAULT_FEED_SCOUT_CONCURRENCY);
  }

  /**
   * Scopes `trustedOrigins` strictly to the current source's own exact origin
   * when that origin is in `POCKETAGENT_TRUSTED_FEED_ORIGINS`. Untrusted public
   * feeds receive `undefined` so a redirect from an untrusted feed can NEVER
   * pivot into a private trusted sidecar origin (nor can trusted bridge A pivot
   * into trusted bridge B).
   */
  private trustedOriginsForSource(source: VaultKnowledgeSource): ReadonlySet<string> | undefined {
    if (this.trustedOrigins.size === 0) return undefined;
    if (source.kind !== 'rss' && source.kind !== 'json_feed') return undefined;
    const sourceOrigin = extractValidFeedOrigin(source.urlOrQuery);
    if (!sourceOrigin || !this.trustedOrigins.has(sourceOrigin)) return undefined;
    return new Set([sourceOrigin]);
  }

  /**
   * Resolves optional encrypted, origin-bound bearer auth for `(vaultId, source.id)`.
   * Only attaches `Authorization: Bearer ...` when `targetUrl`'s exact origin
   * matches BOTH the token's stored `bound_origin` (captured at `PUT` time) AND
   * `source.urlOrQuery`'s origin. Fails closed on `feeds/test` URL overrides,
   * edited/synced `vault.json` URL origin changes, and cross-origin pagination.
   */
  private buildSourceAuthHeader(
    vaultId: string,
    source: VaultKnowledgeSource,
    targetUrl: string,
  ): Record<string, string> {
    if (!this.feedSecrets) return {};
    if (source.kind !== 'rss' && source.kind !== 'json_feed') return {};

    const sourceOrigin = extractValidFeedOrigin(source.urlOrQuery);
    const targetOrigin = extractValidFeedOrigin(targetUrl);
    if (!sourceOrigin || !targetOrigin || targetOrigin !== sourceOrigin) {
      return {};
    }

    const resolved = this.feedSecrets.resolveAuthTokenForOrigin(vaultId, source.id, targetOrigin);
    if (resolved.status === 'none' || resolved.status === 'origin_mismatch') {
      return {};
    }
    if (resolved.status === 'unavailable') {
      throw new FeedScoutError(resolved.message, 'fetch_failed', 409);
    }
    return { authorization: `Bearer ${resolved.token}` };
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

  private loadSeenDedupSets(vaultId: string): {
    seenKeysBySource: Map<string, Set<string>>;
    seenUrls: Set<string>;
  } {
    const seenKeysBySource = new Map<string, Set<string>>();
    const seenUrls = new Set<string>();
    const rows = listNoteFeedSeenForVault(this.db, vaultId);
    for (const row of rows) {
      let keys = seenKeysBySource.get(row.source_id);
      if (!keys) {
        keys = new Set<string>();
        seenKeysBySource.set(row.source_id, keys);
      }
      keys.add(row.item_key);
      if (row.url) {
        const canonical = tryCanonicalizeFeedUrl(row.url);
        if (canonical) {
          for (const k of buildUrlDedupKeys(canonical)) {
            seenUrls.add(k);
          }
        } else {
          seenUrls.add(row.url.trim());
        }
      }
    }
    return { seenKeysBySource, seenUrls };
  }

  private async fetchSingleSource(
    vaultId: string,
    source: VaultKnowledgeSource,
    opts: { maxResultsToRequest: number; sinceCutoffMs: number | null },
  ): Promise<{ items: VaultFeedItem[]; authRequired: boolean; authReason: string | null }> {
    const acceptHeader =
      source.kind === 'rss' || source.kind === 'arxiv'
        ? 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1'
        : source.kind === 'json_feed'
          ? 'application/feed+json, application/json;q=0.9, */*;q=0.1'
          : 'application/json, */*;q=0.1';

    let targetUrl: string;
    let hfFilterKeyword: string | null = null;
    let hnMinPoints: number | null = null;

    switch (source.kind) {
      case 'rss':
      case 'json_feed': {
        targetUrl = source.urlOrQuery;
        break;
      }
      case 'hf_papers': {
        const built = buildHfDailyPapersRequestUrl(source.urlOrQuery);
        targetUrl = built.url;
        hfFilterKeyword = built.filterKeyword;
        break;
      }
      case 'arxiv': {
        targetUrl = buildArxivQueryUrl(source.urlOrQuery, opts.maxResultsToRequest);
        break;
      }
      case 'hn': {
        const sinceCutoffSec =
          opts.sinceCutoffMs !== null ? Math.floor(opts.sinceCutoffMs / 1000) : null;
        const built = parseHnUrlOrQuery(source.urlOrQuery, opts.maxResultsToRequest, sinceCutoffSec);
        targetUrl = built.url;
        hnMinPoints = built.minPoints;
        break;
      }
    }

    const authHeaders = this.buildSourceAuthHeader(vaultId, source, targetUrl);
    const scopedTrustedOrigins = this.trustedOriginsForSource(source);

    const response = await this.safeFetchImpl(targetUrl, {
      method: 'GET',
      timeoutMs: this.fetchTimeoutMs,
      maxBytes: DEFAULT_SAFE_FETCH_MAX_BYTES,
      headers: { accept: acceptHeader, ...authHeaders },
      ...(scopedTrustedOrigins ? { trustedOrigins: scopedTrustedOrigins } : {}),
      ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
    });

    const authCheck = detectUpstreamAuthRequired(response);

    if (response.status < 200 || response.status >= 300) {
      if (authCheck.authRequired) {
        throw new FeedScoutError(
          authCheck.reason ??
            `Upstream feed requires authentication (HTTP ${response.status}).`,
          'auth_required',
          401,
        );
      }
      throw new FeedScoutError(
        `Upstream feed returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`,
        'fetch_failed',
        502,
      );
    }

    const bodyText = response.body.toString('utf8');
    let parsedItems: VaultFeedItem[];
    let authRequired = authCheck.authRequired;
    let authReason = authCheck.reason;

    switch (source.kind) {
      case 'rss':
        parsedItems = parseRssOrAtomFeed(bodyText, source, response.finalUrl || targetUrl);
        break;
      case 'json_feed': {
        if (authCheck.authRequired) {
          // A bare `{ "error": "auth_required" }` 200 payload has no `items` array;
          // surface it as auth_required rather than a malformed-feed crash.
          try {
            const parsed = parseJsonFeed11(bodyText, source, {
              baseUrl: response.finalUrl || targetUrl,
            });
            parsedItems = fullContentItemsToDigestItems(parsed.items);
            authRequired = true;
            authReason = parsed.authReason ?? authReason;
          } catch {
            throw new FeedScoutError(
              authReason ?? 'Upstream feed requires re-authentication.',
              'auth_required',
              401,
            );
          }
        } else {
          const parsed = parseJsonFeed11(bodyText, source, {
            baseUrl: response.finalUrl || targetUrl,
          });
          parsedItems = fullContentItemsToDigestItems(parsed.items);
          if (parsed.authRequired) {
            authRequired = true;
            authReason = parsed.authReason ?? authReason ?? 'Upstream feed bridge requires re-authentication.';
          }
        }
        break;
      }
      case 'hf_papers':
        parsedItems = parseHfDailyPapersJson(bodyText, source, hfFilterKeyword);
        break;
      case 'arxiv':
        parsedItems = parseArxivAtomFeed(bodyText, source);
        break;
      case 'hn':
        parsedItems = parseHnAlgoliaJson(bodyText, source, hnMinPoints);
        break;
    }

    if (opts.sinceCutoffMs !== null) {
      const cutoff = opts.sinceCutoffMs;
      parsedItems = parsedItems.filter((item) => {
        if (!item.publishedAt) return true;
        const ts = Date.parse(item.publishedAt);
        return !Number.isFinite(ts) || ts >= cutoff;
      });
    }

    return { items: parsedItems, authRequired, authReason };
  }

  /**
   * PA-340: Full-content paginated feed fetch for Phase 2's import pipeline.
   *
   * Supports JSON Feed 1.1 (`content_html`, `next_url`, tags, attachments,
   * `_bridge` metadata) and RSS 2.0 / Atom (`<content:encoded>` / `<content>`,
   * RFC 5005 `<link rel="next">`), returning bounded `rawHtml` per item and
   * pagination cursor `nextUrl`. Never mutates `note_feed_seen` and never
   * throws on upstream `auth_required` or per-source fetch errors.
   */
  async fetchFullContentSource(
    vaultId: string,
    sourceOrId: string | VaultKnowledgeSource,
    opts: FetchFullContentFeedOptions = {},
  ): Promise<FetchFullContentFeedResult> {
    this.assertNotesVault(vaultId);

    let source: VaultKnowledgeSource;
    if (typeof sourceOrId === 'string') {
      const vaultCfg = this.notesVaultConfig.getConfig(vaultId);
      const knowledge = normalizeVaultKnowledgeConfig(vaultCfg.config.knowledge);
      const found = knowledge.sources.find((s) => s.id === sourceOrId);
      if (!found) {
        throw new FeedScoutError(
          `Source "${sourceOrId}" is not configured in vault.json knowledge.sources.`,
          'invalid_source',
          404,
        );
      }
      source = found;
    } else {
      source = sourceOrId;
    }

    const adminUrl = source.adminUrl ?? null;

    if (source.kind !== 'json_feed' && source.kind !== 'rss') {
      return {
        ok: false,
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        finalUrl: null,
        feedTitle: null,
        homePageUrl: null,
        nextUrl: null,
        items: [],
        authRequired: false,
        authReason: null,
        adminUrl,
        error: `Full-content feed reading is only supported for "json_feed" and "rss" sources (got "${source.kind}").`,
      };
    }

    const sourceOrigin = extractValidFeedOrigin(source.urlOrQuery);
    let targetUrl = source.urlOrQuery;
    if (opts.pageUrl !== undefined) {
      const validatedPageUrl = tryValidateHttpFeedUrl(opts.pageUrl, source.urlOrQuery);
      if (!validatedPageUrl) {
        return {
          ok: false,
          sourceId: source.id,
          sourceName: source.name,
          sourceKind: source.kind,
          finalUrl: null,
          feedTitle: null,
          homePageUrl: null,
          nextUrl: null,
          items: [],
          authRequired: false,
          authReason: null,
          adminUrl,
          error: 'Invalid pagination pageUrl; must be a valid http:// or https:// URL without embedded credentials.',
        };
      }
      const pageOrigin = extractValidFeedOrigin(validatedPageUrl);
      if (!sourceOrigin || !pageOrigin || pageOrigin !== sourceOrigin) {
        return {
          ok: false,
          sourceId: source.id,
          sourceName: source.name,
          sourceKind: source.kind,
          finalUrl: null,
          feedTitle: null,
          homePageUrl: null,
          nextUrl: null,
          items: [],
          authRequired: false,
          authReason: null,
          adminUrl,
          error: 'Refusing cross-origin pagination URL; pageUrl must match the source origin.',
        };
      }
      targetUrl = validatedPageUrl;
    }

    const acceptHeader =
      source.kind === 'json_feed'
        ? 'application/feed+json, application/json;q=0.9, */*;q=0.1'
        : 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1';

    const effectiveMaxBytes =
      opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? Math.min(this.fullContentMaxBytes, Math.floor(opts.maxBytes))
        : this.fullContentMaxBytes;

    try {
      const authHeaders = this.buildSourceAuthHeader(vaultId, source, targetUrl);
      const scopedTrustedOrigins = this.trustedOriginsForSource(source);
      const response = await this.safeFetchImpl(targetUrl, {
        method: 'GET',
        timeoutMs: this.fetchTimeoutMs,
        maxBytes: effectiveMaxBytes,
        headers: { accept: acceptHeader, ...authHeaders },
        ...(scopedTrustedOrigins ? { trustedOrigins: scopedTrustedOrigins } : {}),
        ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
      });

      const authCheck = detectUpstreamAuthRequired(response);

      if (response.status < 200 || response.status >= 300) {
        if (authCheck.authRequired) {
          return {
            ok: false,
            sourceId: source.id,
            sourceName: source.name,
            sourceKind: source.kind,
            finalUrl: response.finalUrl || targetUrl,
            feedTitle: null,
            homePageUrl: null,
            nextUrl: null,
            items: [],
            authRequired: true,
            authReason: authCheck.reason,
            adminUrl,
            error:
              authCheck.reason ??
              `Upstream feed requires authentication (HTTP ${response.status}).`,
          };
        }
        return {
          ok: false,
          sourceId: source.id,
          sourceName: source.name,
          sourceKind: source.kind,
          finalUrl: response.finalUrl || targetUrl,
          feedTitle: null,
          homePageUrl: null,
          nextUrl: null,
          items: [],
          authRequired: false,
          authReason: null,
          adminUrl,
          error: `Upstream feed returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`,
        };
      }

      const bodyText = response.body.toString('utf8');
      const baseUrl = response.finalUrl || targetUrl;
      let parsed: ParsedFullContentFeed;

      if (source.kind === 'json_feed') {
        try {
          parsed = parseJsonFeed11(bodyText, source, {
            baseUrl,
            maxHtmlChars: opts.maxHtmlChars,
          });
        } catch (parseErr) {
          if (authCheck.authRequired) {
            return {
              ok: false,
              sourceId: source.id,
              sourceName: source.name,
              sourceKind: source.kind,
              finalUrl: baseUrl,
              feedTitle: null,
              homePageUrl: null,
              nextUrl: null,
              items: [],
              authRequired: true,
              authReason: authCheck.reason,
              adminUrl,
              error: authCheck.reason ?? 'Upstream feed requires re-authentication.',
            };
          }
          throw parseErr;
        }
      } else {
        parsed = parseRssOrAtomFullContent(bodyText, source, {
          baseUrl,
          maxHtmlChars: opts.maxHtmlChars,
        });
      }

      let items = parsed.items;
      if (opts.sinceCutoffMs !== undefined && opts.sinceCutoffMs !== null) {
        const cutoff = opts.sinceCutoffMs;
        items = items.filter((item) => {
          if (!item.publishedAt) return true;
          const ts = Date.parse(item.publishedAt);
          return !Number.isFinite(ts) || ts >= cutoff;
        });
      }

      const authRequired = authCheck.authRequired || parsed.authRequired;
      const authReason = parsed.authReason ?? authCheck.reason;

      return {
        ok: true,
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        finalUrl: baseUrl,
        feedTitle: parsed.title,
        homePageUrl: parsed.homePageUrl,
        nextUrl: parsed.nextUrl,
        items,
        authRequired,
        authReason,
        adminUrl,
        error: null,
      };
    } catch (err) {
      const isAuthErr = err instanceof FeedScoutError && err.code === 'auth_required';
      return {
        ok: false,
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        finalUrl: null,
        feedTitle: null,
        homePageUrl: null,
        nextUrl: null,
        items: [],
        authRequired: isAuthErr,
        authReason: isAuthErr ? formatSafeErrorMessage(err) : null,
        adminUrl,
        error: formatSafeErrorMessage(err),
      };
    }
  }

  /**
   * Runs the deterministic feed scout across enabled sources configured in
   * `.pocketagent-notes/vault.json` (`knowledge.sources`), deduplicating
   * against `note_feed_seen` and already-clipped `note_knowledge_meta.source_url`,
   * grouping by `tier` (`vip`/`triage`) and `authority` (`primary`/`commentary`),
   * and optionally recording returned items in `note_feed_seen`.
   */
  async fetchVaultFeeds(
    vaultId: string,
    req: FetchVaultFeedsRequest = {},
  ): Promise<FetchVaultFeedsResponse> {
    this.assertNotesVault(vaultId);
    const fetchedAt = this.now();
    const markSeen = req.markSeen ?? true;
    const sinceCutoffMs =
      req.sinceHours !== undefined ? fetchedAt - req.sinceHours * 3_600_000 : null;

    const vaultCfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(vaultCfg.config.knowledge);
    const allSourcesById = new Map<string, VaultKnowledgeSource>();
    for (const s of knowledge.sources) {
      allSourcesById.set(s.id, s);
    }

    const errors: VaultFeedSourceError[] = [];
    const selectedSources: VaultKnowledgeSource[] = [];

    if (req.sourceIds && req.sourceIds.length > 0) {
      const seenRequested = new Set<string>();
      for (const rawId of req.sourceIds) {
        const id = rawId.trim();
        if (!id || seenRequested.has(id)) continue;
        seenRequested.add(id);
        const found = allSourcesById.get(id);
        if (!found) {
          errors.push({
            sourceId: id,
            error: `Source "${id}" is not configured in vault.json knowledge.sources.`,
          });
          continue;
        }
        if (!found.enabled) {
          errors.push({
            sourceId: found.id,
            sourceName: found.name,
            sourceKind: found.kind,
            error: `Source "${found.id}" is disabled in vault.json.`,
          });
          continue;
        }
        selectedSources.push(found);
      }
    } else {
      for (const s of knowledge.sources) {
        if (s.enabled) selectedSources.push(s);
      }
    }

    if (selectedSources.length === 0) {
      return {
        vaultId,
        fetchedAt,
        sourcesChecked: 0,
        markedSeen: false,
        dedupedCount: 0,
        items: [],
        grouped: emptyGrouped(),
        errors,
      };
    }

    // Prioritize VIP before Triage and Primary before Commentary during cross-source
    // URL deduplication so higher-signal sources win when the same paper/URL appears in both.
    const orderedSources = selectedSources
      .map((source, index) => ({ source, index }))
      .sort((a, b) => {
        const tierCmp = (a.source.tier === 'vip' ? 0 : 1) - (b.source.tier === 'vip' ? 0 : 1);
        if (tierCmp !== 0) return tierCmp;
        const authCmp =
          (a.source.authority === 'primary' ? 0 : 1) - (b.source.authority === 'primary' ? 0 : 1);
        if (authCmp !== 0) return authCmp;
        return a.index - b.index;
      })
      .map((entry) => entry.source);

    const { seenKeysBySource, seenUrls } = this.loadSeenDedupSets(vaultId);
    const clippedUrls = this.loadClippedSourceUrls(vaultId);

    const fetchedResults = await mapWithConcurrency(
      orderedSources,
      this.maxConcurrency,
      async (
        source,
      ): Promise<
        | { source: VaultKnowledgeSource; items: VaultFeedItem[]; authRequired: boolean; authReason: string | null }
        | { source: VaultKnowledgeSource; error: string; authRequired: boolean }
      > => {
        try {
          const requestCount = Math.min(50, Math.max(source.maxItemsPerFetch * 2, source.maxItemsPerFetch));
          const fetched = await this.fetchSingleSource(vaultId, source, {
            maxResultsToRequest: requestCount,
            sinceCutoffMs,
          });
          return {
            source,
            items: fetched.items,
            authRequired: fetched.authRequired,
            authReason: fetched.authReason,
          };
        } catch (err) {
          return {
            source,
            error: formatSafeErrorMessage(err),
            authRequired: err instanceof FeedScoutError && err.code === 'auth_required',
          };
        }
      },
    );

    let dedupedCount = 0;
    const acceptedItems: VaultFeedItem[] = [];
    const batchSeenKeysBySource = new Map<string, Set<string>>();
    const batchSeenUrls = new Set<string>();

    for (const outcome of fetchedResults) {
      if ('error' in outcome) {
        errors.push({
          sourceId: outcome.source.id,
          sourceName: outcome.source.name,
          sourceKind: outcome.source.kind,
          error: outcome.error,
          ...(outcome.authRequired
            ? {
                authRequired: true,
                ...(outcome.source.adminUrl ? { adminUrl: outcome.source.adminUrl } : {}),
              }
            : {}),
        });
        continue;
      }

      const { source, items, authRequired, authReason } = outcome;
      if (authRequired) {
        errors.push({
          sourceId: source.id,
          sourceName: source.name,
          sourceKind: source.kind,
          error: authReason ?? 'Upstream feed bridge requires re-authentication.',
          authRequired: true,
          ...(source.adminUrl ? { adminUrl: source.adminUrl } : {}),
        });
      }
      const persistedKeys = seenKeysBySource.get(source.id);
      let batchKeys = batchSeenKeysBySource.get(source.id);
      if (!batchKeys) {
        batchKeys = new Set<string>();
        batchSeenKeysBySource.set(source.id, batchKeys);
      }

      let acceptedForSource = 0;
      for (const item of items) {
        if (acceptedForSource >= source.maxItemsPerFetch) break;

        const urlDedupKeys = buildUrlDedupKeys(item.url);
        const isDuplicate =
          persistedKeys?.has(item.itemKey) === true ||
          batchKeys.has(item.itemKey) ||
          urlDedupKeys.some(
            (k) => clippedUrls.has(k) || seenUrls.has(k) || batchSeenUrls.has(k),
          );

        if (isDuplicate) {
          dedupedCount++;
          continue;
        }

        batchKeys.add(item.itemKey);
        for (const k of urlDedupKeys) batchSeenUrls.add(k);
        acceptedItems.push(item);
        acceptedForSource++;
      }
    }

    const grouped = emptyGrouped();
    for (const item of acceptedItems) {
      grouped[item.tier][item.authority].push(item);
    }

    const orderedItems: VaultFeedItem[] = [
      ...grouped.vip.primary,
      ...grouped.vip.commentary,
      ...grouped.triage.primary,
      ...grouped.triage.commentary,
    ];

    let didMarkSeen = false;
    if (markSeen && orderedItems.length > 0) {
      const seenRows: NoteFeedSeenRow[] = orderedItems.map((item) => ({
        vault_id: vaultId,
        source_id: item.sourceId,
        item_key: item.itemKey,
        title: item.title,
        url: item.url,
        seen_at: fetchedAt,
      }));
      upsertNoteFeedSeen(this.db, seenRows, fetchedAt);
      didMarkSeen = true;
    }

    this.logger?.debug?.(
      {
        vaultId,
        sourcesChecked: orderedSources.length,
        returned: orderedItems.length,
        dedupedCount,
        errorCount: errors.length,
        markedSeen: didMarkSeen,
      },
      'vault feed scout completed',
    );

    return {
      vaultId,
      fetchedAt,
      sourcesChecked: orderedSources.length,
      markedSeen: didMarkSeen,
      dedupedCount,
      items: orderedItems,
      grouped,
      errors,
    };
  }

  /**
   * PA-332: Explicitly records scouted items in `note_feed_seen` without
   * issuing any outbound HTTP requests (called by Knowledge Hub only after the
   * digest note has been durably saved to disk).
   */
  markVaultFeedsSeen(
    vaultId: string,
    req: MarkVaultFeedsSeenRequest,
  ): MarkVaultFeedsSeenResponse {
    this.assertNotesVault(vaultId);
    const seenAt = this.now();
    if (req.items.length === 0) {
      return { ok: true, vaultId, markedCount: 0 };
    }
    const rows: NoteFeedSeenRow[] = req.items.map((item) => {
      const title = (item.title ?? '').trim().slice(0, MAX_MARK_FEED_SEEN_TITLE_CHARS);
      const rawUrl = (item.url ?? '').trim();
      // Drop oversized URLs (> MAX_MARK_FEED_SEEN_URL_CHARS) to '' rather than
      // truncating them (which could falsely collide in `seenUrls`); `item_key`
      // still uniquely deduplicates the item for this source.
      const url = rawUrl.length <= MAX_MARK_FEED_SEEN_URL_CHARS ? rawUrl : '';
      return {
        vault_id: vaultId,
        source_id: item.sourceId,
        item_key: item.itemKey,
        title,
        url,
        seen_at: seenAt,
      };
    });
    upsertNoteFeedSeen(this.db, rows, seenAt);
    this.logger?.debug?.(
      { vaultId, markedCount: rows.length },
      'vault feed items marked seen',
    );
    return { ok: true, vaultId, markedCount: rows.length };
  }

  /**
   * Fetches and previews up to 5 items from a single candidate source config
   * WITHOUT writing to `note_feed_seen` (used by Vault Settings UI).
   */
  async testVaultFeed(
    vaultId: string,
    req: TestVaultFeedRequest,
  ): Promise<TestVaultFeedResponse> {
    this.assertNotesVault(vaultId);
    const fetchedAt = this.now();
    const sinceCutoffMs =
      req.sinceHours !== undefined ? fetchedAt - req.sinceHours * 3_600_000 : null;

    const defaultAuthority: VaultKnowledgeSourceAuthority =
      req.source.kind === 'hn' ? 'commentary' : 'primary';
    const previewLimit = Math.min(MAX_FEED_TEST_ITEMS, req.source.maxItemsPerFetch ?? MAX_FEED_TEST_ITEMS);

    const normalizedSource: VaultKnowledgeSource = {
      id: req.source.id,
      name: req.source.name,
      kind: req.source.kind,
      urlOrQuery: req.source.urlOrQuery,
      tier: req.source.tier,
      authority: req.source.authority ?? defaultAuthority,
      maxItemsPerFetch: previewLimit,
      enabled: req.source.enabled,
      ...(req.source.adminUrl ? { adminUrl: req.source.adminUrl } : {}),
    };

    try {
      const fetched = await this.fetchSingleSource(vaultId, normalizedSource, {
        maxResultsToRequest: previewLimit,
        sinceCutoffMs,
      });
      return {
        ok: true,
        vaultId,
        fetchedAt,
        source: normalizedSource,
        items: fetched.items.slice(0, previewLimit),
        error: fetched.authRequired ? (fetched.authReason ?? 'Upstream feed requires re-authentication.') : null,
        ...(fetched.authRequired
          ? {
              authRequired: true,
              ...(normalizedSource.adminUrl ? { adminUrl: normalizedSource.adminUrl } : {}),
            }
          : {}),
      };
    } catch (err) {
      const isAuthErr = err instanceof FeedScoutError && err.code === 'auth_required';
      return {
        ok: false,
        vaultId,
        fetchedAt,
        source: normalizedSource,
        items: [],
        error: formatSafeErrorMessage(err),
        ...(isAuthErr
          ? {
              authRequired: true,
              ...(normalizedSource.adminUrl ? { adminUrl: normalizedSource.adminUrl } : {}),
            }
          : {}),
      };
    }
  }
}
