import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateVaultKnowledgeFolderPath } from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { DocWorkspaceService } from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import {
  safeFetch,
  type SafeFetchDnsLookup,
  type SafeFetchOptions,
  type SafeFetchResponse,
} from '../net/safe-fetch.js';
import { isContained } from '../workspaces/index.js';
import type { ObsidianNewLinkFormat } from './obsidian-config.js';

/**
 * PA-342 (Knowledge Import, Phase 3): Deterministic GitHub repository extractor,
 * optional cached GitHub REST API enricher, and deduplicated Markdown catalog
 * updater (`<category.folder>/index.md`).
 *
 * Design & durability invariants:
 * - Deterministically extracts canonical `owner/repo` pairs from GitHub links
 *   while filtering out non-repo routes (`/topics/`, `/settings/`, `/sponsors/`,
 *   `/orgs/`, `/explore/`, etc.).
 * - Optional metadata enrichment hits `https://api.github.com/repos/<owner>/<repo>`
 *   strictly via `safe-fetch.ts` with short timeout and bounded concurrency,
 *   cached in memory and SQLite (`note_github_repo_cache`), and trips a short
 *   cooldown on HTTP 403/429 rate limits so enrichment NEVER slows down or
 *   blocks batch materialization.
 * - Catalog updates (`<category.folder>/index.md`) deduplicate existing repo
 *   rows, preserve surrounding note text, format source-note backlinks per
 *   `.obsidian/app.json` (`[[wikilink]]` vs Markdown link), write `type: resource`
 *   (keeping `index.md` out of `uningestedRaw`), and run under vault + per-file
 *   locks with `doc_file_versions` recording.
 */

export const MAX_GITHUB_REPOS_PER_NOTE = 50;
export const DEFAULT_GITHUB_API_TIMEOUT_MS = 4_000;
export const DEFAULT_GITHUB_API_MAX_BYTES = 256 * 1024;
export const DEFAULT_GITHUB_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const DEFAULT_GITHUB_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000; // 5 min
export const DEFAULT_GITHUB_ENRICH_CONCURRENCY = 3;
const MAX_IN_MEMORY_CACHE_ENTRIES = 2_000;
const MAX_CATALOG_DESCRIPTION_CHARS = 180;
const MAX_CATALOG_LANGUAGE_CHARS = 48;

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_URL_SCAN_RE = /https?:\/\/(?:www\.)?github\.com\/[^\s<>"'`)\]}]+/gi;

/** Non-repository top-level GitHub routes that must never be mistaken for `owner/repo`. */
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

/**
 * Parses a single GitHub URL and returns canonical `owner/repo` or `null` when
 * the URL is not a GitHub repository link (or targets a non-repo route).
 */
export function parseGithubRepoUrl(rawUrl: string): string | null {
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
  if (repo.toLowerCase().endsWith('.git') && repo.length > 4) {
    repo = repo.slice(0, -4);
  }

  if (NON_REPO_GITHUB_ROUTES.has(owner.toLowerCase())) return null;
  if (!GITHUB_OWNER_RE.test(owner)) return null;
  if (!GITHUB_REPO_RE.test(repo) || repo === '.' || repo === '..') return null;

  return `${owner}/${repo}`;
}

function scanTextForGithubUrls(text: string): string[] {
  if (!text || !text.toLowerCase().includes('github.com/')) return [];
  const out: string[] = [];
  GITHUB_URL_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GITHUB_URL_SCAN_RE.exec(text)) !== null) {
    let url = match[0]!;
    while (url.length > 0 && /[.,;:!?'"\u3002\uff0c\uff1b\uff1a\u3001]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (url) out.push(url);
    if (out.length >= MAX_GITHUB_REPOS_PER_NOTE * 4) break;
  }
  return out;
}

/**
 * Deterministically extracts deduplicated `owner/repo` references from an
 * item's `outboundUrls`, `canonicalUrl`, `rawHtml`, and/or `bodyMarkdown`.
 */
export function extractGithubRepos(inputs: {
  outboundUrls?: readonly string[];
  canonicalUrl?: string | null;
  rawHtml?: string | null;
  bodyMarkdown?: string | null;
  maxRepos?: number;
}): string[] {
  const maxRepos = Math.max(1, inputs.maxRepos ?? MAX_GITHUB_REPOS_PER_NOTE);
  const seenLower = new Set<string>();
  const repos: string[] = [];

  const considerUrl = (rawUrl: string): void => {
    if (repos.length >= maxRepos) return;
    const parsed = parseGithubRepoUrl(rawUrl);
    if (!parsed) return;
    const key = parsed.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    repos.push(parsed);
  };

  if (inputs.canonicalUrl) {
    considerUrl(inputs.canonicalUrl);
  }
  if (inputs.outboundUrls) {
    for (const u of inputs.outboundUrls) {
      considerUrl(u);
      if (repos.length >= maxRepos) return repos;
    }
  }
  if (inputs.rawHtml) {
    for (const u of scanTextForGithubUrls(inputs.rawHtml)) {
      considerUrl(u);
      if (repos.length >= maxRepos) return repos;
    }
  }
  if (inputs.bodyMarkdown) {
    for (const u of scanTextForGithubUrls(inputs.bodyMarkdown)) {
      considerUrl(u);
      if (repos.length >= maxRepos) return repos;
    }
  }

  return repos;
}

export interface GithubRepoMetadata {
  fullName: string;
  description: string;
  stars: number | null;
  language: string;
  htmlUrl: string;
  enriched: boolean;
}

interface CachedRepoEntry {
  meta: GithubRepoMetadata;
  fetchedAt: number;
}

interface GithubRepoCacheRow {
  repo_key: string;
  full_name: string;
  description: string;
  stars: number | null;
  language: string;
  html_url: string;
  fetched_at: number;
}

export interface GithubRepoMetadataEnricherOptions {
  db?: Db;
  safeFetchImpl?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  dnsLookup?: SafeFetchDnsLookup;
  timeoutMs?: number;
  cacheTtlMs?: number;
  rateLimitCooldownMs?: number;
  maxConcurrency?: number;
  enabled?: boolean;
  now?: () => number;
}

function makeFallbackRepoMetadata(ownerRepo: string): GithubRepoMetadata {
  return {
    fullName: ownerRepo,
    description: '',
    stars: null,
    language: '',
    htmlUrl: `https://github.com/${ownerRepo}`,
    enriched: false,
  };
}

function sanitizeCatalogScalar(raw: string, maxChars: number): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/**
 * Optional GitHub REST API enricher (`https://api.github.com/repos/<owner>/<repo>`)
 * using `safe-fetch.ts` with in-memory + SQLite caching and automatic rate-limit
 * fallback so materialization is never blocked or failed by GitHub outages.
 */
export class GithubRepoMetadataEnricher {
  private readonly db?: Db;
  private readonly safeFetchImpl: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  private readonly dnsLookup?: SafeFetchDnsLookup;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly maxConcurrency: number;
  private readonly enabled: boolean;
  private readonly now: () => number;
  private readonly memoryCache = new Map<string, CachedRepoEntry>();
  private rateLimitedUntilMs = 0;

  constructor(opts: GithubRepoMetadataEnricherOptions = {}) {
    this.db = opts.db;
    this.safeFetchImpl = opts.safeFetchImpl ?? safeFetch;
    this.dnsLookup = opts.dnsLookup;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_GITHUB_API_TIMEOUT_MS;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_GITHUB_CACHE_TTL_MS;
    this.rateLimitCooldownMs = opts.rateLimitCooldownMs ?? DEFAULT_GITHUB_RATE_LIMIT_COOLDOWN_MS;
    this.maxConcurrency = Math.max(1, Math.min(5, opts.maxConcurrency ?? DEFAULT_GITHUB_ENRICH_CONCURRENCY));
    this.enabled = opts.enabled ?? true;
    this.now = opts.now ?? (() => Date.now());
  }

  private readCache(repoKey: string, nowMs: number): GithubRepoMetadata | null {
    const mem = this.memoryCache.get(repoKey);
    if (mem && nowMs - mem.fetchedAt <= this.cacheTtlMs) {
      return mem.meta;
    }
    if (mem) {
      this.memoryCache.delete(repoKey);
    }

    if (!this.db) return null;
    try {
      const row = this.db
        .prepare(
          `SELECT repo_key, full_name, description, stars, language, html_url, fetched_at
             FROM note_github_repo_cache
            WHERE repo_key = ?
            LIMIT 1`,
        )
        .get(repoKey) as GithubRepoCacheRow | undefined;
      if (!row || nowMs - row.fetched_at > this.cacheTtlMs) return null;
      const meta: GithubRepoMetadata = {
        fullName: row.full_name,
        description: row.description,
        stars: row.stars,
        language: row.language,
        htmlUrl: row.html_url,
        enriched: true,
      };
      this.setMemoryCache(repoKey, meta, row.fetched_at);
      return meta;
    } catch {
      return null;
    }
  }

  private setMemoryCache(repoKey: string, meta: GithubRepoMetadata, fetchedAt: number): void {
    if (this.memoryCache.size >= MAX_IN_MEMORY_CACHE_ENTRIES && !this.memoryCache.has(repoKey)) {
      const oldest = this.memoryCache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.memoryCache.delete(oldest);
    }
    this.memoryCache.set(repoKey, { meta, fetchedAt });
  }

  private writeCache(repoKey: string, meta: GithubRepoMetadata, fetchedAt: number): void {
    this.setMemoryCache(repoKey, meta, fetchedAt);
    if (!this.db || !meta.enriched) return;
    try {
      this.db
        .prepare(
          `INSERT INTO note_github_repo_cache (
             repo_key, full_name, description, stars, language, html_url, fetched_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo_key) DO UPDATE SET
             full_name = excluded.full_name,
             description = excluded.description,
             stars = excluded.stars,
             language = excluded.language,
             html_url = excluded.html_url,
             fetched_at = excluded.fetched_at`,
        )
        .run(
          repoKey,
          meta.fullName,
          meta.description,
          meta.stars,
          meta.language,
          meta.htmlUrl,
          fetchedAt,
        );
    } catch {
      // Cache persistence is strictly best-effort.
    }
  }

  async enrichRepo(
    ownerRepo: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<GithubRepoMetadata> {
    const fallback = makeFallbackRepoMetadata(ownerRepo);
    const repoKey = ownerRepo.toLowerCase();
    const nowMs = this.now();

    const cached = this.readCache(repoKey, nowMs);
    if (cached) return cached;

    if (!this.enabled || nowMs < this.rateLimitedUntilMs || opts.signal?.aborted) {
      return fallback;
    }

    const [owner, repo] = ownerRepo.split('/');
    if (!owner || !repo) return fallback;
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    try {
      const res = await this.safeFetchImpl(apiUrl, {
        method: 'GET',
        timeoutMs: this.timeoutMs,
        maxBytes: DEFAULT_GITHUB_API_MAX_BYTES,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      if (
        res.status === 429 ||
        (res.status === 403 && res.headers['x-ratelimit-remaining'] === '0')
      ) {
        this.rateLimitedUntilMs = this.now() + this.rateLimitCooldownMs;
        return fallback;
      }

      if (res.status < 200 || res.status >= 300) {
        return fallback;
      }

      const parsed: unknown = JSON.parse(res.body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fallback;
      }
      const obj = parsed as Record<string, unknown>;
      const rawFullName = typeof obj.full_name === 'string' && obj.full_name.includes('/')
        ? sanitizeCatalogScalar(obj.full_name, 145)
        : ownerRepo;
      const description =
        typeof obj.description === 'string'
          ? sanitizeCatalogScalar(obj.description, MAX_CATALOG_DESCRIPTION_CHARS)
          : '';
      const stars =
        typeof obj.stargazers_count === 'number' &&
        Number.isFinite(obj.stargazers_count) &&
        obj.stargazers_count >= 0
          ? Math.trunc(obj.stargazers_count)
          : null;
      const language =
        typeof obj.language === 'string'
          ? sanitizeCatalogScalar(obj.language, MAX_CATALOG_LANGUAGE_CHARS)
          : '';
      const htmlUrl =
        typeof obj.html_url === 'string' && /^https:\/\/github\.com\//i.test(obj.html_url)
          ? obj.html_url
          : `https://github.com/${rawFullName}`;

      const meta: GithubRepoMetadata = {
        fullName: rawFullName,
        description,
        stars,
        language,
        htmlUrl,
        enriched: true,
      };
      this.writeCache(repoKey, meta, this.now());
      return meta;
    } catch {
      return fallback;
    }
  }

  async enrichMany(
    repos: readonly string[],
    opts: { signal?: AbortSignal } = {},
  ): Promise<Map<string, GithubRepoMetadata>> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const r of repos) {
      const key = r.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(r);
    }

    const results = new Map<string, GithubRepoMetadata>();
    if (unique.length === 0) return results;

    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= unique.length) return;
        const ownerRepo = unique[idx]!;
        const meta = await this.enrichRepo(ownerRepo, opts);
        results.set(ownerRepo.toLowerCase(), meta);
      }
    };

    const count = Math.min(this.maxConcurrency, unique.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
    return results;
  }
}

export interface GithubCatalogEntry {
  repo: GithubRepoMetadata;
  sourceNoteRelPath: string;
  sourceNoteTitle: string;
  addedDate: string; // YYYY-MM-DD
}

type CatalogTableEntry =
  | {
      kind: 'verbatim';
      rawLine: string;
    }
  | {
      kind: 'repo';
      repoKey: string;
      rawLine: string;
      dirty: boolean;
      repoCell: string;
      description: string;
      stars: string;
      language: string;
      sourceNotes: string[];
      added: string;
      extraCells: string[];
    };

const CATALOG_HEADER = '| Repo | Description | Stars | Language | Source Note | Added |';
const CATALOG_SEPARATOR = '| --- | --- | --- | --- | --- | --- |';

function escapeTableCell(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

function encodePosixPathSegments(posixPath: string): string {
  return posixPath
    .split('/')
    .map((seg) =>
      seg === '.' || seg === '..'
        ? seg
        : encodeURIComponent(seg).replace(/\(/g, '%28').replace(/\)/g, '%29'),
    )
    .join('/');
}

function relativePosixPath(fromDir: string, toPath: string): string {
  if (!fromDir) return toPath;
  const rel = path.posix.relative(fromDir, toPath);
  return rel || path.posix.basename(toPath);
}

function stripMdExtension(relPath: string): string {
  return relPath.toLowerCase().endsWith('.md') ? relPath.slice(0, -3) : relPath;
}

/**
 * Formats a catalog backlink to a landed note respecting `.obsidian/app.json`'s
 * `linkStyle` (`[[wikilink]]` vs Markdown link) and `newLinkFormat`.
 */
export function formatCatalogSourceNoteLink(opts: {
  sourceNoteRelPath: string;
  sourceNoteTitle: string;
  catalogDir: string;
  linkStyle: 'wikilink' | 'markdown';
  linkFormat: ObsidianNewLinkFormat;
}): string {
  if (opts.linkStyle === 'markdown') {
    const target =
      opts.linkFormat === 'absolute'
        ? opts.sourceNoteRelPath
        : relativePosixPath(opts.catalogDir, opts.sourceNoteRelPath);
    const label = escapeTableCell(opts.sourceNoteTitle).replace(/[[\]]/g, '') || path.posix.basename(opts.sourceNoteRelPath);
    return `[${label}](${encodePosixPathSegments(target)})`;
  }

  let linkTarget: string;
  if (opts.linkFormat === 'absolute') {
    linkTarget = stripMdExtension(opts.sourceNoteRelPath);
  } else if (opts.linkFormat === 'relative') {
    linkTarget = stripMdExtension(relativePosixPath(opts.catalogDir, opts.sourceNoteRelPath));
  } else {
    linkTarget = stripMdExtension(path.posix.basename(opts.sourceNoteRelPath));
  }
  return `[[${escapeTableCell(linkTarget)}]]`;
}

function splitMarkdownTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  let inner = trimmed.slice(1);
  if (inner.endsWith('|') && !inner.endsWith('\\|')) {
    inner = inner.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length && inner[i + 1] === '|') {
      cur += '\\|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function extractRepoKeyFromCell(cell: string): string | null {
  const linkMatch = /\[([^\]\r\n]+)\]\((https?:\/\/(?:www\.)?github\.com\/[^)\s]+)\)/i.exec(cell);
  if (linkMatch) {
    const fromUrl = parseGithubRepoUrl(linkMatch[2]!);
    if (fromUrl) return fromUrl.toLowerCase();
  }
  const plainMatch = /\b([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100})\b/.exec(cell);
  if (plainMatch) {
    return plainMatch[1]!.toLowerCase();
  }
  return null;
}

function isCatalogHeaderLine(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length < 6) return false;
  return (
    cells[0]!.toLowerCase() === 'repo' &&
    cells[1]!.toLowerCase() === 'description' &&
    cells[2]!.toLowerCase() === 'stars'
  );
}

function isMarkdownSeparatorLine(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length < 2) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function formatStars(stars: number | null): string {
  if (stars === null || !Number.isFinite(stars)) return '';
  return Math.trunc(stars).toLocaleString('en-US');
}

function renderCatalogEntry(entry: CatalogTableEntry, minCols: number): string {
  if (entry.kind === 'verbatim') {
    return entry.rawLine;
  }
  if (!entry.dirty) {
    return entry.rawLine;
  }
  const baseCells = [
    entry.repoCell,
    entry.description,
    entry.stars,
    entry.language,
    entry.sourceNotes.join(', '),
    entry.added,
    ...entry.extraCells,
  ];
  while (baseCells.length < minCols) {
    baseCells.push('');
  }
  return `| ${baseCells.join(' | ')} |`;
}

/**
 * Pure, deterministic, lossless deduplicated catalog table merger for
 * `<category.folder>/index.md`.
 *
 * Preservation invariants:
 * - Preserves frontmatter, headings, callouts, and hand-edited text above and
 *   below the catalog table verbatim.
 * - Preserves the existing table header/separator (including extra user columns
 *   and custom column alignments) verbatim.
 * - Preserves short rows, rows without a recognised GitHub repo key, duplicate
 *   repo rows, extra columns on recognised rows, and untouched repo rows
 *   byte-for-byte verbatim — NEVER drops user rows or extra columns.
 */
export function mergeGithubCatalogMarkdown(
  existingMarkdown: string | null,
  entries: readonly GithubCatalogEntry[],
  opts: {
    categoryId: string;
    categoryLabel: string;
    catalogDir: string;
    linkStyle: 'wikilink' | 'markdown';
    linkFormat: ObsidianNewLinkFormat;
  },
): { markdown: string; changed: boolean; totalRows: number } {
  const tableEntries: CatalogTableEntry[] = [];
  const rowIndexByKey = new Map<string, number>();

  let prefixLines: string[] = [];
  let headerLine = CATALOG_HEADER;
  let separatorLine = CATALOG_SEPARATOR;
  let headerColCount = 6;
  let suffixLines: string[] = [];

  const normalizedExisting =
    existingMarkdown !== null ? existingMarkdown.replace(/\r\n?/g, '\n') : null;

  if (normalizedExisting !== null && normalizedExisting.trim().length > 0) {
    const rawWithoutSingleTrailingNl = normalizedExisting.endsWith('\n')
      ? normalizedExisting.slice(0, -1)
      : normalizedExisting;
    const lines = rawWithoutSingleTrailingNl.split('\n');
    let headerIdx = -1;
    for (let i = 0; i < lines.length - 1; i++) {
      if (isCatalogHeaderLine(lines[i]!) && isMarkdownSeparatorLine(lines[i + 1]!)) {
        headerIdx = i;
        break;
      }
    }

    if (headerIdx !== -1) {
      prefixLines = lines.slice(0, headerIdx);
      headerLine = lines[headerIdx]!;
      separatorLine = lines[headerIdx + 1]!;
      headerColCount = Math.max(6, splitMarkdownTableRow(headerLine)?.length ?? 6);
      let cursor = headerIdx + 2;
      while (cursor < lines.length) {
        const line = lines[cursor]!;
        if (!line.trim().startsWith('|')) break;
        const cells = splitMarkdownTableRow(line);
        if (cells && cells.length >= 6) {
          const repoKey = extractRepoKeyFromCell(cells[0]!);
          if (repoKey && !rowIndexByKey.has(repoKey)) {
            const sourceNotes = cells[4]!
              .split(/\s*,\s*/)
              .map((s) => s.trim())
              .filter(Boolean);
            rowIndexByKey.set(repoKey, tableEntries.length);
            tableEntries.push({
              kind: 'repo',
              repoKey,
              rawLine: line,
              dirty: false,
              repoCell: cells[0]!,
              description: cells[1]!,
              stars: cells[2]!,
              language: cells[3]!,
              sourceNotes,
              added: cells[5]!,
              extraCells: cells.slice(6),
            });
          } else {
            // Preserve unrecognised or duplicate rows verbatim rather than deleting them.
            tableEntries.push({ kind: 'verbatim', rawLine: line });
          }
        } else {
          // Preserve short / hand-edited table rows verbatim.
          tableEntries.push({ kind: 'verbatim', rawLine: line });
        }
        cursor++;
      }
      suffixLines = lines.slice(cursor);
    } else {
      // Existing index.md without a catalog table yet -> preserve all user content above verbatim.
      prefixLines = [...lines];
      if (prefixLines.length > 0 && prefixLines[prefixLines.length - 1] !== '') {
        prefixLines.push('');
      }
    }
  } else {
    const safeTitle = `${sanitizeCatalogScalar(opts.categoryLabel, 80) || 'GitHub Repositories'} Catalog`;
    prefixLines = [
      '---',
      'type: resource',
      `title: ${JSON.stringify(safeTitle)}`,
      `category: ${JSON.stringify(opts.categoryId)}`,
      '---',
      '',
      `# ${safeTitle}`,
      '',
    ];
  }

  for (const entry of entries) {
    const key = entry.repo.fullName.toLowerCase();
    const noteLink = formatCatalogSourceNoteLink({
      sourceNoteRelPath: entry.sourceNoteRelPath,
      sourceNoteTitle: entry.sourceNoteTitle,
      catalogDir: opts.catalogDir,
      linkStyle: opts.linkStyle,
      linkFormat: opts.linkFormat,
    });
    const repoCell = `[${escapeTableCell(entry.repo.fullName)}](${entry.repo.htmlUrl})`;
    const desc = escapeTableCell(entry.repo.description);
    const stars = formatStars(entry.repo.stars);
    const lang = escapeTableCell(entry.repo.language);

    const existingIdx = rowIndexByKey.get(key);
    if (existingIdx !== undefined) {
      const existing = tableEntries[existingIdx]!;
      if (existing.kind === 'repo') {
        if (!existing.description && desc) {
          existing.description = desc;
          existing.dirty = true;
        }
        if (!existing.stars && stars) {
          existing.stars = stars;
          existing.dirty = true;
        }
        if (!existing.language && lang) {
          existing.language = lang;
          existing.dirty = true;
        }
        if (!existing.sourceNotes.includes(noteLink)) {
          existing.sourceNotes.push(noteLink);
          existing.dirty = true;
        }
      }
    } else {
      rowIndexByKey.set(key, tableEntries.length);
      tableEntries.push({
        kind: 'repo',
        repoKey: key,
        rawLine: '',
        dirty: true,
        repoCell,
        description: desc,
        stars,
        language: lang,
        sourceNotes: [noteLink],
        added: entry.addedDate,
        extraCells: new Array<string>(Math.max(0, headerColCount - 6)).fill(''),
      });
    }
  }

  const tableLines = [
    headerLine,
    separatorLine,
    ...tableEntries.map((row) => renderCatalogEntry(row, headerColCount)),
  ];
  const assembled = [...prefixLines, ...tableLines, ...suffixLines].join('\n');
  const nextMarkdown = `${assembled}\n`;
  const canonicalExisting =
    normalizedExisting !== null
      ? normalizedExisting.endsWith('\n')
        ? normalizedExisting
        : `${normalizedExisting}\n`
      : null;

  return {
    markdown: nextMarkdown,
    changed: canonicalExisting !== nextMarkdown,
    totalRows: rowIndexByKey.size,
  };
}

function ensureContainedCatalogDir(vaultRealRoot: string, relDir: string): string {
  const check = validateVaultKnowledgeFolderPath(relDir, 'category.folder');
  if (!check.ok) {
    throw new Error(check.error);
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
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing non-directory or symlink at "${segments.slice(0, i + 1).join('/')}".`);
      }
    } else {
      fs.mkdirSync(nextPath, { mode: 0o755 });
    }
    const realNext = fs.realpathSync(nextPath);
    if (!isContained(vaultRealRoot, realNext)) {
      throw new Error(`Directory "${segments.slice(0, i + 1).join('/')}" escapes the vault root.`);
    }
    current = realNext;
  }
  return current;
}

/**
 * Atomically updates `<category.folder>/index.md` under `withFileMutationLock`
 * (caller must hold `NotesSyncService.withVaultWriteLock`), recording
 * `doc_file_versions` so edits remain versioned and undoable.
 */
export async function updateGithubCatalogIndexOnDisk(params: {
  vaultId: string;
  vaultRealRoot: string;
  categoryFolder: string;
  categoryId: string;
  categoryLabel: string;
  entries: readonly GithubCatalogEntry[];
  linkStyle: 'wikilink' | 'markdown';
  linkFormat: ObsidianNewLinkFormat;
  docWorkspaces: DocWorkspaceService;
}): Promise<{ relPath: string; changed: boolean }> {
  const folderCheck = validateVaultKnowledgeFolderPath(params.categoryFolder, 'category.folder');
  if (!folderCheck.ok) {
    throw new Error(folderCheck.error);
  }
  const catalogDir = folderCheck.value;
  const relPath = `${catalogDir}/index.md`;

  params.docWorkspaces.assertNotIgnoredOrHiddenNotePath(params.vaultId, catalogDir, { isDir: true });
  params.docWorkspaces.assertNotIgnoredOrHiddenNotePath(params.vaultId, relPath, { isDir: false });

  const dirReal = ensureContainedCatalogDir(params.vaultRealRoot, catalogDir);
  const absPath = path.join(dirReal, 'index.md');

  return params.docWorkspaces.withFileMutationLock(absPath, params.vaultId, async () => {
    let existingText: string | null = null;
    let prevSha256: string | null = null;
    let prevSize = 0;
    let existed = false;

    let readFd: number | null = null;
    try {
      readFd = openNoFollow(absPath, fs.constants.O_RDONLY);
      const stat = fs.fstatSync(readFd);
      if (!stat.isFile()) {
        throw new Error(`Expected regular file at "${relPath}".`);
      }
      const realExisting = fs.realpathSync(absPath);
      if (!isContained(params.vaultRealRoot, realExisting)) {
        throw new Error(`Catalog file "${relPath}" resolves outside the vault root.`);
      }
      const buf = fs.readFileSync(readFd);
      existingText = buf.toString('utf8');
      prevSha256 = crypto.createHash('sha256').update(buf).digest('hex');
      prevSize = buf.length;
      existed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    } finally {
      if (readFd !== null) {
        try {
          fs.closeSync(readFd);
        } catch {
          // ignore
        }
      }
    }

    const merged = mergeGithubCatalogMarkdown(existingText, params.entries, {
      categoryId: params.categoryId,
      categoryLabel: params.categoryLabel,
      catalogDir,
      linkStyle: params.linkStyle,
      linkFormat: params.linkFormat,
    });

    if (!merged.changed && existed) {
      return { relPath, changed: false };
    }

    const flags = existed
      ? fs.constants.O_WRONLY | fs.constants.O_TRUNC
      : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
    let writeFd: number | null = null;
    try {
      writeFd = openNoFollow(absPath, flags, 0o644);
      fs.writeFileSync(writeFd, merged.markdown, 'utf8');
      fs.fsyncSync(writeFd);
      fs.closeSync(writeFd);
      writeFd = null;
    } catch (err) {
      if (writeFd !== null) {
        try {
          fs.closeSync(writeFd);
        } catch {
          // ignore
        }
      }
      throw err;
    }

    const writtenReal = fs.realpathSync(absPath);
    if (!isContained(params.vaultRealRoot, writtenReal)) {
      throw new Error(`Catalog file "${relPath}" resolves outside the vault root.`);
    }

    await params.docWorkspaces.recordMutationAfterWrite(
      {
        workspaceId: params.vaultId,
        relPath,
        existed,
        prevSha256,
        prevSize,
      },
      writtenReal,
      'user',
    );

    return { relPath, changed: true };
  });
}
