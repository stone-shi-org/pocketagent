import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import type { MediaRef, NormalizedItemRecord, ZhihuItemType } from './db.js';

export interface RawZhihuAuthor {
  name?: string;
  url_token?: string;
  url?: string;
}

export interface RawZhihuQuestion {
  id?: string | number;
  title?: string;
  url?: string;
}

export interface RawZhihuPinBlock {
  type?: string;
  content?: string;
  url?: string;
  original_url?: string;
  title?: string;
  width?: number;
  height?: number;
}

export interface RawZhihuVideo {
  thumbnail?: string;
  cover_url?: string;
  duration?: number;
  url?: string;
}

export interface RawZhihuContent {
  id?: string | number;
  type?: string;
  title?: string;
  url?: string;
  content?: string | RawZhihuPinBlock[];
  content_html?: string;
  excerpt?: string;
  excerpt_title?: string;
  description?: string;
  image_url?: string;
  author?: RawZhihuAuthor;
  question?: RawZhihuQuestion;
  voteup_count?: number;
  like_count?: number;
  reaction_count?: number;
  created?: number | string;
  created_time?: number | string;
  created_at?: number | string;
  updated?: number | string;
  updated_time?: number | string;
  published_at?: number | string;
  is_deleted?: boolean;
  deleted?: boolean;
  status?: number | string;
  video?: RawZhihuVideo;
}

export interface RawZhihuCollectionEntry {
  type?: string;
  created?: number | string;
  created_time?: number | string;
  saved_at?: number | string;
  id?: string | number;
  is_deleted?: boolean;
  deleted?: boolean;
  status?: number | string;
  content?: RawZhihuContent | null;
  // Also allow direct flat content objects in fixtures or SSR responses.
  title?: string;
  url?: string;
  author?: RawZhihuAuthor;
  question?: RawZhihuQuestion;
  voteup_count?: number;
  excerpt?: string;
  content_html?: string;
  description?: string;
  video?: RawZhihuVideo;
}

export interface NormalizeCollectionContext {
  id: string;
  title: string;
}

export interface NormalizeResult {
  item: NormalizedItemRecord;
  mediaRefs: MediaRef[];
}

const ALLOWED_MEDIA_HOST_SUFFIXES = ['.zhimg.com', '.zhihu.com'] as const;
const ALLOWED_MEDIA_EXACT_HOSTS = new Set(['zhimg.com', 'zhihu.com']);
const DELETED_TEXT_MARKERS = [
  '该回答已被删除',
  '内容已删除',
  '该内容已被作者删除',
  '作者已删除',
  '该文章已被删除',
  '该想法已被删除',
  '内容不存在',
];

/**
 * Strict host allowlist for upstream Zhihu media URLs (`*.zhimg.com`, `*.zhihu.com`).
 * Rejects non-http(s) schemes, embedded credentials, non-standard ports, and any
 * third-party or IP host.
 */
export function isAllowedZhihuMediaUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes(':')) {
    return false;
  }
  if (ALLOWED_MEDIA_EXACT_HOSTS.has(host)) {
    return true;
  }
  return ALLOWED_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export function normalizeMediaUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) {
    return null;
  }
  const withScheme = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function computeMediaKey(canonicalUrl: string): string {
  return crypto.createHash('sha256').update(canonicalUrl, 'utf8').digest('hex').slice(0, 32);
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toIsoTimestamp(value: number | string | undefined | null): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Zhihu timestamps are Unix seconds (10 digits); accept ms if > 1e11.
    const ms = value > 1e11 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num > 1e11 ? num : num * 1000;
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

function formatTex(rawTex: string, forceBlock: boolean): string {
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
  }

  // Zhihu denotes display/block equations by appending a trailing `\\` in `data-tex`
  // or `eeimg` `alt`. Only strip that marker when not ending an environment.
  if (tex.endsWith('\\\\') && !tex.includes('\\begin{')) {
    tex = tex.slice(0, -2).trim();
    isBlock = true;
  } else if (/\\begin\{[a-zA-Z*]+\}/.test(tex)) {
    isBlock = true;
  }

  if (!tex) return '';
  return isBlock ? `$$${tex}$$` : `$${tex}$`;
}

function extractEquationTexFromSrc(src: string | undefined): string {
  if (!src) return '';
  try {
    const url = new URL(src.startsWith('//') ? `https:${src}` : src);
    if (!url.hostname.toLowerCase().endsWith('zhihu.com')) return '';
    if (!url.pathname.includes('/equation')) return '';
    return url.searchParams.get('tex') ?? '';
  } catch {
    return '';
  }
}

function isSoleElementInBlock($: cheerio.CheerioAPI, el: AnyNode): boolean {
  const parent = $(el).parent();
  if (!parent.length) return false;
  const tag = parent.prop('tagName')?.toLowerCase();
  if (tag !== 'p' && tag !== 'div') return false;
  const contents = parent.contents().toArray();
  for (const node of contents) {
    if (node === el) continue;
    if (node.type === 'text') {
      if ((node.data ?? '').trim().length > 0) return false;
    } else if (node.type === 'tag') {
      if (node.name.toLowerCase() === 'br') continue;
      return false;
    }
  }
  return true;
}

/**
 * Rewrites Zhihu HTML:
 * 1. Strips dangerous elements (`script`, `style`, `iframe`, `object`, `embed`) and event attrs.
 * 2. Converts Zhihu LaTeX (`span.ztext-math`, `img[eeimg]`, `img[src*="zhihu.com/equation"]`)
 *    to `$...$` / `$$...$$` BEFORE image rewriting so equations never become media requests.
 * 3. Resolves lazy `data-original` / `data-actualsrc` image URLs, deduplicates `<noscript>`
 *    copies, and rewrites allowed Zhihu image URLs to `/media/<key>`.
 */
export function normalizeZhihuHtml(rawHtml: string): {
  html: string;
  mediaRefs: MediaRef[];
  plainText: string;
} {
  const mediaByKey = new Map<string, string>();
  if (!rawHtml.trim()) {
    return { html: '', mediaRefs: [], plainText: '' };
  }

  const $ = cheerio.load(`<div id="__zb_root">${rawHtml}</div>`, {
    xmlMode: false,
  });
  const root = $('#__zb_root');

  // 1. Remove dangerous/non-content tags.
  root.find('script, style, iframe, object, embed, form, svg').remove();

  // 2. Convert Zhihu LaTeX elements BEFORE media URL rewriting.
  root.find('span.ztext-math').each((_idx, el) => {
    const $el = $(el);
    const dataTex = $el.attr('data-tex') ?? $el.text();
    const forceBlock =
      $el.attr('display') === 'block' ||
      $el.hasClass('ztext-math-block') ||
      isSoleElementInBlock($, el);
    const rendered = formatTex(dataTex, forceBlock);
    $el.replaceWith(escapeHtml(rendered));
  });

  root.find('img').each((_idx, el) => {
    const $el = $(el);
    const eeimg = $el.attr('eeimg');
    const src = $el.attr('src') ?? '';
    const isEquationImg = eeimg !== undefined || /zhihu\.com\/equation\b/i.test(src);
    if (!isEquationImg) return;

    const rawTex = $el.attr('alt') || extractEquationTexFromSrc(src);
    const forceBlock = eeimg === '2' || isSoleElementInBlock($, el);
    const rendered = formatTex(rawTex, forceBlock);
    $el.replaceWith(escapeHtml(rendered));
  });

  // 3. Deduplicate <noscript><img ...></noscript> pairs Zhihu emits beside lazy <img>.
  root.find('noscript').each((_idx, el) => {
    const $ns = $(el);
    const $parent = $ns.parent();
    const siblingImgs = $parent.children('img').length;
    if (siblingImgs > 0) {
      $ns.remove();
      return;
    }
    // Cheerio parses <noscript> content as raw text in HTML mode; re-parse its HTML if it holds an <img>.
    const inner = $ns.html() ?? '';
    if (/<img\b/i.test(inner)) {
      $ns.replaceWith(inner);
    } else {
      $ns.remove();
    }
  });

  // 4. Resolve lazy image URLs & rewrite allowed Zhihu hosts to /media/<key>.
  root.find('img').each((_idx, el) => {
    const $el = $(el);
    const candidates = [
      $el.attr('data-original'),
      $el.attr('data-actualsrc'),
      $el.attr('data-src'),
      $el.attr('src'),
    ];
    let resolved: string | null = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const normalized = normalizeMediaUrl(candidate);
      if (normalized) {
        resolved = normalized;
        break;
      }
    }

    if (!resolved) {
      $el.remove();
      return;
    }

    // Strip lazy/noisy attributes regardless of whether rewritten.
    for (const attr of [
      'data-original',
      'data-actualsrc',
      'data-src',
      'data-rawwidth',
      'data-rawheight',
      'data-size',
      'data-caption',
      'data-default-watermark-src',
      'data-original-token',
      'srcset',
      'loading',
    ]) {
      $el.removeAttr(attr);
    }

    if (isAllowedZhihuMediaUrl(resolved)) {
      const key = computeMediaKey(resolved);
      mediaByKey.set(key, resolved);
      $el.attr('src', `/media/${key}`);
    } else {
      $el.attr('src', resolved);
    }
  });

  // 5. Strip inline event handlers and unsafe href/src schemes.
  root.find('*').each((_idx, el) => {
    if (el.type !== 'tag') return;
    const attribs = el.attribs ?? {};
    for (const [name, val] of Object.entries(attribs)) {
      const lower = name.toLowerCase();
      if (lower.startsWith('on')) {
        $(el).removeAttr(name);
        continue;
      }
      if ((lower === 'href' || lower === 'src') && /^\s*(?:javascript|vbscript):/i.test(val)) {
        $(el).removeAttr(name);
      }
    }
  });

  const html = (root.html() ?? '').trim();
  const plainText = root.text().replace(/\s+/g, ' ').trim();
  const mediaRefs: MediaRef[] = Array.from(mediaByKey.entries()).map(([key, upstreamUrl]) => ({
    key,
    upstreamUrl,
  }));
  return { html, mediaRefs, plainText };
}

function makeExcerpt(preferred: string | undefined, plainText: string, maxLen = 280): string {
  const source = (preferred?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || plainText).trim();
  if (source.length <= maxLen) return source;
  return `${source.slice(0, maxLen - 1).trimEnd()}…`;
}

function buildAuthorUrl(author: RawZhihuAuthor | undefined): string {
  if (!author) return '';
  if (author.url_token) {
    return `https://www.zhihu.com/people/${encodeURIComponent(author.url_token)}`;
  }
  if (author.url && /^https?:\/\/(www\.)?zhihu\.com\//i.test(author.url)) {
    return author.url;
  }
  return '';
}

function canonicalizeZhihuUrl(type: ZhihuItemType, content: RawZhihuContent, id: string): string {
  if (type === 'answer') {
    const qId = content.question?.id !== undefined ? String(content.question.id) : '';
    if (qId && id) {
      return `https://www.zhihu.com/question/${qId}/answer/${id}`;
    }
    if (id) {
      return `https://www.zhihu.com/answer/${id}`;
    }
  } else if (type === 'article' && id) {
    return `https://zhuanlan.zhihu.com/p/${id}`;
  } else if (type === 'pin' && id) {
    return `https://www.zhihu.com/pin/${id}`;
  } else if (type === 'zvideo' && id) {
    return `https://www.zhihu.com/zvideo/${id}`;
  }

  if (content.url) {
    const clean = content.url
      .replace(/^https?:\/\/api\.zhihu\.com\/answers\/(\d+)/i, 'https://www.zhihu.com/answer/$1')
      .replace(/^https?:\/\/api\.zhihu\.com\/articles\/(\d+)/i, 'https://zhuanlan.zhihu.com/p/$1')
      .replace(/^https?:\/\/api\.zhihu\.com\/pins\/(\d+)/i, 'https://www.zhihu.com/pin/$1')
      .replace(/^https?:\/\/api\.zhihu\.com\/zvideos\/(\d+)/i, 'https://www.zhihu.com/zvideo/$1');
    if (/^https?:\/\//i.test(clean)) {
      return clean;
    }
  }
  return `https://www.zhihu.com/`;
}

function isDeletedItem(entry: RawZhihuCollectionEntry, content: RawZhihuContent | null): boolean {
  if (entry.is_deleted || entry.deleted) return true;
  if (entry.status === 404 || entry.status === '404' || entry.status === 'deleted') return true;
  if (!content) return true;
  if (content.is_deleted || content.deleted) return true;
  if (content.type === 'deleted') return true;
  if (content.status === 404 || content.status === '404' || content.status === 'deleted') return true;
  const textToCheck = [
    content.title,
    typeof content.content === 'string' ? content.content : '',
    content.excerpt,
  ]
    .filter(Boolean)
    .join(' ');
  if (
    !content.content &&
    !content.content_html &&
    !content.description &&
    !content.video &&
    DELETED_TEXT_MARKERS.some((m) => textToCheck.includes(m))
  ) {
    return true;
  }
  return false;
}

function renderPinRawHtml(content: RawZhihuContent): string {
  if (typeof content.content_html === 'string' && content.content_html.trim()) {
    return content.content_html;
  }
  if (typeof content.content === 'string' && content.content.trim()) {
    return content.content;
  }
  if (!Array.isArray(content.content)) {
    return content.excerpt ? `<p>${escapeHtml(content.excerpt)}</p>` : '';
  }
  const parts: string[] = [];
  for (const block of content.content) {
    if (!block || typeof block !== 'object') continue;
    const bType = (block.type ?? '').toLowerCase();
    if (bType === 'text' && block.content) {
      parts.push(`<p>${block.content}</p>`);
    } else if (bType === 'quote' && block.content) {
      parts.push(`<blockquote><p>${block.content}</p></blockquote>`);
    } else if (bType === 'image') {
      const imgUrl = block.original_url || block.url;
      if (imgUrl) {
        parts.push(`<figure><img data-original="${escapeHtml(imgUrl)}" src="${escapeHtml(imgUrl)}" alt="" /></figure>`);
      }
    } else if (bType === 'link' && block.url) {
      const label = escapeHtml(block.title || block.url);
      parts.push(`<p><a href="${escapeHtml(block.url)}">${label}</a></p>`);
    } else if (bType === 'video' && block.url) {
      parts.push(`<p><a href="${escapeHtml(block.url)}">Video</a></p>`);
    }
  }
  return parts.join('\n');
}

export function normalizeZhihuItem(
  entry: RawZhihuCollectionEntry,
  collection: NormalizeCollectionContext,
  fallbackNowIso = new Date().toISOString(),
): NormalizeResult {
  const content: RawZhihuContent | null =
    entry.content !== undefined ? entry.content : (entry as RawZhihuContent);

  const rawId =
    content?.id !== undefined
      ? String(content.id)
      : entry.id !== undefined
        ? String(entry.id)
        : '';

  // Collection save time (newest-saved-first feed ordering). Never fall back to
  // the content's original publication timestamp (`content.created_time` /
  // `updated_time`), which belongs in `publishedAt` — otherwise a newly saved
  // old answer from years ago sorts deep in the feed and is missed by
  // incremental feed consumers.
  const savedAt =
    toIsoTimestamp(entry.saved_at ?? entry.created ?? entry.created_time) ??
    fallbackNowIso;

  if (isDeletedItem(entry, content)) {
    const deletedKey =
      rawId ||
      crypto
        .createHash('sha256')
        .update(`${collection.id}:${entry.url ?? content?.url ?? savedAt}:${content?.title ?? ''}`)
        .digest('hex')
        .slice(0, 16);
    const title = content?.title || content?.question?.title || 'Deleted Zhihu Item';
    const canonicalUrl = content ? canonicalizeZhihuUrl('deleted', content, rawId) : `https://www.zhihu.com/collection/${collection.id}`;
    return {
      item: {
        externalId: `zhihu:deleted:${deletedKey}`,
        canonicalUrl,
        collectionId: collection.id,
        collectionName: collection.title,
        itemType: 'deleted',
        title,
        author: content?.author?.name?.trim() || '',
        authorUrl: buildAuthorUrl(content?.author),
        voteupCount: 0,
        publishedAt: toIsoTimestamp(content?.created_time ?? content?.created),
        savedAt,
        contentHtml: `<p><em>Upstream Zhihu item is deleted or unavailable (404).</em></p>`,
        excerpt: 'Upstream Zhihu item is deleted or unavailable (404).',
        deletedUpstream: true,
      },
      mediaRefs: [],
    };
  }

  const c = content!;
  const rawType = (c.type ?? 'unknown').toLowerCase();
  const itemType: ZhihuItemType =
    rawType === 'answer' || rawType === 'article' || rawType === 'pin' || rawType === 'zvideo'
      ? rawType
      : 'unknown';

  const id =
    rawId ||
    crypto
      .createHash('sha256')
      .update(`${collection.id}:${itemType}:${c.url ?? ''}:${c.title ?? ''}:${savedAt}`)
      .digest('hex')
      .slice(0, 16);

  const externalId = `zhihu:${itemType}:${id}`;
  const canonicalUrl = canonicalizeZhihuUrl(itemType, c, id);
  const author = c.author?.name?.trim() || 'Anonymous';
  const authorUrl = buildAuthorUrl(c.author);
  const voteupCount = Number(c.voteup_count ?? c.like_count ?? c.reaction_count ?? 0) || 0;
  const publishedAt = toIsoTimestamp(
    c.created_time ?? c.created ?? c.published_at ?? c.created_at ?? c.updated_time ?? c.updated,
  );

  let title = '';
  let rawBodyHtml = '';

  if (itemType === 'answer') {
    title = c.question?.title?.trim() || c.title?.trim() || `Zhihu Answer ${id}`;
    const bodyPart = typeof c.content === 'string' ? c.content : c.content_html ?? '';
    const metaLine = `<p class="zhihu-meta"><strong>${escapeHtml(author)}</strong> · ${voteupCount} votes</p>`;
    rawBodyHtml = `<h1>${escapeHtml(title)}</h1>\n${metaLine}\n${bodyPart}`;
  } else if (itemType === 'article') {
    title = c.title?.trim() || `Zhihu Article ${id}`;
    const cover = c.image_url
      ? `<figure><img data-original="${escapeHtml(c.image_url)}" src="${escapeHtml(c.image_url)}" alt="" /></figure>\n`
      : '';
    const bodyPart = typeof c.content === 'string' ? c.content : c.content_html ?? '';
    rawBodyHtml = `${cover}${bodyPart}`;
  } else if (itemType === 'pin') {
    rawBodyHtml = renderPinRawHtml(c);
    const preview = cheerio.load(rawBodyHtml).text().replace(/\s+/g, ' ').trim();
    title =
      c.excerpt_title?.trim() ||
      c.title?.trim() ||
      (preview ? (preview.length > 80 ? `${preview.slice(0, 79)}…` : preview) : `Zhihu Pin by ${author}`);
  } else if (itemType === 'zvideo') {
    title = c.title?.trim() || `Zhihu Video ${id}`;
    const parts: string[] = [];
    const thumb = c.video?.thumbnail || c.video?.cover_url || c.image_url;
    if (thumb) {
      parts.push(`<figure><img data-original="${escapeHtml(thumb)}" src="${escapeHtml(thumb)}" alt="${escapeHtml(title)}" /></figure>`);
    }
    if (c.description) {
      parts.push(`<p>${escapeHtml(c.description)}</p>`);
    }
    if (typeof c.video?.duration === 'number' && c.video.duration > 0) {
      const mins = Math.floor(c.video.duration / 60);
      const secs = Math.floor(c.video.duration % 60)
        .toString()
        .padStart(2, '0');
      parts.push(`<p>Duration: ${mins}:${secs}</p>`);
    }
    parts.push(`<p><a href="${escapeHtml(canonicalUrl)}">Watch on Zhihu</a></p>`);
    rawBodyHtml = parts.join('\n');
  } else {
    title = c.title?.trim() || `Zhihu Item ${id}`;
    rawBodyHtml = typeof c.content === 'string' ? c.content : c.content_html ?? (c.excerpt ? `<p>${escapeHtml(c.excerpt)}</p>` : '');
  }

  const normalized = normalizeZhihuHtml(rawBodyHtml);
  const excerpt = makeExcerpt(c.excerpt || c.description, normalized.plainText);

  return {
    item: {
      externalId,
      canonicalUrl,
      collectionId: collection.id,
      collectionName: collection.title,
      itemType,
      title,
      author,
      authorUrl,
      voteupCount,
      publishedAt,
      savedAt,
      contentHtml: normalized.html,
      excerpt,
      deletedUpstream: false,
    },
    mediaRefs: normalized.mediaRefs,
  };
}
