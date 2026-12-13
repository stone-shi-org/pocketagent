import {
  ICONIFY_NAME_RE,
  ICONIFY_PREFIX_RE,
  MAX_STICKER_SVG_BYTES,
  OPENCLIPART_ID_RE,
  STICKER_OCCASIONS,
  sanitizeIconSvg,
  type DownloadRemoteStickerRequest,
  type DownloadRemoteStickerResponse,
  type RemoteStickerSearchItem,
  type RemoteStickerSearchResponse,
  type RemoteStickerSource,
  type StickerCategory,
  type StickerOccasion,
} from '@pocketagent/protocol';
import { ClipartError, type ClipartService, type StickerAutoTagger } from './index.js';

/**
 * PA-299 (Epic PA-295, Ink Notebooks 4): Server-side sticker search & download
 * from a closed host allowlist (Iconify + optional Openclipart public domain).
 *
 * Security invariants:
 * - Browser NEVER supplies a URL; endpoints accept only validated source/prefix/name/id.
 * - All outbound fetches pass through `validateRemoteStickerUrl` against a strict
 *   closed host allowlist (`api.iconify.design`, `openclipart.org`) over HTTPS,
 *   rejecting credentials, IP literals, non-standard ports, and redirects to
 *   non-allowlisted hosts.
 * - Free-to-use licenses ONLY (verified via Iconify collection license metadata on
 *   BOTH search and download; non-commercial, no-derivatives, proprietary, and
 *   missing/unknown licenses are rejected fail-closed).
 * - Strict byte caps on both JSON search payloads and downloaded SVGs.
 * - Every SVG is sanitized via `sanitizeIconSvg` before previewing or storing.
 */

export const REMOTE_STICKER_HOST_ALLOWLIST: ReadonlySet<string> = new Set([
  'api.iconify.design',
  'openclipart.org',
]);

export const DEFAULT_ICONIFY_API_BASE = 'https://api.iconify.design';
export const DEFAULT_OPENCLIPART_API_BASE = 'https://openclipart.org';

export const MAX_REMOTE_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_REMOTE_FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECT_HOPS = 2;
const PREVIEW_CACHE_MAX_ENTRIES = 128;

// ---------------------------------------------------------------------------
// Closed host allowlist validator

export interface UrlValidationOptions {
  /**
   * Optional test/demo loopback origin override (strictly injected by server
   * startup or unit tests, NEVER from browser/HTTP inputs).
   */
  testLoopbackBaseUrl?: string | null;
}

export type UrlValidationResult =
  | { ok: true; url: URL }
  | { ok: false; error: string };

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isLoopbackTestBaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  } catch {
    return false;
  }
}

export function validateRemoteStickerUrl(
  rawUrl: string,
  opts?: UrlValidationOptions,
): UrlValidationResult {
  if (rawUrl.includes('..') || rawUrl.includes('\\')) {
    return { ok: false, error: 'Remote URL contains invalid path segments.' };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Malformed remote URL.' };
  }

  if (url.username || url.password) {
    return { ok: false, error: 'Remote URL must not contain embedded credentials.' };
  }
  if (url.pathname.includes('..') || url.pathname.includes('\\')) {
    return { ok: false, error: 'Remote URL contains invalid path segments.' };
  }

  // Test/demo loopback override: only matches the exact configured loopback origin.
  if (opts?.testLoopbackBaseUrl && isLoopbackTestBaseUrl(opts.testLoopbackBaseUrl)) {
    const allowedLoopback = new URL(opts.testLoopbackBaseUrl);
    if (url.origin === allowedLoopback.origin) {
      return { ok: true, url };
    }
  }

  if (url.protocol !== 'https:') {
    return { ok: false, error: `Refused non-HTTPS scheme: ${url.protocol}` };
  }
  if (url.port && url.port !== '443') {
    return { ok: false, error: `Refused non-standard port: ${url.port}` };
  }
  const host = url.hostname.toLowerCase();
  if (host.startsWith('[') || IPV4_LITERAL_RE.test(host)) {
    return { ok: false, error: `Refused IP literal host: ${host}` };
  }
  if (!REMOTE_STICKER_HOST_ALLOWLIST.has(host)) {
    return { ok: false, error: `Host "${host}" is not on the sticker download allowlist.` };
  }
  return { ok: true, url };
}

// ---------------------------------------------------------------------------
// Free-to-use license filter (Iconify collection license metadata)

export interface IconifyLicenseMetadata {
  title?: string;
  spdx?: string;
  url?: string;
}

export interface IconifyAuthorMetadata {
  name?: string;
  url?: string;
}

export interface IconifyCollectionMetadata {
  name?: string;
  total?: number;
  author?: IconifyAuthorMetadata;
  license?: IconifyLicenseMetadata;
  category?: string;
  palette?: boolean;
}

/**
 * Permissive and copyleft free-to-use SPDX identifiers (explicitly excludes
 * NonCommercial `-NC`, NoDerivatives `-ND`, proprietary, and custom licenses).
 */
export const FREE_TO_USE_SPDX_ALLOWLIST: ReadonlySet<string> = new Set([
  'mit',
  'isc',
  'apache-2.0',
  'cc0-1.0',
  'unlicense',
  '0bsd',
  'bsd-2-clause',
  'bsd-3-clause',
  'cc-by-3.0',
  'cc-by-4.0',
  'cc-by-sa-3.0',
  'cc-by-sa-4.0',
  'mpl-2.0',
  'gpl-2.0',
  'gpl-2.0-only',
  'gpl-2.0-or-later',
  'gpl-3.0',
  'gpl-3.0-only',
  'gpl-3.0-or-later',
  'lgpl-2.1',
  'lgpl-2.1-only',
  'lgpl-2.1-or-later',
  'lgpl-3.0',
  'lgpl-3.0-only',
  'lgpl-3.0-or-later',
  'epl-1.0',
  'epl-2.0',
  'ofl-1.1',
  'zlib',
  'wtfpl',
]);

const DISALLOWED_LICENSE_RE =
  /(?:\bnc\b|-nc\b|nc-|non[- ]?commercial|\bnd\b|-nd\b|nd-|no[- ]?deriv|proprietary|commercial|all rights reserved|custom|restricted|unknown)/i;

const FREE_TITLE_PATTERNS: ReadonlyArray<{ re: RegExp; canonical: string }> = [
  { re: /^mit(?:\s+license)?$/i, canonical: 'MIT' },
  { re: /^isc(?:\s+license)?$/i, canonical: 'ISC' },
  { re: /^apache(?:\s+license)?\s*2(?:\.0)?$/i, canonical: 'Apache-2.0' },
  { re: /^cc0(?:\s*1\.0)?(?:\s+universal)?$/i, canonical: 'CC0-1.0' },
  { re: /^public\s+domain$/i, canonical: 'CC0-1.0' },
  { re: /^unlicense$/i, canonical: 'Unlicense' },
  { re: /^cc\s+by\s+4\.0$/i, canonical: 'CC-BY-4.0' },
  { re: /^cc\s+by\s+3\.0$/i, canonical: 'CC-BY-3.0' },
  { re: /^cc\s+by-sa\s+4\.0$/i, canonical: 'CC-BY-SA-4.0' },
  { re: /^cc\s+by-sa\s+3\.0$/i, canonical: 'CC-BY-SA-3.0' },
  { re: /^bsd\s*2[- ]?clause$/i, canonical: 'BSD-2-Clause' },
  { re: /^bsd\s*3[- ]?clause$/i, canonical: 'BSD-3-Clause' },
  { re: /^mpl\s*2\.0$/i, canonical: 'MPL-2.0' },
  { re: /^gpl\s*3(?:\.0)?$/i, canonical: 'GPL-3.0' },
  { re: /^gpl\s*2(?:\.0)?$/i, canonical: 'GPL-2.0' },
];

export function evaluateFreeToUseLicense(
  license: IconifyLicenseMetadata | null | undefined,
): { allowed: true; normalizedLicense: string; spdx?: string } | { allowed: false; reason: string } {
  if (!license || typeof license !== 'object') {
    return { allowed: false, reason: 'Missing license metadata.' };
  }
  const spdx = typeof license.spdx === 'string' ? license.spdx.trim() : '';
  const title = typeof license.title === 'string' ? license.title.trim() : '';
  if (!spdx && !title) {
    return { allowed: false, reason: 'Empty license metadata.' };
  }

  // Explicitly reject any restrictive license indicators in either spdx or title.
  if (DISALLOWED_LICENSE_RE.test(spdx) || DISALLOWED_LICENSE_RE.test(title)) {
    return { allowed: false, reason: `Restricted license (${spdx || title}) is not allowed.` };
  }

  if (spdx) {
    const spdxLower = spdx.toLowerCase();
    if (FREE_TO_USE_SPDX_ALLOWLIST.has(spdxLower)) {
      return { allowed: true, normalizedLicense: title || spdx, spdx };
    }
    return { allowed: false, reason: `License SPDX "${spdx}" is not in the free-to-use allowlist.` };
  }

  // Fallback when Iconify metadata omits `spdx` but provides a standard free title.
  for (const pat of FREE_TITLE_PATTERNS) {
    if (pat.re.test(title)) {
      return { allowed: true, normalizedLicense: title, spdx: pat.canonical };
    }
  }
  return { allowed: false, reason: `License "${title}" is not verified as free-to-use.` };
}

export function isFreeToUseLicense(license: IconifyLicenseMetadata | null | undefined): boolean {
  return evaluateFreeToUseLicense(license).allowed;
}

// ---------------------------------------------------------------------------
// Deterministic occasion/category/tag inference from icon names & keywords

const OCCASION_KEYWORDS: ReadonlyArray<{ occasion: StickerOccasion; terms: readonly string[] }> = [
  { occasion: 'christmas', terms: ['christmas', 'xmas', 'santa', 'reindeer', 'snowman', 'wreath', 'mistletoe', 'sleigh', 'pine-tree', 'evergreen'] },
  { occasion: 'lunar-new-year', terms: ['lunar', 'chinese-new-year', 'spring-festival', 'dragon', 'red-envelope', 'hongbao', 'firecracker', 'fireworks', 'lantern'] },
  { occasion: 'lantern-festival', terms: ['lantern', 'tangyuan'] },
  { occasion: 'new-year', terms: ['new-year', 'champagne', 'confetti', 'fireworks', 'party-popper', 'sparkler'] },
  { occasion: 'valentines', terms: ['valentine', 'heart', 'cupid', 'rose', 'love', 'kiss'] },
  { occasion: 'easter', terms: ['easter', 'bunny', 'rabbit', 'egg'] },
  { occasion: 'halloween', terms: ['halloween', 'pumpkin', 'ghost', 'witch', 'bat', 'skull', 'spider', 'jack-o'] },
  { occasion: 'thanksgiving-us', terms: ['thanksgiving', 'turkey', 'cornucopia', 'acorn', 'pilgrim'] },
  { occasion: 'independence-day-us', terms: ['july-4', 'independence', 'fireworks', 'usa', 'american-flag'] },
  { occasion: 'mid-autumn', terms: ['mid-autumn', 'mooncake', 'full-moon', 'crescent-moon', 'moon'] },
  { occasion: 'dragon-boat', terms: ['dragon-boat', 'zongzi', 'canoe', 'paddle'] },
  { occasion: 'mothers-day', terms: ['mothers-day', 'mother', 'bouquet', 'carnation'] },
  { occasion: 'fathers-day', terms: ['fathers-day', 'father', 'necktie'] },
  { occasion: 'birthday', terms: ['birthday', 'cake', 'balloon', 'gift', 'present', 'candle', 'cupcake', 'party'] },
  { occasion: 'travel', terms: ['travel', 'airplane', 'plane', 'flight', 'luggage', 'suitcase', 'passport', 'train', 'ship', 'cruise', 'hotel', 'compass', 'globe', 'map', 'camping', 'tent', 'beach', 'palm'] },
  { occasion: 'moving', terms: ['moving', 'truck', 'box', 'cardboard', 'house', 'key'] },
  { occasion: 'medical', terms: ['medical', 'doctor', 'hospital', 'stethoscope', 'pill', 'syringe', 'vaccine', 'clinic', 'tooth', 'dentist', 'pharmacy', 'bandage', 'first-aid', 'ambulance'] },
];

const CATEGORY_KEYWORDS: ReadonlyArray<{ category: StickerCategory; terms: readonly string[] }> = [
  { category: 'holiday', terms: ['christmas', 'santa', 'halloween', 'pumpkin', 'ghost', 'turkey', 'lantern', 'dragon', 'valentine', 'easter', 'fireworks', 'wreath', 'holiday', 'festival'] },
  { category: 'celebration', terms: ['birthday', 'cake', 'balloon', 'gift', 'present', 'party', 'confetti', 'champagne', 'trophy', 'medal', 'crown', 'sparkle', 'star'] },
  { category: 'travel', terms: ['airplane', 'plane', 'flight', 'luggage', 'suitcase', 'passport', 'train', 'bus', 'car', 'ship', 'hotel', 'compass', 'map', 'beach', 'mountain', 'camping', 'travel'] },
  { category: 'weather', terms: ['sun', 'sunny', 'cloud', 'rain', 'snow', 'snowflake', 'storm', 'lightning', 'wind', 'umbrella', 'rainbow', 'thermometer', 'weather', 'moon'] },
  { category: 'food', terms: ['coffee', 'tea', 'cup', 'pizza', 'burger', 'apple', 'fruit', 'cake', 'bread', 'sushi', 'noodle', 'ramen', 'bowl', 'fork', 'knife', 'restaurant', 'food', 'drink', 'wine', 'beer', 'ice-cream', 'donut'] },
  { category: 'activity', terms: ['run', 'running', 'bike', 'bicycle', 'swim', 'gym', 'dumbbell', 'yoga', 'soccer', 'basketball', 'tennis', 'music', 'guitar', 'book', 'reading', 'camera', 'paint', 'game', 'sport', 'fitness', 'hiking'] },
  { category: 'mood', terms: ['smile', 'happy', 'sad', 'angry', 'laugh', 'cry', 'wink', 'emoji', 'face', 'heart', 'thumbs-up', 'clap', 'sleep', 'tired', 'cool', 'love'] },
  { category: 'seasonal', terms: ['spring', 'summer', 'autumn', 'fall', 'winter', 'leaf', 'maple', 'flower', 'blossom', 'sakura', 'snowflake', 'acorn', 'sunflower'] },
  { category: 'planning', terms: ['calendar', 'clock', 'alarm', 'check', 'checkbox', 'todo', 'task', 'note', 'memo', 'pin', 'bookmark', 'flag', 'bell', 'reminder', 'target', 'goal', 'deadline', 'meeting', 'briefcase', 'work', 'mail', 'phone'] },
];

const VALID_OCCASION_SET = new Set<string>(STICKER_OCCASIONS);

export function inferStickerMetadataFromKeywords(input: {
  name: string;
  tags?: readonly string[];
  extraText?: string;
  explicitOccasions?: readonly StickerOccasion[];
}): {
  tags: string[];
  occasions: StickerOccasion[];
  category: StickerCategory;
} {
  const tokenSet = new Set<string>();
  const addTokens = (raw: string | undefined) => {
    if (!raw) return;
    const lower = raw.toLowerCase();
    for (const part of lower.split(/[^a-z0-9-]+/)) {
      const clean = part.replace(/^-+|-+$/g, '');
      if (clean.length >= 2 && clean.length <= 40) {
        tokenSet.add(clean);
        if (clean.includes('-')) {
          for (const sub of clean.split('-')) {
            if (sub.length >= 2) tokenSet.add(sub);
          }
        }
      }
    }
  };

  addTokens(input.name);
  for (const t of input.tags ?? []) addTokens(t);
  addTokens(input.extraText);

  const joined = [input.name, ...(input.tags ?? []), input.extraText ?? '']
    .join(' ')
    .toLowerCase()
    .replace(/_/g, '-');

  const occasions = new Set<StickerOccasion>();
  for (const occ of input.explicitOccasions ?? []) {
    if (VALID_OCCASION_SET.has(occ)) occasions.add(occ);
  }
  for (const rule of OCCASION_KEYWORDS) {
    if (
      rule.terms.some(
        (term) =>
          tokenSet.has(term) ||
          joined.includes(term) ||
          (term.includes('-') && joined.includes(term.replace(/-/g, ' '))),
      )
    ) {
      occasions.add(rule.occasion);
    }
  }

  let category: StickerCategory = 'icon';
  for (const rule of CATEGORY_KEYWORDS) {
    if (
      rule.terms.some(
        (term) =>
          tokenSet.has(term) ||
          joined.includes(term) ||
          (term.includes('-') && joined.includes(term.replace(/-/g, ' '))),
      )
    ) {
      category = rule.category;
      break;
    }
  }
  if (category === 'icon' && occasions.size > 0) {
    if (occasions.has('travel')) category = 'travel';
    else if (occasions.has('birthday')) category = 'celebration';
    else if (occasions.has('medical') || occasions.has('moving')) category = 'planning';
    else category = 'holiday';
  }

  return {
    tags: [...tokenSet].slice(0, 20),
    occasions: [...occasions].slice(0, 8),
    category,
  };
}

function humanizeIconName(raw: string): string {
  const spaced = raw
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return 'Icon';
  return spaced.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 140);
}

function formatAttribution(
  collectionName: string,
  meta: IconifyCollectionMetadata | undefined,
  licenseLabel: string,
): string {
  const author = meta?.author?.name?.trim();
  const url = meta?.author?.url?.trim() || meta?.license?.url?.trim() || '';
  const parts = [collectionName];
  if (author && author.toLowerCase() !== collectionName.toLowerCase()) {
    parts.push(`by ${author}`);
  }
  parts.push(`(${licenseLabel})`);
  if (url) parts.push(`— ${url}`);
  return parts.join(' ').slice(0, 380);
}

// ---------------------------------------------------------------------------
// Bounded allowlist-enforced HTTP fetch

export type FetchLike = typeof fetch;

export async function fetchAllowlistedBytes(
  rawUrl: string,
  opts: {
    maxBytes: number;
    accept?: string;
    timeoutMs?: number;
    testLoopbackBaseUrl?: string | null;
    fetchImpl?: FetchLike;
  },
): Promise<{ bytes: Buffer; contentType: string }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const check = validateRemoteStickerUrl(currentUrl, {
      testLoopbackBaseUrl: opts.testLoopbackBaseUrl,
    });
    if (!check.ok) {
      throw new ClipartError(check.error, 'bad_request', 400);
    }

    const res = await fetchFn(check.url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: opts.accept ?? '*/*',
        'user-agent': 'PocketAgent-StickerDownloader/1.0',
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? MAX_REMOTE_FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === MAX_REDIRECT_HOPS) {
        throw new ClipartError('Remote sticker host returned a disallowed or excessive redirect.', 'bad_request', 400);
      }
      currentUrl = new URL(loc, check.url).toString();
      continue;
    }

    if (!res.ok) {
      throw new ClipartError(
        `Remote sticker service returned HTTP ${res.status}.`,
        res.status === 404 ? 'not_found' : 'bad_request',
        res.status === 404 ? 404 : 502,
      );
    }

    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        throw new ClipartError(
          `Remote response exceeds maximum allowed size (${opts.maxBytes} bytes).`,
          'too_large',
          413,
        );
      }
    }

    const reader = res.body?.getReader();
    let bytes: Buffer;
    if (!reader) {
      const arr = new Uint8Array(await res.arrayBuffer());
      if (arr.byteLength > opts.maxBytes) {
        throw new ClipartError(
          `Remote response exceeds maximum allowed size (${opts.maxBytes} bytes).`,
          'too_large',
          413,
        );
      }
      bytes = Buffer.from(arr);
    } else {
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > opts.maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ClipartError(
            `Remote response exceeds maximum allowed size (${opts.maxBytes} bytes).`,
            'too_large',
            413,
          );
        }
        chunks.push(Buffer.from(value));
      }
      bytes = Buffer.concat(chunks, total);
    }

    return {
      bytes,
      contentType: res.headers.get('content-type') ?? '',
    };
  }

  throw new ClipartError('Too many redirects from remote sticker host.', 'bad_request', 400);
}

// ---------------------------------------------------------------------------
// Remote Sticker Service (Iconify + Openclipart)

export interface ClipartRemoteServiceOptions {
  clipart: ClipartService;
  /** Optional loopback override strictly for unit tests & real-Chrome demo scripts. */
  iconifyBaseUrl?: string | null;
  openclipartBaseUrl?: string | null;
  fetchImpl?: FetchLike;
}

export class ClipartRemoteService {
  private readonly clipart: ClipartService;
  private readonly iconifyBaseUrl: string;
  private readonly openclipartBaseUrl: string;
  private readonly iconifyTestLoopback: string | null;
  private readonly openclipartTestLoopback: string | null;
  private readonly fetchImpl?: FetchLike;

  private readonly collectionCache = new Map<string, IconifyCollectionMetadata>();
  private readonly previewCache = new Map<string, string>();

  constructor(opts: ClipartRemoteServiceOptions) {
    this.clipart = opts.clipart;
    this.fetchImpl = opts.fetchImpl;

    if (opts.iconifyBaseUrl && isLoopbackTestBaseUrl(opts.iconifyBaseUrl)) {
      this.iconifyBaseUrl = opts.iconifyBaseUrl.replace(/\/+$/, '');
      this.iconifyTestLoopback = this.iconifyBaseUrl;
    } else {
      this.iconifyBaseUrl = DEFAULT_ICONIFY_API_BASE;
      this.iconifyTestLoopback = null;
    }

    if (opts.openclipartBaseUrl && isLoopbackTestBaseUrl(opts.openclipartBaseUrl)) {
      this.openclipartBaseUrl = opts.openclipartBaseUrl.replace(/\/+$/, '');
      this.openclipartTestLoopback = this.openclipartBaseUrl;
    } else {
      this.openclipartBaseUrl = DEFAULT_OPENCLIPART_API_BASE;
      this.openclipartTestLoopback = null;
    }
  }

  private cachePreview(key: string, svg: string): void {
    if (this.previewCache.size >= PREVIEW_CACHE_MAX_ENTRIES) {
      const oldest = this.previewCache.keys().next().value;
      if (oldest !== undefined) this.previewCache.delete(oldest);
    }
    this.previewCache.set(key, svg);
  }

  async search(opts: {
    source: RemoteStickerSource;
    query: string;
    limit?: number;
    prefix?: string;
  }): Promise<RemoteStickerSearchResponse> {
    const q = opts.query.trim();
    if (!q) {
      return {
        source: opts.source,
        query: '',
        items: [],
        total: 0,
        filteredOutNonFree: 0,
      };
    }
    const limit = Math.max(1, Math.min(64, Math.trunc(opts.limit ?? 32)));
    if (opts.source === 'openclipart') {
      return this.searchOpenclipart(q, limit);
    }
    return this.searchIconify(q, limit, opts.prefix?.trim() || undefined);
  }

  private async searchIconify(
    query: string,
    limit: number,
    prefix?: string,
  ): Promise<RemoteStickerSearchResponse> {
    if (prefix && !ICONIFY_PREFIX_RE.test(prefix)) {
      throw new ClipartError(`Invalid Iconify collection prefix: "${prefix}".`, 'bad_request', 400);
    }
    // Over-fetch slightly so filtering out non-free collections still returns rich results.
    const apiLimit = Math.min(99, Math.max(limit * 2, 48));
    const params = new URLSearchParams({ query, limit: String(apiLimit) });
    if (prefix) params.set('prefix', prefix);
    const url = `${this.iconifyBaseUrl}/search?${params.toString()}`;

    const { bytes } = await fetchAllowlistedBytes(url, {
      maxBytes: MAX_REMOTE_JSON_BYTES,
      accept: 'application/json',
      testLoopbackBaseUrl: this.iconifyTestLoopback,
      fetchImpl: this.fetchImpl,
    });

    let payload: {
      icons?: unknown;
      total?: unknown;
      collections?: Record<string, IconifyCollectionMetadata>;
    };
    try {
      payload = JSON.parse(bytes.toString('utf8')) as typeof payload;
    } catch {
      throw new ClipartError('Invalid JSON returned by Iconify search API.', 'bad_request', 502);
    }

    const rawIcons = Array.isArray(payload.icons)
      ? payload.icons.filter((x): x is string => typeof x === 'string')
      : [];
    const collections =
      payload.collections && typeof payload.collections === 'object' ? payload.collections : {};

    for (const [colPrefix, meta] of Object.entries(collections)) {
      if (ICONIFY_PREFIX_RE.test(colPrefix) && meta && typeof meta === 'object') {
        this.collectionCache.set(colPrefix, meta);
      }
    }

    const items: RemoteStickerSearchItem[] = [];
    let filteredOutNonFree = 0;

    for (const rawId of rawIcons) {
      const colonIdx = rawId.indexOf(':');
      if (colonIdx <= 0) continue;
      const colPrefix = rawId.slice(0, colonIdx).toLowerCase();
      const iconName = rawId.slice(colonIdx + 1).toLowerCase();
      if (!ICONIFY_PREFIX_RE.test(colPrefix) || !ICONIFY_NAME_RE.test(iconName)) continue;

      const meta = collections[colPrefix] ?? this.collectionCache.get(colPrefix);
      const licEval = evaluateFreeToUseLicense(meta?.license);
      if (!licEval.allowed) {
        filteredOutNonFree += 1;
        continue;
      }

      const collectionTitle = meta?.name?.trim() || colPrefix;
      const attribution = formatAttribution(collectionTitle, meta, licEval.normalizedLicense);
      const title = humanizeIconName(iconName);
      const tags = [
        ...new Set(
          [
            ...iconName.split(/[-_]+/),
            colPrefix,
            ...(meta?.category ? [meta.category.toLowerCase()] : []),
          ].filter((t) => t.length >= 2),
        ),
      ].slice(0, 20);

      items.push({
        source: 'iconify',
        remoteId: `${colPrefix}:${iconName}`,
        prefix: colPrefix,
        name: iconName,
        title,
        collection: collectionTitle,
        license: licEval.normalizedLicense,
        ...(licEval.spdx ? { licenseSpdx: licEval.spdx } : {}),
        ...(meta?.license?.url ? { licenseUrl: meta.license.url } : {}),
        ...(meta?.author?.name ? { author: meta.author.name } : {}),
        ...(meta?.author?.url ? { authorUrl: meta.author.url } : {}),
        attribution,
        tags,
      });

      if (items.length >= limit) break;
    }

    return {
      source: 'iconify',
      query,
      items,
      total: items.length,
      filteredOutNonFree,
    };
  }

  private async searchOpenclipart(
    query: string,
    limit: number,
  ): Promise<RemoteStickerSearchResponse> {
    const params = new URLSearchParams({
      query,
      amount: String(Math.min(40, limit)),
      sort: 'downloads',
    });
    const url = `${this.openclipartBaseUrl}/search/json/?${params.toString()}`;

    const { bytes } = await fetchAllowlistedBytes(url, {
      maxBytes: MAX_REMOTE_JSON_BYTES,
      accept: 'application/json',
      testLoopbackBaseUrl: this.openclipartTestLoopback,
      fetchImpl: this.fetchImpl,
    });

    let parsed: { payload?: unknown };
    try {
      parsed = JSON.parse(bytes.toString('utf8')) as { payload?: unknown };
    } catch {
      throw new ClipartError('Invalid JSON returned by Openclipart API.', 'bad_request', 502);
    }

    const list = Array.isArray(parsed.payload) ? parsed.payload : [];
    const items: RemoteStickerSearchItem[] = [];

    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const idStr = String(item.id ?? '').trim();
      if (!OPENCLIPART_ID_RE.test(idStr)) continue;
      const title =
        typeof item.title === 'string' && item.title.trim()
          ? item.title.trim().slice(0, 160)
          : `Openclipart #${idStr}`;
      const uploader =
        typeof item.uploader === 'string' && item.uploader.trim() ? item.uploader.trim() : undefined;
      const tags = Array.isArray(item.tags_array)
        ? item.tags_array
            .filter((t): t is string => typeof t === 'string' && t.trim().length >= 2)
            .map((t) => t.trim().toLowerCase())
            .slice(0, 20)
        : [];

      items.push({
        source: 'openclipart',
        remoteId: idStr,
        name: idStr,
        title,
        collection: 'Openclipart',
        license: 'CC0-1.0',
        licenseSpdx: 'CC0-1.0',
        licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
        ...(uploader ? { author: uploader } : {}),
        attribution: uploader
          ? `Openclipart by ${uploader} (CC0 Public Domain) — https://openclipart.org/detail/${idStr}`
          : `Openclipart (CC0 Public Domain) — https://openclipart.org/detail/${idStr}`,
        tags,
      });

      if (items.length >= limit) break;
    }

    return {
      source: 'openclipart',
      query,
      items,
      total: items.length,
      filteredOutNonFree: 0,
    };
  }

  private async resolveIconifyCollectionMeta(prefix: string): Promise<IconifyCollectionMetadata> {
    const cached = this.collectionCache.get(prefix);
    if (cached) return cached;

    const url = `${this.iconifyBaseUrl}/collections?prefixes=${encodeURIComponent(prefix)}`;
    const { bytes } = await fetchAllowlistedBytes(url, {
      maxBytes: MAX_REMOTE_JSON_BYTES,
      accept: 'application/json',
      testLoopbackBaseUrl: this.iconifyTestLoopback,
      fetchImpl: this.fetchImpl,
    });
    let parsed: Record<string, IconifyCollectionMetadata>;
    try {
      parsed = JSON.parse(bytes.toString('utf8')) as Record<string, IconifyCollectionMetadata>;
    } catch {
      throw new ClipartError('Invalid JSON returned by Iconify collections API.', 'bad_request', 502);
    }
    const meta = parsed[prefix];
    if (!meta || typeof meta !== 'object') {
      throw new ClipartError(`Unknown Iconify collection "${prefix}".`, 'not_found', 404);
    }
    this.collectionCache.set(prefix, meta);
    return meta;
  }

  /**
   * Fetches and sanitizes an SVG preview strictly from the closed host allowlist
   * (used by `<img src="/api/clipart/remote/preview?...">` in StickerTray).
   */
  async fetchPreviewSvg(
    opts:
      | { source: 'iconify'; prefix: string; name: string }
      | { source: 'openclipart'; id: string },
  ): Promise<string> {
    if (opts.source === 'iconify') {
      const prefix = opts.prefix.trim().toLowerCase();
      const name = opts.name.trim().toLowerCase();
      if (!ICONIFY_PREFIX_RE.test(prefix) || !ICONIFY_NAME_RE.test(name)) {
        throw new ClipartError('Invalid Iconify prefix or icon name.', 'bad_request', 400);
      }
      const cacheKey = `iconify:${prefix}:${name}`;
      const hit = this.previewCache.get(cacheKey);
      if (hit) return hit;

      const meta = await this.resolveIconifyCollectionMeta(prefix);
      const licEval = evaluateFreeToUseLicense(meta.license);
      if (!licEval.allowed) {
        throw new ClipartError(
          `Collection "${prefix}" is excluded: ${licEval.reason}`,
          'bad_request',
          403,
        );
      }

      const svgUrl = `${this.iconifyBaseUrl}/${prefix}/${name}.svg`;
      const { bytes } = await fetchAllowlistedBytes(svgUrl, {
        maxBytes: MAX_STICKER_SVG_BYTES,
        accept: 'image/svg+xml',
        testLoopbackBaseUrl: this.iconifyTestLoopback,
        fetchImpl: this.fetchImpl,
      });
      const sanitized = sanitizeIconSvg(bytes.toString('utf8'), MAX_STICKER_SVG_BYTES);
      if (!sanitized.ok) {
        throw new ClipartError(`Icon SVG failed sanitization: ${sanitized.error}`, 'bad_request', 400);
      }
      this.cachePreview(cacheKey, sanitized.svg);
      return sanitized.svg;
    }

    const id = opts.id.trim();
    if (!OPENCLIPART_ID_RE.test(id)) {
      throw new ClipartError('Invalid Openclipart numeric ID.', 'bad_request', 400);
    }
    const cacheKey = `openclipart:${id}`;
    const hit = this.previewCache.get(cacheKey);
    if (hit) return hit;

    const svgUrl = `${this.openclipartBaseUrl}/download/svg/${id}`;
    const { bytes } = await fetchAllowlistedBytes(svgUrl, {
      maxBytes: MAX_STICKER_SVG_BYTES,
      accept: 'image/svg+xml',
      testLoopbackBaseUrl: this.openclipartTestLoopback,
      fetchImpl: this.fetchImpl,
    });
    const sanitized = sanitizeIconSvg(bytes.toString('utf8'), MAX_STICKER_SVG_BYTES);
    if (!sanitized.ok) {
      throw new ClipartError(`Openclipart SVG failed sanitization: ${sanitized.error}`, 'bad_request', 400);
    }
    this.cachePreview(cacheKey, sanitized.svg);
    return sanitized.svg;
  }

  /**
   * Downloads a verified free-to-use Iconify icon or Openclipart SVG, sanitizes it,
   * infers PA-297 metadata (`occasions`, `category`, `tags`, refined by optional
   * auto-tagging), records license & attribution, appends to library `NOTICE.md`,
   * and imports it into the shared library.
   */
  async downloadToLibrary(
    req: DownloadRemoteStickerRequest,
    opts?: { autoTagger?: StickerAutoTagger | null },
  ): Promise<DownloadRemoteStickerResponse> {
    if (req.source === 'iconify') {
      const prefix = req.prefix.trim().toLowerCase();
      const name = req.name.trim().toLowerCase();
      const meta = await this.resolveIconifyCollectionMeta(prefix);
      const licEval = evaluateFreeToUseLicense(meta.license);
      if (!licEval.allowed) {
        throw new ClipartError(
          `Refused download from "${prefix}": ${licEval.reason}`,
          'bad_request',
          403,
        );
      }

      const sanitizedSvg = await this.fetchPreviewSvg({ source: 'iconify', prefix, name });
      const collectionTitle = meta.name?.trim() || prefix;
      const licenseStr = licEval.spdx || licEval.normalizedLicense;
      const attribution = formatAttribution(collectionTitle, meta, licEval.normalizedLicense);
      const displayName = humanizeIconName(name);

      const inferred = inferStickerMetadataFromKeywords({
        name: displayName,
        tags: [prefix, ...name.split(/[-_]+/), ...(meta.category ? [meta.category] : [])],
        extraText: `${collectionTitle} ${meta.category ?? ''}`,
      });

      const res = await this.clipart.ingestSticker({
        fileName: `${prefix}-${name}.svg`,
        bytes: Buffer.from(sanitizedSvg, 'utf8'),
        name: displayName,
        description: `${displayName} icon from ${collectionTitle} (${licenseStr})`,
        tags: inferred.tags,
        occasions: inferred.occasions,
        category: inferred.category,
        style: meta.palette ? 'flat-sticker' : 'line-icon',
        pack: `iconify-${prefix}`,
        source: `iconify:${prefix}:${name}`,
        license: licenseStr,
        attribution,
        autoTagger: opts?.autoTagger ?? null,
        mergeAutoTag: true,
      });

      await this.clipart.appendNoticeEntry(`- **${collectionTitle}** (\`iconify:${prefix}\`): ${attribution}`);

      return {
        ok: true,
        sticker: res.sticker,
        duplicate: res.duplicate,
        ...(res.autoTagModel ? { autoTagModel: res.autoTagModel } : {}),
      };
    }

    // Openclipart (CC0 Public Domain)
    const id = req.id.trim();
    const sanitizedSvg = await this.fetchPreviewSvg({ source: 'openclipart', id });
    const displayName = req.title?.trim() || `Openclipart #${id}`;
    const inferred = inferStickerMetadataFromKeywords({
      name: displayName,
      tags: ['openclipart', 'public-domain', ...(req.tags ?? [])],
    });
    const attribution = `Openclipart (CC0-1.0 Public Domain) — https://openclipart.org/detail/${id}`;

    const res = await this.clipart.ingestSticker({
      fileName: `openclipart-${id}.svg`,
      bytes: Buffer.from(sanitizedSvg, 'utf8'),
      name: displayName,
      description: `${displayName} (Public Domain via Openclipart)`,
      tags: inferred.tags,
      occasions: inferred.occasions,
      category: inferred.category,
      style: 'flat-sticker',
      pack: 'openclipart',
      source: `openclipart:${id}`,
      license: 'CC0-1.0',
      attribution,
      autoTagger: opts?.autoTagger ?? null,
      mergeAutoTag: true,
    });

    await this.clipart.appendNoticeEntry(
      '- **Openclipart** (`openclipart`): CC0-1.0 Public Domain — https://openclipart.org',
    );

    return {
      ok: true,
      sticker: res.sticker,
      duplicate: res.duplicate,
      ...(res.autoTagModel ? { autoTagModel: res.autoTagModel } : {}),
    };
  }
}
