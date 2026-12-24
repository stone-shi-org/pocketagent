import {
  encodeFeedCursor,
  type FeedCursor,
  type StoredFeedItem,
  type SyncState,
} from './db.js';

export interface FeedBuildContext {
  origin: string;
  feedPath: string;
  title: string;
  homePageUrl: string;
  description: string;
  limit: number;
  items: StoredFeedItem[];
  nextCursor: FeedCursor | null;
  syncState: SyncState;
  authReason: string | null;
  lastSyncAt: string | null;
}

export interface JsonFeed11Author {
  name: string;
  url?: string;
}

export interface JsonFeed11Item {
  id: string;
  url: string;
  title: string;
  content_html: string;
  summary: string;
  date_published?: string;
  date_modified: string;
  authors?: JsonFeed11Author[];
  tags: string[];
  _bridge: {
    collectionId: string;
    collectionName: string;
    itemType: string;
    voteupCount: number;
    savedAt: string;
    deletedUpstream: boolean;
  };
}

export interface JsonFeed11Document {
  version: 'https://jsonfeed.org/version/1.1';
  title: string;
  home_page_url: string;
  feed_url: string;
  next_url?: string;
  _bridge: {
    state: SyncState;
    authRequired: boolean;
    authReason: string | null;
    lastSyncAt: string | null;
  };
  items: JsonFeed11Item[];
}

function buildNextUrl(origin: string, feedPath: string, nextCursor: FeedCursor | null, limit: number): string | undefined {
  if (!nextCursor) return undefined;
  const url = new URL(feedPath, origin);
  url.searchParams.set('cursor', encodeFeedCursor(nextCursor));
  url.searchParams.set('limit', String(limit));
  return url.toString();
}

function itemTags(item: StoredFeedItem): string[] {
  const tags: string[] = [];
  for (const name of item.collectionNames) {
    tags.push(`collection:${name}`);
  }
  tags.push(`type:${item.itemType}`);
  return tags;
}

export function buildJsonFeed11(ctx: FeedBuildContext): JsonFeed11Document {
  const feedUrl = new URL(ctx.feedPath, ctx.origin).toString();
  const nextUrl = buildNextUrl(ctx.origin, ctx.feedPath, ctx.nextCursor, ctx.limit);

  const items: JsonFeed11Item[] = ctx.items.map((item) => {
    const authors: JsonFeed11Author[] | undefined = item.author
      ? [
          {
            name: item.author,
            ...(item.authorUrl ? { url: item.authorUrl } : {}),
          },
        ]
      : undefined;

    return {
      id: item.externalId,
      url: item.canonicalUrl,
      title: item.title,
      content_html: item.contentHtml,
      summary: item.excerpt,
      ...(item.publishedAt ? { date_published: item.publishedAt } : { date_published: item.savedAt }),
      date_modified: item.savedAt,
      ...(authors ? { authors } : {}),
      tags: itemTags(item),
      _bridge: {
        collectionId: item.collectionId,
        collectionName: item.collectionName,
        itemType: item.itemType,
        voteupCount: item.voteupCount,
        savedAt: item.savedAt,
        deletedUpstream: item.deletedUpstream,
      },
    };
  });

  return {
    version: 'https://jsonfeed.org/version/1.1',
    title: ctx.title,
    home_page_url: ctx.homePageUrl,
    feed_url: feedUrl,
    ...(nextUrl ? { next_url: nextUrl } : {}),
    _bridge: {
      state: ctx.syncState,
      authRequired: ctx.syncState === 'auth_required',
      authReason: ctx.authReason,
      lastSyncAt: ctx.lastSyncAt,
    },
    items,
  };
}

/**
 * Strips XML 1.0 illegal control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F)
 * so generated RSS documents are strictly well-formed XML.
 */
function stripInvalidXmlChars(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function escapeXml(text: string): string {
  return stripInvalidXmlChars(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapCdata(html: string): string {
  const safe = stripInvalidXmlChars(html).replace(/\]\]>/g, ']]]]><![CDATA[>');
  return `<![CDATA[${safe}]]>`;
}

function toRfc2822(iso: string | null): string {
  if (!iso) return new Date(0).toUTCString();
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return new Date(0).toUTCString();
  return new Date(parsed).toUTCString();
}

export function buildRss20(ctx: FeedBuildContext): string {
  const feedUrl = new URL(ctx.feedPath, ctx.origin).toString();
  const nextUrl = buildNextUrl(ctx.origin, ctx.feedPath, ctx.nextCursor, ctx.limit);
  const lastBuildDate = toRfc2822(ctx.lastSyncAt ?? ctx.items[0]?.savedAt ?? new Date().toISOString());

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '  <channel>',
    `    <title>${escapeXml(ctx.title)}</title>`,
    `    <link>${escapeXml(ctx.homePageUrl)}</link>`,
    `    <description>${escapeXml(ctx.description)}</description>`,
    `    <lastBuildDate>${escapeXml(lastBuildDate)}</lastBuildDate>`,
    `    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />`,
  ];

  if (nextUrl) {
    lines.push(
      `    <atom:link href="${escapeXml(nextUrl)}" rel="next" type="application/rss+xml" />`,
    );
  }

  for (const item of ctx.items) {
    const tags = itemTags(item);
    lines.push('    <item>');
    lines.push(`      <guid isPermaLink="false">${escapeXml(item.externalId)}</guid>`);
    lines.push(`      <title>${escapeXml(item.title)}</title>`);
    lines.push(`      <link>${escapeXml(item.canonicalUrl)}</link>`);
    lines.push(`      <pubDate>${escapeXml(toRfc2822(item.publishedAt ?? item.savedAt))}</pubDate>`);
    if (item.author) {
      lines.push(`      <dc:creator>${escapeXml(item.author)}</dc:creator>`);
    }
    for (const tag of tags) {
      lines.push(`      <category>${escapeXml(tag)}</category>`);
    }
    lines.push(`      <description>${escapeXml(item.excerpt)}</description>`);
    lines.push(`      <content:encoded>${wrapCdata(item.contentHtml)}</content:encoded>`);
    lines.push('    </item>');
  }

  lines.push('  </channel>');
  lines.push('</rss>');
  return `${lines.join('\n')}\n`;
}
