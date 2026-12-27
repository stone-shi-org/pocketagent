import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { BridgeBrowserManager, type ManagedBrowserInstance } from '../src/browser.js';
import type { BridgeConfig } from '../src/config.js';
import { BridgeDatabase } from '../src/db.js';
import { MediaOptimizer } from '../src/media.js';
import { computeMediaKey } from '../src/normalizer.js';
import { BridgeServer } from '../src/server.js';
import { SyncEngine, type ZhihuDataSource } from '../src/sync.js';

const FEED_TOKEN = 'feed-secret-token-1234567890';
const ADMIN_TOKEN = 'admin-secret-token-0987654321';

function createTestConfig(dataDir: string): BridgeConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    feedToken: FEED_TOKEN,
    adminToken: ADMIN_TOKEN,
    publicUrl: null,
    trustProxy: false,
    cookieSecure: false,
    allowedOrigins: new Set(),
    syncIntervalMinutes: 0,
    backfillMaxItems: 1000,
    pageDelayMinMs: 0,
    pageDelayMaxMs: 0,
    browserIdleMs: 60_000,
    mediaCacheMaxBytes: 10 * 1024 * 1024,
    mediaMaxWidth: 1600,
    mediaWebpQuality: 80,
    mediaMaxGifBytes: 5 * 1024 * 1024,
    mediaMaxFetchBytes: 20 * 1024 * 1024,
    mediaFetchTimeoutMs: 5000,
    adminSessionTtlMs: 3600_000,
  };
}

describe('BridgeServer auth boundaries, JSON Feed 1.1, RSS 2.0, and /media/:key', () => {
  let tmpDir: string;
  let db: BridgeDatabase;
  let server: BridgeServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let navigatedUrls: string[];
  let typedTexts: string[];
  let pointerEvents: Array<[string, number, number, string]>;
  let screenshotCount: number;
  let mediaImgKey: string;
  let mediaGifKey: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-srv-'));
    db = BridgeDatabase.openInDataDir(tmpDir);
    navigatedUrls = [];
    typedTexts = [];
    pointerEvents = [];
    screenshotCount = 0;

    // Seed two collections and 5 items (including CDATA ]]> edge case).
    db.upsertCollections([
      { id: '101', title: 'Systems', isPublic: false, itemCount: 5 },
      { id: '202', title: 'Math', isPublic: true, itemCount: 1 },
    ]);

    const imgUrl = 'https://pic1.zhimg.com/v2-wire-test.png';
    const gifUrl = 'https://pic1.zhimg.com/v2-wire-huge.gif';
    mediaImgKey = computeMediaKey(imgUrl);
    mediaGifKey = computeMediaKey(gifUrl);

    const pngBytes = await sharp({
      create: { width: 100, height: 80, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    // Multi-frame animated GIF with distinct frames so encoder preserves multiple pages.
    const frameBytes = 60 * 60 * 3;
    const gifRaw = Buffer.alloc(frameBytes * 4);
    for (let f = 0; f < 4; f += 1) {
      for (let i = 0; i < frameBytes; i += 3) {
        const idx = f * frameBytes + i;
        gifRaw[idx] = ((i + f * 53) * 17) & 0xff;
        gifRaw[idx + 1] = ((i + f * 83) * 31) & 0xff;
        gifRaw[idx + 2] = ((i + f * 29) * 47) & 0xff;
      }
    }
    const gifBytes = await sharp(gifRaw, {
      raw: { width: 60, height: 240, channels: 3, pageHeight: 60 },
    })
      .gif({ loop: 0 })
      .toBuffer();

    const items = [1, 2, 3, 4, 5].map((n) => ({
      externalId: `zhihu:answer:${n}`,
      canonicalUrl: `https://www.zhihu.com/question/${100 + n}/answer/${n}`,
      collectionId: '101',
      collectionName: 'Systems',
      itemType: 'answer' as const,
      title: `Secret Private Title ${n}`,
      author: `Author ${n}`,
      authorUrl: `https://www.zhihu.com/people/author-${n}`,
      voteupCount: n * 100,
      publishedAt: `2026-01-0${n}T00:00:00.000Z`,
      savedAt: `2026-01-0${n}T12:00:00.000Z`,
      contentHtml: `<p>Item ${n} with ]]> and <img src="/media/${mediaImgKey}" /></p>`,
      excerpt: `Summary ${n}`,
      deletedUpstream: false,
    }));

    db.checkpointBackfillPage({
      collectionId: '101',
      items,
      mediaRefs: [
        { key: mediaImgKey, upstreamUrl: imgUrl },
        { key: mediaGifKey, upstreamUrl: gifUrl },
      ],
      nextOffset: 5,
      isEnd: true,
      fetchedInPage: 5,
      syncedAt: '2026-01-06T00:00:00.000Z',
    });

    const config = createTestConfig(tmpDir);
    config.mediaMaxGifBytes = 100; // tiny cap so synthetic multi-frame GIF triggers oversized skip

    const media = new MediaOptimizer({
      db,
      cacheDir: path.join(tmpDir, 'media-cache'),
      maxCacheBytes: config.mediaCacheMaxBytes,
      maxWidth: config.mediaMaxWidth,
      webpQuality: config.mediaWebpQuality,
      maxGifBytes: config.mediaMaxGifBytes,
      maxFetchBytes: config.mediaMaxFetchBytes,
      fetchTimeoutMs: config.mediaFetchTimeoutMs,
      fetchFn: async (u) => {
        if (u === imgUrl) return new Response(new Uint8Array(pngBytes), { status: 200 });
        return new Response(new Uint8Array(gifBytes), { status: 200 });
      },
    });

    const fakeBrowser: ManagedBrowserInstance = {
      viewportWidth: 1280,
      viewportHeight: 800,
      getPage: () => {
        throw new Error('unused');
      },
      openSyncPage: async () => {
        throw new Error('unused');
      },
      getCurrentUrl: () => navigatedUrls.at(-1) ?? 'about:blank',
      navigate: async (u) => {
        navigatedUrls.push(u);
        return u;
      },
      reload: async () => undefined,
      goBack: async () => undefined,
      tap: async () => undefined,
      pointerDown: async (x, y, kind = 'mouse') => {
        pointerEvents.push(['down', x, y, kind]);
      },
      pointerMove: async (x, y, kind = 'mouse') => {
        pointerEvents.push(['move', x, y, kind]);
      },
      pointerUp: async (x, y, kind = 'mouse') => {
        pointerEvents.push(['up', x, y, kind]);
      },
      pointerCancel: async (x, y, kind = 'mouse') => {
        pointerEvents.push(['cancel', x, y, kind]);
      },
      isFocusedEditable: async () => true,
      scroll: async () => undefined,
      typeText: async (t) => {
        typedTexts.push(t);
      },
      pressKey: async () => undefined,
      startScreencast: async () => async () => undefined,
      captureScreenshot: async () => {
        screenshotCount += 1;
        return {
          data: Buffer.from('jpeg-bytes').toString('base64'),
          width: 1280,
          height: 800,
          timestamp: Date.now(),
        };
      },
      closeGracefully: async () => undefined,
      isClosed: () => false,
    };

    const browserManager = new BridgeBrowserManager({
      dataDir: tmpDir,
      idleMs: 60_000,
      launcher: async () => fakeBrowser,
    });

    const source: ZhihuDataSource = {
      fetchCollections: async () => [{ id: '101', title: 'Systems' }],
      fetchCollectionPage: async () => ({ items: [], isEnd: true, nextOffset: 0 }),
    };

    const sync = new SyncEngine({
      db,
      source,
      backfillMaxItems: 1000,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
    });

    server = new BridgeServer({ config, db, media, sync, browserManager });
    const port = await server.start('127.0.0.1', 0);
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces strict auth boundaries on /health, /status, /feeds/*, /media/*, and /auth*', async () => {
    // /health returns { ok: true } with zero private data.
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson).toEqual({ ok: true });
    expect(JSON.stringify(healthJson)).not.toContain('Secret Private Title');
    expect(JSON.stringify(healthJson)).not.toContain('Systems');

    // Protected feed/media/status routes reject missing, wrong, and admin tokens.
    const protectedPaths = [
      '/status',
      '/feeds/all.json',
      '/feeds/all.xml',
      '/feeds/collection/101.json',
      '/feeds/collection/101.xml',
      `/media/${mediaImgKey}`,
    ];
    for (const p of protectedPaths) {
      expect((await fetch(`${baseUrl}${p}`)).status).toBe(401);
      expect(
        (await fetch(`${baseUrl}${p}`, { headers: { Authorization: 'Bearer wrong-token' } }))
          .status,
      ).toBe(401);
      // Admin token MUST NOT work on feed surface.
      expect(
        (await fetch(`${baseUrl}${p}`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } }))
          .status,
      ).toBe(401);
    }

    // /auth rejects missing/wrong admin token and feed token.
    expect(
      (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'wrong' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: FEED_TOKEN }),
        })
      ).status,
    ).toBe(401);
    expect((await fetch(`${baseUrl}/auth/api/status`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/auth`, {
          headers: { Authorization: 'Bearer wrong-admin' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/auth`, {
          headers: { Accept: 'application/json' },
        })
      ).status,
    ).toBe(401);

    // Unauthenticated HTML /auth leaks zero private collection names or titles.
    const loginPage = await fetch(`${baseUrl}/auth`, { headers: { Accept: 'text/html' } });
    expect(loginPage.status).toBe(200);
    const loginHtml = await loginPage.text();
    expect(loginHtml).not.toContain('Secret Private Title');
    expect(loginHtml).not.toContain('Systems');

    // Valid admin login sets HttpOnly SameSite=Lax cookie and unlocks /auth/api/* & /auth/ws.
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('zhihu_bridge_admin_sid=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const cookiePair = setCookie.split(';')[0]!;
    const adminStatus = await fetch(`${baseUrl}/auth/api/status`, {
      headers: { Cookie: cookiePair },
    });
    expect(adminStatus.status).toBe(200);

    // Cross-origin CSRF on cookie mutation is refused with 403.
    const csrfBlocked = await fetch(`${baseUrl}/auth/api/collections/selection`, {
      method: 'PUT',
      headers: {
        Cookie: cookiePair,
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ collectionIds: ['101'] }),
    });
    expect(csrfBlocked.status).toBe(403);

    // Same-origin selection update succeeds.
    const selectionOk = await fetch(`${baseUrl}/auth/api/collections/selection`, {
      method: 'PUT',
      headers: {
        Cookie: cookiePair,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ collectionIds: ['101'] }),
    });
    expect(selectionOk.status).toBe(200);
    expect(db.getCollection('101')?.selected).toBe(true);
    expect(db.getCollection('202')?.selected).toBe(false);

    // WebSocket /auth/ws refuses unauthenticated connections.
    await new Promise<void>((resolve) => {
      const badWs = new WebSocket(`${wsBaseUrl}/auth/ws`);
      badWs.once('unexpected-response', (_req, res) => {
        expect(res.statusCode).toBe(401);
        resolve();
      });
    });

    // Authenticated WebSocket drives live view and restricts navigate to https://*.zhihu.com.
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/auth/ws`, {
        headers: { Cookie: cookiePair, Origin: baseUrl },
      });
      const received: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        received.push(msg);
        if (msg.type === 'frame') {
          ws.send(JSON.stringify({ type: 'navigate', url: 'https://evil.example.com' }));
          ws.send(JSON.stringify({ type: 'navigate', url: 'https://www.zhihu.com/signin' }));
          ws.send(JSON.stringify({ type: 'type', text: '123456' }));
        }
        if (
          received.some((m) => m.type === 'error') &&
          received.some((m) => m.type === 'url' && m.url === 'https://www.zhihu.com/signin')
        ) {
          ws.close();
        }
      });
      ws.once('close', () => {
        try {
          expect(navigatedUrls).toEqual(['https://www.zhihu.com/signin']);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      ws.once('error', reject);
    });
  });

  it('queues early /auth/ws navigate sent on open while Chromium is still launching', async () => {
    const slowDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-slow-ws-'));
    const slowDb = BridgeDatabase.openInDataDir(slowDataDir);
    const slowNavigated: string[] = [];
    const slowConfig = createTestConfig(slowDataDir);
    const slowBrowserManager = new BridgeBrowserManager({
      dataDir: slowDataDir,
      idleMs: 60_000,
      launcher: async () => {
        // Simulate real Chromium cold-start latency while ws.onopen already fires.
        await new Promise((r) => setTimeout(r, 80));
        return {
          viewportWidth: 412,
          viewportHeight: 820,
          getPage: () => {
            throw new Error('unused');
          },
          openSyncPage: async () => {
            throw new Error('unused');
          },
          getCurrentUrl: () => slowNavigated.at(-1) ?? 'about:blank',
          navigate: async (u) => {
            slowNavigated.push(u);
            return u;
          },
          reload: async () => undefined,
          goBack: async () => undefined,
          tap: async () => undefined,
          scroll: async () => undefined,
          typeText: async () => undefined,
          pressKey: async () => undefined,
          startScreencast: async () => async () => undefined,
          captureScreenshot: async () => ({
            data: Buffer.from('jpg').toString('base64'),
            width: 412,
            height: 820,
            timestamp: Date.now(),
          }),
          isFocusedEditable: async () => true,
          closeGracefully: async () => undefined,
          isClosed: () => false,
        };
      },
    });
    const slowMedia = new MediaOptimizer({
      db: slowDb,
      cacheDir: path.join(slowDataDir, 'media-cache'),
      maxCacheBytes: slowConfig.mediaCacheMaxBytes,
      maxWidth: slowConfig.mediaMaxWidth,
      webpQuality: slowConfig.mediaWebpQuality,
      maxGifBytes: slowConfig.mediaMaxGifBytes,
      maxFetchBytes: slowConfig.mediaMaxFetchBytes,
      fetchTimeoutMs: slowConfig.mediaFetchTimeoutMs,
    });
    const slowSync = new SyncEngine({
      db: slowDb,
      source: {
        fetchCollections: async () => [],
        fetchCollectionPage: async () => ({ items: [], nextOffset: 0, isEnd: true }),
      },
      backfillMaxItems: slowConfig.backfillMaxItems,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
    });
    const slowServer = new BridgeServer({
      config: slowConfig,
      db: slowDb,
      browserManager: slowBrowserManager,
      sync: slowSync,
      media: slowMedia,
    });
    const slowPort = await slowServer.start('127.0.0.1', 0);
    const slowBase = `http://127.0.0.1:${slowPort}`;
    const slowWsBase = `ws://127.0.0.1:${slowPort}`;

    try {
      const loginRes = await fetch(`${slowBase}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: ADMIN_TOKEN }),
      });
      expect(loginRes.status).toBe(200);
      const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${slowWsBase}/auth/ws`, {
          headers: { Cookie: cookiePair, Origin: slowBase },
        });
        let sawNavigated = false;
        let sawEditable = false;
        let framesAfterNav = 0;
        ws.on('open', () => {
          // Exact pattern used by auth-ui.ts: send navigate immediately on open.
          ws.send(JSON.stringify({ type: 'navigate', url: 'https://www.zhihu.com/signin' }));
          ws.send(JSON.stringify({ type: 'tap', x: 200, y: 152 }));
          ws.send(JSON.stringify({ type: 'type', text: '13800000000' }));
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (msg.type === 'url' && msg.url === 'https://www.zhihu.com/signin') {
            sawNavigated = true;
          }
          if (msg.type === 'editable' && msg.editable === true) {
            sawEditable = true;
          }
          if (sawNavigated && msg.type === 'frame') {
            framesAfterNav += 1;
            if (sawEditable && framesAfterNav >= 3) {
              ws.close();
            }
          }
        });
        ws.once('close', () => {
          try {
            expect(slowNavigated).toEqual(['https://www.zhihu.com/signin']);
            expect(sawEditable).toBe(true);
            expect(framesAfterNav).toBeGreaterThanOrEqual(3);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        ws.once('error', reject);
      });
    } finally {
      await slowServer.close();
      await slowBrowserManager.closeBrowser();
      slowDb.close();
      fs.rmSync(slowDataDir, { recursive: true, force: true });
    }
  });

  it('forwards /auth/ws pointer drag events, skips editable after drag, and releases on disconnect', async () => {
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Authenticated /auth HTML exposes desktop viewport and mouse/touch/scroll mode toggle.
    const authRes = await fetch(`${baseUrl}/auth`, { headers: { Cookie: cookiePair } });
    expect(authRes.status).toBe(200);
    const html = await authRes.text();
    expect(html).toContain('id="dragModeBtn"');
    expect(html).toContain('Mode: Mouse');
    expect(html).toContain('max-width: 1280px');
    expect(html).toContain('pointer-events: none');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '');
    expect(scripts).toHaveLength(1);
    expect(() => new Function(scripts[0]!)).not.toThrow();

    // Drag sequence: ignores stray move/up, defaults to mouse kind, supports touch kind,
    // handles pointerCancel, flushes final move on pointerUp, skips editable after drag,
    // and only captures fresh screenshots on completion/cancel (plus the initial frame).
    const editableEvents: boolean[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/auth/ws`, {
        headers: { Cookie: cookiePair, Origin: baseUrl },
      });
      let frames = 0;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'editable') editableEvents.push(Boolean(msg.editable));
        if (msg.type === 'frame') {
          frames += 1;
          if (frames === 1) {
            ws.send(JSON.stringify({ type: 'pointerMove', x: 10, y: 10 }));
            ws.send(JSON.stringify({ type: 'pointerUp', x: 10, y: 10 }));
            ws.send(JSON.stringify({ type: 'pointerDown', x: 20, y: 100 }));
            ws.send(JSON.stringify({ type: 'pointerMove', x: 80, y: 102 }));
            ws.send(JSON.stringify({ type: 'pointerUp', x: 140, y: 102 }));
          } else if (frames === 2) {
            // Explicit touch drag locks kind='touch' across move & up.
            ws.send(JSON.stringify({ type: 'pointerDown', x: 40, y: 120, pointerType: 'touch' }));
            ws.send(JSON.stringify({ type: 'pointerMove', x: 100, y: 120 }));
            ws.send(JSON.stringify({ type: 'pointerUp', x: 160, y: 120 }));
          } else if (frames === 3) {
            // Short press/release counts as a click and reports editable state.
            ws.send(JSON.stringify({ type: 'pointerDown', x: 200, y: 200, pointerType: 'mouse' }));
            ws.send(JSON.stringify({ type: 'pointerUp', x: 202, y: 201 }));
          } else if (frames === 4) {
            // Cancelled drag dispatches pointerCancel and skips editable.
            ws.send(JSON.stringify({ type: 'pointerDown', x: 50, y: 150, pointerType: 'mouse' }));
            ws.send(JSON.stringify({ type: 'pointerMove', x: 90, y: 150 }));
            ws.send(JSON.stringify({ type: 'pointerCancel', x: 90, y: 150 }));
          } else if (frames === 5) {
            ws.close();
          }
        }
      });
      ws.once('close', () => resolve());
      ws.once('error', reject);
    });

    expect(pointerEvents).toEqual([
      ['down', 20, 100, 'mouse'],
      ['move', 80, 102, 'mouse'],
      ['move', 140, 102, 'mouse'],
      ['up', 140, 102, 'mouse'],
      ['down', 40, 120, 'touch'],
      ['move', 100, 120, 'touch'],
      ['move', 160, 120, 'touch'],
      ['up', 160, 120, 'touch'],
      ['down', 200, 200, 'mouse'],
      ['move', 202, 201, 'mouse'],
      ['up', 202, 201, 'mouse'],
      ['down', 50, 150, 'mouse'],
      ['move', 90, 150, 'mouse'],
      ['cancel', 90, 150, 'mouse'],
    ]);
    expect(screenshotCount).toBe(5);
    expect(editableEvents).toEqual([true]);

    // Disconnect mid-drag cancels the held pointer at its last known position and kind.
    pointerEvents = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/auth/ws`, {
        headers: { Cookie: cookiePair, Origin: baseUrl },
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'frame') {
          ws.send(JSON.stringify({ type: 'pointerDown', x: 30, y: 50, pointerType: 'touch' }));
          ws.send(JSON.stringify({ type: 'pointerMove', x: 75, y: 55 }));
          setTimeout(() => ws.close(), 25);
        }
      });
      ws.once('close', () => setTimeout(resolve, 25));
      ws.once('error', reject);
    });
    expect(pointerEvents).toEqual([
      ['down', 30, 50, 'touch'],
      ['move', 75, 55, 'touch'],
      ['cancel', 75, 55, 'touch'],
    ]);
  });

  it('serves paginated JSON Feed 1.1 with next_url, tags, _bridge metadata, and auth_required header', async () => {
    const authHeaders = { Authorization: `Bearer ${FEED_TOKEN}` };

    // Page 1 (limit=2): newest items 5, 4
    const p1Res = await fetch(`${baseUrl}/feeds/all.json?limit=2`, { headers: authHeaders });
    expect(p1Res.status).toBe(200);
    expect(p1Res.headers.get('content-type')).toContain('application/feed+json');
    expect(p1Res.headers.get('x-bridge-auth-required')).toBeNull();
    const p1 = (await p1Res.json()) as {
      version: string;
      next_url?: string;
      _bridge: { state: string; authRequired: boolean };
      items: Array<{
        id: string;
        content_html: string;
        authors: Array<{ name: string }>;
        tags: string[];
        _bridge: { collectionId: string; collectionName: string; itemType: string; voteupCount: number };
      }>;
    };
    expect(p1.version).toBe('https://jsonfeed.org/version/1.1');
    expect(p1._bridge.state).toBe('idle');
    expect(p1._bridge.authRequired).toBe(false);
    expect(p1.items.map((i) => i.id)).toEqual(['zhihu:answer:5', 'zhihu:answer:4']);
    expect(p1.items[0]!.tags).toEqual(['collection:Systems', 'type:answer']);
    expect(p1.items[0]!.authors[0]?.name).toBe('Author 5');
    expect(p1.items[0]!._bridge).toMatchObject({
      collectionId: '101',
      collectionName: 'Systems',
      itemType: 'answer',
      voteupCount: 500,
    });
    expect(p1.next_url).toBeTruthy();

    // Follow next_url through pages 2 and 3.
    const p2Res = await fetch(p1.next_url!, { headers: authHeaders });
    const p2 = (await p2Res.json()) as { next_url?: string; items: Array<{ id: string }> };
    expect(p2.items.map((i) => i.id)).toEqual(['zhihu:answer:3', 'zhihu:answer:2']);
    expect(p2.next_url).toBeTruthy();

    const p3Res = await fetch(p2.next_url!, { headers: authHeaders });
    const p3 = (await p3Res.json()) as { next_url?: string; items: Array<{ id: string }> };
    expect(p3.items.map((i) => i.id)).toEqual(['zhihu:answer:1']);
    expect(p3.next_url).toBeUndefined();

    // Unknown collection returns 404.
    expect((await fetch(`${baseUrl}/feeds/collection/does-not-exist.json`, { headers: authHeaders })).status).toBe(
      404,
    );

    // Transition to auth_required and verify X-Bridge-Auth-Required: 1 + _bridge.authRequired.
    db.setSyncState('auth_required', {
      mode: 'incremental',
      authReason: 'verification_challenge',
      failedCollectionIds: ['202'],
    });
    const authReqFeed = await fetch(`${baseUrl}/feeds/collection/101.json?limit=5`, {
      headers: authHeaders,
    });
    expect(authReqFeed.status).toBe(200);
    expect(authReqFeed.headers.get('x-bridge-auth-required')).toBe('1');
    const authReqBody = (await authReqFeed.json()) as {
      _bridge: { state: string; authRequired: boolean; authReason: string };
    };
    expect(authReqBody._bridge.state).toBe('auth_required');
    expect(authReqBody._bridge.authRequired).toBe(true);
    expect(authReqBody._bridge.authReason).toBe('verification_challenge');

    const statusRes = await fetch(`${baseUrl}/status`, { headers: authHeaders });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('x-bridge-auth-required')).toBe('1');
    const statusBody = (await statusRes.json()) as { failedCollectionIds: string[] };
    expect(statusBody.failedCollectionIds).toEqual(['202']);
  });

  it('serves valid RSS 2.0 XML with <content:encoded>, <category>, and X-Bridge-Auth-Required', async () => {
    db.setSyncState('auth_required', { authReason: 'login_redirect' });
    const res = await fetch(`${baseUrl}/feeds/all.xml?limit=2`, {
      headers: { Authorization: `Bearer ${FEED_TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/rss+xml');
    expect(res.headers.get('x-bridge-auth-required')).toBe('1');

    const xml = await res.text();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    // Embedded `]]>` inside CDATA must be safely split.
    expect(xml).toContain(']]]]><![CDATA[>');

    const $ = cheerio.load(xml, { xmlMode: true });
    expect($('rss').attr('version')).toBe('2.0');
    expect($('channel > item')).toHaveLength(2);
    expect($('channel > atom\\:link[rel="next"]').attr('href')).toContain('cursor=');

    const firstItem = $('channel > item').first();
    expect(firstItem.find('guid').text()).toBe('zhihu:answer:5');
    expect(firstItem.find('title').text()).toBe('Secret Private Title 5');
    expect(firstItem.find('dc\\:creator').text()).toBe('Author 5');
    const categories = firstItem
      .find('category')
      .toArray()
      .map((el) => $(el).text());
    expect(categories).toEqual(['collection:Systems', 'type:answer']);
    const encoded = firstItem.find('content\\:encoded').text();
    expect(encoded).toContain(`/media/${mediaImgKey}`);
    expect(encoded).toContain('Item 5 with ]]>');
  });

  it('serves WebP media and skips oversized animated GIFs cleanly over HTTP', async () => {
    const authHeaders = { Authorization: `Bearer ${FEED_TOKEN}` };
    const imgRes = await fetch(`${baseUrl}/media/${mediaImgKey}`, { headers: authHeaders });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/webp');
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    const meta = await sharp(imgBuf).metadata();
    expect(meta.format).toBe('webp');

    const gifRes = await fetch(`${baseUrl}/media/${mediaGifKey}`, { headers: authHeaders });
    expect(gifRes.status).toBe(413);
    expect(gifRes.headers.get('x-media-skipped')).toBe('oversized-gif');
    const gifBody = (await gifRes.json()) as { skipped: boolean; error: string };
    expect(gifBody.skipped).toBe(true);
    expect(gifBody.error).toBe('gif_too_large');
  });

  it('keeps next_url same-origin with feed request even when ZHIHU_BRIDGE_PUBLIC_URL is configured for /auth', async () => {
    const pubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-pub-'));
    const pubDb = BridgeDatabase.openInDataDir(pubDir);
    try {
      pubDb.upsertCollections([{ id: '101', title: 'Systems', isPublic: false, itemCount: 3 }]);
      pubDb.checkpointBackfillPage({
        collectionId: '101',
        items: [1, 2, 3].map((n) => ({
          externalId: `zhihu:answer:${n}`,
          canonicalUrl: `https://www.zhihu.com/question/${n}/answer/${n}`,
          collectionId: '101',
          collectionName: 'Systems',
          itemType: 'answer' as const,
          title: `Item ${n}`,
          author: 'Author',
          authorUrl: '',
          voteupCount: n,
          publishedAt: `2026-01-0${n}T00:00:00.000Z`,
          savedAt: `2026-01-0${n}T12:00:00.000Z`,
          contentHtml: `<p>Item ${n}</p>`,
          excerpt: `Item ${n}`,
          deletedUpstream: false,
        })),
        mediaRefs: [],
        nextOffset: 3,
        isEnd: true,
        fetchedInPage: 3,
        syncedAt: '2026-01-04T00:00:00.000Z',
      });

      const cfg = createTestConfig(pubDir);
      cfg.publicUrl = 'https://zhihu-bridge.public.example.com';
      cfg.trustProxy = true;
      cfg.allowedOrigins = new Set(['https://zhihu-bridge.public.example.com']);

      const pubMedia = new MediaOptimizer({
        db: pubDb,
        cacheDir: path.join(pubDir, 'media-cache'),
        maxCacheBytes: cfg.mediaCacheMaxBytes,
        maxWidth: cfg.mediaMaxWidth,
        webpQuality: cfg.mediaWebpQuality,
        maxGifBytes: cfg.mediaMaxGifBytes,
        maxFetchBytes: cfg.mediaMaxFetchBytes,
        fetchTimeoutMs: cfg.mediaFetchTimeoutMs,
      });
      const pubBrowser = new BridgeBrowserManager({ dataDir: pubDir, idleMs: 60_000 });
      const pubSync = new SyncEngine({
        db: pubDb,
        source: {
          fetchCollections: async () => [],
          fetchCollectionPage: async () => ({ items: [], isEnd: true, nextOffset: 0 }),
        },
        backfillMaxItems: 1000,
        pageDelayMinMs: 0,
        pageDelayMaxMs: 0,
      });

      const pubServer = new BridgeServer({
        config: cfg,
        db: pubDb,
        media: pubMedia,
        sync: pubSync,
        browserManager: pubBrowser,
      });
      const port = await pubServer.start('127.0.0.1', 0);
      try {
        const httpGetWithHost = (reqPath: string, hostHeader: string): Promise<{ status: number; body: string }> =>
          new Promise((resolve, reject) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port,
                path: reqPath,
                method: 'GET',
                headers: {
                  Host: hostHeader,
                  Authorization: `Bearer ${FEED_TOKEN}`,
                },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () =>
                  resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
                );
              },
            );
            req.on('error', reject);
            req.end();
          });

        // Simulates PocketAgent sidecar fetching over internal Docker network (Host: zhihu-bridge:8090, no X-Forwarded-*).
        const jsonRes = await httpGetWithHost('/feeds/all.json?limit=2', 'zhihu-bridge:8090');
        expect(jsonRes.status).toBe(200);
        const feedDoc = JSON.parse(jsonRes.body) as {
          feed_url: string;
          next_url?: string;
        };
        expect(feedDoc.feed_url).toBe('http://zhihu-bridge:8090/feeds/all.json');
        expect(feedDoc.next_url).toMatch(/^http:\/\/zhihu-bridge:8090\/feeds\/all\.json\?cursor=/);
        expect(feedDoc.next_url).not.toContain('public.example.com');

        // Same check for RSS 2.0 <atom:link rel="next">.
        const xmlRes = await httpGetWithHost('/feeds/all.xml?limit=2', 'zhihu-bridge:8090');
        expect(xmlRes.status).toBe(200);
        expect(xmlRes.body).toContain('http://zhihu-bridge:8090/feeds/all.xml?cursor=');
        expect(xmlRes.body).not.toContain('public.example.com');

        // Meanwhile, ZHIHU_BRIDGE_PUBLIC_URL still authorizes human `/auth` CSRF origin.
        const loginRes = await fetch(`http://127.0.0.1:${port}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: ADMIN_TOKEN }),
        });
        const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
        const authCsrfOk = await fetch(`http://127.0.0.1:${port}/auth/api/collections/selection`, {
          method: 'PUT',
          headers: {
            Cookie: cookiePair,
            Origin: 'https://zhihu-bridge.public.example.com',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ collectionIds: 'all' }),
        });
        expect(authCsrfOk.status).toBe(200);
      } finally {
        await pubServer.close();
      }
    } finally {
      pubDb.close();
      fs.rmSync(pubDir, { recursive: true, force: true });
    }
  });

  it('handles malformed // upgrade and HTTP requests safely without crashing the process', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const port = server.address!.port;

      // Unauthenticated WebSocket upgrade with `//` request-target must return 400 and close cleanly.
      const upgradeResp = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.write(
            'GET // HTTP/1.1\r\n' +
              'Host: localhost\r\n' +
              'Connection: Upgrade\r\n' +
              'Upgrade: websocket\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
          );
        });
        const chunks: Buffer[] = [];
        sock.on('data', (c) => chunks.push(c));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });
      expect(upgradeResp).toContain('400 Bad Request');

      // Regular HTTP request for `//` also returns 400 cleanly.
      const httpResp = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.write('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        });
        const chunks: Buffer[] = [];
        sock.on('data', (c) => chunks.push(c));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });
      expect(httpResp).toContain('400 Bad Request');

      // Allow microtasks to drain and confirm zero unhandled rejections & server still healthy.
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
      const health = await fetch(`${baseUrl}/health`);
      expect(health.status).toBe(200);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rate-limits repeated failed /auth/login attempts with 429 and resets after window', async () => {
    const rlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-rl-'));
    const rlDb = BridgeDatabase.openInDataDir(rlDir);
    let nowMs = 1_000_000;
    try {
      const cfg = createTestConfig(rlDir);
      const rlServer = new BridgeServer({
        config: cfg,
        db: rlDb,
        media: new MediaOptimizer({
          db: rlDb,
          cacheDir: path.join(rlDir, 'media-cache'),
          maxCacheBytes: cfg.mediaCacheMaxBytes,
          maxWidth: cfg.mediaMaxWidth,
          webpQuality: cfg.mediaWebpQuality,
          maxGifBytes: cfg.mediaMaxGifBytes,
          maxFetchBytes: cfg.mediaMaxFetchBytes,
          fetchTimeoutMs: cfg.mediaFetchTimeoutMs,
        }),
        sync: new SyncEngine({
          db: rlDb,
          source: {
            fetchCollections: async () => [],
            fetchCollectionPage: async () => ({ items: [], isEnd: true, nextOffset: 0 }),
          },
          backfillMaxItems: 1000,
          pageDelayMinMs: 0,
          pageDelayMaxMs: 0,
        }),
        browserManager: new BridgeBrowserManager({ dataDir: rlDir, idleMs: 60_000 }),
        now: () => nowMs,
        loginRateLimitMaxAttempts: 3,
        loginRateLimitWindowMs: 60_000,
      });
      const port = await rlServer.start('127.0.0.1', 0);
      try {
        for (let i = 0; i < 3; i += 1) {
          const r = await fetch(`http://127.0.0.1:${port}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'wrong-token' }),
          });
          expect(r.status).toBe(401);
        }
        // 4th attempt within window is rate-limited even with the real token.
        const blocked = await fetch(`http://127.0.0.1:${port}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: ADMIN_TOKEN }),
        });
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);

        // Once the window advances, valid login succeeds.
        nowMs += 61_000;
        const ok = await fetch(`http://127.0.0.1:${port}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: ADMIN_TOKEN }),
        });
        expect(ok.status).toBe(200);
      } finally {
        await rlServer.close();
      }
    } finally {
      rlDb.close();
      fs.rmSync(rlDir, { recursive: true, force: true });
    }
  });
});
