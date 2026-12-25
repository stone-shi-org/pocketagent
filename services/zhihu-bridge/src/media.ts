import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { BridgeDatabase } from './db.js';
import { isAllowedZhihuMediaUrl } from './normalizer.js';

export type MediaFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface MediaOptimizerOptions {
  db: BridgeDatabase;
  cacheDir: string;
  maxCacheBytes: number;
  maxWidth: number;
  webpQuality: number;
  maxGifBytes: number;
  maxFetchBytes: number;
  fetchTimeoutMs: number;
  fetchFn?: MediaFetchFn;
  now?: () => number;
}

export type MediaResolveResult =
  | {
      kind: 'ok';
      data: Buffer;
      contentType: string;
      cacheHit: boolean;
    }
  | {
      kind: 'not_found';
    }
  | {
      kind: 'forbidden_host';
    }
  | {
      kind: 'skipped_gif';
      maxBytes: number;
      actualBytes: number;
    }
  | {
      kind: 'too_large';
    }
  | {
      kind: 'upstream_error';
      status: number;
    };

const MEDIA_KEY_PATTERN = /^([a-f0-9]{32})(?:\.(?:webp|gif))?$/i;
const MAX_REDIRECTS = 5;
const MEDIA_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';

export function parseMediaKeyParam(rawKey: string): string | null {
  const match = rawKey.match(MEDIA_KEY_PATTERN);
  return match?.[1]?.toLowerCase() ?? null;
}

function isGifBuffer(buf: Buffer): boolean {
  if (buf.length < 6) return false;
  const header = buf.subarray(0, 6).toString('ascii');
  return header === 'GIF87a' || header === 'GIF89a';
}

async function readResponseWithLimit(res: Response, maxBytes: number): Promise<Buffer | null> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel failure
      }
      return null;
    }
  }

  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) return null;
    return Buffer.from(arr);
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export class MediaOptimizer {
  private readonly fetchFn: MediaFetchFn;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<MediaResolveResult>>();

  constructor(private readonly opts: MediaOptimizerOptions) {
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    fs.mkdirSync(opts.cacheDir, { recursive: true });
  }

  async resolveMedia(rawKeyParam: string): Promise<MediaResolveResult> {
    const key = parseMediaKeyParam(rawKeyParam);
    if (!key) {
      return { kind: 'not_found' };
    }

    // 1. Check LRU cache first.
    const cached = this.readFromCache(key);
    if (cached) {
      return cached;
    }

    // 2. Deduplicate concurrent requests for the same key.
    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }

    const task = this.fetchAndOptimize(key).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, task);
    return task;
  }

  private readFromCache(key: string): MediaResolveResult | null {
    const entry = this.opts.db.getMediaCacheEntry(key);
    if (!entry) return null;

    const nowMs = this.now();
    if (entry.status === 'skipped_gif') {
      this.opts.db.touchMediaCacheEntry(key, nowMs);
      return {
        kind: 'skipped_gif',
        maxBytes: this.opts.maxGifBytes,
        actualBytes: entry.sizeBytes,
      };
    }

    const filePath = path.join(this.opts.cacheDir, entry.fileName);
    try {
      const data = fs.readFileSync(filePath);
      this.opts.db.touchMediaCacheEntry(key, nowMs);
      return {
        kind: 'ok',
        data,
        contentType: entry.contentType,
        cacheHit: true,
      };
    } catch {
      // Cache file missing on disk — remove stale metadata row and refetch.
      this.opts.db.deleteMediaCacheEntry(key);
      return null;
    }
  }

  private async fetchWithAllowlist(initialUrl: string): Promise<
    | { kind: 'ok'; body: Buffer }
    | { kind: 'forbidden_host' }
    | { kind: 'too_large' }
    | { kind: 'upstream_error'; status: number }
  > {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isAllowedZhihuMediaUrl(currentUrl)) {
        return { kind: 'forbidden_host' };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.fetchTimeoutMs);
      let res: Response;
      try {
        res = await this.fetchFn(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            Referer: 'https://www.zhihu.com/',
            'User-Agent': MEDIA_USER_AGENT,
            Accept: 'image/webp,image/apng,image/*,*/*;q=0.8',
          },
        });
      } catch {
        clearTimeout(timer);
        return { kind: 'upstream_error', status: 502 };
      }

      if (res.status >= 300 && res.status < 400) {
        clearTimeout(timer);
        const loc = res.headers.get('location');
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        if (!loc || hop === MAX_REDIRECTS) {
          return { kind: 'upstream_error', status: 502 };
        }
        try {
          currentUrl = new URL(loc, currentUrl).toString();
        } catch {
          return { kind: 'forbidden_host' };
        }
        continue;
      }

      if (!res.ok) {
        clearTimeout(timer);
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        return { kind: 'upstream_error', status: res.status };
      }

      try {
        const body = await readResponseWithLimit(res, this.opts.maxFetchBytes);
        clearTimeout(timer);
        if (!body) {
          return { kind: 'too_large' };
        }
        return { kind: 'ok', body };
      } catch {
        clearTimeout(timer);
        return { kind: 'upstream_error', status: 502 };
      }
    }

    return { kind: 'upstream_error', status: 502 };
  }

  private async fetchAndOptimize(key: string): Promise<MediaResolveResult> {
    const upstreamUrl = this.opts.db.getMediaUpstreamUrl(key);
    if (!upstreamUrl) {
      return { kind: 'not_found' };
    }
    if (!isAllowedZhihuMediaUrl(upstreamUrl)) {
      return { kind: 'forbidden_host' };
    }

    const fetched = await this.fetchWithAllowlist(upstreamUrl);
    if (fetched.kind !== 'ok') {
      return fetched;
    }

    const raw = fetched.body;
    const nowMs = this.now();

    // Check for animated GIF first so oversized GIFs are cleanly skipped without
    // spending CPU transcoding hundreds of frames or bloating GitHub repos.
    if (isGifBuffer(raw)) {
      let pages = 1;
      try {
        const meta = await sharp(raw, { animated: true }).metadata();
        pages = meta.pages ?? 1;
      } catch {
        return { kind: 'upstream_error', status: 422 };
      }
      if (pages > 1) {
        if (raw.byteLength > this.opts.maxGifBytes) {
          this.opts.db.putMediaCacheEntry({
            mediaKey: key,
            fileName: '',
            contentType: 'image/gif',
            sizeBytes: raw.byteLength,
            status: 'skipped_gif',
            lastAccessedAt: nowMs,
            createdAt: nowMs,
          });
          return {
            kind: 'skipped_gif',
            maxBytes: this.opts.maxGifBytes,
            actualBytes: raw.byteLength,
          };
        }
        this.writeCacheFile(key, `${key}.gif`, 'image/gif', raw, nowMs);
        return {
          kind: 'ok',
          data: raw,
          contentType: 'image/gif',
          cacheHit: false,
        };
      }
    }

    // Transcode PNG/JPEG/WebP/static GIF/TIFF/AVIF to lean WebP capped at maxWidth.
    let output: Buffer;
    try {
      const pipeline = sharp(raw, { failOn: 'none' }).rotate();
      const meta = await pipeline.metadata();
      if (!meta.format) {
        return { kind: 'upstream_error', status: 422 };
      }
      if ((meta.width ?? 0) > this.opts.maxWidth) {
        pipeline.resize({ width: this.opts.maxWidth, withoutEnlargement: true });
      }
      output = await pipeline.webp({ quality: this.opts.webpQuality }).toBuffer();
    } catch {
      return { kind: 'upstream_error', status: 422 };
    }

    this.writeCacheFile(key, `${key}.webp`, 'image/webp', output, nowMs);
    return {
      kind: 'ok',
      data: output,
      contentType: 'image/webp',
      cacheHit: false,
    };
  }

  private writeCacheFile(
    key: string,
    fileName: string,
    contentType: string,
    data: Buffer,
    nowMs: number,
  ): void {
    // If a single image exceeds the entire cache budget, serve it without writing to disk.
    if (data.byteLength > this.opts.maxCacheBytes) {
      return;
    }

    const finalPath = path.join(this.opts.cacheDir, fileName);
    const tmpPath = path.join(
      this.opts.cacheDir,
      `.${fileName}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, finalPath);

    this.opts.db.putMediaCacheEntry({
      mediaKey: key,
      fileName,
      contentType,
      sizeBytes: data.byteLength,
      status: 'ok',
      lastAccessedAt: nowMs,
      createdAt: nowMs,
    });

    this.evictIfNeeded(key);
  }

  private evictIfNeeded(protectedKey: string): void {
    let totalBytes = this.opts.db.getTotalMediaCacheBytes();
    if (totalBytes <= this.opts.maxCacheBytes) return;

    const entries = this.opts.db.listMediaCacheEntriesOldestFirst();
    for (const entry of entries) {
      if (totalBytes <= this.opts.maxCacheBytes) break;
      if (entry.mediaKey === protectedKey) continue;
      if (entry.status === 'ok' && entry.fileName) {
        const filePath = path.join(this.opts.cacheDir, entry.fileName);
        try {
          fs.rmSync(filePath, { force: true });
        } catch {
          // ignore missing file
        }
        totalBytes -= entry.sizeBytes;
      }
      this.opts.db.deleteMediaCacheEntry(entry.mediaKey);
    }
  }
}
