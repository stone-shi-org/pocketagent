import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INK_PAGE_SCHEMA_VERSION,
  MAX_STICKER_SVG_BYTES,
  sanitizeIconSvg,
  type DownloadRemoteStickerResponse,
  type GenerateStickerResponse,
  type InkNotebookCreateResponse,
  type InkNotebookPageData,
  type NoteBacklinksResponse,
  type NoteVaultInfo,
  type NotesSearchResponse,
  type RemoteStickerSearchResponse,
  type StickerGenerateStatusResponse,
  type VaultTagsResponse,
} from '@pocketagent/protocol';
import { extractSvgFromLlmReply, processGeneratedPngSticker } from '../src/clipart/generate.js';
import {
  evaluateFreeToUseLicense,
  fetchAllowlistedBytes,
  inferStickerMetadataFromKeywords,
  isFreeToUseLicense,
  validateRemoteStickerUrl,
} from '../src/clipart/remote-sources.js';
import { decodePngToRgba, encodeRgbaToPng } from '../src/notes/ink-rasterizer.js';
import { authHeaders, createTestApp } from './helpers.js';

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const textReply = (content: string) =>
  sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

const callTool = (name: string, args: unknown, id = 'call_gen_1') =>
  sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ]);

/** Creates a solid-white background PNG with a bright colored square in the center. */
function makeOpaqueWhiteBackdropPng(width = 64, height = 64, r = 220, g = 38, b = 38): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      const inSubject = x >= width * 0.25 && x < width * 0.75 && y >= height * 0.25 && y < height * 0.75;
      if (inSubject) {
        rgba[off] = r;
        rgba[off + 1] = g;
        rgba[off + 2] = b;
        rgba[off + 3] = 255;
      } else {
        rgba[off] = 255;
        rgba[off + 1] = 255;
        rgba[off + 2] = 255;
        rgba[off + 3] = 255;
      }
    }
  }
  return encodeRgbaToPng(rgba, width, height);
}

/** Creates an already-transparent PNG with a blue square in the center. */
function makeTransparentPng(width = 48, height = 48): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 12; y < 36; y++) {
    for (let x = 12; x < 36; x++) {
      const off = (y * width + x) * 4;
      rgba[off] = 37;
      rgba[off + 1] = 99;
      rgba[off + 2] = 235;
      rgba[off + 3] = 255;
    }
  }
  return encodeRgbaToPng(rgba, width, height);
}

async function buildPlannerPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p1 = doc.addPage([792, 1024]);
  p1.drawText('2026-02-17', { x: 60, y: 960, size: 20, font: bold, color: rgb(0.1, 0.15, 0.25) });
  p1.drawText('Lunar New Year', { x: 60, y: 920, size: 14, font: bold, color: rgb(0.2, 0.2, 0.2) });
  return doc.save();
}

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe('PA-299 (Ink notebooks 4): text boxes, Iconify/Openclipart download, AI-generated stickers & generate_sticker tool', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  // -------------------------------------------------------------------------
  // 1. Unit tests: Closed host allowlist
  describe('Closed host allowlist', () => {
    it('allows only HTTPS requests to api.iconify.design and openclipart.org', () => {
      expect(validateRemoteStickerUrl('https://api.iconify.design/search?query=lantern').ok).toBe(true);
      expect(validateRemoteStickerUrl('https://api.iconify.design/lucide/plane.svg').ok).toBe(true);
      expect(validateRemoteStickerUrl('https://openclipart.org/download/svg/12345').ok).toBe(true);

      // Disallowed hosts, schemes, ports, credentials, IP literals, path traversal
      expect(validateRemoteStickerUrl('https://evil.example.com/icon.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://sub.api.iconify.design/lucide/plane.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('http://api.iconify.design/lucide/plane.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://127.0.0.1/lucide/plane.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://169.254.169.254/latest/meta-data/').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://[::1]/lucide/plane.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://user:pass@api.iconify.design/lucide/plane.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://api.iconify.design:8443/lucide/plane.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('https://api.iconify.design/lucide/../secret.svg').ok).toBe(false);
      expect(validateRemoteStickerUrl('file:///etc/passwd').ok).toBe(false);
    });

    it('rejects redirects to non-allowlisted hosts', async () => {
      const fake = await startLocalServer((req, res) => {
        if (req.url === '/redirect-evil') {
          res.writeHead(302, { location: 'https://evil.example.com/payload.svg' });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end('ok');
      });
      cleanups.push(fake.close);

      await expect(
        fetchAllowlistedBytes(`${fake.baseUrl}/redirect-evil`, {
          maxBytes: 1024,
          testLoopbackBaseUrl: fake.baseUrl,
        }),
      ).rejects.toThrow(/not on the sticker download allowlist/i);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Unit tests: SVG sanitizer
  describe('SVG sanitizer', () => {
    it('strips scripts, event handlers, foreignObject, external hrefs, and CSS urls while keeping clean paths', () => {
      const hostileSvg = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)">
          <script>alert('xss')</script>
          <style>@import url(https://evil.example/a.css);</style>
          <foreignObject width="20" height="20"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)"/></body></foreignObject>
          <image href="https://evil.example/track.png" width="24" height="24"/>
          <use href="https://evil.example/sprite.svg#a"/>
          <a href="javascript:alert(3)"><rect width="10" height="10"/></a>
          <defs><linearGradient id="g1"><stop offset="0%" stop-color="#ef4444"/><stop offset="100%" stop-color="#f59e0b"/></linearGradient></defs>
          <path d="M2 12h20" fill="url(#g1)" stroke="#111827" onclick="evil()" />
          <path d="M4 4h4" fill="url(https://evil.example/g)"/>
        </svg>
      `;

      const res = sanitizeIconSvg(hostileSvg, MAX_STICKER_SVG_BYTES);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.svg).not.toMatch(/<script/i);
      expect(res.svg).not.toMatch(/<style/i);
      expect(res.svg).not.toMatch(/<foreignobject/i);
      expect(res.svg).not.toMatch(/<image/i);
      expect(res.svg).not.toMatch(/onload|onerror|onclick/i);
      expect(res.svg).not.toMatch(/javascript:/i);
      expect(res.svg).not.toMatch(/evil\.example/i);
      // Preserves clean vector geometry and safe internal gradient reference
      expect(res.svg).toContain('viewBox="0 0 24 24"');
      expect(res.svg).toContain('d="M2 12h20"');
      expect(res.svg).toContain('fill="url(#g1)"');
    });

    it('enforces byte size cap on oversized SVGs', () => {
      const huge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${'M0 0'.repeat(80_000)}"/></svg>`;
      const res = sanitizeIconSvg(huge, MAX_STICKER_SVG_BYTES);
      expect(res.ok).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Unit tests: Free-to-use license filtering & keyword metadata inference
  describe('License filtering & keyword metadata inference', () => {
    it('accepts permissive and copyleft free-to-use SPDX licenses and rejects NC/ND/proprietary/missing', () => {
      for (const spdx of ['MIT', 'ISC', 'Apache-2.0', 'CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'GPL-3.0', 'BSD-3-Clause', 'MPL-2.0', 'Unlicense']) {
        expect(isFreeToUseLicense({ spdx, title: spdx })).toBe(true);
      }
      for (const bad of [
        null,
        undefined,
        {},
        { spdx: 'CC-BY-NC-4.0', title: 'CC BY-NC 4.0' },
        { spdx: 'CC-BY-NC-SA-4.0', title: 'CC BY-NC-SA 4.0' },
        { spdx: 'CC-BY-ND-4.0', title: 'CC BY-ND 4.0' },
        { spdx: 'Proprietary', title: 'Commercial License' },
        { title: 'Custom License' },
        { title: 'All Rights Reserved' },
        { title: 'Free for Non-Commercial Use' },
      ]) {
        expect(isFreeToUseLicense(bad)).toBe(false);
      }

      const fallback = evaluateFreeToUseLicense({ title: 'Public Domain' });
      expect(fallback.allowed).toBe(true);
    });

    it('infers occasions and category from icon names and tags', () => {
      const lantern = inferStickerMetadataFromKeywords({ name: 'red-lantern', tags: ['lunar', 'festival'] });
      expect(lantern.occasions).toContain('lunar-new-year');
      expect(lantern.occasions).toContain('lantern-festival');
      expect(lantern.category).toBe('holiday');

      const plane = inferStickerMetadataFromKeywords({ name: 'airplane-takeoff', tags: ['flight'] });
      expect(plane.occasions).toContain('travel');
      expect(plane.category).toBe('travel');
    });
  });

  // -------------------------------------------------------------------------
  // 4. Unit tests: Pure-TS raster background removal
  describe('Raster background removal', () => {
    it('turns uniform edge-connected white backdrop transparent while keeping interior subject opaque', () => {
      const opaque = makeOpaqueWhiteBackdropPng(64, 64);
      const out = processGeneratedPngSticker(opaque, { removeBackground: true });
      expect(out.removed).toBe(true);
      const decoded = decodePngToRgba(out.png);
      expect(decoded).not.toBeNull();
      // Top-left corner (0,0) -> transparent
      expect(decoded!.rgba[3]).toBe(0);
      // Center pixel (32,32) -> opaque red
      const centerOff = (32 * 64 + 32) * 4;
      expect(decoded!.rgba[centerOff]).toBe(220);
      expect(decoded!.rgba[centerOff + 3]).toBe(255);
    });

    it('preserves existing transparency and downscales oversized PNGs to <= 512px', () => {
      const alreadyTransparent = makeTransparentPng(48, 48);
      const out1 = processGeneratedPngSticker(alreadyTransparent, { removeBackground: true });
      expect(out1.removed).toBe(false);
      const d1 = decodePngToRgba(out1.png)!;
      expect(d1.rgba[3]).toBe(0);
      expect(d1.rgba[(24 * 48 + 24) * 4 + 3]).toBe(255);

      const large = makeOpaqueWhiteBackdropPng(800, 600);
      const out2 = processGeneratedPngSticker(large, { removeBackground: true, maxDimPx: 512 });
      expect(out2.width).toBe(512);
      expect(out2.height).toBe(384);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Integration: Iconify & Openclipart search/preview/download via local fake server
  it('filters Iconify search to free licenses only, rejects non-free downloads, sanitizes SVG, and records attribution/occasions', async () => {
    const fakeIconify = await startLocalServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/search') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            icons: ['lucide:plane', 'nonfree:secret-badge', 'twemoji:red-lantern'],
            total: 3,
            collections: {
              lucide: {
                name: 'Lucide',
                author: { name: 'Lucide Contributors', url: 'https://lucide.dev' },
                license: { title: 'ISC', spdx: 'ISC', url: 'https://github.com/lucide-icons/lucide/blob/main/LICENSE' },
                category: 'General',
              },
              nonfree: {
                name: 'Paid Pack',
                author: { name: 'Corp' },
                license: { title: 'CC BY-NC 4.0', spdx: 'CC-BY-NC-4.0' },
              },
              twemoji: {
                name: 'Twitter Emoji',
                author: { name: 'Twitter', url: 'https://twemoji.twitter.com' },
                license: { title: 'CC BY 4.0', spdx: 'CC-BY-4.0' },
                palette: true,
              },
            },
          }),
        );
        return;
      }
      if (u.pathname === '/collections') {
        const prefixes = (u.searchParams.get('prefixes') ?? '').split(',');
        const out: Record<string, unknown> = {};
        if (prefixes.includes('lucide')) {
          out.lucide = {
            name: 'Lucide',
            author: { name: 'Lucide Contributors', url: 'https://lucide.dev' },
            license: { title: 'ISC', spdx: 'ISC' },
          };
        }
        if (prefixes.includes('nonfree')) {
          out.nonfree = {
            name: 'Paid Pack',
            author: { name: 'Corp' },
            license: { title: 'CC BY-NC 4.0', spdx: 'CC-BY-NC-4.0' },
          };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
        return;
      }
      if (u.pathname === '/lucide/plane.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        // Include hostile script tag to verify sanitization strips it on preview & download!
        res.end(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><script>alert(1)</script><path d="M2 16l20-5-20-5 5 5-5 5z" fill="#2563eb"/></svg>',
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    cleanups.push(fakeIconify.close);

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink4-iconify-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const t = await createTestApp(
      { POCKETAGENT_DATA_DIR: dataDir },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { clipartRemoteOptions: { iconifyBaseUrl: fakeIconify.baseUrl } },
    );
    cleanups.push(t.cleanup);

    // Browser-supplied URL is rejected
    const badUrlRes = await t.app.inject({
      method: 'GET',
      url: '/api/clipart/remote/search?source=iconify&q=plane&url=https://evil.example',
      headers: authHeaders(t.cookie),
    });
    expect(badUrlRes.statusCode).toBe(400);

    // Search returns ONLY free collections, filtering out `nonfree:secret-badge`
    const searchRes = await t.app.inject({
      method: 'GET',
      url: '/api/clipart/remote/search?source=iconify&q=plane',
      headers: authHeaders(t.cookie),
    });
    expect(searchRes.statusCode).toBe(200);
    const searchBody = searchRes.json<RemoteStickerSearchResponse>();
    expect(searchBody.filteredOutNonFree).toBe(1);
    expect(searchBody.items.map((i) => i.remoteId)).toEqual(['lucide:plane', 'twemoji:red-lantern']);

    // Preview returns sanitized SVG with sandbox CSP
    const previewRes = await t.app.inject({
      method: 'GET',
      url: '/api/clipart/remote/preview?source=iconify&prefix=lucide&name=plane',
      headers: authHeaders(t.cookie),
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.headers['content-security-policy']).toContain('sandbox');
    expect(previewRes.body).not.toMatch(/<script|onload/i);
    expect(previewRes.body).toContain('<path');

    // Direct download of non-free collection is refused with 403
    const refusedRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/remote/download',
      headers: authHeaders(t.cookie),
      payload: { source: 'iconify', prefix: 'nonfree', name: 'secret-badge', autoTag: false },
    });
    expect(refusedRes.statusCode).toBe(403);

    // Download free icon -> records collection, license, attribution, occasions, category, and NOTICE.md
    const dlRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/remote/download',
      headers: authHeaders(t.cookie),
      payload: { source: 'iconify', prefix: 'lucide', name: 'plane', autoTag: false },
    });
    expect(dlRes.statusCode).toBe(201);
    const dlBody = dlRes.json<DownloadRemoteStickerResponse>();
    expect(dlBody.duplicate).toBe(false);
    expect(dlBody.sticker.license).toBe('ISC');
    expect(dlBody.sticker.pack).toBe('iconify-lucide');
    expect(dlBody.sticker.source).toBe('iconify:lucide:plane');
    expect(dlBody.sticker.attribution).toContain('Lucide');
    expect(dlBody.sticker.occasions).toContain('travel');
    expect(dlBody.sticker.category).toBe('travel');

    // Verify stored SVG file is sanitized
    const fileRes = await t.app.inject({
      method: 'GET',
      url: `/api/clipart/${encodeURIComponent(dlBody.sticker.id)}/file`,
      headers: authHeaders(t.cookie),
    });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.body).not.toMatch(/<script|onload/i);

    // Verify NOTICE.md records the downloaded collection attribution
    const noticeRes = await t.app.inject({
      method: 'GET',
      url: '/api/clipart/notice',
      headers: authHeaders(t.cookie),
    });
    expect(noticeRes.json<{ content: string }>().content).toContain('iconify:lucide');
  });

  // -------------------------------------------------------------------------
  // 6. Integration: Sticker image model setting + AI sticker generation + generate_sticker Pocket Agent tool
  it('validates stickerImageModelId (image capability), generates transparent sticker, and gates generate_sticker tool with mandatory approval', async () => {
    let imgSeq = 0;
    const nextPngB64 = () => {
      imgSeq += 1;
      return makeOpaqueWhiteBackdropPng(64, 64, 180 + (imgSeq * 17) % 60, 30 + (imgSeq * 29) % 180, 40 + (imgSeq * 41) % 180).toString('base64');
    };
    const imageGenCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let chatCallIdx = 0;
    let generatedStickerId = '';

    const fakeImageServer = await startLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (req.url?.includes('/images/generations')) {
          imageGenCalls.push({ url: req.url, body: parsed });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: nextPngB64() }] }));
          return;
        }
        if (req.url?.includes(':generateContent')) {
          imageGenCalls.push({ url: req.url, body: parsed });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ inlineData: { mimeType: 'image/png', data: nextPngB64() } }],
                  },
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    cleanups.push(fakeImageServer.close);

    // Fake chat LLM for Pocket Agent turn: calls generate_sticker -> then search_stickers -> then replies
    const plannerLlmFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/images/generations') || url.includes(':generateContent')) {
        return fetch(input, init);
      }
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      if (rawBody.includes('You tag planner stickers/clipart')) {
        return textReply(
          JSON.stringify({
            name: 'Lunar New Year Lantern',
            description: 'Festive red paper lantern for Spring Festival.',
            tags: ['lantern', 'lunar-new-year', 'red', 'festive'],
            occasions: ['lunar-new-year', 'lantern-festival'],
            category: 'holiday',
          }),
        );
      }
      chatCallIdx += 1;
      if (chatCallIdx === 1) {
        return callTool(
          'generate_sticker',
          {
            prompt: 'festive red Lunar New Year lantern',
            style: 'flat-sticker',
            occasions: ['lunar-new-year'],
          },
          'call_gen_lny',
        );
      }
      if (chatCallIdx === 2) {
        return callTool(
          'search_stickers',
          { occasion: 'lunar-new-year', query: 'lantern' },
          'call_search_lny',
        );
      }
      return textReply(`Generated and verified sticker ${generatedStickerId || 'ready'}.`);
    };

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink4-gen-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const t = await createTestApp(
      {
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      plannerLlmFetch,
    );
    cleanups.push(t.cleanup);

    // Create OpenAI-compatible provider with a chat-only model and an image-capable model
    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'openai-compatible',
        label: 'Test Image Studio',
        baseUrl: `${fakeImageServer.baseUrl}/v1`,
        apiKey: 'sk-test-key',
      },
    });
    expect(provRes.statusCode).toBe(201);
    const providerId = provRes.json<{ id: string }>().id;

    const chatModelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: {
        providerId,
        modelId: 'gpt-4o-mini',
        label: 'GPT-4o Mini',
        capabilities: ['chat'],
      },
    });
    expect(chatModelRes.statusCode).toBe(201);
    const chatModelId = chatModelRes.json<{ id: string }>().id;

    const imgModelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: {
        providerId,
        modelId: 'gpt-image-1',
        label: 'GPT Image 1',
        capabilities: ['image'],
      },
    });
    expect(imgModelRes.statusCode).toBe(201);
    const imgModelId = imgModelRes.json<{ id: string }>().id;

    // Reject non-image model for stickerImageModelId
    const rejectRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: chatModelId },
    });
    expect(rejectRes.statusCode).toBe(400);

    // Accept image-capable model for stickerImageModelId
    const acceptRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: imgModelId },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json<{ stickerImageModelId: string | null }>().stickerImageModelId).toBe(imgModelId);

    // Check status & disclosure
    const statusRes = await t.app.inject({
      method: 'GET',
      url: '/api/clipart/generate/status',
      headers: authHeaders(t.cookie),
    });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json<StickerGenerateStatusResponse>();
    expect(status.configured).toBe(true);
    expect(status.modelLabel).toBe('GPT Image 1');
    expect(status.providerLabel).toBe('Test Image Studio');
    expect(status.costDisclosure).toContain('Test Image Studio');

    // Direct HTTP generation via StickerTray endpoint
    const genRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/generate',
      headers: authHeaders(t.cookie),
      payload: {
        prompt: 'cute watercolor birthday cupcake',
        style: 'watercolor',
        occasions: ['birthday'],
        removeBackground: true,
        autoTag: false,
      },
    });
    expect(genRes.statusCode).toBe(201);
    const genBody = genRes.json<GenerateStickerResponse>();
    expect(genBody.backgroundRemoved).toBe(true);
    expect(genBody.sticker.tags).toContain('ai-generated');
    expect(genBody.sticker.tags).toContain('watercolor');
    expect(genBody.sticker.occasions).toContain('birthday');
    expect(genBody.sticker.aiPrompt).toBe('cute watercolor birthday cupcake');
    expect(genBody.sticker.source).toBe('ai-generated');
    expect(genBody.sticker.format).toBe('png');

    // Verify stored PNG has transparent corners after background removal
    const storedFile = await t.app.inject({
      method: 'GET',
      url: `/api/clipart/${encodeURIComponent(genBody.sticker.id)}/file`,
      headers: authHeaders(t.cookie),
    });
    expect(storedFile.statusCode).toBe(200);
    const decodedStored = decodePngToRgba(storedFile.rawPayload)!;
    expect(decodedStored.rgba[3]).toBe(0);

    // Also test native Gemini provider (`kind: 'gemini'`) image generation!
    const gemProvRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'gemini',
        label: 'Fake Gemini',
        baseUrl: fakeImageServer.baseUrl,
        apiKey: 'gem-test-key',
      },
    });
    expect(gemProvRes.statusCode).toBe(201);
    const gemProvId = gemProvRes.json<{ id: string }>().id;
    const gemModelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: {
        providerId: gemProvId,
        modelId: 'gemini-2.5-flash-image',
        label: 'Gemini 2.5 Flash Image',
        capabilities: ['chat', 'image'],
      },
    });
    expect(gemModelRes.statusCode).toBe(201);
    const gemModelId = gemModelRes.json<{ id: string }>().id;
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: gemModelId },
    });
    const gemGenRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/generate',
      headers: authHeaders(t.cookie),
      payload: {
        prompt: 'emoji happy sun',
        style: 'emoji',
        removeBackground: true,
        autoTag: false,
      },
    });
    expect(gemGenRes.statusCode).toBe(201);
    expect(gemGenRes.json<GenerateStickerResponse>().providerLabel).toBe('Fake Gemini');

    // Switch back to OpenAI-compatible image model and test Pocket Agent `generate_sticker` tool!
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: imgModelId },
    });

    // Create a planner chat with `skipToolApprovalsEnabled: true` (unattended/yolo) —
    // `generate_sticker` MUST STILL require approval and NEVER auto-approve!
    const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
    const chatRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: authHeaders(t.cookie),
      payload: {
        workspaceId: defaultAgent.id,
        title: 'Sticker Gen Chat',
        modelId: chatModelId,
      },
    });
    expect(chatRes.statusCode).toBe(201);
    const chatId = chatRes.json<{ id: string }>().id;
    t.app.pocket.db
      .prepare('UPDATE planner_chats SET skip_tool_approvals = 1 WHERE id = ?')
      .run(chatId);

    const turnRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Generate a Lunar New Year lantern sticker and verify it is searchable.' },
    });
    expect(turnRes.statusCode).toBe(200);
    // Parse SSE events to find the parked permission_request for generate_sticker
    const events = turnRes.body
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => {
        try {
          return JSON.parse(l.slice(6)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x): x is Record<string, unknown> => x !== null);
    const permReq = events.find(
      (e) => e.kind === 'permission_request' && e.toolName === 'generate_sticker',
    );
    expect(permReq).toBeDefined();
    expect(permReq!.rememberScopes).toEqual([]);
    const inputObj = permReq!.input as Record<string, unknown>;
    expect(inputObj._stickerGeneratePreview).toBeDefined();

    // Attempting allow_global or allow_workspace MUST be refused
    const badApprove = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(permReq!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'allow_global' },
    });
    expect(badApprove.statusCode).toBe(400);

    // Approve once -> generates sticker AND immediately runs search_stickers in same turn!
    const approveRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(permReq!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'allow_once' },
    });
    expect(approveRes.statusCode).toBe(200);
    const afterEvents = approveRes.body
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => {
        try {
          return JSON.parse(l.slice(6)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x): x is Record<string, unknown> => x !== null);
    const genResultEvt = afterEvents.find(
      (e) => e.kind === 'tool_result' && e.toolUseId === 'call_gen_lny',
    );
    expect(genResultEvt).toBeDefined();
    const genToolPayload = JSON.parse(String(genResultEvt!.content)) as {
      ok: boolean;
      sticker: { id: string; tags: string[]; occasions: string[] };
    };
    expect(genToolPayload.ok).toBe(true);
    expect(genToolPayload.sticker.tags).toContain('ai-generated');
    expect(genToolPayload.sticker.occasions).toContain('lunar-new-year');
    generatedStickerId = genToolPayload.sticker.id;

    const searchResultEvt = afterEvents.find(
      (e) => e.kind === 'tool_result' && e.toolUseId === 'call_search_lny',
    );
    expect(searchResultEvt).toBeDefined();
    const searchToolPayload = JSON.parse(String(searchResultEvt!.content)) as {
      stickers: Array<{ id: string }>;
    };
    expect(searchToolPayload.stickers.some((s) => s.id === generatedStickerId)).toBe(true);

    // Verify /mcp exposes ZERO write tools (no generate_sticker, place_stickers, add_notebook_text_box)
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t.app.server.address() as AddressInfo;
    const mcpTokRes = await t.app.inject({
      method: 'POST',
      url: '/api/mcp/tokens',
      headers: authHeaders(t.cookie),
      payload: { label: 'mcp-notes-ro', scopes: ['read', 'admin'] },
    });
    expect(mcpTokRes.statusCode).toBe(201);
    const mcpToken = mcpTokRes.json<{ token: string }>().token;

    // MCP principal cannot change stickerImageModelId or generate stickers
    const mcpPatchRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { authorization: `Bearer ${mcpToken}` },
      payload: { stickerImageModelId: null },
    });
    expect([401, 403]).toContain(mcpPatchRes.statusCode);
    const mcpGenRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/generate',
      headers: { authorization: `Bearer ${mcpToken}` },
      payload: { prompt: 'forbidden', style: 'flat-sticker' },
    });
    expect([401, 403]).toContain(mcpGenRes.statusCode);

    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${addr.port}/mcp`),
      { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } },
    );
    const mcpClient = new Client({ name: 'pa299-test', version: '1.0.0' });
    await mcpClient.connect(transport);
    cleanups.push(async () => {
      await mcpClient.close().catch(() => undefined);
    });
    const toolsList = await mcpClient.listTools();
    const mcpNames = new Set(toolsList.tools.map((tool) => tool.name));
    expect(mcpNames.has('generate_sticker')).toBe(false);
    expect(mcpNames.has('place_stickers')).toBe(false);
    expect(mcpNames.has('add_notebook_text_box')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 7. Integration: Text box with [[wikilink]] and #tag mirrors to .ink.md -> backlinks, tags & search!
  it('mirrors text boxes into .ink.md so wikilinks appear in PA-193 backlinks, #tags are indexed, and text is searchable', async () => {
    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink4-tb-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
    cleanups.push(t.cleanup);

    const createVaultRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'new',
        parentDir: t.workspaceRoot,
        folderName: 'InkTextBoxVault',
        name: 'InkTextBoxVault',
      },
    });
    expect(createVaultRes.statusCode).toBe(201);
    const vault = createVaultRes.json<NoteVaultInfo>();
    const vaultDir = vault.path;

    // Create target note via API so PA-193 link index knows it
    const createTargetRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/note`,
      headers: authHeaders(t.cookie),
      payload: { path: 'Project Alpha.md', content: '# Project Alpha\n\nLaunch roadmap.\n' },
    });
    expect(createTargetRes.statusCode).toBe(201);

    // Import 1-page PDF notebook
    const pdfBytes = await buildPlannerPdfBytes();
    const importRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=Q2%20Planner&pdfName=q2-planner.pdf`,
      headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
      payload: Buffer.from(pdfBytes),
    });
    expect(importRes.statusCode).toBe(201);
    const nb = importRes.json<InkNotebookCreateResponse>();

    // Save a text box containing a [[wikilink]], a #tag, and searchable text
    const nowIso = new Date().toISOString();
    const pageData: InkNotebookPageData = {
      version: INK_PAGE_SCHEMA_VERSION,
      page: 1,
      widthPt: 792,
      heightPt: 1024,
      strokes: [],
      textBoxes: [
        {
          id: 'tb_alpha_1',
          text: 'Finalize **milestones** for [[Project Alpha]] before Q2 freeze #q2-launch',
          xPt: 80,
          yPt: 160,
          widthPt: 260,
          heightPt: 72,
          fontSizePt: 14,
          color: '#1d4ed8',
          source: 'user',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      updatedAt: nowIso,
    };

    const saveRes = await t.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
      headers: authHeaders(t.cookie),
      payload: {
        path: nb.notebook.path,
        page: 1,
        baseVersion: null,
        data: pageData,
      },
    });
    expect(saveRes.statusCode).toBe(200);

    // 1) Mirrored into `.ink.md` under page section
    const mdAbs = path.join(vaultDir, nb.notebook.path);
    const mdContent = fs.readFileSync(mdAbs, 'utf8');
    expect(mdContent).toContain('[[Project Alpha]]');
    expect(mdContent).toContain('#q2-launch');

    // 2) Appears in PA-193 backlinks for `Project Alpha.md`
    const blRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/backlinks?path=${encodeURIComponent('Project Alpha.md')}`,
      headers: authHeaders(t.cookie),
    });
    expect(blRes.statusCode).toBe(200);
    const backlinks = blRes.json<NoteBacklinksResponse>();
    expect(backlinks.linked.some((g) => g.sourcePath === nb.notebook.path)).toBe(true);

    // 3) `#q2-launch` appears in PA-193 vault tags index
    const tagsRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/tags`,
      headers: authHeaders(t.cookie),
    });
    expect(tagsRes.statusCode).toBe(200);
    const tags = tagsRes.json<VaultTagsResponse>();
    expect(tags.tags.some((tg) => tg.tag === 'q2-launch' && tg.count >= 1)).toBe(true);

    // 4) Text box content is searchable via vault search
    const searchRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'milestones', vaults: [vault.id], limit: 10 },
    });
    expect(searchRes.statusCode).toBe(200);
    const search = searchRes.json<NotesSearchResponse>();
    expect(search.results.some((h) => h.path === nb.notebook.path)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 8. Integration: Vector (SVG) sticker generation via configured chat model (no image API required)
  it('generates and sanitizes Vector (SVG) stickers via any configured chat model with auto fallback', async () => {
    // Unit check: extractSvgFromLlmReply strips <think>, fences, prose and adds missing xmlns/viewBox
    const extracted = extractSvgFromLlmReply(
      '<think>drafting star</think>\nHere you go:\n```svg\n<svg><circle cx="64" cy="64" r="40" fill="#fbbf24"/></svg>\n```',
    );
    expect(extracted).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(extracted).toContain('viewBox="0 0 128 128"');
    expect(extracted).toContain('<circle');
    expect(extractSvgFromLlmReply('No svg here at all')).toBeNull();

    const plannerLlmFetch: typeof fetch = async () =>
      textReply(
        '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><script>alert(1)</script><circle cx="64" cy="64" r="48" fill="#ef4444"/><circle cx="64" cy="64" r="18" fill="#fbbf24"/></svg>\n```',
      );

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink4-svg-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const t = await createTestApp(
      {
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      plannerLlmFetch,
    );
    cleanups.push(t.cleanup);

    // Configure ONLY a chat provider + chat model (no image-capable model!)
    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'openai-compatible',
        label: 'Test Chat Provider',
        baseUrl: 'https://chat.example.test/v1',
        apiKey: 'chat-test-key',
      },
    });
    expect(provRes.statusCode).toBe(201);
    const provId = provRes.json<{ id: string }>().id;

    const chatModelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: {
        providerId: provId,
        modelId: 'test-chat-svg',
        label: 'Test Chat SVG',
        capabilities: ['chat'],
      },
    });
    expect(chatModelRes.statusCode).toBe(201);

    // Status should report SVG fallback ready even without stickerImageModelId
    const statusRes = await t.app.inject({
      method: 'GET',
      url: '/api/clipart/generate/status',
      headers: authHeaders(t.cookie),
    });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json<StickerGenerateStatusResponse>();
    expect(status.configured).toBe(true);
    expect(status.mode).toBe('svg');
    expect(status.svgConfigured).toBe(true);
    expect(status.imageConfigured).toBe(false);
    expect(status.svgModelLabel).toBe('Test Chat SVG');

    // Explicitly requesting raster `image` mode without an image model still fails with 503
    const imgFailRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/generate',
      headers: authHeaders(t.cookie),
      payload: { prompt: 'red lantern', style: 'flat-sticker', mode: 'image', autoTag: false },
    });
    expect(imgFailRes.statusCode).toBe(503);

    // Auto / SVG mode generates a clean, sanitized SVG sticker
    const genRes = await t.app.inject({
      method: 'POST',
      url: '/api/clipart/generate',
      headers: authHeaders(t.cookie),
      payload: {
        prompt: 'festive red lantern',
        style: 'flat-sticker',
        occasions: ['lunar-new-year'],
        autoTag: false,
      },
    });
    expect(genRes.statusCode).toBe(201);
    const genBody = genRes.json<GenerateStickerResponse>();
    expect(genBody.generationMode).toBe('svg');
    expect(genBody.backgroundRemoved).toBe(false);
    expect(genBody.modelLabel).toBe('Test Chat SVG');
    expect(genBody.providerLabel).toBe('Test Chat Provider');
    expect(genBody.sticker.format).toBe('svg');
    expect(genBody.sticker.tags).toContain('vector');
    expect(genBody.sticker.tags).toContain('ai-generated');
    expect(genBody.sticker.occasions).toContain('lunar-new-year');

    // Stored SVG must be sanitized (no <script> tag!)
    const fileRes = await t.app.inject({
      method: 'GET',
      url: `/api/clipart/${encodeURIComponent(genBody.sticker.id)}/file`,
      headers: authHeaders(t.cookie),
    });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.body).toContain('<circle');
    expect(fileRes.body).not.toContain('<script');
  });

  // -------------------------------------------------------------------------
  // 9. Integration: Standard approval-gated `generate_image` Pocket Agent tool -> workspace artifacts/
  it('gates generate_image via standard approval gate (asks by default, skips when skip_tool_approvals is on) and saves full-res raster image into workspace artifacts/', async () => {
    const samplePng = makeOpaqueWhiteBackdropPng(128, 72, 30, 120, 220);
    const fakeImageServer = await startLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url?.includes('/images/generations')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: samplePng.toString('base64') }] }));
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    cleanups.push(fakeImageServer.close);

    let chatCallIdx = 0;
    const plannerLlmFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/images/generations')) {
        return fetch(input, init);
      }
      chatCallIdx += 1;
      if (chatCallIdx === 1) {
        return callTool(
          'generate_image',
          {
            prompt: 'Clean iPad UI mockup of a minimalist dashboard',
            aspectRatio: '16:9',
            filename: 'dashboard-mockup',
          },
          'call_gen_img_1',
        );
      }
      if (chatCallIdx === 2) {
        return textReply('Here is your mockup:\n\n![Dashboard Mockup](artifact:dashboard-mockup.png)');
      }
      if (chatCallIdx === 3) {
        return callTool(
          'generate_image',
          {
            prompt: 'Minimalist settings icon mockup',
            aspectRatio: '1:1',
            filename: 'settings-mockup',
          },
          'call_gen_img_2',
        );
      }
      return textReply('Done:\n\n![Settings](artifact:settings-mockup.png)');
    };

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-gen-img-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const t = await createTestApp(
      {
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      plannerLlmFetch,
    );
    cleanups.push(t.cleanup);

    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'openai-compatible',
        label: 'Test Image Provider',
        baseUrl: `${fakeImageServer.baseUrl}/v1`,
        apiKey: 'sk-img-key',
      },
    });
    expect(provRes.statusCode).toBe(201);
    const providerId = provRes.json<{ id: string }>().id;

    const chatModelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: { providerId, modelId: 'gpt-4o-mini', label: 'GPT-4o Mini', capabilities: ['chat'] },
    });
    expect(chatModelRes.statusCode).toBe(201);
    const chatModelId = chatModelRes.json<{ id: string }>().id;

    const imgModelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: { providerId, modelId: 'gpt-image-1', label: 'GPT Image 1', capabilities: ['image'] },
    });
    expect(imgModelRes.statusCode).toBe(201);
    const imgModelId = imgModelRes.json<{ id: string }>().id;

    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: imgModelId },
    });

    const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
    const chatRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: authHeaders(t.cookie),
      payload: {
        workspaceId: defaultAgent.id,
        title: 'Image Gen Chat',
        modelId: chatModelId,
      },
    });
    expect(chatRes.statusCode).toBe(201);
    const chatId = chatRes.json<{ id: string }>().id;

    const parseSse = (body: string) =>
      body
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => {
          try {
            return JSON.parse(l.slice(6)) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((x): x is Record<string, unknown> => x !== null);

    // 1) Default chat (skip_tool_approvals = 0): asks for approval with preview and standard scopes.
    const turnRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Render a picture for a minimalist dashboard mockup.' },
    });
    expect(turnRes.statusCode).toBe(200);
    const events = parseSse(turnRes.body);

    const permReq = events.find(
      (e) => e.kind === 'permission_request' && e.toolName === 'generate_image',
    );
    expect(permReq).toBeDefined();
    expect(permReq!.rememberScopes).toBeUndefined();
    const inputObj = permReq!.input as Record<string, unknown>;
    expect(inputObj._imageGeneratePreview).toBeDefined();

    // Approve once -> executes generate_image and saves to workspace artifacts/
    const approveRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(permReq!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'allow_once' },
    });
    expect(approveRes.statusCode).toBe(200);
    const afterEvents = parseSse(approveRes.body);
    const toolResEvt = afterEvents.find(
      (e) => e.kind === 'tool_result' && e.toolUseId === 'call_gen_img_1',
    );
    expect(toolResEvt).toBeDefined();
    expect(toolResEvt!.isError).toBe(false);
    const payload = JSON.parse(String(toolResEvt!.content)) as {
      ok: boolean;
      artifactRef: string;
      relativePath: string;
      mimeType: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.artifactRef).toBe('artifact:dashboard-mockup.png');
    expect(payload.relativePath).toBe('artifacts/dashboard-mockup.png');
    expect(payload.mimeType).toBe('image/png');

    // Verify file exists on disk inside workspace artifacts/
    const artifactPath = path.join(defaultAgent.path, 'artifacts', 'dashboard-mockup.png');
    expect(fs.existsSync(artifactPath)).toBe(true);
    expect(fs.readFileSync(artifactPath).equals(samplePng)).toBe(true);

    // 2) With skip_tool_approvals enabled: executes directly without pausing for approval.
    t.app.pocket.db
      .prepare('UPDATE planner_chats SET skip_tool_approvals = 1 WHERE id = ?')
      .run(chatId);
    const skipTurnRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Now render a minimalist settings icon mockup.' },
    });
    expect(skipTurnRes.statusCode).toBe(200);
    const skipEvents = parseSse(skipTurnRes.body);
    expect(
      skipEvents.find((e) => e.kind === 'permission_request' && e.toolName === 'generate_image'),
    ).toBeUndefined();
    const skipToolRes = skipEvents.find(
      (e) => e.kind === 'tool_result' && e.toolUseId === 'call_gen_img_2',
    );
    expect(skipToolRes).toBeDefined();
    expect(skipToolRes!.isError).toBe(false);
    const skipArtifactPath = path.join(defaultAgent.path, 'artifacts', 'settings-mockup.png');
    expect(fs.existsSync(skipArtifactPath)).toBe(true);
    expect(fs.readFileSync(skipArtifactPath).equals(samplePng)).toBe(true);
  });

  it('auto-approves generate_sticker when attached vault autoApproveEdits=true and version store is healthy, while keeping it gated when autoApproveEdits=false or version store is unavailable', async () => {
    const samplePng = makeOpaqueWhiteBackdropPng(64, 64, 210, 40, 45);
    const fakeImageServer = await startLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url?.includes('/images/generations')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: samplePng.toString('base64') }] }));
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    cleanups.push(fakeImageServer.close);

    let chatCallIdx = 0;
    const plannerLlmFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/images/generations')) {
        return fetch(input, init);
      }
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      if (rawBody.includes('You tag planner stickers/clipart')) {
        return textReply(
          JSON.stringify({
            name: 'Gold Dragon Badge',
            description: 'Festive gold dragon badge.',
            tags: ['dragon', 'gold', 'lunar-new-year'],
            occasions: ['lunar-new-year'],
            category: 'holiday',
          }),
        );
      }
      chatCallIdx += 1;
      if (chatCallIdx === 1) {
        return callTool(
          'generate_sticker',
          { prompt: 'gold dragon badge', style: 'flat-sticker', occasions: ['lunar-new-year'] },
          'call_auto_gen_sticker',
        );
      }
      if (chatCallIdx === 2) {
        return textReply('Sticker generated automatically!');
      }
      if (chatCallIdx === 3) {
        return callTool(
          'generate_sticker',
          { prompt: 'blocked when version store off', style: 'flat-sticker' },
          'call_vs_off_gen_sticker',
        );
      }
      if (chatCallIdx === 4) {
        return textReply('Denied while version store unavailable.');
      }
      if (chatCallIdx === 5) {
        return callTool(
          'generate_sticker',
          { prompt: 'blocked when allow edits off', style: 'flat-sticker' },
          'call_toggle_off_gen_sticker',
        );
      }
      return textReply('Denied while allow edits is off.');
    };

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink4-auto-stk-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const t = await createTestApp(
      {
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      plannerLlmFetch,
    );
    cleanups.push(t.cleanup);

    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        label: 'Fake Auto Sticker OpenAI',
        kind: 'openai-compatible',
        baseUrl: `${fakeImageServer.baseUrl}/v1`,
        apiKey: 'sk-auto-stk',
      },
    });
    expect(provRes.statusCode).toBe(201);
    const providerId = provRes.json<{ id: string }>().id;

    const imgModelId = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId, modelId: 'gpt-image-1', label: 'GPT Image', capabilities: ['image'] },
      })
    ).json<{ id: string }>().id;
    const chatModelId = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId, modelId: 'gpt-4o', label: 'Chat', capabilities: ['chat'] },
      })
    ).json<{ id: string }>().id;

    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: imgModelId },
    });

    const vault = (
      await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'auto-stk-vault', name: 'AutoStkVault' },
      })
    ).json<NoteVaultInfo>();
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
      headers: authHeaders(t.cookie),
      payload: { autoApproveEdits: true },
    });

    const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
    const chatId = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { workspaceId: defaultAgent.id, docWorkspaceId: vault.id, modelId: chatModelId },
      })
    ).json<{ id: string }>().id;

    const parseSse = (body: string) =>
      body
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => {
          try {
            return JSON.parse(l.slice(6)) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((x): x is Record<string, unknown> => x !== null);

    // 1. Vault autoApproveEdits=true + healthy version store -> runs without pausing
    const turn1 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Generate a gold dragon sticker.' },
    });
    expect(turn1.statusCode).toBe(200);
    const ev1 = parseSse(turn1.body);
    expect(ev1.find((e) => e.kind === 'permission_request')).toBeUndefined();
    const resEvt = ev1.find((e) => e.kind === 'tool_result' && e.toolUseId === 'call_auto_gen_sticker');
    expect(resEvt).toBeDefined();
    expect(resEvt!.isError).toBe(false);
    expect((JSON.parse(String(resEvt!.content)) as { ok: boolean }).ok).toBe(true);
    const approvalsRes = await t.app.inject({
      method: 'GET',
      url: '/api/planner/tool-approvals',
      headers: authHeaders(t.cookie),
    });
    expect(approvalsRes.json<{ approvals: unknown[] }>().approvals).toEqual([]);

    // 2. Version store unavailable -> pauses for approval (rememberScopes: [])
    t.context.docWorkspaces.setVersionStoreAvailableForTest(vault.id, false);
    const turn2 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Generate another sticker while version store is down.' },
    });
    expect(turn2.statusCode).toBe(200);
    const ev2 = parseSse(turn2.body);
    const perm2 = ev2.find((e) => e.kind === 'permission_request' && e.toolName === 'generate_sticker');
    expect(perm2).toBeDefined();
    expect(perm2!.rememberScopes).toEqual([]);
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(perm2!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'deny' },
    });

    // 3. Version store healthy, autoApproveEdits=false -> pauses for approval (rememberScopes: [])
    t.context.docWorkspaces.setVersionStoreAvailableForTest(vault.id, true);
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
      headers: authHeaders(t.cookie),
      payload: { autoApproveEdits: false },
    });
    const turn3 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Generate sticker with Allow edits off.' },
    });
    expect(turn3.statusCode).toBe(200);
    const ev3 = parseSse(turn3.body);
    const perm3 = ev3.find((e) => e.kind === 'permission_request' && e.toolName === 'generate_sticker');
    expect(perm3).toBeDefined();
    expect(perm3!.rememberScopes).toEqual([]);
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(perm3!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'deny' },
    });
  });
});
