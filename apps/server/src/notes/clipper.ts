import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import {
  hasWindowsUnsafeFilenameSegment,
  normalizeVaultKnowledgeConfig,
  validateVaultKnowledgeFolderPath,
  type BrowserClipRequest,
  type ClipUrlExtractor,
  type ClipUrlRequest,
  type ClipUrlResponse,
  type ClipUrlSourceTier,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import {
  DEFAULT_SAFE_FETCH_MAX_BYTES,
  DEFAULT_SAFE_FETCH_TIMEOUT_MS,
  SAFE_FETCH_PDF_MAX_BYTES,
  SafeFetchError,
  resolveAndValidateUrl,
  safeFetch,
  type SafeFetchDnsLookup,
  type SafeFetchOptions,
  type SafeFetchResponse,
} from '../net/safe-fetch.js';
import {
  readPlannerSettings,
  resolvePlannerUrlFetchApiKey,
} from '../planner/store.js';
import { scrapeUrlWithFirecrawl } from '../planner/tools.js';
import { buildChildEnv } from '../sessions/env.js';
import { isContained } from '../workspaces/index.js';
import type { NotesSyncService } from './sync.js';
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-330 (Notes Knowledge Studio, Phase 4): SSRF-safe URL & arXiv paper clipper
 * landing clean, deduplicated Markdown with YAML frontmatter into `raw/`.
 *
 * Security & durability invariants:
 * - Every outbound fetch uses `net/safe-fetch.ts` (scheme allowlist, DNS+IP
 *   validation, pinned IP, manual redirect re-validation, timeouts, byte caps).
 *   Even when Firecrawl (`urlFetch`) is configured, the user-supplied target
 *   URL passes `resolveAndValidateUrl` before Firecrawl is ever called so
 *   Firecrawl cannot be turned into a LAN/metadata SSRF proxy.
 * - PDF extraction invokes `pdftotext` via `execFile` (argv-only, no shell)
 *   with `buildChildEnv` (stripping all `POCKETAGENT_*` env vars) and bounded
 *   output/timeout caps.
 * - Vault writes enforce safe relative paths, `.gitignore`/hidden-folder
 *   exclusions (`.obsidian/`, `.annotations/`, `.git/`, `.pocketagent-notes/`),
 *   symlink refusal, `fs.realpath` containment, exclusive atomic creation
 *   (`openNoFollow` + `O_CREAT | O_EXCL`), `NotesSyncService.withVaultWriteLock`,
 *   `DocWorkspaceService.withFileMutationLock`, `doc_file_versions` recording,
 *   and post-clip `notesSync.syncVault`.
 * - Clipped page contents are NEVER written to server logs.
 */

export const MAX_CLIP_BODY_CHARS = 500_000;
export const MAX_PDFTOTEXT_OUTPUT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_PDFTOTEXT_TIMEOUT_MS = 30_000;
export const DEFAULT_CLIP_SYNC_WAIT_MS = 5_000;
const MAX_DEDUP_SCAN_FILES = 5_000;
const DEDUP_FRONTMATTER_READ_BYTES = 8 * 1024;
const MAX_SLUG_LENGTH = 64;
const MAX_COLLISION_ATTEMPTS = 50;

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'igshid',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'ref_src',
  'ref_url',
  'vero_id',
  's_cid',
  'spm',
  'scm',
  'share_code',
]);

const ARXIV_HOSTS = new Set(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org']);
const ZHIHU_HOSTS = new Set(['zhihu.com', 'www.zhihu.com', 'm.zhihu.com']);
const ZHIHU_QUESTION_ANSWER_RE = /^\/question\/(\d+)\/answer\/(\d+)$/i;
const ZHIHU_ANSWER_ONLY_RE = /^\/answer\/(\d+)$/i;
const MAX_SLUG_UTF8_BYTES = 120;
const ARXIV_MODERN_ID_RE = /^(\d{4}\.\d{4,5}(?:v\d+)?)$/;
const ARXIV_LEGACY_ID_RE = /^([a-z-]+(?:\.[a-zA-Z-]+)?\/\d{7}(?:v\d+)?)$/;

export type ClipperErrorCode =
  | 'invalid_url'
  | 'blocked_url'
  | 'forbidden'
  | 'invalid_folder'
  | 'conflict'
  | 'fetch_failed'
  | 'response_too_large'
  | 'timeout'
  | 'pdftotext_missing'
  | 'extraction_failed';

export class ClipperError extends Error {
  override readonly name = 'ClipperError';
  constructor(
    message: string,
    readonly code: ClipperErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface ArxivUrlMatch {
  arxivId: string;
  canonicalAbsUrl: string;
  pdfUrl: string;
  apiUrl: string;
}

export interface ArxivMetadata {
  title: string;
  authors: string[];
  abstract: string;
  published: string | null;
  primaryCategory: string | null;
}

export interface UrlFetchRuntimeConfig {
  enabled: boolean;
  baseUrl: string | null;
  apiKey: string | null;
}

export type PdfToTextRunner = (
  pdfPath: string,
  opts: { cwd: string; timeoutMs: number; maxBuffer: number; env: Record<string, string> },
) => Promise<string>;

export interface NotesClipperServiceOptions {
  db?: Db;
  docWorkspaces: DocWorkspaceService;
  notesVaultConfig: NotesVaultConfigService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  now?: () => Date;
  safeFetchImpl?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  dnsLookup?: SafeFetchDnsLookup;
  firecrawlFetchImpl?: typeof fetch;
  getUrlFetchConfig?: () => UrlFetchRuntimeConfig;
  pdftotextBin?: string;
  pdftotextRunner?: PdfToTextRunner;
  pdftotextTimeoutMs?: number;
  fetchTimeoutMs?: number;
  syncWaitMs?: number;
}

function trimTrailingChar(str: string, charCode: number): string {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === charCode) {
    end--;
  }
  return end === str.length ? str : str.slice(0, end);
}

function trimBoundaryChar(str: string, charCode: number): string {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === charCode) {
    start++;
  }
  while (end > start && str.charCodeAt(end - 1) === charCode) {
    end--;
  }
  return start === 0 && end === str.length ? str : str.slice(start, end);
}

/**
 * Detects arXiv abstract, PDF, or HTML links and returns normalized URLs for
 * metadata lookup, PDF download, and deduplication.
 */
export function parseArxivUrl(rawUrl: string): ArxivUrlMatch | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!ARXIV_HOSTS.has(host)) return null;

  const cleanPath = trimTrailingChar(parsed.pathname, 47 /* '/' */);
  const prefixMatch = /^\/(abs|pdf|html)\/(.+)$/i.exec(cleanPath);
  if (!prefixMatch) return null;

  let candidate = prefixMatch[2]!;
  if (prefixMatch[1]!.toLowerCase() === 'pdf' && candidate.toLowerCase().endsWith('.pdf')) {
    candidate = candidate.slice(0, -4);
  }
  candidate = trimTrailingChar(candidate, 47 /* '/' */);

  const idMatch = ARXIV_MODERN_ID_RE.exec(candidate) ?? ARXIV_LEGACY_ID_RE.exec(candidate);
  if (!idMatch) return null;

  const arxivId = idMatch[1]!;
  return {
    arxivId,
    canonicalAbsUrl: `https://arxiv.org/abs/${arxivId}`,
    pdfUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
    apiUrl: `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`,
  };
}

/**
 * Canonicalizes a clip URL for consistent frontmatter storage and deduplication:
 * - Normalizes arXiv `/abs/`, `/pdf/`, `/html/` URLs to `https://arxiv.org/abs/<id>`.
 * - Strips URL hash fragments and common tracking parameters (`utm_*`, `fbclid`, `gclid`, etc.).
 * - Sorts remaining query parameters deterministically.
 * - Strips trailing slashes on non-root paths.
 */
export function canonicalizeClipUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ClipperError('Invalid URL.', 'invalid_url', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ClipperError(
      `Unsupported URL scheme "${parsed.protocol}"; only http:// and https:// URLs are allowed.`,
      'blocked_url',
      400,
    );
  }
  if (!parsed.hostname) {
    throw new ClipperError('URL must include a hostname.', 'invalid_url', 400);
  }

  const arxiv = parseArxivUrl(parsed.toString());
  if (arxiv) {
    return arxiv.canonicalAbsUrl;
  }

  parsed.hash = '';

  const keptParams: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
      continue;
    }
    keptParams.push([k, v]);
  }
  keptParams.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  parsed.search = '';
  for (const [k, v] of keptParams) {
    parsed.searchParams.append(k, v);
  }

  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = trimTrailingChar(parsed.pathname, 47 /* '/' */) || '/';
  }

  // PA-342: Normalize Zhihu answer URL variants (`/question/<qid>/answer/<aid>` and
  // `/answer/<aid>`, including `m.zhihu.com` and `zhihu.com`) consistently so both
  // deduplicate to the same canonical URL.
  if (ZHIHU_HOSTS.has(parsed.hostname.toLowerCase())) {
    const qaMatch = ZHIHU_QUESTION_ANSWER_RE.exec(parsed.pathname);
    const ansMatch = qaMatch ? null : ZHIHU_ANSWER_ONLY_RE.exec(parsed.pathname);
    const answerId = qaMatch?.[2] ?? ansMatch?.[1] ?? null;
    if (answerId) {
      parsed.protocol = 'https:';
      parsed.hostname = 'www.zhihu.com';
      parsed.port = '';
      parsed.pathname = `/answer/${answerId}`;
    }
  }

  return parsed.toString();
}

function truncateSlugSafely(input: string, maxCodePoints: number, maxUtf8Bytes: number): string {
  let out = '';
  let codePoints = 0;
  let bytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (codePoints + 1 > maxCodePoints || bytes + chBytes > maxUtf8Bytes) {
      break;
    }
    out += ch;
    codePoints++;
    bytes += chBytes;
  }
  return out;
}

/**
 * Produces a safe, CJK-friendly Unicode filename slug from a title or URL fallback.
 * Preserves Unicode letters and digits (including Han/Hiragana/Katakana/Hangul),
 * folds Latin diacritics to ASCII lowercase, strips control/path/Windows-unsafe
 * characters, bounds length in both code points and UTF-8 bytes, and falls back
 * cleanly to URL segments or `'clip'`.
 */
export function slugifyClipTitle(title: string, fallbackUrl?: string): string {
  const clean = (input: string): string => {
    const normalized = input
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .normalize('NFC')
      .toLowerCase();
    // Linear-time character scan: keep Unicode letters/digits (`\p{L}`, `\p{N}`),
    // collapse any other run (spaces, punctuation, path separators, control/Windows-unsafe chars) to `-`.
    const dashed = normalized.replace(/[^\p{L}\p{N}]+/gu, '-');
    const trimmed = trimBoundaryChar(dashed, 45 /* '-' */);
    const bounded = truncateSlugSafely(trimmed, MAX_SLUG_LENGTH, MAX_SLUG_UTF8_BYTES);
    return trimTrailingChar(bounded, 45 /* '-' */);
  };

  let slug = clean(title);
  if (!slug && fallbackUrl) {
    try {
      const u = new URL(fallbackUrl);
      const lastSeg = u.pathname.split('/').filter(Boolean).pop() ?? u.hostname;
      let decodedSeg = lastSeg;
      try {
        decodedSeg = decodeURIComponent(lastSeg);
      } catch {
        // keep raw segment
      }
      slug = clean(decodedSeg.replace(/\.[^.]+$/, ''));
      if (!slug) slug = clean(u.hostname);
    } catch {
      // fall through
    }
  }
  if (!slug || hasWindowsUnsafeFilenameSegment(slug)) {
    return 'clip';
  }
  return slug;
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function unwrapXmlCdata(text: string): string {
  if (!text.includes('<![CDATA[')) return text;
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('<![CDATA[', pos);
    if (start === -1) {
      out += text.slice(pos);
      break;
    }
    const contentStart = start + 9;
    const end = text.indexOf(']]>', contentStart);
    if (end === -1) {
      out += text.slice(pos);
      break;
    }
    out += text.slice(pos, start) + text.slice(contentStart, end);
    pos = end + 3;
  }
  return out;
}

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return fallback;
  return String.fromCodePoint(cp);
}

function decodeXmlEntities(text: string): string {
  return unwrapXmlCdata(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, dec: string) => safeFromCodePoint(Number(dec), m))
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex: string) => safeFromCodePoint(parseInt(hex, 16), m))
    .replace(/&amp;/g, '&');
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Length-preserving ASCII-only lowercase helper (strict 1:1 UTF-16 mapping).
 * Unlike `String.prototype.toLowerCase()`, which expands characters such as
 * `'İ'` (U+0130) into two UTF-16 code units (`'i\u0307'`) and shifts every
 * subsequent index, this guarantees `asciiLowerCase(s).length === s.length`
 * so offsets found in the lowercased copy slice the original string accurately.
 */
function asciiLowerCase(str: string): string {
  return str.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function isXmlTagBoundaryChar(ch: number): boolean {
  return ch === 62 /* '>' */ || ch === 47 /* '/' */ || ch === 32 /* ' ' */ || ch === 9 /* '\t' */ || ch === 10 /* '\n' */ || ch === 13 /* '\r' */;
}

/**
 * Linear-time XML element extractor (`indexOf`-based, zero regex backtracking)
 * safe on untrusted Atom feeds up to the 2 MiB fetch cap.
 */
function findXmlElement(
  xml: string,
  lowerXml: string,
  tagLower: string,
  fromIndex = 0,
): { openTagAttrs: string; inner: string; nextPos: number } | null {
  const openNeedle = `<${tagLower}`;
  const closeNeedle = `</${tagLower}>`;
  let cursor = fromIndex;
  while (cursor < lowerXml.length) {
    const start = lowerXml.indexOf(openNeedle, cursor);
    if (start === -1) return null;
    const afterName = start + openNeedle.length;
    if (afterName >= lowerXml.length) return null;
    if (!isXmlTagBoundaryChar(lowerXml.charCodeAt(afterName))) {
      cursor = afterName;
      continue;
    }
    const openEnd = lowerXml.indexOf('>', afterName);
    if (openEnd === -1) return null;
    const openTagAttrs = xml.slice(afterName, openEnd);
    if (openEnd > afterName && lowerXml.charCodeAt(openEnd - 1) === 47 /* '/' */) {
      return { openTagAttrs, inner: '', nextPos: openEnd + 1 };
    }
    const closeStart = lowerXml.indexOf(closeNeedle, openEnd + 1);
    if (closeStart === -1) return null;
    return {
      openTagAttrs,
      inner: xml.slice(openEnd + 1, closeStart),
      nextPos: closeStart + closeNeedle.length,
    };
  }
  return null;
}

function extractXmlAttr(openTagAttrs: string, attrName: string): string | null {
  const lower = asciiLowerCase(openTagAttrs);
  const needle = `${asciiLowerCase(attrName)}=`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return null;
    if (idx > 0 && !isXmlTagBoundaryChar(lower.charCodeAt(idx - 1))) {
      pos = idx + needle.length;
      continue;
    }
    const quoteIdx = idx + needle.length;
    if (quoteIdx >= openTagAttrs.length) return null;
    const quote = openTagAttrs.charAt(quoteIdx);
    if (quote !== '"' && quote !== "'") {
      pos = quoteIdx;
      continue;
    }
    const endQuote = openTagAttrs.indexOf(quote, quoteIdx + 1);
    if (endQuote === -1) return null;
    return openTagAttrs.slice(quoteIdx + 1, endQuote);
  }
  return null;
}

/**
 * Parses an arXiv Atom query response (`export.arxiv.org/api/query?id_list=...`)
 * for title, authors, abstract, published date, and primary category.
 */
export function parseArxivAtomMetadata(xml: string): ArxivMetadata | null {
  const lowerXml = asciiLowerCase(xml);
  const entryEl = findXmlElement(xml, lowerXml, 'entry', 0);
  if (!entryEl) return null;
  const entry = entryEl.inner;
  const lowerEntry = asciiLowerCase(entry);

  const titleEl = findXmlElement(entry, lowerEntry, 'title', 0);
  const title = titleEl ? collapseWhitespace(decodeXmlEntities(titleEl.inner)) : '';
  if (!title) return null;

  const summaryEl = findXmlElement(entry, lowerEntry, 'summary', 0);
  const abstract = summaryEl ? collapseWhitespace(decodeXmlEntities(summaryEl.inner)) : '';

  const authors: string[] = [];
  let authorCursor = 0;
  while (authorCursor < lowerEntry.length) {
    const authorEl = findXmlElement(entry, lowerEntry, 'author', authorCursor);
    if (!authorEl) break;
    authorCursor = authorEl.nextPos;
    const nameEl = findXmlElement(authorEl.inner, asciiLowerCase(authorEl.inner), 'name', 0);
    if (nameEl) {
      const name = collapseWhitespace(decodeXmlEntities(nameEl.inner));
      if (name) authors.push(name);
    }
  }

  const publishedEl = findXmlElement(entry, lowerEntry, 'published', 0);
  const published = publishedEl
    ? collapseWhitespace(decodeXmlEntities(publishedEl.inner)).slice(0, 10) || null
    : null;

  const catEl = findXmlElement(entry, lowerEntry, 'arxiv:primary_category', 0);
  const catTerm = catEl ? extractXmlAttr(catEl.openTagAttrs, 'term') : null;
  const primaryCategory = catTerm ? decodeXmlEntities(catTerm).trim() || null : null;

  return { title, authors, abstract, published, primaryCategory };
}

/**
 * Linear-time normalization for untrusted extracted text (plain text, Markdown,
 * PDF text, Firecrawl output, and Turndown output): normalizes line endings and
 * form feeds, strips trailing spaces/tabs per line, collapses 3+ blank lines,
 * trims leading/trailing whitespace, and enforces `MAX_CLIP_BODY_CHARS`.
 */
export function normalizeExtractedText(raw: string): string {
  const withLf = raw.replace(/\r\n?/g, '\n').replace(/\f/g, '\n\n---\n\n');
  const rawLines = withLf.split('\n');
  const outLines: string[] = [];
  let blankRun = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    let end = line.length;
    while (end > 0) {
      const ch = line.charCodeAt(end - 1);
      if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */) {
        end--;
      } else {
        break;
      }
    }
    const trimmedLine = end === line.length ? line : line.slice(0, end);
    if (trimmedLine.length === 0) {
      if (outLines.length === 0) continue;
      blankRun++;
      if (blankRun <= 1) {
        outLines.push('');
      }
    } else {
      blankRun = 0;
      outLines.push(trimmedLine);
    }
  }

  while (outLines.length > 0 && outLines[outLines.length - 1] === '') {
    outLines.pop();
  }
  if (outLines.length === 0) return '';

  const normalized = outLines.join('\n').trim();
  if (normalized.length > MAX_CLIP_BODY_CHARS) {
    return `${normalized.slice(0, MAX_CLIP_BODY_CHARS).trimEnd()}\n\n*[Clipped content truncated at ${MAX_CLIP_BODY_CHARS.toLocaleString('en-US')} characters]*`;
  }
  return normalized;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const CJK_AND_PUNCT_SEPARATOR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFFEF]+/gu;

/**
 * Counts words in Markdown text, counting CJK characters (Han, Hiragana,
 * Katakana) individually alongside whitespace-delimited words in remaining text.
 */
export function countWords(markdown: string): number {
  const trimmed = markdown.trim();
  if (!trimmed) return 0;
  let cjkCount = 0;
  CJK_CHAR_RE.lastIndex = 0;
  while (CJK_CHAR_RE.exec(trimmed) !== null) {
    cjkCount++;
  }
  const nonCjk = trimmed.replace(CJK_AND_PUNCT_SEPARATOR_RE, ' ').trim();
  const nonCjkWords = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
  return cjkCount + nonCjkWords;
}

function deriveTitleFallbackFromUrl(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const seg = u.pathname.split('/').filter(Boolean).pop();
    if (seg) {
      const cleaned = decodeURIComponent(seg)
        .replace(/\.[a-z0-9]{1,6}$/i, '')
        .replace(/[-_]+/g, ' ')
        .trim();
      if (cleaned) return cleaned;
    }
    return u.hostname;
  } catch {
    return 'Clipped Page';
  }
}

export function extractFirstHeading(markdown: string): string | null {
  let pos = 0;
  const len = markdown.length;
  while (pos < len) {
    const nl = markdown.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    let i = pos;
    while (i < lineEnd && (markdown.charCodeAt(i) === 32 || markdown.charCodeAt(i) === 9)) {
      i++;
    }
    if (i < lineEnd && markdown.charCodeAt(i) === 35 /* '#' */) {
      let j = i + 1;
      const spaceStart = j;
      while (j < lineEnd && (markdown.charCodeAt(j) === 32 || markdown.charCodeAt(j) === 9)) {
        j++;
      }
      if (j > spaceStart && j < lineEnd) {
        const heading = markdown.slice(j, lineEnd).trim();
        if (heading) return heading;
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

export interface DomElementLike {
  nodeName?: string;
  nodeType?: number;
  parentNode?: DomElementLike | null;
  childNodes?: Iterable<DomElementLike> & { length?: number };
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  querySelector?(selector: string): DomElementLike | null;
  querySelectorAll?(selector: string): Iterable<DomElementLike>;
  textContent?: string | null;
  remove?(): void;
}

type LinkedomDocument = ReturnType<typeof parseHTML>['document'];

function hasHtmlClass(el: DomElementLike, className: string): boolean {
  const raw = el.getAttribute?.('class') ?? '';
  if (!raw) return false;
  for (const token of raw.split(/\s+/)) {
    if (token === className) return true;
  }
  return false;
}

function extractZhihuEquationTexFromSrc(src: string | null | undefined): string {
  if (!src) return '';
  try {
    const trimmed = src.trim();
    const withScheme = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    const u = new URL(withScheme);
    const host = u.hostname.toLowerCase();
    if (host !== 'zhihu.com' && !host.endsWith('.zhihu.com')) return '';
    if (!u.pathname.includes('/equation')) return '';
    return u.searchParams.get('tex') ?? '';
  } catch {
    return '';
  }
}

/**
 * True when an `<img>` represents a Zhihu LaTeX equation (`eeimg`, `data-eeimg`,
 * `class="ee_img"`, or `zhihu.com/equation?tex=...`) rather than a content image.
 * Shared with `import-media.ts` so equations are NEVER downloaded as image files.
 */
export function isMathImageElement(el: DomElementLike): boolean {
  if ((el.nodeName ?? '').toUpperCase() !== 'IMG') return false;
  const eeimg = el.getAttribute?.('eeimg');
  if (eeimg !== null && eeimg !== undefined && eeimg.trim() !== '') return true;
  const dataEeimg = el.getAttribute?.('data-eeimg');
  if (dataEeimg !== null && dataEeimg !== undefined && dataEeimg.trim() !== '') return true;
  if (hasHtmlClass(el, 'ee_img')) return true;
  const src = el.getAttribute?.('src') ?? '';
  if (src && /zhihu\.com\/equation\b/i.test(src)) return true;
  return false;
}

function isSoleMeaningfulChildInBlock(node: DomElementLike): boolean {
  const parent = node.parentNode;
  if (!parent) return false;
  const parentName = (parent.nodeName ?? '').toUpperCase();
  if (parentName !== 'P' && parentName !== 'DIV' && parentName !== 'FIGURE') return false;
  const children = parent.childNodes ? Array.from(parent.childNodes) : [];
  for (const child of children) {
    if (child === node) continue;
    const nt = child.nodeType;
    if (nt === 3 /* TEXT_NODE */) {
      if ((child.textContent ?? '').trim().length > 0) return false;
    } else if (nt === 1 /* ELEMENT_NODE */) {
      if ((child.nodeName ?? '').toUpperCase() === 'BR') continue;
      return false;
    }
  }
  return true;
}

function formatLatexMath(rawTex: string, forceBlock: boolean): string {
  let tex = rawTex.trim();
  if (!tex) return '';

  let isBlock = forceBlock;
  if (tex.startsWith('$$') && tex.endsWith('$$') && tex.length > 4) {
    tex = tex.slice(2, -2).trim();
    isBlock = true;
  } else if (tex.startsWith('$') && tex.endsWith('$') && tex.length > 2 && !tex.startsWith('$$')) {
    tex = tex.slice(1, -1).trim();
  } else if (tex.startsWith('\\[') && tex.endsWith('\\]') && tex.length > 4) {
    tex = tex.slice(2, -2).trim();
    isBlock = true;
  } else if (tex.startsWith('\\(') && tex.endsWith('\\)') && tex.length > 4) {
    tex = tex.slice(2, -2).trim();
  }

  // Zhihu denotes display equations with a trailing `\\` in `data-tex` or `eeimg` `alt`.
  if (tex.endsWith('\\\\') && !tex.includes('\\begin{')) {
    tex = tex.slice(0, -2).trim();
    isBlock = true;
  } else if (/\\begin\{[a-zA-Z*]+\}/.test(tex)) {
    isBlock = true;
  }

  if (!tex) return '';
  if (isBlock) {
    return tex.includes('\n') ? `\n\n$$\n${tex}\n$$\n\n` : `\n\n$$${tex}$$\n\n`;
  }
  return `$${tex}$`;
}

function extractLatexFromMathElement(node: DomElementLike): { tex: string; isBlock: boolean } | null {
  const tag = (node.nodeName ?? '').toUpperCase();

  if (hasHtmlClass(node, 'ztext-math')) {
    const tex = (node.getAttribute?.('data-tex') ?? node.textContent ?? '').trim();
    if (!tex) return null;
    const forceBlock =
      node.getAttribute?.('display') === 'block' ||
      hasHtmlClass(node, 'ztext-math-block') ||
      isSoleMeaningfulChildInBlock(node);
    return { tex, isBlock: forceBlock };
  }

  if (isMathImageElement(node)) {
    const eeimg = (node.getAttribute?.('eeimg') ?? node.getAttribute?.('data-eeimg') ?? '').trim();
    const tex = (
      node.getAttribute?.('data-tex') ||
      node.getAttribute?.('alt') ||
      extractZhihuEquationTexFromSrc(node.getAttribute?.('src'))
    ).trim();
    if (!tex) return null;
    const forceBlock = eeimg === '2' || isSoleMeaningfulChildInBlock(node);
    return { tex, isBlock: forceBlock };
  }

  if (tag === 'MATH') {
    let tex = '';
    const annotations = Array.from(node.querySelectorAll?.('annotation') ?? []);
    for (const ann of annotations) {
      const enc = (ann.getAttribute?.('encoding') ?? '').toLowerCase();
      if (enc === 'application/x-tex' || enc.includes('tex')) {
        const candidate = (ann.textContent ?? '').trim();
        if (candidate) {
          tex = candidate;
          break;
        }
      }
    }
    if (!tex) {
      tex = (node.getAttribute?.('alttext') ?? '').trim();
    }
    if (!tex) return null;
    const forceBlock =
      (node.getAttribute?.('display') ?? '').toLowerCase() === 'block' ||
      isSoleMeaningfulChildInBlock(node);
    return { tex, isBlock: forceBlock };
  }

  return null;
}

/**
 * Resolves the real HTTP(S) image URL for an `<img>` element, checking lazy-load
 * attributes (`data-original`, `data-actualsrc`) ahead of placeholder `src`.
 * Returns `null` for math images, `data:` placeholders, or non-HTTP(S) URLs.
 */
export function resolveLazyImageUrl(el: DomElementLike, baseUrl?: string): string | null {
  if (isMathImageElement(el)) return null;
  const candidates = [
    el.getAttribute?.('data-original'),
    el.getAttribute?.('data-actualsrc'),
    el.getAttribute?.('src'),
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('data:') || trimmed.startsWith('javascript:') || trimmed.startsWith('#')) {
      continue;
    }
    const withScheme = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    try {
      const abs = baseUrl ? new URL(withScheme, baseUrl) : new URL(withScheme);
      if (abs.protocol === 'http:' || abs.protocol === 'https:') {
        return abs.toString();
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Preserves already-delimited LaTeX math spans (`$$...$$` and inline `$...$`)
 * when Turndown escapes plain text nodes (e.g. HTML pre-normalized by
 * `zhihu-bridge`), while still running Turndown's default Markdown escaping
 * outside math spans and leaving plain currency like `$5 and $10` untouched.
 */
function escapePreservingLatexMath(
  text: string,
  defaultEscape: (input: string) => string,
): string {
  if (!text.includes('$')) {
    return defaultEscape(text);
  }
  let out = '';
  let plainStart = 0;
  let i = 0;
  const len = text.length;

  while (i < len) {
    if (text.charCodeAt(i) !== 36 /* '$' */ || (i > 0 && text.charCodeAt(i - 1) === 92 /* '\\' */)) {
      i++;
      continue;
    }

    // Block math: `$$...$$`
    if (i + 1 < len && text.charCodeAt(i + 1) === 36 /* '$' */) {
      let end = text.indexOf('$$', i + 2);
      while (end !== -1 && text.charCodeAt(end - 1) === 92 /* '\\' */) {
        end = text.indexOf('$$', end + 2);
      }
      if (end !== -1 && end > i + 2) {
        if (i > plainStart) out += defaultEscape(text.slice(plainStart, i));
        out += text.slice(i, end + 2);
        i = end + 2;
        plainStart = i;
        continue;
      }
      i += 2;
      continue;
    }

    // Inline math: `$...$` (Pandoc/Obsidian rules: non-whitespace after opening `$`,
    // non-whitespace before closing `$`, single line, closing `$` not followed by ASCII digit).
    const nextCh = i + 1 < len ? text.charCodeAt(i + 1) : 0;
    if (
      nextCh === 0 ||
      nextCh === 32 ||
      nextCh === 9 ||
      nextCh === 10 ||
      nextCh === 13 ||
      nextCh === 36
    ) {
      i++;
      continue;
    }

    let j = i + 1;
    let foundClose = -1;
    while (j < len) {
      const ch = text.charCodeAt(j);
      if (ch === 10 || ch === 13) break;
      if (ch === 92 /* '\\' */) {
        j += 2;
        continue;
      }
      if (ch === 36 /* '$' */) {
        const prev = text.charCodeAt(j - 1);
        const after = j + 1 < len ? text.charCodeAt(j + 1) : 0;
        const prevIsWs = prev === 32 || prev === 9;
        const afterIsDigit = after >= 48 && after <= 57;
        if (!prevIsWs && !afterIsDigit) {
          foundClose = j;
          break;
        }
      }
      j++;
    }

    if (foundClose !== -1 && foundClose > i + 1) {
      if (i > plainStart) out += defaultEscape(text.slice(plainStart, i));
      out += text.slice(i, foundClose + 1);
      i = foundClose + 1;
      plainStart = i;
      continue;
    }

    i++;
  }

  if (plainStart < len) {
    out += defaultEscape(text.slice(plainStart));
  }
  return out;
}

export interface CreateTurndownOptions {
  /** Base URL for resolving relative `<img src/data-original/data-actualsrc>` URLs (defaults to `baseUrl`). */
  imageBaseUrl?: string;
  /** Backwards-compatible fallback base URL when `imageBaseUrl` is omitted. */
  baseUrl?: string;
  /** Optional map of resolved image URL -> replacement Markdown/Obsidian embed (e.g. `![[hash.webp]]`). */
  imageReplacements?: ReadonlyMap<string, string>;
  /** Optional set of resolved image URLs whose download failed (rendered with a clear fallback, never a broken URL). */
  failedImageUrls?: ReadonlySet<string>;
}

/**
 * Formats a clear, non-broken Markdown fallback for an image that could not be
 * downloaded or resolved (never fabricating a bogus `zhihu.com/media/...` link).
 */
export function formatUnavailableImageFallback(altText?: string | null): string {
  const cleanAlt = collapseWhitespace(altText ?? '').replace(/[*[\]()]/g, '').trim();
  return cleanAlt ? `*[Image unavailable: ${cleanAlt}]*` : '*[Image unavailable]*';
}

function hasNonEmptyImageCandidate(el: DomElementLike): boolean {
  const candidates = [
    el.getAttribute?.('data-original'),
    el.getAttribute?.('data-actualsrc'),
    el.getAttribute?.('src'),
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('data:') || trimmed.startsWith('javascript:') || trimmed.startsWith('#')) {
      continue;
    }
    return true;
  }
  return false;
}

function createTurndown(opts: CreateTurndownOptions = {}): TurndownService {
  const effectiveImageBaseUrl =
    opts.imageBaseUrl !== undefined ? opts.imageBaseUrl : opts.baseUrl;
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
    hr: '---',
    blankReplacement: (_content, node) => {
      const math = extractLatexFromMathElement(node as unknown as DomElementLike);
      if (math) {
        return formatLatexMath(math.tex, math.isBlock);
      }
      const n = node as unknown as { isBlock?: boolean };
      return n.isBlock ? '\n\n' : '';
    },
  });

  const baseEscape = td.escape.bind(td);
  td.escape = (str: string) => escapePreservingLatexMath(str, baseEscape);

  td.remove(['script', 'style', 'noscript', 'template', 'iframe', 'svg']);

  // PA-342: LaTeX math rules run BEFORE image rules so Zhihu `ztext-math`,
  // `eeimg`/`ee_img`/`zhihu.com/equation`, and `<math>`/`annotation[encoding="application/x-tex"]`
  // convert to `$...$` / `$$...$$` rather than image links.
  td.addRule('latexMath', {
    filter: (node) => extractLatexFromMathElement(node as unknown as DomElementLike) !== null,
    replacement: (_content, node) => {
      const math = extractLatexFromMathElement(node as unknown as DomElementLike);
      if (!math) return '';
      return formatLatexMath(math.tex, math.isBlock);
    },
  });

  // PA-342: Resolve lazy-loaded image attributes (`data-original`, `data-actualsrc`)
  // ahead of placeholder `src` using the exact same `resolveLazyImageUrl` helper
  // as download extraction, apply local-image embed replacements, and emit a clear
  // fallback for failed or unresolved relative images.
  td.addRule('lazyAndLocalImage', {
    filter: (node) =>
      node.nodeName === 'IMG' && !isMathImageElement(node as unknown as DomElementLike),
    replacement: (_content, node) => {
      const el = node as unknown as DomElementLike;
      if (el.getAttribute?.('data-pa-unresolved-img') === '1') {
        return formatUnavailableImageFallback(el.getAttribute?.('alt'));
      }
      const resolvedUrl = resolveLazyImageUrl(el, effectiveImageBaseUrl);
      if (!resolvedUrl) {
        return hasNonEmptyImageCandidate(el)
          ? formatUnavailableImageFallback(el.getAttribute?.('alt'))
          : '';
      }
      const replacement = opts.imageReplacements?.get(resolvedUrl);
      if (replacement) return replacement;
      if (opts.failedImageUrls?.has(resolvedUrl)) {
        return formatUnavailableImageFallback(el.getAttribute?.('alt'));
      }
      const rawAlt = collapseWhitespace(el.getAttribute?.('alt') ?? '').replace(/[[\]]/g, '');
      const rawTitle = collapseWhitespace(el.getAttribute?.('title') ?? '').replace(/"/g, '\\"');
      return rawTitle ? `![${rawAlt}](${resolvedUrl} "${rawTitle}")` : `![${rawAlt}](${resolvedUrl})`;
    },
  });

  // Preserve language hints on `<pre><code class="language-ts">` blocks.
  td.addRule('fencedCodeWithLang', {
    filter: (node) =>
      node.nodeName === 'PRE' &&
      node.firstChild !== null &&
      node.firstChild.nodeName === 'CODE',
    replacement: (_content, node) => {
      const codeEl = node.firstChild as unknown as DomElementLike;
      const className = codeEl.getAttribute?.('class') ?? '';
      const langMatch = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]+)/.exec(className);
      const lang = langMatch ? langMatch[1] : '';
      const rawCode = trimBoundaryChar(codeEl.textContent ?? '', 10 /* '\n' */);
      const fence = rawCode.includes('```') ? '~~~~' : '```';
      return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
    },
  });

  // Minimal GFM table support so engineering benchmark tables survive HTML -> MD.
  td.addRule('gfmTable', {
    filter: 'table',
    replacement: (_content, node) => {
      const tableEl = node as unknown as DomElementLike;
      const rowEls = Array.from(tableEl.querySelectorAll?.('tr') ?? []);
      if (rowEls.length === 0) return '';
      const matrix: string[][] = [];
      for (const row of rowEls) {
        const cells = Array.from(row.querySelectorAll?.('th, td') ?? []).map((cell) =>
          collapseWhitespace(cell.textContent ?? '').replace(/\|/g, '\\|'),
        );
        if (cells.length > 0) matrix.push(cells);
      }
      if (matrix.length === 0) return '';
      const colCount = Math.max(...matrix.map((r) => r.length));
      const padRow = (r: string[]): string[] => {
        const out = [...r];
        while (out.length < colCount) out.push('');
        return out;
      };
      const header = padRow(matrix[0]!);
      const sep = new Array<string>(colCount).fill('---');
      const bodyRows = matrix.slice(1).map(padRow);
      const lines = [
        `| ${header.join(' | ')} |`,
        `| ${sep.join(' | ')} |`,
        ...bodyRows.map((r) => `| ${r.join(' | ')} |`),
      ];
      return `\n\n${lines.join('\n')}\n\n`;
    },
  });

  return td;
}

interface ResolveDomUrlsOptions {
  /** Base URL for resolving relative `<a href>` links (e.g. canonical article URL). */
  linkBaseUrl?: string;
  /** Base URL for resolving relative `<img src/data-original/data-actualsrc>` URLs (e.g. feed source URL). */
  imageBaseUrl?: string;
}

function resolveRelativeUrlsInDom(
  doc: LinkedomDocument,
  baseOrOpts?: string | ResolveDomUrlsOptions,
): void {
  const linkBaseUrl = typeof baseOrOpts === 'string' ? baseOrOpts : baseOrOpts?.linkBaseUrl;
  const imageBaseUrl = typeof baseOrOpts === 'string' ? baseOrOpts : baseOrOpts?.imageBaseUrl;

  if (linkBaseUrl) {
    for (const el of doc.querySelectorAll('a[href]')) {
      const val = el.getAttribute('href')?.trim();
      if (!val || val.startsWith('#') || val.startsWith('data:') || val.startsWith('mailto:')) {
        continue;
      }
      try {
        const abs = new URL(val, linkBaseUrl);
        if (abs.protocol === 'http:' || abs.protocol === 'https:') {
          el.setAttribute('href', abs.toString());
        } else {
          el.removeAttribute('href');
        }
      } catch {
        // leave unparseable links untouched
      }
    }
  }

  // Protect empty `<span class="ztext-math" data-tex="..."></span>` elements from
  // being pruned as empty nodes by Readability before Turndown runs.
  for (const el of doc.querySelectorAll('.ztext-math[data-tex]')) {
    const tex = el.getAttribute('data-tex')?.trim();
    if (tex && !(el.textContent ?? '').trim()) {
      el.textContent = tex;
    }
  }

  // Resolve lazy-loaded image attributes (`data-original`, `data-actualsrc`)
  // ahead of placeholder `src` strictly against `imageBaseUrl` (never against
  // `linkBaseUrl`), skipping math `<img>` elements.
  for (const el of doc.querySelectorAll('img')) {
    const domEl = el as unknown as DomElementLike;
    if (isMathImageElement(domEl)) continue;
    const resolved = resolveLazyImageUrl(domEl, imageBaseUrl);
    if (resolved) {
      el.setAttribute('src', resolved);
      el.removeAttribute('data-original');
      el.removeAttribute('data-actualsrc');
    } else {
      if (hasNonEmptyImageCandidate(domEl)) {
        // Unresolvable relative image (e.g. `/media/<key>` with no feed origin):
        // mark explicitly so Turndown renders a clear fallback instead of a broken link.
        el.setAttribute('data-pa-unresolved-img', '1');
      }
      el.removeAttribute('src');
      el.removeAttribute('data-original');
      el.removeAttribute('data-actualsrc');
    }
  }
}

export interface ExtractedNonMathImages {
  /** Deduplicated resolved `http(s)://` image URLs ready for download. */
  urls: string[];
  /** Count of non-math `<img>` elements with non-placeholder sources that could not be resolved against `imageBaseUrl`. */
  unresolvedCount: number;
}

/**
 * PA-342: Single source of truth for scanning non-math `<img>` elements from
 * HTML against `imageBaseUrl` (e.g. the feed source URL). Strips executable/
 * noscript chrome, skips math `<img>` elements (`eeimg`, `ee_img`,
 * `zhihu.com/equation`), and reports both resolved `http(s)://` URLs and any
 * unresolvable relative image count.
 */
export function extractNonMathImagesFromHtml(
  html: string,
  imageBaseUrl?: string,
): ExtractedNonMathImages {
  if (!html.trim()) return { urls: [], unresolvedCount: 0 };
  const { document } = parseHTML(`<div>${html}</div>`);
  for (const el of document.querySelectorAll('script, style, noscript, template, iframe, svg')) {
    el.remove();
  }
  const seen = new Set<string>();
  const urls: string[] = [];
  let unresolvedCount = 0;
  for (const el of document.querySelectorAll('img')) {
    const domEl = el as unknown as DomElementLike;
    if (isMathImageElement(domEl)) continue;
    const resolved = resolveLazyImageUrl(domEl, imageBaseUrl);
    if (!resolved) {
      if (hasNonEmptyImageCandidate(domEl)) {
        unresolvedCount++;
      }
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    urls.push(resolved);
  }
  return { urls, unresolvedCount };
}

/**
 * PA-342: Convenience helper returning deduplicated resolved `http(s)://`
 * non-math image URLs from an HTML snippet.
 */
export function extractNonMathImageUrlsFromHtml(html: string, imageBaseUrl?: string): string[] {
  return extractNonMathImagesFromHtml(html, imageBaseUrl).urls;
}

export interface ConvertHtmlFragmentOptions {
  /** Base URL for resolving relative `<a href>` links (e.g. item's canonical URL). */
  linkBaseUrl?: string;
  /** Base URL for resolving relative `<img src/data-original/data-actualsrc>` URLs (e.g. source feed URL). */
  imageBaseUrl?: string;
  /** Map of resolved image URL -> replacement Markdown/Obsidian embed. */
  imageReplacements?: ReadonlyMap<string, string>;
  /** Set of resolved image URLs whose download failed (rendered with clear fallback text). */
  failedImageUrls?: ReadonlySet<string>;
}

/**
 * PA-342: Converts an already-extracted HTML fragment (e.g. a Zhihu answer or
 * JSON Feed `content_html` item) directly to clean Obsidian Markdown without
 * running Readability's page-level boilerplate pruner (preserving short answers,
 * bullet lists, LaTeX math, lazy-loaded images, and local image embeds).
 *
 * Accepts separate `linkBaseUrl` (for `<a href>`) and `imageBaseUrl` (for
 * `<img>` sources) so relative bridge `/media/<key>` URLs always resolve
 * identically to `extractNonMathImagesFromHtml` instead of turning into bogus
 * canonical-host URLs.
 */
export function convertHtmlFragmentToMarkdown(
  html: string,
  baseUrlOrOpts?: string | ConvertHtmlFragmentOptions,
  legacyOpts?: Omit<ConvertHtmlFragmentOptions, 'linkBaseUrl'> & { linkBaseUrl?: string },
): string {
  if (!html.trim()) return '';

  let linkBaseUrl: string | undefined;
  let imageBaseUrl: string | undefined;
  let imageReplacements: ReadonlyMap<string, string> | undefined;
  let failedImageUrls: ReadonlySet<string> | undefined;

  if (typeof baseUrlOrOpts === 'string') {
    linkBaseUrl = legacyOpts?.linkBaseUrl ?? baseUrlOrOpts;
    imageBaseUrl = legacyOpts?.imageBaseUrl ?? baseUrlOrOpts;
    imageReplacements = legacyOpts?.imageReplacements;
    failedImageUrls = legacyOpts?.failedImageUrls;
  } else {
    const merged = { ...(baseUrlOrOpts ?? {}), ...(legacyOpts ?? {}) };
    linkBaseUrl = merged.linkBaseUrl;
    imageBaseUrl = merged.imageBaseUrl;
    imageReplacements = merged.imageReplacements;
    failedImageUrls = merged.failedImageUrls;
  }

  const { document } = parseHTML(`<div id="__pa_frag">${html}</div>`);
  resolveRelativeUrlsInDom(document, { linkBaseUrl, imageBaseUrl });
  for (const el of document.querySelectorAll('script, style, noscript, template, iframe, svg')) {
    el.remove();
  }
  const root = document.querySelector('#__pa_frag') ?? document.body ?? document.documentElement;
  const contentHtml = root?.innerHTML ?? '';
  const td = createTurndown({
    imageBaseUrl,
    ...(imageReplacements ? { imageReplacements } : {}),
    ...(failedImageUrls ? { failedImageUrls } : {}),
  });
  return normalizeExtractedText(td.turndown(contentHtml));
}

/**
 * Extracts readable article title + clean Markdown from raw HTML using
 * `linkedom` + `@mozilla/readability` + `turndown`, stripping scripts, styles,
 * and navigation chrome.
 */
export function extractHtmlToMarkdown(
  html: string,
  pageUrl: string,
  opts: { imageReplacements?: ReadonlyMap<string, string> } = {},
): { title: string; markdown: string } {
  const { document } = parseHTML(html);

  // Pull title hints before Readability mutates the DOM.
  const ogTitle =
    document
      .querySelector('meta[property="og:title"], meta[name="twitter:title"]')
      ?.getAttribute('content')
      ?.trim() ?? '';
  const docTitle = document.title?.trim() ?? '';
  const firstH1 = document.querySelector('h1')?.textContent?.trim() ?? '';

  resolveRelativeUrlsInDom(document, pageUrl);

  // Strip executable/style/chrome elements up front so neither Readability nor
  // fallback HTML conversion retains them.
  for (const el of document.querySelectorAll('script, style, noscript, template, iframe')) {
    el.remove();
  }

  let articleTitle = '';
  let contentHtml = '';

  try {
    // Pass a cloned document to Readability so fallback still has the full body if needed.
    // `keepClasses: true` preserves `language-*` classes on `<code>` and math classes.
    const cloned = document.cloneNode(true) as unknown as ConstructorParameters<typeof Readability>[0];
    const reader = new Readability(cloned, { keepClasses: true });
    const parsed = reader.parse();
    if (parsed && parsed.content && parsed.content.trim().length > 0) {
      articleTitle = parsed.title?.trim() ?? '';
      contentHtml = parsed.content;
    }
  } catch {
    // Fall back to sanitized body extraction below.
  }

  if (!contentHtml) {
    for (const el of document.querySelectorAll('nav, header, footer, aside, svg')) {
      el.remove();
    }
    const primary =
      document.querySelector('article') ??
      document.querySelector('main') ??
      document.body ??
      document.documentElement;
    contentHtml = primary?.innerHTML ?? '';
  }

  const td = createTurndown({
    baseUrl: pageUrl,
    ...(opts.imageReplacements ? { imageReplacements: opts.imageReplacements } : {}),
  });
  const markdown = normalizeExtractedText(td.turndown(contentHtml));
  const title = collapseWhitespace(
    articleTitle || ogTitle || firstH1 || docTitle || extractFirstHeading(markdown) || deriveTitleFallbackFromUrl(pageUrl),
  );

  if (!markdown) {
    throw new ClipperError(
      'Could not extract readable content from the page.',
      'extraction_failed',
      422,
    );
  }

  return { title, markdown };
}

function decodeResponseText(res: SafeFetchResponse): string {
  const ctHeader = res.headers['content-type'] ?? '';
  const charsetMatch = /charset=([^\s;]+)/i.exec(ctHeader);
  const charset = charsetMatch?.[1]?.replace(/^["']|["']$/g, '').trim().toLowerCase();
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset).decode(res.body);
    } catch {
      // fall back to UTF-8
    }
  }
  return res.body.toString('utf8');
}

function isPdfBuffer(buf: Buffer): boolean {
  if (buf.length < 5) return false;
  return buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

function parseFirecrawlResult(
  json: unknown,
  fallbackUrl: string,
): { title: string; markdown: string } | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const root = json as Record<string, unknown>;
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  const rawMd = typeof data.markdown === 'string' ? data.markdown : '';
  const markdown = normalizeExtractedText(rawMd);
  if (!markdown) return null;

  const meta =
    data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? (data.metadata as Record<string, unknown>)
      : null;
  const candidateTitle =
    (typeof meta?.title === 'string' && meta.title.trim()) ||
    (typeof meta?.ogTitle === 'string' && meta.ogTitle.trim()) ||
    (typeof data.title === 'string' && data.title.trim()) ||
    extractFirstHeading(markdown) ||
    deriveTitleFallbackFromUrl(fallbackUrl);

  return {
    title: collapseWhitespace(candidateTitle),
    markdown,
  };
}

interface ParsedClipFrontmatter {
  sourceUrl: string | null;
  title: string | null;
  extractor: ClipUrlExtractor | null;
  arxivId: string | null;
  contentSha256: string | null;
  bodyStartOffset: number;
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseClipFrontmatter(content: string): ParsedClipFrontmatter {
  const stripped = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(stripped);
  if (!match) {
    return {
      sourceUrl: null,
      title: null,
      extractor: null,
      arxivId: null,
      contentSha256: null,
      bodyStartOffset: 0,
    };
  }
  const fmText = match[1] ?? '';
  let sourceUrl: string | null = null;
  let title: string | null = null;
  let extractor: ClipUrlExtractor | null = null;
  let arxivId: string | null = null;
  let contentSha256: string | null = null;

  for (const line of fmText.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = parseYamlScalar(kv[2]!);
    if (key === 'source_url' && val) sourceUrl = val;
    else if (key === 'title' && val) title = val;
    else if (key === 'arxiv_id' && val) arxivId = val;
    else if (key === 'content_sha256' && val) contentSha256 = val;
    else if (
      key === 'extractor' &&
      (val === 'firecrawl' ||
        val === 'arxiv_pdf' ||
        val === 'readability' ||
        val === 'browser_dom' ||
        val === 'browser_selection')
    ) {
      extractor = val;
    }
  }

  return {
    sourceUrl,
    title,
    extractor,
    arxivId,
    contentSha256,
    bodyStartOffset: match[0].length + (content.startsWith('\uFEFF') ? 1 : 0),
  };
}

function sanitizeYamlSingleLine(raw: string): string {
  return raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface BuildClippedMarkdownParams {
  title: string;
  sourceUrl: string;
  clippedAt: string;
  sourceTier: ClipUrlSourceTier;
  contentSha256: string;
  extractor: ClipUrlExtractor | 'import';
  bodyMarkdown: string;
  userNote?: string;
  arxivId?: string;
  /** PA-342: Note type from category config (`'raw'` emits `type: raw` + `ingested: false`). Defaults to `'raw'`. */
  noteType?: 'raw' | 'resource' | 'reading';
  /** PA-342: Optional explicit `ingested` flag override (omitted for non-`raw` notes by default). */
  ingested?: boolean;
  /** PA-342: Optional structured import metadata fields, safely YAML-escaped. */
  category?: string;
  collection?: string;
  itemType?: string;
  author?: string;
  voteupCount?: number | null;
  savedAt?: string | null;
  repos?: readonly string[];
  missingImages?: number;
  tags?: readonly string[];
}

export function buildClippedMarkdown(params: BuildClippedMarkdownParams): string {
  const noteType = params.noteType ?? 'raw';
  const emitIngested =
    params.ingested !== undefined ? params.ingested : noteType === 'raw' ? false : undefined;

  const cleanTitle = sanitizeYamlSingleLine(params.title) || 'Clipped Note';
  const fmLines: string[] = [
    '---',
    `type: ${noteType}`,
    `title: ${JSON.stringify(cleanTitle)}`,
    `source_url: ${JSON.stringify(sanitizeYamlSingleLine(params.sourceUrl))}`,
    `clipped_at: ${JSON.stringify(sanitizeYamlSingleLine(params.clippedAt))}`,
    `source_tier: ${params.sourceTier}`,
    `content_sha256: ${JSON.stringify(params.contentSha256)}`,
  ];

  if (emitIngested !== undefined) {
    fmLines.push(`ingested: ${emitIngested ? 'true' : 'false'}`);
  }
  fmLines.push(`extractor: ${params.extractor}`);
  if (params.arxivId) {
    fmLines.push(`arxiv_id: ${JSON.stringify(sanitizeYamlSingleLine(params.arxivId))}`);
  }
  if (params.category && sanitizeYamlSingleLine(params.category)) {
    fmLines.push(`category: ${JSON.stringify(sanitizeYamlSingleLine(params.category))}`);
  }
  if (params.collection && sanitizeYamlSingleLine(params.collection)) {
    fmLines.push(`collection: ${JSON.stringify(sanitizeYamlSingleLine(params.collection))}`);
  }
  if (params.itemType && sanitizeYamlSingleLine(params.itemType)) {
    fmLines.push(`item_type: ${JSON.stringify(sanitizeYamlSingleLine(params.itemType))}`);
  }
  if (params.author && sanitizeYamlSingleLine(params.author)) {
    fmLines.push(`author: ${JSON.stringify(sanitizeYamlSingleLine(params.author))}`);
  }
  if (typeof params.voteupCount === 'number' && Number.isFinite(params.voteupCount)) {
    fmLines.push(`voteup_count: ${Math.trunc(params.voteupCount)}`);
  }
  if (params.savedAt && sanitizeYamlSingleLine(params.savedAt)) {
    fmLines.push(`saved_at: ${JSON.stringify(sanitizeYamlSingleLine(params.savedAt))}`);
  }
  if (params.tags && params.tags.length > 0) {
    const cleanTags = Array.from(
      new Set(params.tags.map((t) => sanitizeYamlSingleLine(t)).filter(Boolean)),
    );
    if (cleanTags.length > 0) {
      fmLines.push('tags:');
      for (const t of cleanTags) {
        fmLines.push(`  - ${JSON.stringify(t)}`);
      }
    }
  }
  if (params.repos && params.repos.length > 0) {
    const cleanRepos = Array.from(
      new Set(params.repos.map((r) => sanitizeYamlSingleLine(r)).filter(Boolean)),
    );
    if (cleanRepos.length > 0) {
      fmLines.push('repos:');
      for (const r of cleanRepos) {
        fmLines.push(`  - ${JSON.stringify(r)}`);
      }
    }
  }
  if (
    typeof params.missingImages === 'number' &&
    Number.isInteger(params.missingImages) &&
    params.missingImages > 0
  ) {
    fmLines.push(`missing_images: ${params.missingImages}`);
  }
  fmLines.push('---');

  const sections: string[] = [fmLines.join('\n')];
  const bodyTrimmed = params.bodyMarkdown.trim();
  const bodyStartsWithH1 = /^#[ \t]+\S/.test(bodyTrimmed);
  if (!bodyStartsWithH1) {
    sections.push(`# ${cleanTitle}`);
  }
  const cleanNote = params.userNote?.trim();
  if (cleanNote) {
    sections.push(`## Note\n\n${cleanNote}`);
  }
  sections.push(bodyTrimmed);

  return `${sections.join('\n\n')}\n`;
}

function defaultPdfToTextRunner(bin: string): PdfToTextRunner {
  return (pdfPath, opts) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        bin,
        ['-enc', 'UTF-8', pdfPath, '-'],
        {
          cwd: opts.cwd,
          env: opts.env,
          timeout: opts.timeoutMs,
          maxBuffer: opts.maxBuffer,
          encoding: 'utf8',
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(stdout);
        },
      );
    });
}

function mapSafeFetchError(err: SafeFetchError): ClipperError {
  switch (err.code) {
    case 'invalid_url':
      return new ClipperError(err.message, 'invalid_url', 400);
    case 'blocked_scheme':
    case 'blocked_ip':
      return new ClipperError(err.message, 'blocked_url', 403);
    case 'response_too_large':
      return new ClipperError(err.message, 'response_too_large', 413);
    case 'timeout':
      return new ClipperError(err.message, 'timeout', 504);
    default:
      return new ClipperError(err.message, 'fetch_failed', 502);
  }
}

export class NotesClipperService {
  private readonly db?: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private readonly now: () => Date;
  private readonly safeFetchImpl: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  private readonly dnsLookup?: SafeFetchDnsLookup;
  private readonly firecrawlFetchImpl: typeof fetch;
  private readonly getUrlFetchConfig: () => UrlFetchRuntimeConfig;
  private readonly pdftotextRunner: PdfToTextRunner;
  private readonly pdftotextTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly syncWaitMs: number;
  private notesSync: NotesSyncService | null = null;

  constructor(opts: NotesClipperServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => new Date());
    this.safeFetchImpl = opts.safeFetchImpl ?? safeFetch;
    this.dnsLookup = opts.dnsLookup;
    this.firecrawlFetchImpl = opts.firecrawlFetchImpl ?? fetch;
    this.getUrlFetchConfig =
      opts.getUrlFetchConfig ??
      (() => {
        if (!this.db) return { enabled: false, baseUrl: null, apiKey: null };
        const settings = readPlannerSettings(this.db);
        return {
          enabled: settings.urlFetchEnabled,
          baseUrl: settings.urlFetchBaseUrl,
          apiKey: resolvePlannerUrlFetchApiKey(this.db),
        };
      });
    this.pdftotextRunner =
      opts.pdftotextRunner ?? defaultPdfToTextRunner(opts.pdftotextBin ?? 'pdftotext');
    this.pdftotextTimeoutMs = opts.pdftotextTimeoutMs ?? DEFAULT_PDFTOTEXT_TIMEOUT_MS;
    this.fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_SAFE_FETCH_TIMEOUT_MS;
    this.syncWaitMs = opts.syncWaitMs ?? DEFAULT_CLIP_SYNC_WAIT_MS;
  }

  attachSyncService(sync: NotesSyncService): void {
    this.notesSync = sync;
  }

  private requireNotesVaultRealRoot(vaultId: string): { realRoot: string } {
    const ws = this.docWorkspaces.require(vaultId);
    if (ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(ws.path);
    } catch {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return { realRoot };
  }

  private resolveTargetFolder(vaultId: string, requestedFolder?: string): string {
    let rawFolder: string;
    if (requestedFolder !== undefined) {
      rawFolder = requestedFolder;
    } else {
      const cfg = this.notesVaultConfig.getConfig(vaultId);
      rawFolder = normalizeVaultKnowledgeConfig(cfg.config.knowledge).folders.raw;
    }
    const check = validateVaultKnowledgeFolderPath(rawFolder, 'folder');
    if (!check.ok) {
      throw new ClipperError(check.error, 'invalid_folder', 400);
    }
    this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(vaultId, check.value, { isDir: true });
    return check.value;
  }

  private ensureContainedDirectory(vaultRealRoot: string, relDir: string): string {
    const check = validateVaultKnowledgeFolderPath(relDir, 'folder');
    if (!check.ok) {
      throw new ClipperError(check.error, 'invalid_folder', 400);
    }
    const segments = check.value.split('/');
    let current = vaultRealRoot;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const nextPath = path.join(current, seg);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(nextPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      if (stat !== null) {
        if (stat.isSymbolicLink()) {
          throw new ClipperError(
            `Refusing to traverse symbolic link directory "${segments.slice(0, i + 1).join('/')}".`,
            'forbidden',
            403,
          );
        }
        if (!stat.isDirectory()) {
          throw new ClipperError(
            `Expected directory at "${segments.slice(0, i + 1).join('/')}", found an existing file.`,
            'conflict',
            409,
          );
        }
      } else {
        fs.mkdirSync(nextPath, { mode: 0o755 });
      }
      const realNext = fs.realpathSync(nextPath);
      if (!isContained(vaultRealRoot, realNext)) {
        throw new ClipperError(
          `Directory "${segments.slice(0, i + 1).join('/')}" resolves outside the vault root.`,
          'forbidden',
          403,
        );
      }
      current = realNext;
    }
    return current;
  }

  private preflightTargetFolderContainment(vaultRealRoot: string, relDir: string): void {
    const segments = relDir.split('/');
    let current = vaultRealRoot;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const nextPath = path.join(current, seg);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(nextPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw err;
      }
      const relSoFar = segments.slice(0, i + 1).join('/');
      if (stat.isSymbolicLink()) {
        throw new ClipperError(
          `Refusing to traverse symbolic link directory "${relSoFar}".`,
          'forbidden',
          403,
        );
      }
      if (!stat.isDirectory()) {
        throw new ClipperError(
          `Expected directory at "${relSoFar}", found an existing file.`,
          'conflict',
          409,
        );
      }
      const realNext = fs.realpathSync(nextPath);
      if (!isContained(vaultRealRoot, realNext)) {
        throw new ClipperError(
          `Directory "${relSoFar}" resolves outside the vault root.`,
          'forbidden',
          403,
        );
      }
      current = realNext;
    }
  }

  private buildDeduplicatedResponse(
    vaultRealRoot: string,
    relPath: string,
    canonicalUrl: string,
    matchOpts?: { selectionSha256?: string },
  ): ClipUrlResponse | null {
    const absPath = path.join(vaultRealRoot, relPath);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(absPath);
    } catch {
      return null;
    }
    if (!isContained(vaultRealRoot, realTarget)) return null;

    const raw = fs.readFileSync(realTarget, 'utf8');
    const fm = parseClipFrontmatter(raw);
    if (matchOpts?.selectionSha256) {
      if (fm.extractor !== 'browser_selection' || fm.contentSha256 !== matchOpts.selectionSha256) {
        return null;
      }
    } else if (fm.extractor === 'browser_selection') {
      // A prior highlighted selection from a URL must not block clipping the full page later.
      return null;
    }
    const body = raw.slice(fm.bodyStartOffset);
    const title =
      fm.title ||
      extractFirstHeading(body) ||
      path.posix.basename(relPath, path.posix.extname(relPath));
    const extractor: ClipUrlExtractor =
      fm.extractor ?? (fm.arxivId || parseArxivUrl(canonicalUrl) ? 'arxiv_pdf' : 'readability');
    return {
      path: relPath,
      title,
      deduplicated: true,
      wordCount: countWords(body),
      extractor,
    };
  }

  private findExistingByKnowledgeMetaTable(
    vaultId: string,
    vaultRealRoot: string,
    canonicalUrl: string,
    matchOpts?: { selectionSha256?: string },
  ): ClipUrlResponse | null {
    if (!this.db) return null;
    try {
      const table = this.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'note_knowledge_meta' LIMIT 1`,
        )
        .get() as { name: string } | undefined;
      if (!table) return null;

      // Support either `workspace_id` or `vault_id` column naming if Phase 2 introduces it.
      const cols = this.db
        .prepare(`PRAGMA table_info(note_knowledge_meta)`)
        .all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      const wsCol = colNames.has('workspace_id')
        ? 'workspace_id'
        : colNames.has('vault_id')
          ? 'vault_id'
          : null;
      const pathCol = colNames.has('path')
        ? 'path'
        : colNames.has('rel_path')
          ? 'rel_path'
          : null;
      if (!wsCol || !pathCol || !colNames.has('source_url')) return null;

      const rows = this.db
        .prepare(
          `SELECT ${pathCol} AS rel_path FROM note_knowledge_meta WHERE ${wsCol} = ? AND source_url = ? LIMIT 25`,
        )
        .all(vaultId, canonicalUrl) as Array<{ rel_path?: string }>;
      for (const row of rows) {
        if (!row?.rel_path) continue;
        const relPath = row.rel_path.replace(/\\/g, '/').replace(/^\/+/, '');
        const hit = this.buildDeduplicatedResponse(vaultRealRoot, relPath, canonicalUrl, matchOpts);
        if (hit) return hit;
      }
      return null;
    } catch {
      return null;
    }
  }

  private findExistingByFrontmatterScan(
    vaultRealRoot: string,
    targetFolder: string,
    canonicalUrl: string,
    matchOpts?: { selectionSha256?: string },
  ): ClipUrlResponse | null {
    const startAbs = path.join(vaultRealRoot, targetFolder);
    let startStat: fs.Stats;
    try {
      startStat = fs.lstatSync(startAbs);
    } catch {
      return null;
    }
    if (startStat.isSymbolicLink() || !startStat.isDirectory()) return null;
    const startReal = fs.realpathSync(startAbs);
    if (!isContained(vaultRealRoot, startReal)) return null;

    const queue: Array<{ absDir: string; relDir: string }> = [
      { absDir: startReal, relDir: targetFolder },
    ];
    let scanned = 0;

    while (queue.length > 0 && scanned < MAX_DEDUP_SCAN_FILES) {
      const current = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current.absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const entry of entries) {
        if (scanned >= MAX_DEDUP_SCAN_FILES) break;
        if (entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) continue;
        const childAbs = path.join(current.absDir, entry.name);
        const childRel = `${current.relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          queue.push({ absDir: childAbs, relDir: childRel });
          continue;
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        scanned++;

        let fd: number | null = null;
        try {
          fd = openNoFollow(childAbs, fs.constants.O_RDONLY);
          const buf = Buffer.allocUnsafe(DEDUP_FRONTMATTER_READ_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);
          fd = null;
          const headText = buf.subarray(0, bytesRead).toString('utf8');
          const fm = parseClipFrontmatter(headText);
          if (!fm.sourceUrl) continue;
          let existingCanon: string;
          try {
            existingCanon = canonicalizeClipUrl(fm.sourceUrl);
          } catch {
            existingCanon = fm.sourceUrl.trim();
          }
          if (existingCanon === canonicalUrl) {
            const res = this.buildDeduplicatedResponse(
              vaultRealRoot,
              childRel,
              canonicalUrl,
              matchOpts,
            );
            if (res) return res;
          }
        } catch {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
      }
    }
    return null;
  }

  private findExistingClip(
    vaultId: string,
    vaultRealRoot: string,
    targetFolder: string,
    canonicalUrl: string,
    matchOpts?: { selectionSha256?: string },
  ): ClipUrlResponse | null {
    const fromTable = this.findExistingByKnowledgeMetaTable(
      vaultId,
      vaultRealRoot,
      canonicalUrl,
      matchOpts,
    );
    if (fromTable) return fromTable;
    return this.findExistingByFrontmatterScan(vaultRealRoot, targetFolder, canonicalUrl, matchOpts);
  }

  private async extractPdfBufferWithPdftotext(pdfBuffer: Buffer): Promise<string> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-clip-pdf-'));
    try {
      const pdfPath = path.join(tmpDir, 'source.pdf');
      fs.writeFileSync(pdfPath, pdfBuffer, { mode: 0o600 });
      const env = buildChildEnv({ cwd: tmpDir });
      let text: string;
      try {
        text = await this.pdftotextRunner(pdfPath, {
          cwd: tmpDir,
          timeoutMs: this.pdftotextTimeoutMs,
          maxBuffer: MAX_PDFTOTEXT_OUTPUT_BYTES,
          env,
        });
      } catch (err) {
        const nodeErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        if (nodeErr.code === 'ENOENT') {
          throw new ClipperError(
            "PDF text extraction requires 'pdftotext' (poppler-utils), which is not installed on this host. Install poppler-utils (Linux: apt install poppler-utils, macOS: brew install poppler) and retry.",
            'pdftotext_missing',
            503,
          );
        }
        if (nodeErr.killed || nodeErr.code === 'ETIMEDOUT') {
          throw new ClipperError(
            `PDF text extraction timed out after ${Math.round(this.pdftotextTimeoutMs / 1000)}s.`,
            'timeout',
            504,
          );
        }
        if (nodeErr.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          throw new ClipperError(
            'Extracted PDF text exceeded the maximum output cap.',
            'response_too_large',
            413,
          );
        }
        throw new ClipperError(
          `Failed to extract text from PDF via pdftotext: ${nodeErr.message || 'unknown error'}`,
          'extraction_failed',
          422,
        );
      }
      const cleaned = normalizeExtractedText(text);
      if (!cleaned) {
        throw new ClipperError(
          'pdftotext produced no extractable text (the PDF may be scanned images without OCR).',
          'extraction_failed',
          422,
        );
      }
      return cleaned;
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  private async fetchSafely(url: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
    try {
      return await this.safeFetchImpl(url, {
        timeoutMs: this.fetchTimeoutMs,
        ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
        ...opts,
      });
    } catch (err) {
      if (err instanceof SafeFetchError) {
        throw mapSafeFetchError(err);
      }
      throw err;
    }
  }

  private async extractArxivPaper(match: ArxivUrlMatch): Promise<{
    title: string;
    bodyMarkdown: string;
    extractor: ClipUrlExtractor;
    arxivId: string;
  }> {
    let metadata: ArxivMetadata | null = null;
    try {
      const apiRes = await this.fetchSafely(match.apiUrl, {
        maxBytes: DEFAULT_SAFE_FETCH_MAX_BYTES,
        headers: { accept: 'application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1' },
      });
      if (apiRes.status >= 200 && apiRes.status < 300) {
        metadata = parseArxivAtomMetadata(decodeResponseText(apiRes));
      }
    } catch (err) {
      if (err instanceof ClipperError && err.code === 'blocked_url') {
        throw err;
      }
      // Proceed with PDF download even if the Atom metadata API transiently failed.
    }

    const pdfRes = await this.fetchSafely(match.pdfUrl, {
      maxBytes: SAFE_FETCH_PDF_MAX_BYTES,
      headers: { accept: 'application/pdf, */*;q=0.1' },
    });
    if (pdfRes.status < 200 || pdfRes.status >= 300) {
      throw new ClipperError(
        `Failed to download arXiv PDF (HTTP ${pdfRes.status}).`,
        'fetch_failed',
        502,
      );
    }
    if (pdfRes.contentType !== 'application/pdf' && !isPdfBuffer(pdfRes.body)) {
      throw new ClipperError(
        `Expected a PDF from arXiv, received "${pdfRes.contentType || 'unknown content type'}".`,
        'extraction_failed',
        422,
      );
    }

    const extractedText = await this.extractPdfBufferWithPdftotext(pdfRes.body);
    const title = metadata?.title || `arXiv:${match.arxivId}`;

    const metaBullets: string[] = [];
    if (metadata?.authors && metadata.authors.length > 0) {
      metaBullets.push(`- **Authors:** ${metadata.authors.join(', ')}`);
    }
    if (metadata?.published) {
      metaBullets.push(`- **Published:** ${metadata.published}`);
    }
    if (metadata?.primaryCategory) {
      metaBullets.push(`- **Primary Category:** ${metadata.primaryCategory}`);
    }
    metaBullets.push(`- **arXiv ID:** \`${match.arxivId}\``);
    metaBullets.push(`- **PDF:** ${match.pdfUrl}`);

    const parts: string[] = [metaBullets.join('\n')];
    if (metadata?.abstract) {
      parts.push(`## Abstract\n\n${metadata.abstract}`);
    }
    parts.push(`## Full Text\n\n${extractedText}`);

    return {
      title,
      bodyMarkdown: parts.join('\n\n'),
      extractor: 'arxiv_pdf',
      arxivId: match.arxivId,
    };
  }

  private async extractDirectUrl(canonicalUrl: string): Promise<{
    title: string;
    bodyMarkdown: string;
    extractor: ClipUrlExtractor;
  }> {
    const res = await this.fetchSafely(canonicalUrl, {
      maxBytes: DEFAULT_SAFE_FETCH_MAX_BYTES,
      maxBytesForContentType: (ct) =>
        ct === 'application/pdf' ? SAFE_FETCH_PDF_MAX_BYTES : DEFAULT_SAFE_FETCH_MAX_BYTES,
      headers: {
        accept: 'text/html,application/xhtml+xml,application/pdf,text/markdown,text/plain;q=0.9,*/*;q=0.1',
      },
    });

    if (res.status < 200 || res.status >= 300) {
      throw new ClipperError(
        `Failed to fetch URL (HTTP ${res.status}).`,
        'fetch_failed',
        502,
      );
    }

    if (res.contentType === 'application/pdf' || isPdfBuffer(res.body)) {
      const pdfText = await this.extractPdfBufferWithPdftotext(res.body);
      const title = deriveTitleFallbackFromUrl(res.finalUrl || canonicalUrl);
      return {
        title,
        bodyMarkdown: pdfText,
        extractor: 'arxiv_pdf',
      };
    }

    const text = decodeResponseText(res);
    if (res.contentType === 'text/markdown' || res.contentType === 'text/plain') {
      const cleaned = normalizeExtractedText(text);
      if (!cleaned) {
        throw new ClipperError('Fetched document was empty.', 'extraction_failed', 422);
      }
      const title = extractFirstHeading(cleaned) || deriveTitleFallbackFromUrl(res.finalUrl || canonicalUrl);
      return {
        title,
        bodyMarkdown: cleaned,
        extractor: 'readability',
      };
    }

    const extracted = extractHtmlToMarkdown(text, res.finalUrl || canonicalUrl);
    return {
      title: extracted.title,
      bodyMarkdown: extracted.markdown,
      extractor: 'readability',
    };
  }

  private async extractContent(canonicalUrl: string): Promise<{
    title: string;
    bodyMarkdown: string;
    extractor: ClipUrlExtractor;
    arxivId?: string;
  }> {
    // 1. arXiv papers -> Atom metadata + PDF download via safe-fetch + pdftotext.
    const arxivMatch = parseArxivUrl(canonicalUrl);
    if (arxivMatch) {
      return this.extractArxivPaper(arxivMatch);
    }

    // 1b. Explicit `.pdf` URLs -> safe-fetch (10 MiB cap) + pdftotext (fall back to HTML if server returned HTML).
    const parsedUrl = new URL(canonicalUrl);
    if (parsedUrl.pathname.toLowerCase().endsWith('.pdf')) {
      return this.extractDirectUrl(canonicalUrl);
    }

    // 2. Firecrawl (`urlFetch`) when enabled & configured in Settings -> Pocket Agent.
    // Validate the target URL with SSRF DNS+IP rules BEFORE handing it to Firecrawl.
    const urlFetchCfg = this.getUrlFetchConfig();
    if (urlFetchCfg.enabled && urlFetchCfg.baseUrl) {
      try {
        await resolveAndValidateUrl(canonicalUrl, {
          ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
        });
      } catch (err) {
        if (err instanceof SafeFetchError) {
          throw mapSafeFetchError(err);
        }
        throw err;
      }

      const fcRes = await scrapeUrlWithFirecrawl(
        this.firecrawlFetchImpl,
        urlFetchCfg.baseUrl,
        urlFetchCfg.apiKey,
        canonicalUrl,
      );
      if (fcRes.ok) {
        const parsed = parseFirecrawlResult(fcRes.json, canonicalUrl);
        if (parsed) {
          return {
            title: parsed.title,
            bodyMarkdown: parsed.markdown,
            extractor: 'firecrawl',
          };
        }
      } else {
        this.logger?.warn(
          { status: fcRes.status ?? null },
          'Firecrawl URL clip failed; falling back to direct Readability fetch',
        );
      }
    }

    // 3. Direct fallback via SSRF-safe fetch + Readability/Turndown (or PDF if Content-Type is application/pdf).
    return this.extractDirectUrl(canonicalUrl);
  }

  private async triggerClipSyncBounded(vaultId: string): Promise<VaultSyncStatus | undefined> {
    if (!this.notesSync) return undefined;
    const syncOp = this.notesSync.syncVault(vaultId, 'capture').catch((err) => {
      this.logger?.warn({ err, vaultId }, 'post-clip vault sync failed');
      return this.notesSync?.getSyncStatusSnapshot(vaultId);
    });
    if (this.syncWaitMs <= 0) {
      return this.notesSync.getSyncStatusSnapshot(vaultId);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bounded = new Promise<VaultSyncStatus | undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(this.notesSync?.getSyncStatusSnapshot(vaultId));
        }, this.syncWaitMs);
      });
      return await Promise.race([syncOp, bounded]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async landExtractedClipToVault(params: {
    vaultId: string;
    targetFolder: string;
    canonicalUrl: string;
    title: string;
    bodyMarkdown: string;
    extractor: ClipUrlExtractor;
    sourceTier: ClipUrlSourceTier;
    userNote?: string;
    arxivId?: string;
    slugSuffix?: string;
    dedupBySelectionSha?: boolean;
  }): Promise<ClipUrlResponse> {
    const clippedDate = this.now();
    const clippedAt = clippedDate.toISOString();
    const datePrefix = formatUtcDate(clippedDate);
    const baseSlug = slugifyClipTitle(params.title, params.canonicalUrl);
    const slug = params.slugSuffix ? `${baseSlug}-${params.slugSuffix}` : baseSlug;
    const contentSha256 = crypto
      .createHash('sha256')
      .update(params.bodyMarkdown, 'utf8')
      .digest('hex');
    const matchOpts = params.dedupBySelectionSha ? { selectionSha256: contentSha256 } : undefined;
    const fullMarkdown = buildClippedMarkdown({
      title: params.title,
      sourceUrl: params.canonicalUrl,
      clippedAt,
      sourceTier: params.sourceTier,
      contentSha256,
      extractor: params.extractor,
      bodyMarkdown: params.bodyMarkdown,
      userNote: params.userNote,
      arxivId: params.arxivId,
    });
    const wordCount = countWords(params.bodyMarkdown);

    const writeUnderVaultLock = async (): Promise<ClipUrlResponse> => {
      const { realRoot: lockedRoot } = this.requireNotesVaultRealRoot(params.vaultId);

      // Re-check dedup under lock to close concurrent duplicate-clip races.
      const existingUnderLock = this.findExistingClip(
        params.vaultId,
        lockedRoot,
        params.targetFolder,
        params.canonicalUrl,
        matchOpts,
      );
      if (existingUnderLock) {
        return existingUnderLock;
      }

      const targetDirReal = this.ensureContainedDirectory(lockedRoot, params.targetFolder);

      for (let attempt = 0; attempt <= MAX_COLLISION_ATTEMPTS; attempt++) {
        const suffix =
          attempt === 0
            ? ''
            : attempt < MAX_COLLISION_ATTEMPTS
              ? `-${attempt + 1}`
              : `-${crypto.randomBytes(2).toString('hex')}`;
        const fileName = `${datePrefix}-${slug}${suffix}.md`;
        const relPath = `${params.targetFolder}/${fileName}`;

        this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(params.vaultId, relPath, {
          isDir: false,
        });
        const targetAbs = path.join(targetDirReal, fileName);

        const created = await this.docWorkspaces.withFileMutationLock(
          targetAbs,
          params.vaultId,
          async () => {
            let fd: number | null = null;
            try {
              fd = openNoFollow(
                targetAbs,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
                0o644,
              );
              fs.writeFileSync(fd, fullMarkdown, 'utf8');
              fs.fsyncSync(fd);
              fs.closeSync(fd);
              fd = null;
            } catch (err) {
              if (fd !== null) {
                try {
                  fs.closeSync(fd);
                } catch {
                  // ignore
                }
              }
              const code = (err as NodeJS.ErrnoException)?.code;
              if (code === 'EEXIST') {
                return false;
              }
              if (code === 'ELOOP') {
                throw new ClipperError(
                  `Refusing to write through symbolic link at "${relPath}".`,
                  'forbidden',
                  403,
                );
              }
              throw err;
            }

            const writtenReal = fs.realpathSync(targetAbs);
            if (!isContained(lockedRoot, writtenReal)) {
              throw new ClipperError(
                `Clipped file "${relPath}" resolved outside the vault root.`,
                'forbidden',
                403,
              );
            }

            await this.docWorkspaces.recordMutationAfterWrite(
              {
                workspaceId: params.vaultId,
                relPath,
                existed: false,
                prevSha256: null,
                prevSize: 0,
              },
              writtenReal,
              'user',
            );
            return true;
          },
        );

        if (!created) {
          continue;
        }

        this.docWorkspaces.publishWorkspaceEvent(params.vaultId, {
          type: 'tree_changed',
          vaultId: params.vaultId,
          changedAt: Date.now(),
        });

        return {
          path: relPath,
          title: params.title,
          deduplicated: false,
          wordCount,
          extractor: params.extractor,
        };
      }

      throw new ClipperError(
        `Could not find an available filename in "${params.targetFolder}" for this clip.`,
        'conflict',
        409,
      );
    };

    const result = this.notesSync
      ? await this.notesSync.withVaultWriteLock(params.vaultId, () => writeUnderVaultLock())
      : await writeUnderVaultLock();

    let syncStatus: VaultSyncStatus | undefined;
    if (!result.deduplicated) {
      syncStatus = await this.triggerClipSyncBounded(params.vaultId);
    }

    this.logger?.info?.(
      {
        vaultId: params.vaultId,
        path: result.path,
        extractor: result.extractor,
        deduplicated: result.deduplicated,
        wordCount: result.wordCount,
      },
      result.deduplicated ? 'URL clip deduplicated' : 'URL clipped to notes vault',
    );

    return {
      ...result,
      ...(syncStatus ? { syncStatus } : {}),
    };
  }

  async clipUrlToVault(vaultId: string, req: ClipUrlRequest): Promise<ClipUrlResponse> {
    const { realRoot } = this.requireNotesVaultRealRoot(vaultId);
    const canonicalUrl = canonicalizeClipUrl(req.url);
    const targetFolder = this.resolveTargetFolder(vaultId, req.folder);
    this.preflightTargetFolderContainment(realRoot, targetFolder);

    // Fast-path dedup before doing any network work.
    const existingBeforeFetch = this.findExistingClip(vaultId, realRoot, targetFolder, canonicalUrl);
    if (existingBeforeFetch) {
      this.logger?.info?.(
        {
          vaultId,
          path: existingBeforeFetch.path,
          extractor: existingBeforeFetch.extractor,
          deduplicated: true,
          wordCount: existingBeforeFetch.wordCount,
        },
        'URL clip deduplicated against existing vault note',
      );
      return existingBeforeFetch;
    }

    // Network fetch + extraction runs OUTSIDE vault locks so slow remote
    // servers never hold the vault write lock.
    const extracted = await this.extractContent(canonicalUrl);
    return this.landExtractedClipToVault({
      vaultId,
      targetFolder,
      canonicalUrl,
      title: extracted.title,
      bodyMarkdown: extracted.bodyMarkdown,
      extractor: extracted.extractor,
      sourceTier: req.sourceTier ?? 'primary',
      userNote: req.note,
      arxivId: extracted.arxivId,
    });
  }

  /**
   * Clips content captured directly from the paired Chrome extension (live tab
   * DOM, highlighted selection, or right-clicked link) into the vault's
   * configured `raw/` folder. Never accepts arbitrary caller folder paths so
   * `pax_` extension tokens stay tightly scoped.
   */
  async clipBrowserContentToVault(
    vaultId: string,
    req: Omit<BrowserClipRequest, 'vaultId'>,
  ): Promise<ClipUrlResponse> {
    const { realRoot } = this.requireNotesVaultRealRoot(vaultId);
    const canonicalUrl = canonicalizeClipUrl(req.url);
    // Always use vault's configured raw folder (never caller-supplied folder).
    const targetFolder = this.resolveTargetFolder(vaultId, undefined);
    this.preflightTargetFolderContainment(realRoot, targetFolder);
    const sourceTier: ClipUrlSourceTier = req.sourceTier ?? 'primary';

    if (req.mode === 'selection') {
      const rawSelection = normalizeExtractedText(req.selection || req.content || '');
      if (!rawSelection) {
        throw new ClipperError(
          'No selected text was provided to clip.',
          'extraction_failed',
          422,
        );
      }
      const title = collapseWhitespace(
        req.title || extractFirstHeading(rawSelection) || deriveTitleFallbackFromUrl(canonicalUrl),
      );
      const metaBullets: string[] = [];
      if (req.siteName?.trim()) metaBullets.push(`- **Source:** ${collapseWhitespace(req.siteName)}`);
      if (req.byline?.trim()) metaBullets.push(`- **Byline:** ${collapseWhitespace(req.byline)}`);
      metaBullets.push(`- **URL:** ${canonicalUrl}`);
      const quoted = rawSelection
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n');
      const bodyMarkdown = `${metaBullets.join('\n')}\n\n## Highlighted Selection\n\n${quoted}`;

      return this.landExtractedClipToVault({
        vaultId,
        targetFolder,
        canonicalUrl,
        title,
        bodyMarkdown,
        extractor: 'browser_selection',
        sourceTier,
        userNote: req.note,
        slugSuffix: 'excerpt',
        dedupBySelectionSha: true,
      });
    }

    const parsedUrl = new URL(canonicalUrl);
    const shouldUseServerUrlClipper =
      req.mode === 'link' ||
      parseArxivUrl(canonicalUrl) !== null ||
      parsedUrl.pathname.toLowerCase().endsWith('.pdf') ||
      !req.content?.trim();

    if (shouldUseServerUrlClipper) {
      return this.clipUrlToVault(vaultId, {
        url: canonicalUrl,
        sourceTier,
        ...(req.note ? { note: req.note } : {}),
      });
    }

    // Fast-path dedup for full-page browser DOM clips.
    const existing = this.findExistingClip(vaultId, realRoot, targetFolder, canonicalUrl);
    if (existing) {
      this.logger?.info?.(
        {
          vaultId,
          path: existing.path,
          extractor: existing.extractor,
          deduplicated: true,
          wordCount: existing.wordCount,
        },
        'Browser DOM clip deduplicated against existing vault note',
      );
      return existing;
    }

    const cleanedBody = normalizeExtractedText(req.content ?? '');
    if (!cleanedBody) {
      return this.clipUrlToVault(vaultId, {
        url: canonicalUrl,
        sourceTier,
        ...(req.note ? { note: req.note } : {}),
      });
    }

    const title = collapseWhitespace(
      req.title || extractFirstHeading(cleanedBody) || deriveTitleFallbackFromUrl(canonicalUrl),
    );
    const metaBullets: string[] = [];
    if (req.siteName?.trim()) metaBullets.push(`- **Source:** ${collapseWhitespace(req.siteName)}`);
    if (req.byline?.trim()) metaBullets.push(`- **Byline:** ${collapseWhitespace(req.byline)}`);
    const bodyMarkdown =
      metaBullets.length > 0 ? `${metaBullets.join('\n')}\n\n${cleanedBody}` : cleanedBody;

    return this.landExtractedClipToVault({
      vaultId,
      targetFolder,
      canonicalUrl,
      title,
      bodyMarkdown,
      extractor: 'browser_dom',
      sourceTier,
      userNote: req.note,
    });
  }
}
