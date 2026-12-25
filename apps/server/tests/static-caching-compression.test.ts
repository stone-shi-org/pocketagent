import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CACHE_CONTROL_NO_STORE,
  STATIC_CACHE_IMMUTABLE,
  STATIC_CACHE_VENDOR,
} from '@pocketagent/node-kit';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { makeConfig, makeWorkspace, TEST_TOKEN } from './helpers.js';

function createFixtureWebDist(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-static-dist-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'excalidraw-assets', 'fonts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pdfjs-assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'icon-packs'), { recursive: true });

  // > 1 KB index.html so compression is also verified on `/` alongside `no-store`.
  const indexHtml =
    '<!doctype html><html><head><title>PocketAgent</title>' +
    '<script type="module" src="/assets/index-abc12345.js"></script>' +
    '<link rel="stylesheet" href="/assets/index-abc12345.css">' +
    '<link rel="preload" href="/fonts/jetbrains-mono-nerd-font-mono-regular.woff2" as="font" type="font/woff2">' +
    '<!-- ' +
    'x'.repeat(1400) +
    ' -->' +
    '</head><body><div id="root"></div></body></html>';
  fs.writeFileSync(path.join(dir, 'index.html'), indexHtml, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'sw.js'),
    `// service worker\n${'self.addEventListener("fetch", () => {});\n'.repeat(40)}`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'assets', 'index-abc12345.js'),
    `export const payload = ${JSON.stringify('pocketagent-chunk-'.repeat(200))};\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'assets', 'index-abc12345.css'),
    `.root { color: #0b0b0d; }\n${'/* css rule */\n.box { padding: 8px; }\n'.repeat(80)}`,
    'utf8',
  );
  // Small (< 1 KB) hashed asset to verify compression threshold.
  fs.writeFileSync(path.join(dir, 'assets', 'tiny-11111111.js'), 'export const ok = 1;\n', 'utf8');
  // Already-compressed binaries (> 1 KB) must NOT be compressed again.
  fs.writeFileSync(
    path.join(dir, 'fonts', 'jetbrains-mono-nerd-font-mono-regular.woff2'),
    Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(4096, 0x41)]),
  );
  fs.writeFileSync(
    path.join(dir, 'excalidraw-assets', 'fonts', 'virgil.woff2'),
    Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(2048, 0x42)]),
  );
  fs.writeFileSync(
    path.join(dir, 'assets', 'photo-deadbeef.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4096, 0x55)]),
  );
  fs.writeFileSync(
    path.join(dir, 'pdfjs-assets', 'sample.pdf'),
    Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(4096, 0x30)]),
  );
  fs.writeFileSync(
    path.join(dir, 'pdfjs-assets', 'pdf.min.mjs'),
    `export const pdfjs = ${JSON.stringify('pdf-worker-'.repeat(200))};\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'icon-packs', 'lucide.json'),
    JSON.stringify({ prefix: 'lucide', icons: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`icon-${i}`, { body: '<path d="M0 0h24v24H0z"/>' }])) }),
    'utf8',
  );

  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function rawHttpGet(
  url: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

describe('Server static asset caching, HTTP compression, and SSE bypass (PA-346)', () => {
  let ws: ReturnType<typeof makeWorkspace>;
  let webDist: ReturnType<typeof createFixtureWebDist>;
  let baseUrl: string;
  let cookie: string;
  let cleanupApp: () => Promise<void>;
  let builtContext: Awaited<ReturnType<typeof buildApp>>['context'];
  let builtApp: Awaited<ReturnType<typeof buildApp>>['app'];

  beforeEach(async () => {
    ws = makeWorkspace();
    webDist = createFixtureWebDist();
    const config = {
      ...makeConfig({ POCKETAGENT_WORKSPACE_ROOTS: ws.root }),
      webDistPath: webDist.dir,
    };
    const db = openDatabase(':memory:');
    const built = await buildApp({
      config,
      db,
      serveStatic: true,
      plannerWorkspacesRoot: path.join(ws.root, 'planner-workspaces'),
      plannerSkillsRoot: path.join(ws.root, 'planner-skills'),
      attachmentStagingDir: path.join(ws.root, 'attachment-staging'),
      browserOptions: { findExecutable: () => null },
      enableNotesSync: false,
      enableCiWatch: false,
      enableTranscriptSearchWorkers: false,
      legacyProviderEnv: {},
    });
    builtApp = built.app;
    builtContext = built.context;
    await built.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = built.app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const login = await built.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    const setCookie = login.cookies[0];
    cookie = setCookie ? `${setCookie.name}=${setCookie.value}` : '';

    cleanupApp = async () => {
      built.app.server.closeAllConnections?.();
      await built.app.close();
      ws.cleanup();
      webDist.cleanup();
    };
  });

  afterEach(async () => {
    await cleanupApp();
  });

  it('serves /assets/* with immutable Cache-Control and compresses with br or gzip', async () => {
    const expectedJs = fs.readFileSync(path.join(webDist.dir, 'assets', 'index-abc12345.js'));
    const expectedCss = fs.readFileSync(path.join(webDist.dir, 'assets', 'index-abc12345.css'));

    const brRes = await rawHttpGet(`${baseUrl}/assets/index-abc12345.js`, {
      'accept-encoding': 'br, gzip',
    });
    expect(brRes.statusCode).toBe(200);
    expect(brRes.headers['cache-control']).toBe(STATIC_CACHE_IMMUTABLE);
    expect(brRes.headers['content-encoding']).toBe('br');
    expect(String(brRes.headers['vary'] ?? '').toLowerCase()).toContain('accept-encoding');
    expect(brRes.headers['x-frame-options']).toBe('DENY');
    expect(brRes.headers['x-content-type-options']).toBe('nosniff');
    expect(zlib.brotliDecompressSync(brRes.body)).toEqual(expectedJs);
    expect(brRes.body.length).toBeLessThan(expectedJs.length);

    const gzRes = await rawHttpGet(`${baseUrl}/assets/index-abc12345.css`, {
      'accept-encoding': 'gzip',
    });
    expect(gzRes.statusCode).toBe(200);
    expect(gzRes.headers['cache-control']).toBe(STATIC_CACHE_IMMUTABLE);
    expect(gzRes.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(gzRes.body)).toEqual(expectedCss);

    // Below 1 KB threshold: immutable Cache-Control applies, but body is not compressed.
    const tinyRes = await rawHttpGet(`${baseUrl}/assets/tiny-11111111.js`, {
      'accept-encoding': 'br, gzip',
    });
    expect(tinyRes.statusCode).toBe(200);
    expect(tinyRes.headers['cache-control']).toBe(STATIC_CACHE_IMMUTABLE);
    expect(tinyRes.headers['content-encoding']).toBeUndefined();
  });

  it('serves vendor/font prefixes with 7-day Cache-Control and skips compression for already-compressed binaries', async () => {
    const fontRes = await rawHttpGet(
      `${baseUrl}/fonts/jetbrains-mono-nerd-font-mono-regular.woff2`,
      { 'accept-encoding': 'br, gzip' },
    );
    expect(fontRes.statusCode).toBe(200);
    expect(fontRes.headers['cache-control']).toBe(STATIC_CACHE_VENDOR);
    expect(fontRes.headers['content-encoding']).toBeUndefined();

    const excalidrawRes = await rawHttpGet(`${baseUrl}/excalidraw-assets/fonts/virgil.woff2`, {
      'accept-encoding': 'br, gzip',
    });
    expect(excalidrawRes.statusCode).toBe(200);
    expect(excalidrawRes.headers['cache-control']).toBe(STATIC_CACHE_VENDOR);
    expect(excalidrawRes.headers['content-encoding']).toBeUndefined();

    const pngRes = await rawHttpGet(`${baseUrl}/assets/photo-deadbeef.png`, {
      'accept-encoding': 'br, gzip',
    });
    expect(pngRes.statusCode).toBe(200);
    expect(pngRes.headers['cache-control']).toBe(STATIC_CACHE_IMMUTABLE);
    expect(pngRes.headers['content-encoding']).toBeUndefined();

    const pdfRes = await rawHttpGet(`${baseUrl}/pdfjs-assets/sample.pdf`, {
      'accept-encoding': 'br, gzip',
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['cache-control']).toBe(STATIC_CACHE_VENDOR);
    expect(pdfRes.headers['content-encoding']).toBeUndefined();

    // Compressible vendor text/JSON assets DO compress and carry 7-day Cache-Control.
    const iconPackRes = await rawHttpGet(`${baseUrl}/icon-packs/lucide.json`, {
      'accept-encoding': 'br, gzip',
    });
    expect(iconPackRes.statusCode).toBe(200);
    expect(iconPackRes.headers['cache-control']).toBe(STATIC_CACHE_VENDOR);
    expect(iconPackRes.headers['content-encoding']).toBe('br');
    expect(JSON.parse(zlib.brotliDecompressSync(iconPackRes.body).toString('utf8')).prefix).toBe('lucide');

    const pdfWorkerRes = await rawHttpGet(`${baseUrl}/pdfjs-assets/pdf.min.mjs`, {
      'accept-encoding': 'gzip',
    });
    expect(pdfWorkerRes.statusCode).toBe(200);
    expect(pdfWorkerRes.headers['cache-control']).toBe(STATIC_CACHE_VENDOR);
    expect(pdfWorkerRes.headers['content-encoding']).toBe('gzip');
  });

  it('keeps /, /index.html, /sw.js, /api/*, and /code/* strictly Cache-Control: no-store', async () => {
    const rootRes = await rawHttpGet(`${baseUrl}/`, { 'accept-encoding': 'br, gzip' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);
    expect(rootRes.headers['x-frame-options']).toBe('DENY');
    expect(rootRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(rootRes.headers['content-encoding']).toBe('br');

    const indexDirectRes = await rawHttpGet(`${baseUrl}/index.html`, {
      'accept-encoding': 'br, gzip',
    });
    expect(indexDirectRes.statusCode).toBe(200);
    expect(indexDirectRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);

    const swRes = await rawHttpGet(`${baseUrl}/sw.js`, { 'accept-encoding': 'gzip' });
    expect(swRes.statusCode).toBe(200);
    expect(swRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);
    expect(swRes.headers['content-encoding']).toBe('gzip');

    const apiMe = await rawHttpGet(`${baseUrl}/api/auth/me`, {
      cookie,
      'accept-encoding': 'br, gzip',
    });
    expect(apiMe.statusCode).toBe(200);
    expect(apiMe.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);

    const apiCapabilities = await rawHttpGet(`${baseUrl}/api/capabilities`, {
      cookie,
      'accept-encoding': 'br, gzip',
    });
    expect(apiCapabilities.statusCode).toBe(200);
    expect(apiCapabilities.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);

    // `/code` returns 503 when unconfigured, still `no-store` and never compressed.
    const codeRes = await rawHttpGet(`${baseUrl}/code/`, {
      cookie,
      'accept-encoding': 'br, gzip',
    });
    expect(codeRes.statusCode).toBe(503);
    expect(codeRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);
    expect(codeRes.headers['content-encoding']).toBeUndefined();
  });

  it('compresses large JSON API responses >= 1 KB while preserving no-store', async () => {
    // Seed enough workspaces/projects or query a large JSON route (`/api/agents`).
    const res = await builtApp.inject({
      method: 'GET',
      url: '/api/agents',
      headers: {
        cookie,
        'accept-encoding': 'br, gzip',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);
    const decoded =
      res.headers['content-encoding'] === 'br'
        ? zlib.brotliDecompressSync(res.rawPayload).toString('utf8')
        : res.body;
    const parsed = JSON.parse(decoded) as { agents?: unknown[] };
    expect(Array.isArray(parsed.agents)).toBe(true);
    if (Buffer.byteLength(decoded) >= 1024) {
      expect(res.headers['content-encoding']).toBe('br');
    }
  });

  it('flushes SSE streams (/api/push/events and planner chat /events) immediately without compression buffering', async () => {
    // 1. `/api/push/events` with `Accept-Encoding: br, gzip`
    const pushPromise = new Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      firstChunk: string;
    }>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/push/events`,
        {
          headers: {
            cookie,
            accept: 'text/event-stream',
            'accept-encoding': 'br, gzip',
          },
        },
        (res) => {
          let buf = '';
          const onData = (chunk: Buffer): void => {
            buf += chunk.toString('utf8');
            if (buf.includes('Flush check')) {
              res.off('data', onData);
              req.destroy();
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                firstChunk: buf,
              });
            }
          };
          res.on('data', onData);
          res.on('error', (err) => {
            if (!buf.includes('Flush check')) reject(err);
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    await new Promise((r) => setTimeout(r, 50));
    await builtContext.push.send({
      title: 'Flush check',
      body: 'Immediate SSE delivery',
      url: '/#/s/test-sse',
      tag: 'flush-1',
    });

    const pushResult = await pushPromise;
    expect(pushResult.statusCode).toBe(200);
    expect(pushResult.headers['content-type']).toContain('text/event-stream');
    expect(pushResult.headers['cache-control']).toBe('no-store');
    expect(pushResult.headers['content-encoding']).toBeUndefined();
    expect(pushResult.firstChunk).toContain('data:');
    expect(pushResult.firstChunk).toContain('Flush check');

    // 2. Session/planner live event stream (`/api/planner/chats/:id/events`) with `Accept-Encoding: br, gzip`
    const wsRes = await builtApp.inject({
      method: 'POST',
      url: '/api/planner/workspaces',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { name: 'SSE Test Workspace' },
    });
    expect(wsRes.statusCode).toBe(201);
    const workspaceId = (wsRes.json() as { id: string }).id;

    const chatRes = await builtApp.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { workspaceId, title: 'SSE Stream Chat' },
    });
    expect(chatRes.statusCode).toBe(201);
    const chatId = (chatRes.json() as { id: string }).id;

    const chatStreamResult = await new Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/planner/chats/${encodeURIComponent(chatId)}/events`,
        {
          headers: {
            cookie,
            accept: 'text/event-stream',
            'accept-encoding': 'br, gzip',
          },
        },
        (res) => {
          const result = {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
          };
          req.destroy();
          resolve(result);
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    expect(chatStreamResult.statusCode).toBe(200);
    expect(chatStreamResult.headers['content-type']).toContain('text/event-stream');
    expect(chatStreamResult.headers['cache-control']).toBe('no-store');
    expect(chatStreamResult.headers['content-encoding']).toBeUndefined();
  });
});
