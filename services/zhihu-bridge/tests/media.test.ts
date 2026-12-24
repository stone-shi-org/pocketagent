import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BridgeDatabase } from '../src/db.js';
import { MediaOptimizer, type MediaFetchFn } from '../src/media.js';
import { computeMediaKey } from '../src/normalizer.js';

async function makeSyntheticImage(
  width: number,
  height: number,
  format: 'png' | 'jpeg',
): Promise<Buffer> {
  // Use a noisy pixel buffer so file sizes are predictable and non-trivial.
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 3) {
    raw[i] = (i * 17) & 0xff;
    raw[i + 1] = (i * 31) & 0xff;
    raw[i + 2] = (i * 53) & 0xff;
  }
  const img = sharp(raw, { raw: { width, height, channels: 3 } });
  return format === 'png' ? img.png().toBuffer() : img.jpeg({ quality: 90 }).toBuffer();
}

async function makeSyntheticAnimatedGif(width: number, height: number, frames: number): Promise<Buffer> {
  const frameSize = width * height * 3;
  const raw = Buffer.alloc(frameSize * frames);
  for (let f = 0; f < frames; f += 1) {
    for (let i = 0; i < frameSize; i += 3) {
      const idx = f * frameSize + i;
      raw[idx] = ((i + f * 67) * 13) & 0xff;
      raw[idx + 1] = ((i + f * 97) * 29) & 0xff;
      raw[idx + 2] = ((i + f * 41) * 43) & 0xff;
    }
  }
  return sharp(raw, {
    raw: {
      width,
      height: height * frames,
      channels: 3,
      pageHeight: height,
    },
  })
    .gif({ loop: 0 })
    .toBuffer();
}

describe('MediaOptimizer (WebP transcoding, max-width resize, GIF cap, allowlist, LRU eviction)', () => {
  let tmpDir: string;
  let cacheDir: string;
  let db: BridgeDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-media-'));
    cacheDir = path.join(tmpDir, 'media-cache');
    db = BridgeDatabase.openInDataDir(tmpDir);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('converts PNG and JPEG to WebP, sends Zhihu Referer, and serves second request from cache', async () => {
    const pngBytes = await makeSyntheticImage(320, 200, 'png');
    const jpgBytes = await makeSyntheticImage(400, 300, 'jpeg');
    const pngUrl = 'https://pic1.zhimg.com/v2-sample.png';
    const jpgUrl = 'https://pic2.zhimg.com/v2-sample.jpg';
    const pngKey = computeMediaKey(pngUrl);
    const jpgKey = computeMediaKey(jpgUrl);

    db.upsertMediaRefs([
      { key: pngKey, upstreamUrl: pngUrl },
      { key: jpgKey, upstreamUrl: jpgUrl },
    ]);

    const seenHeaders: Array<Record<string, string>> = [];
    const fetchFn: MediaFetchFn = async (url, init) => {
      seenHeaders.push((init.headers ?? {}) as Record<string, string>);
      if (url === pngUrl) {
        return new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response(new Uint8Array(jpgBytes), { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    };

    const optimizer = new MediaOptimizer({
      db,
      cacheDir,
      maxCacheBytes: 10 * 1024 * 1024,
      maxWidth: 1600,
      webpQuality: 80,
      maxGifBytes: 5 * 1024 * 1024,
      maxFetchBytes: 20 * 1024 * 1024,
      fetchTimeoutMs: 5000,
      fetchFn,
    });

    const firstPng = await optimizer.resolveMedia(pngKey);
    expect(firstPng.kind).toBe('ok');
    if (firstPng.kind === 'ok') {
      expect(firstPng.contentType).toBe('image/webp');
      expect(firstPng.cacheHit).toBe(false);
      const meta = await sharp(firstPng.data).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(320);
      expect(meta.height).toBe(200);
    }
    expect(seenHeaders[0]?.Referer).toBe('https://www.zhihu.com/');

    // Second fetch hits on-disk cache (and supports `.webp` extension).
    const secondPng = await optimizer.resolveMedia(`${pngKey}.webp`);
    expect(secondPng.kind).toBe('ok');
    if (secondPng.kind === 'ok') {
      expect(secondPng.cacheHit).toBe(true);
    }
    expect(seenHeaders).toHaveLength(1);

    const jpgRes = await optimizer.resolveMedia(jpgKey);
    expect(jpgRes.kind).toBe('ok');
    if (jpgRes.kind === 'ok') {
      const meta = await sharp(jpgRes.data).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(400);
    }
  });

  it('resizes oversized images wider than 1600px down to 1600px max width in WebP', async () => {
    const widePng = await makeSyntheticImage(2400, 1200, 'png');
    const url = 'https://pic3.zhimg.com/v2-wide-banner.png';
    const key = computeMediaKey(url);
    db.upsertMediaRefs([{ key, upstreamUrl: url }]);

    const optimizer = new MediaOptimizer({
      db,
      cacheDir,
      maxCacheBytes: 10 * 1024 * 1024,
      maxWidth: 1600,
      webpQuality: 80,
      maxGifBytes: 5 * 1024 * 1024,
      maxFetchBytes: 20 * 1024 * 1024,
      fetchTimeoutMs: 5000,
      fetchFn: async () => new Response(new Uint8Array(widePng), { status: 200 }),
    });

    const result = await optimizer.resolveMedia(key);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.contentType).toBe('image/webp');
      const meta = await sharp(result.data).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(1600);
      expect(meta.height).toBe(800);
    }
  });

  it('caps/skips oversized animated GIFs while serving small animated GIFs cleanly', async () => {
    const smallGif = await makeSyntheticAnimatedGif(32, 32, 3);
    const largeGif = await makeSyntheticAnimatedGif(160, 160, 6);
    expect(largeGif.byteLength).toBeGreaterThan(smallGif.byteLength);

    const smallUrl = 'https://pic1.zhimg.com/v2-small-anim.gif';
    const largeUrl = 'https://pic1.zhimg.com/v2-large-anim.gif';
    const smallKey = computeMediaKey(smallUrl);
    const largeKey = computeMediaKey(largeUrl);
    db.upsertMediaRefs([
      { key: smallKey, upstreamUrl: smallUrl },
      { key: largeKey, upstreamUrl: largeUrl },
    ]);

    let largeFetches = 0;
    const cap = Math.floor((smallGif.byteLength + largeGif.byteLength) / 2);

    const optimizer = new MediaOptimizer({
      db,
      cacheDir,
      maxCacheBytes: 10 * 1024 * 1024,
      maxWidth: 1600,
      webpQuality: 80,
      maxGifBytes: cap,
      maxFetchBytes: 20 * 1024 * 1024,
      fetchTimeoutMs: 5000,
      fetchFn: async (u) => {
        if (u === smallUrl) return new Response(new Uint8Array(smallGif), { status: 200 });
        largeFetches += 1;
        return new Response(new Uint8Array(largeGif), { status: 200 });
      },
    });

    const smallRes = await optimizer.resolveMedia(smallKey);
    expect(smallRes.kind).toBe('ok');
    if (smallRes.kind === 'ok') {
      expect(smallRes.contentType).toBe('image/gif');
    }

    const largeRes = await optimizer.resolveMedia(largeKey);
    expect(largeRes.kind).toBe('skipped_gif');
    if (largeRes.kind === 'skipped_gif') {
      expect(largeRes.maxBytes).toBe(cap);
      expect(largeRes.actualBytes).toBe(largeGif.byteLength);
    }

    // Second request uses cached skipped_gif decision without re-fetching upstream.
    const largeRes2 = await optimizer.resolveMedia(largeKey);
    expect(largeRes2.kind).toBe('skipped_gif');
    expect(largeFetches).toBe(1);
  });

  it('enforces strict Zhihu host allowlist on initial URL and redirect hops', async () => {
    const badUrl = 'https://evil.example.com/tracker.png';
    const badKey = computeMediaKey(badUrl);
    const redirectUrl = 'https://pic1.zhimg.com/v2-redirect.png';
    const redirectKey = computeMediaKey(redirectUrl);

    db.upsertMediaRefs([
      { key: badKey, upstreamUrl: badUrl },
      { key: redirectKey, upstreamUrl: redirectUrl },
    ]);

    const fetchedUrls: string[] = [];
    const optimizer = new MediaOptimizer({
      db,
      cacheDir,
      maxCacheBytes: 10 * 1024 * 1024,
      maxWidth: 1600,
      webpQuality: 80,
      maxGifBytes: 5 * 1024 * 1024,
      maxFetchBytes: 20 * 1024 * 1024,
      fetchTimeoutMs: 5000,
      fetchFn: async (u) => {
        fetchedUrls.push(u);
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      },
    });

    const badResult = await optimizer.resolveMedia(badKey);
    expect(badResult.kind).toBe('forbidden_host');
    expect(fetchedUrls).toEqual([]);

    const redirectResult = await optimizer.resolveMedia(redirectKey);
    expect(redirectResult.kind).toBe('forbidden_host');
    expect(fetchedUrls).toEqual([redirectUrl]);
  });

  it('evicts least-recently-used entries when on-disk cache exceeds configured byte budget', async () => {
    // Generate 3 distinct WebP-sized images (~3-8 KB each).
    const imgA = await makeSyntheticImage(180, 180, 'png');
    const imgB = await makeSyntheticImage(180, 180, 'png');
    const imgC = await makeSyntheticImage(180, 180, 'png');
    const webpSize = (await sharp(imgA).webp({ quality: 80 }).toBuffer()).byteLength;
    // Budget fits ~2 images, not 3.
    const cacheBudget = Math.floor(webpSize * 2.3);

    const urlA = 'https://pic1.zhimg.com/v2-lru-a.png';
    const urlB = 'https://pic1.zhimg.com/v2-lru-b.png';
    const urlC = 'https://pic1.zhimg.com/v2-lru-c.png';
    const keyA = computeMediaKey(urlA);
    const keyB = computeMediaKey(urlB);
    const keyC = computeMediaKey(urlC);
    db.upsertMediaRefs([
      { key: keyA, upstreamUrl: urlA },
      { key: keyB, upstreamUrl: urlB },
      { key: keyC, upstreamUrl: urlC },
    ]);

    let clock = 1000;
    const optimizer = new MediaOptimizer({
      db,
      cacheDir,
      maxCacheBytes: cacheBudget,
      maxWidth: 1600,
      webpQuality: 80,
      maxGifBytes: 5 * 1024 * 1024,
      maxFetchBytes: 20 * 1024 * 1024,
      fetchTimeoutMs: 5000,
      now: () => {
        clock += 100;
        return clock;
      },
      fetchFn: async (u) => {
        const buf = u === urlA ? imgA : u === urlB ? imgB : imgC;
        return new Response(new Uint8Array(buf), { status: 200 });
      },
    });

    await optimizer.resolveMedia(keyA); // t=1100
    await optimizer.resolveMedia(keyB); // t=1200
    // Touch A so B becomes least recently used.
    const hitA = await optimizer.resolveMedia(keyA); // t=1300
    expect(hitA.kind === 'ok' && hitA.cacheHit).toBe(true);

    // Insert C -> exceeds budget -> B must be evicted while A and C remain cached!
    await optimizer.resolveMedia(keyC); // t=1400

    expect(db.getMediaCacheEntry(keyB)).toBeNull();
    expect(fs.existsSync(path.join(cacheDir, `${keyB}.webp`))).toBe(false);
    expect(db.getMediaCacheEntry(keyA)).not.toBeNull();
    expect(db.getMediaCacheEntry(keyC)).not.toBeNull();
    expect(db.getTotalMediaCacheBytes()).toBeLessThanOrEqual(cacheBudget);
  });
});
