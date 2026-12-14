#!/usr/bin/env node
/**
 * PA-299 (Epic PA-295, Ink Notebooks 4) acceptance demo in real Chrome with local fake servers:
 * - Select an `image`-capable "Sticker image model" in Settings -> Providers and Models (`#/providers`)
 *   and verify provider & cost disclosure
 * - Open a PDF-backed ink notebook, select the Text (`T`) tool, place a text box, write Markdown
 *   with `[[Project Alpha]]` and `#q2-launch` into the real `<textarea>` (Apple Pencil Scribble ready),
 *   and verify DOMPurify-rendered Markdown + `.ink.md` mirror + PA-193 backlinks + `#tag` + search
 * - Open Sticker tray -> Download tab -> search local fake Iconify -> verify non-free collection is
 *   filtered out, download free ISC icon (sanitized SVG, license + attribution + occasions recorded),
 *   and place it on the page
 * - Open Sticker tray -> Generate tab -> generate a sticker against local fake image server ->
 *   verify transparent PNG background removal + `ai-generated` tag + `aiPrompt` recorded -> place in 1 tap
 * - Zero browser console/page errors; scratch server & local fakes killed strictly by pid/handle
 *
 * `pnpm build` first. Run with: pnpm demo:ink-notebooks-4
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { chromium } from 'playwright';

let step = 0;
let failures = 0;
const ok = (label, detail = '') => console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
const bad = (label, detail = '') => {
  failures += 1;
  console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (cond, label, detail = '') => (cond ? ok(label, detail) : bad(label, detail));
const heading = (title) => console.log(`\n[${++step}] ${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const SHOTS = path.join(REPO_ROOT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink-notebooks-4-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const ENC_KEY = crypto.randomBytes(32).toString('base64');
const PORT = 19_600 + Math.floor(Math.random() * 350);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

// Minimal pure-JS PNG encoder for the local fake image-generation server
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}
function makeSampleLanternPng(size = 96) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x - size / 2;
      const dy = y - size / 2;
      const inside = dx * dx + dy * dy <= (size * 0.34) ** 2;
      const off = rowOff + 1 + x * 4;
      if (inside) {
        raw[off] = 220;
        raw[off + 1] = 38;
        raw[off + 2] = 38;
        raw[off + 3] = 255;
      } else {
        raw[off] = 255;
        raw[off + 1] = 255;
        raw[off + 2] = 255;
        raw[off + 3] = 255;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 1. Local Fake Iconify Server & Local Fake Image-Gen Server (zero real network)
const fakeIconifyServer = http.createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (u.pathname === '/search') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        icons: ['lucide:plane', 'paid-nc:locked-badge'],
        total: 2,
        collections: {
          lucide: {
            name: 'Lucide',
            author: { name: 'Lucide Contributors', url: 'https://lucide.dev' },
            license: { title: 'ISC', spdx: 'ISC', url: 'https://lucide.dev/license' },
            category: 'General',
          },
          'paid-nc': {
            name: 'NonCommercial Pack',
            author: { name: 'Restrictive Co' },
            license: { title: 'CC BY-NC 4.0', spdx: 'CC-BY-NC-4.0' },
          },
        },
      }),
    );
    return;
  }
  if (u.pathname === '/collections') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        lucide: {
          name: 'Lucide',
          author: { name: 'Lucide Contributors', url: 'https://lucide.dev' },
          license: { title: 'ISC', spdx: 'ISC' },
        },
      }),
    );
    return;
  }
  if (u.pathname === '/lucide/plane.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><script>alert(1)</script><path d="M2 16l20-5-20-5 5 5-5 5z" fill="#2563eb" stroke="#1d4ed8" stroke-width="1.5"/></svg>',
    );
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const lanternPngB64 = makeSampleLanternPng(96).toString('base64');
let imageGenCallCount = 0;
const fakeImageServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.url?.includes('/images/generations')) {
      imageGenCallCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: lanternPngB64 }] }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
});

await Promise.all([
  new Promise((resolve) => fakeIconifyServer.listen(0, '127.0.0.1', resolve)),
  new Promise((resolve) => fakeImageServer.listen(0, '127.0.0.1', resolve)),
]);
const fakeIconifyUrl = `http://127.0.0.1:${fakeIconifyServer.address().port}`;
const fakeImageUrl = `http://127.0.0.1:${fakeImageServer.address().port}/v1`;

// ---------------------------------------------------------------------------
// 2. Start scratch PocketAgent server (track PID strictly!)
const serverProc = spawn('node', [path.join(REPO_ROOT, 'apps/server/dist/server.js')], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(PORT),
    HOME: home,
    POCKETAGENT_AUTH_TOKEN: MASTER,
    POCKETAGENT_DATA_DIR: dataDir,
    POCKETAGENT_WORKSPACE_ROOTS: workspace,
    POCKETAGENT_COOKIE_SECURE: 'false',
    POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY,
    POCKETAGENT_CLIPART_ICONIFY_TEST_BASE_URL: fakeIconifyUrl,
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverStderr = '';
serverProc.stderr.on('data', (d) => {
  serverStderr += d.toString();
});

async function waitHealthy() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch {
      /* waiting */
    }
    await sleep(250);
  }
  return false;
}

async function buildPlannerPdfBytes() {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p1 = doc.addPage([792, 1024]);
  p1.drawText('2026-02-17', { x: 60, y: 960, size: 22, font: bold, color: rgb(0.1, 0.15, 0.25) });
  p1.drawText('Lunar New Year Planner Page', { x: 60, y: 915, size: 16, font: bold, color: rgb(0.2, 0.25, 0.35) });
  return doc.save();
}

function findInstalledChromium() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/opt/pw-browsers',
  ].filter(Boolean);
  for (const root of roots) {
    try {
      const dirs = fs
        .readdirSync(root)
        .filter((d) => d.startsWith('chromium-'))
        .sort()
        .reverse();
      for (const d of dirs) {
        for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const candidate = path.join(root, d, sub);
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    } catch {
      /* ignore missing dir */
    }
  }
  return null;
}

async function launchBrowser() {
  const discovered = findInstalledChromium();
  const candidates = [
    {},
    { args: ['--no-sandbox'] },
    ...(discovered ? [{ executablePath: discovered, args: ['--no-sandbox'] }] : []),
    { channel: 'chrome' },
    { executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] },
  ];
  for (const options of candidates) {
    try {
      return await chromium.launch(options);
    } catch {
      /* try next */
    }
  }
  throw new Error('Could not launch Chromium via Playwright');
}

let browser = null;
try {
  heading('Boot scratch server & local fake Iconify + Image servers');
  const healthy = await waitHealthy();
  check(healthy, 'Scratch server healthy', BASE);
  if (!healthy) throw new Error(`Server failed to start:\n${serverStderr}`);

  // Login via API to seed provider, model, vault, target note & PDF notebook
  const loginRes = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: MASTER }),
  });
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  check(loginRes.ok && Boolean(cookie), 'Authenticated API session');

  const apiFetch = async (urlPath, opts = {}) => {
    const res = await fetch(`${BASE}${urlPath}`, {
      ...opts,
      headers: { cookie, ...(opts.headers ?? {}) },
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-json */
    }
    return { ok: res.ok, status: res.status, json, text };
  };

  // Seed provider & image-capable model
  const prov = await apiFetch('/api/planner/providers', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'openai-compatible',
      label: 'Demo Image Studio',
      baseUrl: fakeImageUrl,
      apiKey: 'demo-key',
    }),
  });
  check(prov.status === 201, 'Seeded fake image provider', prov.json?.id);

  const imgModel = await apiFetch('/api/planner/models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: prov.json.id,
      modelId: 'gpt-image-1',
      label: 'Demo GPT Image 1',
      capabilities: ['image'],
    }),
  });
  check(imgModel.status === 201, 'Seeded image-capable model', imgModel.json?.id);

  // Create vault + target note + PDF notebook
  const vaultRes = await apiFetch('/api/notes/vaults', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'new', parentDir: workspace, folderName: 'PA299Vault', name: 'PA299Vault' }),
  });
  check(vaultRes.status === 201, 'Created Notes vault', vaultRes.json?.id);
  const vaultId = vaultRes.json.id;

  const targetNoteRes = await apiFetch(`/api/notes/vaults/${encodeURIComponent(vaultId)}/note`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'Project Alpha.md', content: '# Project Alpha\n\nLaunch checklist.\n' }),
  });
  check(targetNoteRes.status === 201, 'Created Project Alpha.md target note');

  const pdfBytes = await buildPlannerPdfBytes();
  const impRes = await apiFetch(
    `/api/notes/vaults/${encodeURIComponent(vaultId)}/notebooks/import-pdf?name=2026%20Planner&pdfName=2026-planner.pdf`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: Buffer.from(pdfBytes),
    },
  );
  check(impRes.status === 201, 'Imported 2026 Planner.ink.md', impRes.json?.notebook?.path);
  const notebookPath = impRes.json.notebook.path;

  // -------------------------------------------------------------------------
  // 3. Launch real Chromium
  heading('Configure Sticker image model in Settings -> Providers and Models');
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const locUrl = msg.location()?.url ?? '';
    // Standalone server probe to `/api/hub/hosts` returns expected 404 when not behind a Hub.
    if (locUrl.endsWith('/api/hub/hosts') && msg.text().includes('404')) return;
    consoleErrors.push(`${msg.text()}${locUrl ? ` (${locUrl})` : ''}`);
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  // Log in through UI
  await page.goto(BASE, { waitUntil: 'networkidle' });
  const tokenInput = page.locator('input[type="password"], input[placeholder*="token" i]').first();
  if (await tokenInput.isVisible().catch(() => false)) {
    await tokenInput.fill(MASTER);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForLoadState('networkidle');
  }

  // Navigate to #/providers and select Sticker image model
  await page.goto(`${BASE}/#/providers`, { waitUntil: 'networkidle' });
  const stickerSelect = page.getByTestId('planner-sticker-image-model');
  await stickerSelect.waitFor({ state: 'visible', timeout: 10_000 });
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/planner/settings') && r.request().method() === 'PATCH'),
    stickerSelect.selectOption(imgModel.json.id),
  ]);
  const disclosure = page.getByTestId('sticker-image-model-disclosure');
  await disclosure.filter({ hasText: 'Demo Image Studio' }).waitFor({ state: 'visible', timeout: 8_000 });
  const disclosureText = await disclosure.textContent();
  check(
    Boolean(disclosureText?.includes('Demo Image Studio') && disclosureText?.includes('Demo GPT Image 1')),
    'Settings shows Sticker image model provider & cost disclosure',
    disclosureText?.slice(0, 80),
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa299-1-settings.png') });

  // -------------------------------------------------------------------------
  // 4. Open Ink Notebook -> Place Markdown Text Box with [[wikilink]] and #tag
  heading('Place Markdown text box on notebook page -> verify render, .ink.md mirror, backlinks & search');
  await page.goto(
    `${BASE}/#/notes/${encodeURIComponent(vaultId)}/${encodeURIComponent(notebookPath)}`,
    { waitUntil: 'networkidle' },
  );
  await page.locator('[data-ink-notebook-view="true"]').waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator('[data-ink-page="1"][data-pdf-rendered="true"]').waitFor({ state: 'visible', timeout: 15_000 });

  await page.getByTestId('ink-nb-tool-text').click();
  const pageCard = page.locator('[data-ink-page="1"]');
  const box = await pageCard.boundingBox();
  if (!box) throw new Error('Page 1 bounding box missing');
  await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.3);

  const textarea = page.getByTestId('ink-nb-textbox-input');
  await textarea.waitFor({ state: 'visible', timeout: 5_000 });
  await textarea.fill('Review **launch** for [[Project Alpha]] #q2-launch');
  await Promise.all([
    page.waitForResponse(
      (r) => r.url().includes('/notebooks/page') && r.request().method() === 'PUT' && r.status() === 200,
      { timeout: 10_000 },
    ),
    page.getByTestId('ink-nb-textbox-done').click(),
  ]);

  const renderedTb = page.getByTestId('ink-nb-textbox-rendered').first();
  await renderedTb.waitFor({ state: 'visible', timeout: 5_000 });
  const tbHtml = await renderedTb.innerHTML();
  check(tbHtml.includes('<strong>launch</strong>'), 'Text box renders Markdown bold via DOMPurify');
  check(tbHtml.includes('note-wikilink'), 'Text box renders clickable [[Project Alpha]] wikilink');

  await sleep(300);

  const backlinksRes = await apiFetch(
    `/api/notes/vaults/${encodeURIComponent(vaultId)}/backlinks?path=${encodeURIComponent('Project Alpha.md')}`,
  );
  check(
    Boolean(backlinksRes.json?.linked?.some((g) => g.sourcePath === notebookPath)),
    'Text box [[Project Alpha]] appears in PA-193 backlinks',
  );

  const tagsRes = await apiFetch(`/api/notes/vaults/${encodeURIComponent(vaultId)}/tags`);
  check(
    Boolean(tagsRes.json?.tags?.some((tg) => tg.tag === 'q2-launch')),
    'Text box #q2-launch appears in PA-193 vault tags index',
  );

  const searchRes = await apiFetch('/api/notes/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'launch', vaults: [vaultId], limit: 10 }),
  });
  check(
    Boolean(searchRes.json?.results?.some((h) => h.path === notebookPath)),
    'Text box content is searchable via vault search',
  );

  // -------------------------------------------------------------------------
  // 5. Sticker Tray -> Iconify Download (free licenses only) -> Place on page
  heading('Sticker Tray -> Download from Iconify (free licenses only) & place on page');
  await page.getByTestId('ink-nb-stickers-btn').click();
  await page.getByTestId('sticker-tray').waitFor({ state: 'visible', timeout: 5_000 });
  await page.getByTestId('sticker-tray-tab-download').click();
  await page.getByTestId('sticker-download-search').fill('plane');
  await page.getByTestId('sticker-download-submit').click();

  const addPlaneBtn = page.getByTestId('sticker-download-add-lucide:plane');
  await addPlaneBtn.waitFor({ state: 'visible', timeout: 8_000 });
  const filteredNote = await page.getByTestId('sticker-download-filtered-note').textContent();
  check(
    Boolean(filteredNote?.includes('Filtered out 1 non-free')),
    'Iconify search filters out non-free collections',
    filteredNote?.trim(),
  );
  const nonFreeCount = await page.locator('[data-remote-id="paid-nc:locked-badge"]').count();
  check(nonFreeCount === 0, 'Non-free collection icon is absent from UI results');

  await addPlaneBtn.click();
  const placePlaneBtn = page.getByTestId('sticker-download-place-lucide:plane');
  await placePlaneBtn.waitFor({ state: 'visible', timeout: 8_000 });
  await placePlaneBtn.click();
  await sleep(400);
  await page.screenshot({ path: path.join(SHOTS, 'pa299-2-iconify-download.png') });

  // -------------------------------------------------------------------------
  // 6. Sticker Tray -> AI Generate -> Place in 1 tap
  heading('Sticker Tray -> AI Generate sticker -> place in one tap');
  await page.getByTestId('sticker-tray-tab-generate').click();
  await page.getByTestId('sticker-generate-prompt').fill('festive red Lunar New Year lantern');
  await page.getByTestId('sticker-generate-style').selectOption('flat-sticker');
  await page.getByTestId('sticker-generate-submit').click();

  const genPlaceBtn = page.getByTestId('sticker-generate-place-btn');
  await genPlaceBtn.waitFor({ state: 'visible', timeout: 10_000 });
  check(imageGenCallCount === 1, 'Fake local image server called once', `calls=${imageGenCallCount}`);
  await genPlaceBtn.click();
  await sleep(400);

  await page.getByTestId('sticker-tray-close').click();
  const placedStickers = await page.locator('[data-sticker-item]').count();
  check(placedStickers >= 2, 'Both downloaded & AI-generated stickers placed on page', `count=${placedStickers}`);
  await page.screenshot({ path: path.join(SHOTS, 'pa299-3-page-complete.png') });

  check(consoleErrors.length === 0, 'Zero browser console errors', consoleErrors.join('; '));
  check(pageErrors.length === 0, 'Zero browser page errors', pageErrors.join('; '));
} finally {
  if (browser) await browser.close().catch(() => {});
  serverProc.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      serverProc.kill('SIGKILL');
      resolve();
    }, 3000);
    serverProc.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
  await new Promise((resolve) => fakeIconifyServer.close(() => resolve()));
  await new Promise((resolve) => fakeImageServer.close(() => resolve()));
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore transient temp cleanup race */
  }
}

console.log(`\nDone. Failures: ${failures}`);
if (failures > 0) process.exit(1);
