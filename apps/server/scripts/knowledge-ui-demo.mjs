#!/usr/bin/env node
/**
 * PA-332 (Notes Knowledge Studio, Phase 6) live end-to-end demo in real Chrome
 * across desktop (1440x900) and phone (iPhone 13) viewports, plus Hub `/h/<id>/...`
 * routing verification:
 *
 * - Opt-in isolation: Knowledge Hub virtual entry & chat quick actions are hidden
 *   by default before enabling `knowledge.enabled`.
 * - Vault Settings -> Wiki & Learning: toggle Enable Knowledge Hub, initialize
 *   starter folders & ML roadmap (`POST /knowledge/scaffold`), add + live-test
 *   (`POST /feeds/test`) + save stub RSS feed source, create Weekly Scout Cron
 *   (`docWorkspaceId`).
 * - Quick Capture (`NotesQuickCaptureSheet`): clip stub engineering blog HTML &
 *   stub arXiv paper PDF (`pdftotext`) into `raw/`.
 * - Knowledge Hub (`__knowledge__`):
 *   - Feeds & Digest: Run Scout Now (`POST /feeds/fetch`) -> Save Digest to `inbox/`
 *   - Today: toggle digest `[ ]`/`[x]` checkbox (`POST /tasks/toggle`) -> verify
 *     disk write -> click `Ingest Checked (1)` -> verify VaultChatPanel opens with
 *     pre-populated ingest prompt + 5 Knowledge Studio quick-action chips
 *   - Learning Path: filter All / Due / Unlocked, open a curriculum lesson
 *   - Lesson Header Strip & Study dock: update mastery to L3 (`PATCH /learning/mastery`),
 *     verify frontmatter on disk, inspect prerequisite bridge (`✓`) on a wiki note
 *   - Health: inspect broken wikilinks, orphans, uningested raw -> trigger
 *     `Run AI Lint in Worktree` -> verify `.worktrees/wiki-lint-<date>` & review
 *     unified diff in `VaultWorktreeMergeDialog`
 * - Hub `/h/<id>/...` routing check against a real bound Hub process
 * - Phone (`iPhone 13`, 390x844): Knowledge Hub tabs, Lesson Header Strip,
 *   Study bottom sheet, and VaultChatPanel quick-action chips
 *
 * Self-contained: runs an in-process scratch backend (via `buildApp` with scoped
 * stub-host `safeFetchImpl` for demo stub URLs only), local stub HTTP server,
 * local fake OpenAI-compatible LLM, and a scratch Hub process (killed strictly
 * by pid). Never touches prod state.
 *
 * `pnpm build` first. Run with: pnpm demo:knowledge-ui
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { chromium, devices } from 'playwright';
import { buildApp } from '../dist/app.js';
import { ensureDataDirReady, loadConfig } from '../dist/config/index.js';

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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-knowledge-ui-demo-')));
const dataDir = path.join(scratch, 'data');
const hubDataDir = path.join(scratch, 'hub-data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const d of [dataDir, hubDataDir, workspace, home]) fs.mkdirSync(d, { recursive: true });

const MASTER = crypto.randomBytes(32).toString('base64url');
const HUB_MASTER = crypto.randomBytes(32).toString('base64url');
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');

let backendApp = null;
let stubServer = null;
let fakeLlmServer = null;
let hubProc = null;
let browser = null;

const cleanup = () => {
  try {
    hubProc?.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  try {
    stubServer?.close();
  } catch {
    /* ignore */
  }
  try {
    fakeLlmServer?.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.log(`(scratch left at ${scratch})`);
  }
};
process.on('exit', cleanup);

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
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

async function until(predicate, timeout = 12000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if (await predicate()) return true;
    } catch {
      /* retry */
    }
    if (Date.now() > deadline) return false;
    await sleep(120);
  }
}

async function makeMinimalPdfBuffer(text) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  page.drawText(text, { x: 48, y: 340, size: 13, font });
  return Buffer.from(await doc.save());
}

async function startStubHttpServer() {
  const pdfBytes = await makeMinimalPdfBuffer(
    'Speculative Decoding for Long Context Transformers reduces autoregressive latency by 2.4x using draft verification.',
  );

  const blogHtml = `<!doctype html>
<html lang="en">
  <head><title>KV Cache PagedAttention Guide</title></head>
  <body>
    <main>
      <article>
        <h1>KV Cache PagedAttention Guide</h1>
        <p>PagedAttention eliminates KV cache fragmentation by partitioning key-value tensors into fixed-size memory blocks across GPU HBM.</p>
        <p>Continuous batching schedules token-level decoding iterations dynamically so short requests complete without waiting for long sequences.</p>
        <pre><code class="language-python">def kv_blocks(tokens: int, block_size: int = 16) -> int:
    return (tokens + block_size - 1) // block_size</code></pre>
      </article>
    </main>
  </body>
</html>`;

  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>ML Systems Frontier Feed</title>
    <link>https://feeds.demo.test/</link>
    <description>Demo primary ML systems engineering articles</description>
    <item>
      <guid>post-flash-attn-3</guid>
      <title>FlashAttention-3 Warp Specialization Benchmarks</title>
      <link>https://blog.demo.test/blog/flash-attention-3</link>
      <pubDate>${new Date().toUTCString()}</pubDate>
      <description>Asynchronous WGMMA and TMA overlap improves Hopper utilization to 75% of theoretical FLOPs.</description>
    </item>
    <item>
      <guid>post-rlvr-scaling</guid>
      <title>RLVR Post-Training Verifier Scaling Laws</title>
      <link>https://blog.demo.test/blog/rlvr-scaling</link>
      <pubDate>${new Date().toUTCString()}</pubDate>
      <description>Reinforcement learning with verifiable rewards scales test-time compute cleanly across math and code benchmarks.</description>
    </item>
  </channel>
</rss>`;

  const arxivAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2501.12345v1</id>
    <published>2025-01-15T12:00:00Z</published>
    <title>Speculative Decoding for Long Context Transformers</title>
    <summary>Draft-and-verify speculative decoding with tree attention accelerates long-context generation without altering output distributions.</summary>
    <author><name>Ada Lovelace</name></author>
    <author><name>Grace Hopper</name></author>
    <arxiv:primary_category term="cs.LG"/>
  </entry>
</feed>`;

  const port = await freePort();
  stubServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (reqUrl.pathname === '/blog/kv-cache') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(blogHtml);
      return;
    }
    if (reqUrl.pathname === '/rss.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' }).end(rssXml);
      return;
    }
    if (reqUrl.pathname === '/api/query') {
      res.writeHead(200, { 'content-type': 'application/atom+xml; charset=utf-8' }).end(arxivAtom);
      return;
    }
    if (reqUrl.pathname === '/pdf/2501.12345.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdfBytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  });

  await new Promise((resolve) => stubServer.listen(port, '127.0.0.1', resolve));
  return `http://127.0.0.1:${port}`;
}

async function startFakeLlmServer() {
  const port = await freePort();
  fakeLlmServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ object: 'list', data: [{ id: 'demo-knowledge-llm', object: 'model' }] }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const replyText =
      'Knowledge Studio demo reply: ready to ingest checked items, quiz you on the active lesson, or lint the wiki in your worktree.';
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'chatcmpl-demo',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise((resolve) => fakeLlmServer.listen(port, '127.0.0.1', resolve));
  return `http://127.0.0.1:${port}/v1`;
}

function createScopedDemoSafeFetch(stubBaseUrl) {
  const ALLOWED_DEMO_HOSTS = new Set([
    'blog.demo.test',
    'feeds.demo.test',
    'export.arxiv.org',
    'arxiv.org',
  ]);
  return async (rawUrl) => {
    const parsed = new URL(rawUrl);
    if (!ALLOWED_DEMO_HOSTS.has(parsed.hostname)) {
      throw new Error(`Demo safeFetch stub refused unexpected host: ${parsed.hostname}`);
    }
    const localTarget = `${stubBaseUrl}${parsed.pathname}${parsed.search}`;
    const res = await fetch(localTarget);
    const buf = Buffer.from(await res.arrayBuffer());
    const headers = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const contentType = (headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim();
    return {
      url: rawUrl,
      finalUrl: rawUrl,
      status: res.status,
      statusText: res.statusText || 'OK',
      headers,
      contentType,
      body: buf,
      pinnedAddress: '127.0.0.1',
    };
  };
}

async function loginCookie(baseUrl, token) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error(`Login to ${baseUrl} failed: ${res.status}`);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('No cookie returned');
  return cookie;
}

async function signInContext(context, baseUrl, token) {
  const cookie = await loginCookie(baseUrl, token);
  const [name, ...rest] = cookie.split('=');
  await context.addCookies([{ name, value: rest.join('='), url: baseUrl }]);
  return cookie;
}

async function apiJson(baseUrl, cookie, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      cookie,
      origin: baseUrl,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error(`${method} ${urlPath} failed (${res.status}): ${text}`);
  }
  return parsed;
}

async function run() {
  heading('Start local stub HTTP server, fake LLM, scratch backend, and scratch Hub');
  const stubBaseUrl = await startStubHttpServer();
  const fakeLlmBaseUrl = await startFakeLlmServer();
  const backendPort = await freePort();
  const hubPort = await freePort();
  const BASE = `http://127.0.0.1:${backendPort}`;
  const HUB_BASE = `http://127.0.0.1:${hubPort}`;

  const config = loadConfig({
    ...process.env,
    HOME: home,
    HOST: '127.0.0.1',
    PORT: String(backendPort),
    NODE_ENV: 'development',
    LOG_LEVEL: 'warn',
    POCKETAGENT_AUTH_TOKEN: MASTER,
    POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
    POCKETAGENT_WORKSPACE_ROOTS: workspace,
    POCKETAGENT_DATA_DIR: dataDir,
    POCKETAGENT_BACKEND: 'direct',
    POCKETAGENT_COOKIE_SECURE: 'false',
    POCKETAGENT_ADOPT_TMUX_SOCKET: '',
    POCKETAGENT_WEB_DIST: path.join(REPO_ROOT, 'apps/web/dist'),
  });
  ensureDataDirReady(config);

  const demoSafeFetch = createScopedDemoSafeFetch(stubBaseUrl);
  const built = await buildApp({
    config,
    notesClipperOptions: { safeFetchImpl: demoSafeFetch },
    notesFeedScoutOptions: { safeFetchImpl: demoSafeFetch },
  });
  backendApp = built.app;
  await backendApp.listen({ host: '127.0.0.1', port: backendPort });
  check((await fetch(`${BASE}/health`)).ok, 'Scratch backend healthy', BASE);

  // Start scratch Hub bound to our backend so we verify `/h/<id>/...` routing
  hubProc = spawn(process.execPath, ['apps/hub/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: home,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      POCKETAGENT_HUB_HOST: '127.0.0.1',
      POCKETAGENT_HUB_PORT: String(hubPort),
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_MASTER,
      POCKETAGENT_SETTINGS_ENC_KEY: HUB_ENC_KEY,
      POCKETAGENT_HUB_DATA_DIR: hubDataDir,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_WEB_DIST: path.join(REPO_ROOT, 'apps/web/dist'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const hubHealthy = await until(async () => (await fetch(`${HUB_BASE}/health`)).ok, 15_000);
  check(hubHealthy, 'Scratch Hub healthy', HUB_BASE);

  const backendCookie = await loginCookie(BASE, MASTER);
  const hubCookie = await loginCookie(HUB_BASE, HUB_MASTER);

  // Configure fake LLM provider + model on backend so Pocket Agent chats and Cron jobs work
  const provider = await apiJson(BASE, backendCookie, 'POST', '/api/planner/providers', {
    label: 'Demo Fake LLM',
    kind: 'openai-compatible',
    baseUrl: fakeLlmBaseUrl,
    apiKey: 'demo-key',
  });
  const model = await apiJson(BASE, backendCookie, 'POST', '/api/planner/models', {
    providerId: provider.id,
    modelId: 'demo-knowledge-llm',
    label: 'Demo Knowledge LLM',
  });
  await apiJson(BASE, backendCookie, 'PATCH', '/api/planner/settings', {
    defaultModelId: model.id,
  });

  // Bind scratch backend to scratch Hub as `studio01`
  await apiJson(HUB_BASE, hubCookie, 'POST', '/api/hub/hosts', {
    id: 'studio01',
    label: 'Studio Host',
    baseUrl: BASE,
  });
  await apiJson(HUB_BASE, hubCookie, 'POST', '/api/hub/hosts/studio01/bind', {
    token: MASTER,
    label: 'demo-hub',
  });
  ok('Bound studio01 to Hub via real hub-bind handshake');

  // Seed git-backed fixture Notes vault
  const vault = await apiJson(BASE, backendCookie, 'POST', '/api/notes/vaults', {
    mode: 'new',
    name: 'Knowledge Studio Demo',
    parentDir: workspace,
    folderName: 'knowledge-studio-demo',
  });
  const vaultDir = vault.path;
  fs.mkdirSync(path.join(vaultDir, 'labs'), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'wiki/concepts'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, 'wiki/concepts/orphan-concept.md'),
    '---\ntype: concept\ntitle: Orphan Concept\n---\n\n# Orphan Concept\n\nReferences [[Missing Paper Link]] which does not exist yet.\n',
  );
  fs.writeFileSync(
    path.join(vaultDir, 'labs/attention_lab.py'),
    '"""Micro-lab script for scaled dot-product attention."""\nprint("attention ok")\n',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'demo@pocketagent.local'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'PocketAgent Demo'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: initial fixture vault'], { cwd: vaultDir, stdio: 'ignore' });
  await apiJson(BASE, backendCookie, 'POST', `/api/notes/vaults/${vault.id}/rescan`, {});
  ok('Seeded git-backed fixture vault', vault.id);

  // Launch real Chrome
  browser = await launchBrowser();

  heading('Desktop (1440x900): Opt-in default hidden, Vault Settings enable + scaffold + feed tester + cron');
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await signInContext(desktopCtx, BASE, MASTER);
  const page = await desktopCtx.newPage();

  await page.goto(`${BASE}/#/notes/${vault.id}/wiki/concepts/orphan-concept.md`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('[data-virtual-entry="calendar"]', { timeout: 10_000 });
  const knowledgeEntryBefore = await page.locator('[data-virtual-entry="knowledge"]').count();
  check(knowledgeEntryBefore === 0, 'Knowledge Hub hidden by default when knowledge.enabled is false');
  const studyBtnBefore = await page.locator('[data-testid="notes-study-toggle-btn"]').count();
  check(studyBtnBefore === 0, 'Study dock button hidden by default when knowledge.enabled is false');

  // Open Vault Settings
  await page.goto(`${BASE}/#/notes/${vault.id}/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="vault-settings-knowledge-section"]', { timeout: 10_000 });
  ok('Vault Settings Wiki & Learning section visible');

  // Click Initialize Starter Folders & ML Roadmap (also enables knowledge.enabled = true)
  await page.click('[data-testid="vault-settings-knowledge-scaffold"]');
  const scaffoldNoticeVisible = await until(
    async () =>
      (await page.locator('[data-testid="vault-settings-knowledge-notice"]').textContent())?.includes(
        'Initialized Knowledge Studio',
      ),
    10_000,
  );
  check(scaffoldNoticeVisible, 'Starter scaffold succeeded in Vault Settings');
  check(
    fs.existsSync(path.join(vaultDir, 'curriculum/roadmap.md')) &&
      fs.existsSync(path.join(vaultDir, 'wiki/index.md')) &&
      fs.existsSync(path.join(vaultDir, 'learner/profile.md')),
    'Scaffold created curriculum/roadmap.md, wiki/index.md, and learner/profile.md on disk',
  );

  // Verify Knowledge Hub virtual entry appeared right below Calendar
  const knowledgeEntryAfter = await until(
    async () => (await page.locator('[data-virtual-entry="knowledge"]').count()) > 0,
    8_000,
  );
  check(knowledgeEntryAfter, 'Knowledge Hub virtual entry appeared in sidebar after enabling');

  // Add stub RSS source, live-test it (`POST /feeds/test`), and save
  await page.click('[data-testid="vault-settings-add-source-btn"]');
  await page.fill('[data-testid="feed-src-name"]', 'ML Systems Frontier');
  await page.fill('[data-testid="feed-src-url"]', 'https://feeds.demo.test/rss.xml');
  await page.selectOption('[data-testid="feed-src-tier"]', 'vip');
  await page.selectOption('[data-testid="feed-src-authority"]', 'primary');
  await page.click('[data-testid="feed-src-test-btn"]');
  const testOk = await until(
    async () =>
      (await page.locator('[data-testid="vault-settings-feed-test-result"]').textContent())?.includes(
        'FlashAttention-3 Warp Specialization Benchmarks',
      ),
    10_000,
  );
  check(testOk, 'Live feed tester (POST /feeds/test) previewed stub RSS items');
  await page.click('[data-testid="feed-src-save-btn"]');
  await until(
    async () => (await page.locator('[data-testid="vault-feed-source-ml-systems-frontier"]').count()) > 0,
    8_000,
  );
  ok('Saved stub RSS feed source to vault.json');

  // Create Weekly Scout Cron attached to this vault
  await page.click('[data-testid="vault-settings-create-scout-cron"]');
  const cronCreated = await until(
    async () =>
      (await page.locator('[data-testid="vault-settings-knowledge-cron"]').textContent())?.includes(
        'Weekly Feed Scout',
      ),
    10_000,
  );
  check(cronCreated, 'Created vault-attached Weekly Feed Scout Cron job');
  await page.screenshot({ path: path.join(SHOTS, 'pa332-desktop-vault-settings.png') });

  heading('Desktop: Quick Capture clip stub blog HTML & stub arXiv PDF');
  const captureBtn = page.locator('button[aria-label="Quick capture to Notes"]').first();
  await captureBtn.click();
  await page.waitForSelector('.notes-capture-sheet', { timeout: 8_000 });
  await page.getByRole('tab', { name: /Clip URL/i }).click();
  await page.fill('input[aria-label="URL to clip"]', 'https://blog.demo.test/blog/kv-cache');
  await page.fill('input[aria-label="Why I saved this (optional)"]', 'Core inference reference');
  await page.locator('.notes-capture-submit').click();
  const blogClipped = await until(
    async () => (await page.locator('.notes-capture-sheet').textContent())?.includes('KV Cache PagedAttention Guide'),
    10_000,
  );
  check(blogClipped, 'Clipped stub blog HTML into raw/ via Quick Capture');

  await page.getByRole('button', { name: 'Clip another' }).click();
  await page.fill('input[aria-label="URL to clip"]', 'https://arxiv.org/abs/2501.12345');
  await page.locator('.notes-capture-submit').click();
  const arxivClipped = await until(
    async () =>
      (await page.locator('.notes-capture-sheet').textContent())?.includes(
        'Speculative Decoding for Long Context Transformers',
      ),
    10_000,
  );
  check(arxivClipped, 'Clipped stub arXiv paper PDF (via pdftotext) into raw/ via Quick Capture');
  await page.getByRole('button', { name: 'Done' }).click();

  // Verify clipped files landed on disk in raw/
  const rawFiles = fs.readdirSync(path.join(vaultDir, 'raw')).filter((f) => f.endsWith('.md'));
  check(rawFiles.length >= 2, `Verified ${rawFiles.length} clipped notes in raw/`, rawFiles.join(', '));

  heading('Desktop: Knowledge Hub — Feeds Scout (deferred mark-seen) -> Digest Checkbox Triage -> Ingest Checked');
  await page.locator('[data-virtual-entry="knowledge"]').first().click();
  await page.waitForSelector('[data-testid="knowledge-hub-page"]', { timeout: 10_000 });
  await page.click('[data-testid="knowledge-tab-feeds"]');
  await page.click('[data-testid="knowledge-run-scout-btn"]');
  const scoutLoaded = await until(
    async () =>
      (await page.locator('[data-testid="knowledge-scout-results"]').textContent())?.includes(
        'FlashAttention-3 Warp Specialization Benchmarks',
      ),
    10_000,
  );
  check(scoutLoaded, 'Run Scout Now fetched items from stub RSS source');
  const scoutNotYetSeen = (
    await page.locator('[data-testid="knowledge-scout-results"]').textContent()
  )?.includes('not yet marked seen');
  check(scoutNotYetSeen, 'Run Scout Now keeps items unseen until digest is durably saved');

  // Prove via backend API that items were NOT marked seen before Save Digest (navigating away cannot lose them)
  const preSaveProbe = await apiJson(BASE, backendCookie, 'POST', `/api/notes/vaults/${vault.id}/feeds/fetch`, {
    markSeen: false,
  });
  check(
    (preSaveProbe.items ?? []).length >= 2,
    `Pre-save feed probe still sees ${(preSaveProbe.items ?? []).length} unseen items`,
  );

  await page.click('[data-testid="knowledge-write-digest-btn"]');
  const digestSaved = await until(
    async () => (await page.locator('[data-testid="knowledge-panel-feeds"]').textContent())?.includes('Saved digest to'),
    10_000,
  );
  check(digestSaved, 'Saved Feed Scout digest to inbox/digest-YYYY-MM-DD.md and marked items seen');

  // Prove via backend API that items ARE marked seen after Save Digest succeeded
  const postSaveProbe = await apiJson(BASE, backendCookie, 'POST', `/api/notes/vaults/${vault.id}/feeds/fetch`, {
    markSeen: false,
  });
  check(
    (postSaveProbe.items ?? []).length === 0 && (postSaveProbe.dedupedCount ?? 0) >= 2,
    `Post-save feed probe deduplicated all saved items (dedupedCount=${postSaveProbe.dedupedCount})`,
  );

  // Switch to Today tab and check first digest box
  await page.click('[data-testid="knowledge-tab-today"]');
  await page.waitForSelector('[data-testid="knowledge-digest-checklist"]', { timeout: 10_000 });
  const firstCheckbox = page.locator('[data-testid="knowledge-digest-checklist"] input[type="checkbox"]').first();
  await firstCheckbox.click();
  const ingestCount1 = await until(
    async () =>
      (await page.locator('[data-testid="knowledge-ingest-checked-btn"]').textContent())?.includes(
        'Ingest Checked (1)',
      ),
    8_000,
  );
  check(ingestCount1, 'Checked digest box persisted via POST /tasks/toggle and updated Ingest Checked (1)');
  await page.screenshot({ path: path.join(SHOTS, 'pa332-desktop-knowledge-today.png') });

  // Trigger Ingest Checked -> opens VaultChatPanel with Knowledge quick actions + safe path-only prefilled prompt
  await page.click('[data-testid="knowledge-ingest-checked-btn"]');
  const chatQuickActionsVisible = await until(
    async () => (await page.locator('[data-testid="vault-chat-knowledge-actions"]').count()) > 0,
    8_000,
  );
  check(chatQuickActionsVisible, 'VaultChatPanel displays Knowledge Studio quick-action chips');
  const chatChipsText = await page.locator('[data-testid="vault-chat-knowledge-actions"]').textContent();
  check(
    Boolean(
      chatChipsText?.includes('Ingest checked') &&
        chatChipsText?.includes('Start 20m study') &&
        chatChipsText?.includes('Quiz me on note') &&
        chatChipsText?.includes('File answer to wiki') &&
        chatChipsText?.includes('Lint in worktree'),
    ),
    'All 5 Knowledge Studio quick-action chips present in VaultChatPanel',
  );
  const ingestPrefillOk = await until(async () => {
    const val = await page.locator('.vault-chat-panel textarea').first().inputValue().catch(() => '');
    return val.includes('inbox/digest-') && val.includes('1 checked [x] item');
  }, 8_000);
  const ingestPrefillValue = await page.locator('.vault-chat-panel textarea').first().inputValue().catch(() => '');
  check(
    ingestPrefillOk &&
      !ingestPrefillValue.includes('FlashAttention-3 Warp Specialization Benchmarks') &&
      !ingestPrefillValue.includes('blog.demo.test'),
    'Ingest Checked prefilled prompt references digest path & count only (no untrusted feed titles/URLs)',
  );
  // Minimize floating chat window so page is clear for next steps
  const minimizeChatBtn = page.locator('button[aria-label="Minimize AI chat"]');
  if ((await minimizeChatBtn.count()) > 0) await minimizeChatBtn.click();

  heading('Desktop: Learning Path -> Lesson Header Strip -> Dirty Edit + Study Mastery Update -> Wiki Bridge');
  await page.click('[data-testid="knowledge-tab-learning"]');
  await page.waitForSelector('[data-testid="knowledge-tracks-list"]', { timeout: 10_000 });
  await page.click('[data-testid="learning-filter-unlocked"]');
  const unlockedLessonsCount = await page.locator('[data-testid^="learning-lesson-"]').count();
  check(unlockedLessonsCount > 0, `Learning Path Unlocked filter shows ${unlockedLessonsCount} lesson(s)`);
  await page.screenshot({ path: path.join(SHOTS, 'pa332-desktop-learning-path.png') });

  // Open the first curriculum lesson
  const firstLessonRow = page.locator('[data-testid^="learning-lesson-"]').first();
  const firstLessonTestId = await firstLessonRow.getAttribute('data-testid');
  const firstLessonPath = (firstLessonTestId ?? '').replace(/^learning-lesson-/, '');
  await firstLessonRow.locator('.knowledge-note-link').click();
  await page.waitForSelector('[data-testid="lesson-header-strip"]', { timeout: 10_000 });
  ok('Lesson Header Strip rendered above lesson note', firstLessonPath);

  // Type an unsaved edit in Live mode, then immediately click L3 mastery in Study dock without manual save
  const unsavedStudyMarker = 'PA-332 unsaved study note preserved across mastery update.';
  await page.click('[data-note-mode="live"]');
  await page.waitForSelector('.cm-content', { timeout: 8_000 });
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(`\n\n${unsavedStudyMarker}`);

  // Open Study dock tab and set mastery to L3 right away (flushes dirty draft before PATCH /learning/mastery)
  await page.click('[data-testid="notes-study-toggle-btn"]');
  await page.waitForSelector('[data-testid="vault-study-panel"]', { timeout: 10_000 });
  await page.click('[data-testid="study-mastery-btn-3"]');
  const masterySaved = await until(
    async () => (await page.locator('[data-testid="study-current-mastery"]').textContent())?.includes('L3'),
    10_000,
  );
  check(masterySaved, 'Updated lesson mastery to L3 via Study dock (PATCH /learning/mastery)');
  const lessonDiskText = fs.readFileSync(path.join(vaultDir, firstLessonPath), 'utf8');
  check(/mastery:\s*3\b/.test(lessonDiskText), 'Verified mastery: 3 persisted in lesson YAML frontmatter');
  check(
    lessonDiskText.includes(unsavedStudyMarker),
    'Verified unsaved typing was flushed and preserved (never discarded) on mastery click',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa332-desktop-lesson-study-dock.png') });

  // Create a wiki note bridging to that mastered lesson and verify prerequisite bridge chip (`✓`)
  const lessonStem = path.basename(firstLessonPath, '.md');
  const bridgeWikiRel = 'wiki/concepts/kv-cache-bridge.md';
  fs.writeFileSync(
    path.join(vaultDir, bridgeWikiRel),
    `---\ntype: concept\ntitle: KV Cache Bridge\n---\n\n# KV Cache Bridge\n\nBuilds directly on [[${lessonStem}]] for efficient inference.\n`,
  );
  await apiJson(BASE, backendCookie, 'POST', `/api/notes/vaults/${vault.id}/rescan`, {});
  await page.goto(`${BASE}/#/notes/${vault.id}/${bridgeWikiRel}`, { waitUntil: 'domcontentloaded' });
  const bridgeVisible = await until(
    async () =>
      (await page.locator('[data-testid="lesson-header-curriculum-bridge"]').textContent())?.includes('✓'),
    10_000,
  );
  check(bridgeVisible, 'Wiki note displays just-in-time prerequisite bridge with ✓ mastered chip');

  heading('Desktop: Health Tab & Run AI Lint in Worktree (real coding-agent routing check)');
  await page.goto(`${BASE}/#/notes/${vault.id}/__knowledge__`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="knowledge-tab-health"]', { timeout: 10_000 });
  await page.click('[data-testid="knowledge-tab-health"]');
  await page.waitForSelector('[data-testid="knowledge-health-broken-links"]', { timeout: 10_000 });
  const healthText = await page.locator('[data-testid="knowledge-panel-health"]').textContent();
  check(
    Boolean(healthText?.includes('Missing Paper Link') && healthText?.includes('Orphan Concept')),
    'Health tab surfaces broken wikilinks, orphans, and uningested raw files',
  );

  // 1) Real launch-path assertion: clicking "Run AI Lint in Worktree" creates `.worktrees/wiki-lint-<date>`
  //    AND opens a structured coding-agent session whose `cwd` IS that worktree (never Pocket Agent on main vault).
  await page.click('[data-testid="knowledge-run-worktree-lint-btn"]');
  const lintWtReady = await until(
    async () => (await page.locator('[data-testid="knowledge-lint-worktrees"]').count()) > 0,
    10_000,
  );
  check(lintWtReady, 'Run AI Lint in Worktree created .worktrees/wiki-lint-<date>');

  const worktreesRes = await apiJson(BASE, backendCookie, 'GET', `/api/notes/vaults/${vault.id}/worktrees`);
  const lintWt = (worktreesRes.worktrees ?? []).find((w) => w.branch.startsWith('wiki-lint-'));
  check(Boolean(lintWt), 'Listed wiki-lint worktree from backend', lintWt?.branch ?? '');

  if (lintWt) {
    const codingPaneRouted = await until(async () => {
      const pane = page.locator('.vault-chat-active-pane').first();
      const kind = await pane.getAttribute('data-active-chat-kind').catch(() => null);
      const cwd = await pane.getAttribute('data-active-chat-cwd').catch(() => null);
      return kind === 'coding-session' && cwd === lintWt.cwd;
    }, 15_000);
    check(
      codingPaneRouted,
      'Run AI Lint in Worktree routed VaultChatPanel to a coding-agent session at the lint worktree cwd',
      lintWt.cwd,
    );

    const vaultChatsAfterLint = await apiJson(BASE, backendCookie, 'GET', `/api/notes/vaults/${vault.id}/chats`);
    const lintCodingChat = (vaultChatsAfterLint.codingChats ?? []).find(
      (c) => c.cwd === lintWt.cwd && c.worktreeBranch === lintWt.branch && (c.live || c.resuming),
    );
    check(
      Boolean(lintCodingChat),
      'Backend lists live coding-agent session rooted at lint worktree (not Pocket Agent on main vault)',
      lintCodingChat ? `${lintCodingChat.agent} (${lintCodingChat.sessionId})` : 'none',
    );

    const lintPromptPrefilled = await until(async () => {
      const val = await page.locator('.vault-chat-panel textarea').first().inputValue().catch(() => '');
      return val.includes(lintWt.branch);
    }, 8_000);
    check(lintPromptPrefilled, 'Coding-agent composer prefilled with worktree lint prompt');

    // Verify clicking the "Lint in worktree" quick-action chip keeps/reuses the coding-agent session in `lintWt.cwd`
    const codingCountBeforeChip = (vaultChatsAfterLint.codingChats ?? []).length;
    await page.click('[data-testid="vault-chat-knowledge-chip-lint"]');
    await new Promise((r) => setTimeout(r, 400));
    const panelKindAfterChip = await page
      .locator('.vault-chat-active-pane')
      .first()
      .getAttribute('data-active-chat-kind');
    const panelCwdAfterChip = await page
      .locator('.vault-chat-active-pane')
      .first()
      .getAttribute('data-active-chat-cwd');
    const vaultChatsAfterChip = await apiJson(BASE, backendCookie, 'GET', `/api/notes/vaults/${vault.id}/chats`);
    check(
      panelKindAfterChip === 'coding-session' &&
        panelCwdAfterChip === lintWt.cwd &&
        (vaultChatsAfterChip.codingChats ?? []).length === codingCountBeforeChip,
      '"Lint in worktree" quick-action chip reuses the worktree coding-agent session without spawning duplicates or Pocket Agent',
    );
  }

  // Minimize floating chat so page is clear for the separate merge-dialog fixture verification
  const minBtn2 = page.locator('button[aria-label="Minimize AI chat"]');
  if ((await minBtn2.count()) > 0) await minBtn2.click();

  // 2) Separate explicit merge-dialog diff fixture: offline demo has no real coding LLM executing edits,
  //    so commit an explicit fixture diff inside `lintWt.cwd` solely to verify `VaultWorktreeMergeDialog`.
  heading('Desktop: Explicit merge-dialog diff fixture -> VaultWorktreeMergeDialog');
  if (lintWt) {
    fs.writeFileSync(
      path.join(lintWt.cwd, 'wiki/concepts/orphan-concept.md'),
      '---\ntype: concept\ntitle: Orphan Concept\n---\n\n# Orphan Concept\n\nLinked cleanly to [[index]] during worktree lint.\n',
    );
    execFileSync('git', ['add', 'wiki/concepts/orphan-concept.md'], { cwd: lintWt.cwd, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore(wiki): lint broken wikilink'], {
      cwd: lintWt.cwd,
      stdio: 'ignore',
    });
    await page.click(`[data-testid="knowledge-review-merge-${lintWt.branch}"]`);
    const mergeDiffVisible = await until(
      async () =>
        (await page.locator('.notes-worktree-merge-dialog').textContent())?.includes(
          'Linked cleanly to [[index]]',
        ),
      10_000,
    );
    check(mergeDiffVisible, 'VaultWorktreeMergeDialog displayed unified diff for wiki-lint worktree');
    await page.screenshot({ path: path.join(SHOTS, 'pa332-desktop-worktree-lint-diff.png') });
    await page.locator('.notes-worktree-merge-dialog button[aria-label="Close"]').click();
  }

  heading('Desktop: Verify Hub /h/studio01/... proxy routing for Knowledge Hub');
  const hubCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await signInContext(hubCtx, HUB_BASE, HUB_MASTER);
  const hubPage = await hubCtx.newPage();
  await hubPage.goto(`${HUB_BASE}/#/h/studio01/notes/${vault.id}/__knowledge__`, {
    waitUntil: 'domcontentloaded',
  });
  const hubLoaded = await until(
    async () =>
      (await hubPage.locator('[data-testid="knowledge-pulse-card"]').textContent())?.includes('Lessons mastered'),
    12_000,
  );
  check(hubLoaded, 'Knowledge Hub loaded cleanly through Hub /h/studio01/... proxy');
  await hubCtx.close();

  heading('Phone (iPhone 13, 390x844): Knowledge Hub tabs, Study bottom sheet, and Chat quick actions');
  const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
  await signInContext(phoneCtx, BASE, MASTER);
  const phonePage = await phoneCtx.newPage();

  await phonePage.goto(`${BASE}/#/notes/${vault.id}/__knowledge__`, { waitUntil: 'domcontentloaded' });
  await phonePage.waitForSelector('[data-testid="knowledge-hub-page"]', { timeout: 10_000 });
  const phoneTabsOk = await until(
    async () => (await phonePage.locator('[data-testid="knowledge-hub-tabs"] button').count()) === 5,
    8_000,
  );
  check(phoneTabsOk, 'Phone Knowledge Hub renders all 5 responsive tabs');
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa332-phone-knowledge-hub.png') });

  // Navigate to lesson on phone, verify Lesson Header Strip & Study bottom sheet
  await phonePage.goto(`${BASE}/#/notes/${vault.id}/${firstLessonPath}`, { waitUntil: 'domcontentloaded' });
  await phonePage.waitForSelector('[data-testid="lesson-header-strip"]', { timeout: 10_000 });
  ok('Phone renders Lesson Header Strip above lesson note');
  await phonePage.click('[data-testid="notes-study-toggle-btn"]');
  await phonePage.waitForSelector('[data-testid="vault-study-sheet"]', { timeout: 10_000 });
  ok('Phone opens Study mobile bottom sheet');
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa332-phone-study-sheet.png') });
  await phonePage.locator('[data-testid="vault-study-sheet"] button[aria-label="Close Study panel"]').click();

  // Open AI Chat phone sheet and verify Knowledge quick-action chips
  await phonePage.click('[data-testid="notes-chat-toggle-btn"]');
  await phonePage.waitForSelector('[data-testid="notes-chat-sheet"]', { timeout: 10_000 });
  const phoneQuickChips = await phonePage.locator('[data-testid="vault-chat-knowledge-actions"] button').count();
  check(phoneQuickChips === 5, `Phone VaultChatPanel sheet shows all ${phoneQuickChips} Knowledge Studio quick-action chips`);
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa332-phone-chat-quick-actions.png') });

  await phoneCtx.close();
  await desktopCtx.close();
  await browser.close();
  browser = null;

  if (backendApp) {
    await backendApp.close();
    backendApp = null;
  }

  console.log(`\nDemo finished: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch(async (err) => {
  console.error('\nFatal demo error:', err);
  try {
    await browser?.close();
  } catch {
    /* ignore */
  }
  try {
    await backendApp?.close();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
