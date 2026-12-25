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
import { buildHubApp } from '../src/app.js';
import { openHubDatabase } from '../src/db.js';
import { makeHubConfig, startStubBackend, type StubBackend } from './helpers.js';

function createFixtureWebDist(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-hub-static-dist-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'excalidraw-assets', 'fonts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pdfjs-assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'icon-packs'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'index.html'),
    `<!doctype html><html><head><title>Hub</title><!-- ${'h'.repeat(1400)} --></head><body></body></html>`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'sw.js'),
    `// hub sw\n${'self.addEventListener("fetch", () => {});\n'.repeat(40)}`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'assets', 'index-hub12345.js'),
    `export const hubBundle = ${JSON.stringify('hub-asset-'.repeat(200))};\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'fonts', 'jetbrains-mono-nerd-font-mono-regular.woff2'),
    Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(4096, 0x41)]),
  );
  fs.writeFileSync(
    path.join(dir, 'excalidraw-assets', 'fonts', 'virgil.woff2'),
    Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(2048, 0x42)]),
  );
  fs.writeFileSync(
    path.join(dir, 'pdfjs-assets', 'sample.pdf'),
    Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(4096, 0x30)]),
  );
  fs.writeFileSync(
    path.join(dir, 'icon-packs', 'lucide.json'),
    JSON.stringify({ prefix: 'lucide', data: 'x'.repeat(2048) }),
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

describe('Hub static asset caching, HTTP compression, and proxy SSE passthrough (PA-346)', () => {
  let webDist: ReturnType<typeof createFixtureWebDist>;
  let backend: StubBackend;
  let baseUrl: string;
  let cookie: string;
  let cleanupHub: () => Promise<void>;

  beforeEach(async () => {
    webDist = createFixtureWebDist();
    backend = await startStubBackend();
    const config = makeHubConfig({ webDistPath: webDist.dir });
    const db = openHubDatabase(':memory:');
    const { app, context } = await buildHubApp({
      config,
      db,
      serveStatic: true,
      startHealthPoller: false,
      startPushRelay: false,
    });
    context.registry.create({
      id: 'dev01',
      label: 'Dev 01',
      baseUrl: backend.baseUrl,
    });
    context.registry.bind('dev01', { id: 'cred-1', token: 'pah_dev01-token' }, null);

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: config.authToken }),
    });
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    cleanupHub = async () => {
      app.server.closeAllConnections?.();
      await app.close();
      await backend.close();
      webDist.cleanup();
    };
  });

  afterEach(async () => {
    await cleanupHub();
  });

  it('serves /assets/* as immutable compressed responses and vendor assets with 7-day Cache-Control', async () => {
    const expectedJs = fs.readFileSync(path.join(webDist.dir, 'assets', 'index-hub12345.js'));

    const brRes = await rawHttpGet(`${baseUrl}/assets/index-hub12345.js`, {
      'accept-encoding': 'br, gzip',
    });
    expect(brRes.statusCode).toBe(200);
    expect(brRes.headers['cache-control']).toBe(STATIC_CACHE_IMMUTABLE);
    expect(brRes.headers['content-encoding']).toBe('br');
    expect(brRes.headers['x-frame-options']).toBe('DENY');
    expect(zlib.brotliDecompressSync(brRes.body)).toEqual(expectedJs);

    const gzRes = await rawHttpGet(`${baseUrl}/assets/index-hub12345.js`, {
      'accept-encoding': 'gzip',
    });
    expect(gzRes.statusCode).toBe(200);
    expect(gzRes.headers['cache-control']).toBe(STATIC_CACHE_IMMUTABLE);
    expect(gzRes.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(gzRes.body)).toEqual(expectedJs);

    // Binary vendor assets: 7-day Cache-Control, NOT compressed.
    for (const rel of [
      '/fonts/jetbrains-mono-nerd-font-mono-regular.woff2',
      '/excalidraw-assets/fonts/virgil.woff2',
      '/pdfjs-assets/sample.pdf',
    ]) {
      const res = await rawHttpGet(`${baseUrl}${rel}`, { 'accept-encoding': 'br, gzip' });
      expect(res.statusCode, rel).toBe(200);
      expect(res.headers['cache-control'], rel).toBe(STATIC_CACHE_VENDOR);
      expect(res.headers['content-encoding'], rel).toBeUndefined();
    }

    // Compressible vendor JSON asset: 7-day Cache-Control + br compression.
    const iconRes = await rawHttpGet(`${baseUrl}/icon-packs/lucide.json`, {
      'accept-encoding': 'br, gzip',
    });
    expect(iconRes.statusCode).toBe(200);
    expect(iconRes.headers['cache-control']).toBe(STATIC_CACHE_VENDOR);
    expect(iconRes.headers['content-encoding']).toBe('br');
  });

  it('keeps /, /sw.js, /api/*, and /h/* strictly Cache-Control: no-store and streams proxied SSE without buffering', async () => {
    const rootRes = await rawHttpGet(`${baseUrl}/`, { 'accept-encoding': 'br, gzip' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);
    expect(rootRes.headers['content-encoding']).toBe('br');

    const swRes = await rawHttpGet(`${baseUrl}/sw.js`, { 'accept-encoding': 'gzip' });
    expect(swRes.statusCode).toBe(200);
    expect(swRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);

    const hostsRes = await rawHttpGet(`${baseUrl}/api/hub/hosts`, {
      cookie,
      'accept-encoding': 'br, gzip',
    });
    expect(hostsRes.statusCode).toBe(200);
    expect(hostsRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);

    // Unknown `/h/*` host returns 404 with `no-store`.
    const unknownHostRes = await rawHttpGet(`${baseUrl}/h/missing/api/sessions`, {
      cookie,
      'accept-encoding': 'br, gzip',
    });
    expect(unknownHostRes.statusCode).toBe(404);
    expect(unknownHostRes.headers['cache-control']).toBe(CACHE_CONTROL_NO_STORE);

    // Proxied SSE stream under `/h/dev01/api/planner/chats/c1/events` flushes immediately without compression.
    backend.respondWith((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      });
      res.write('data: {"chunk":"immediate-hub-sse"}\n\n');
      // Keep stream open to verify unbuffered immediate flush.
      const keepAlive = setTimeout(() => res.end(), 10_000);
      res.on('close', () => clearTimeout(keepAlive));
    });

    const sseResult = await new Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      firstChunk: string;
    }>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/h/dev01/api/planner/chats/c1/events`,
        {
          headers: {
            cookie,
            accept: 'text/event-stream',
            'accept-encoding': 'br, gzip',
          },
        },
        (res) => {
          let buf = '';
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('immediate-hub-sse')) {
              req.destroy();
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                firstChunk: buf,
              });
            }
          });
          res.on('error', (err) => {
            if (!buf.includes('immediate-hub-sse')) reject(err);
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    expect(sseResult.statusCode).toBe(200);
    expect(sseResult.headers['content-type']).toContain('text/event-stream');
    expect(sseResult.headers['cache-control']).toBe('no-store');
    expect(sseResult.headers['content-encoding']).toBeUndefined();
    expect(sseResult.firstChunk).toContain('immediate-hub-sse');
  });
});
