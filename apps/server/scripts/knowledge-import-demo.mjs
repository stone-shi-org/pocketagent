#!/usr/bin/env node
/**
 * PA-345 (Knowledge Import, Phase 6) live end-to-end demo in real Chrome
 * across desktop (1440x900) and phone (iPhone 13, 390x844) viewports, plus
 * bound Hub `/h/<id>/...` routing verification:
 *
 * - Vault Settings -> Wiki & Learning:
 *   - Enable Knowledge Hub, add `json_feed` source with `adminUrl` + write-only
 *     Bearer Token (`PUT /feeds/sources/:sourceId/secret`), verify token is NOT
 *     persisted in `.pocketagent-notes/vault.json` and renders only `"Saved"`
 *     badge + Replace/Clear controls.
 *   - Add per-collection default category routing rule (`Casual Memes` -> `skip`).
 * - Knowledge Hub -> Imports tab:
 *   - Paginated backfill against a local stub JSON Feed 1.1 / WebP `/media/`
 *     sidecar allowed via `POCKETAGENT_TRUSTED_FEED_ORIGINS` (using real
 *     `safeFetch` + real `Authorization: Bearer ...` header).
 *   - Mid-backfill `503` + `X-Bridge-Auth-Required: 1` triggers prominent
 *     warning banner + `"Re-authenticate →"` link to `adminUrl` while preserving
 *     Page 1 items and `backfill_next_url`.
 *   - Simulated re-auth + `"Continue Backfill"` resumes Page 2 cleanly, auto-
 *     skipping routed collection items and clearing the auth warning banner.
 *   - Local JSON Feed upload via `"Import JSON…"` (`POST /imports/push`).
 *   - Inline `+ New Category` dialog creates custom category `ai-tools`
 *     (`resources/ai-tools`) and persists straight to `vault.json`.
 *   - `"Auto-Classify Pending"` runs batched LLM pre-classification against
 *     local fake OpenAI-compatible LLM and surfaces proposed category +
 *     confidence pills on cards.
 *   - Bulk triage: `"Approve High-Confidence (>= 0.8)"`, one-tap category chip
 *     assignment, and `"Skip Selected"`.
 *   - `"Import Approved (N)"` runs background materialization with live progress,
 *     downloads authenticated WebP image from `/media/` into
 *     `Assets/imports/<sha256>.webp`, builds `resources/github-repos/index.md`
 *     catalog, produces a single scoped git commit, and exposes clickable landed
 *     note links, catalog link, and `"Ingest in AI Chat"` for `raw/` notes.
 * - Hub `/h/import01/...` proxy verification on desktop and phone viewports,
 *   including responsive no-horizontal-overflow checks.
 *
 * Self-contained scratch server + stub sidecar + fake LLM + bound scratch Hub
 * (killed strictly by pid). Never touches production state.
 *
 * `pnpm build` first. Run with: pnpm demo:knowledge-import
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-knowledge-import-demo-')));
const dataDir = path.join(scratch, 'data');
const hubDataDir = path.join(scratch, 'hub-data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const d of [dataDir, hubDataDir, workspace, home]) fs.mkdirSync(d, { recursive: true });

const MASTER = crypto.randomBytes(32).toString('base64url');
const HUB_MASTER = crypto.randomBytes(32).toString('base64url');
const ENC_KEY = crypto.randomBytes(32).toString('base64');
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const BRIDGE_TOKEN = `bridge-secret-${crypto.randomBytes(12).toString('hex')}`;

// Valid minimal 1x1 lossless WebP image (RIFF....WEBP header).
const VALID_WEBP_BYTES = Buffer.from(
  'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  'base64',
);

let backendApp = null;
let sidecarServer = null;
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
    sidecarServer?.close();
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

async function until(predicate, timeout = 15_000) {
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

async function startStubSidecar() {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const state = {
    page2AuthExpired: true,
    feedBearerHits: 0,
    mediaBearerHits: 0,
    page1Hits: 0,
    page2Hits: 0,
  };

  sidecarServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', origin);

    if (reqUrl.pathname === '/auth') {
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<html><body><h1>Zhihu Bridge Re-authentication</h1></body></html>');
      return;
    }

    const authHeader = req.headers.authorization ?? '';
    if (authHeader !== `Bearer ${BRIDGE_TOKEN}`) {
      res
        .writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (reqUrl.pathname === '/media/kv-diagram.webp') {
      state.mediaBearerHits += 1;
      res
        .writeHead(200, {
          'content-type': 'image/webp',
          'cache-control': 'no-store',
        })
        .end(VALID_WEBP_BYTES);
      return;
    }

    if (reqUrl.pathname === '/feeds/all.json') {
      state.feedBearerHits += 1;
      const cursor = reqUrl.searchParams.get('cursor');

      if (!cursor) {
        state.page1Hits += 1;
        const page1 = {
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Zhihu Favorites Bridge',
          home_page_url: 'https://www.zhihu.com/',
          next_url: `${origin}/feeds/all.json?cursor=page2`,
          items: [
            {
              id: 'zhihu:answer:1001',
              url: 'https://www.zhihu.com/question/9001/answer/1001',
              title: 'KV Cache PagedAttention Memory Layout Explained',
              authors: [{ name: 'Dr. Systems' }],
              date_published: '2026-12-20T09:00:00Z',
              summary: 'Deep dive into block tables, KV cache paging, and attention math.',
              tags: ['AI Engineering'],
              content_html:
                `<p>PagedAttention partitions KV tensors into fixed-size blocks and avoids fragmentation.</p>` +
                `<p><img src="${origin}/media/kv-diagram.webp" alt="KV Cache Diagram" /></p>` +
                `<p>Inline math: <img class="ztext-math" data-formula="\\text{Attn}(Q,K,V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V" alt="formula" /></p>`,
              _bridge: {
                collectionName: 'AI Engineering',
                itemType: 'answer',
                voteupCount: 1850,
              },
            },
            {
              id: 'zhihu:article:1002',
              url: 'https://zhuanlan.zhihu.com/p/1002',
              title: 'Top Open-Source LLM Inference Repos for 2026',
              authors: [{ name: 'OpenSource Scout' }],
              date_published: '2026-12-21T10:30:00Z',
              summary: 'Curated list of fast inference engines and flash kernels on GitHub.',
              tags: ['Open Source'],
              content_html:
                `<p>Essential repositories for serving transformers efficiently:</p>` +
                `<ul>` +
                `<li><a href="https://github.com/vllm-project/vllm">vllm-project/vllm</a> — High-throughput PagedAttention engine</li>` +
                `<li><a href="https://github.com/sgl-project/sglang">sgl-project/sglang</a> — Structured generation runtime</li>` +
                `</ul>`,
              _bridge: {
                collectionName: 'Open Source',
                itemType: 'article',
                voteupCount: 2430,
              },
            },
          ],
        };
        res
          .writeHead(200, { 'content-type': 'application/feed+json; charset=utf-8' })
          .end(JSON.stringify(page1));
        return;
      }

      if (cursor === 'page2') {
        state.page2Hits += 1;
        if (state.page2AuthExpired) {
          res
            .writeHead(503, {
              'content-type': 'application/json',
              'x-bridge-auth-required': '1',
            })
            .end(
              JSON.stringify({
                error: 'auth_required',
                message: 'Upstream Zhihu session expired. Sign in at /auth to resume.',
              }),
            );
          return;
        }

        const page2 = {
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Zhihu Favorites Bridge',
          home_page_url: 'https://www.zhihu.com/',
          items: [
            {
              id: 'zhihu:pin:1003',
              url: 'https://www.zhihu.com/pin/1003',
              title: 'CLI Agent Tooling Workflow Roundup',
              authors: [{ name: 'DevTools Daily' }],
              date_published: '2026-12-19T14:00:00Z',
              summary: 'Handy terminal utilities and CLI agent wrappers for daily engineering.',
              tags: ['CLI Tools'],
              content_html:
                '<p>Terminal workflow notes covering prompt tools, tmux scripts, and local CLI wrappers.</p>',
              _bridge: {
                collectionName: 'CLI Tools',
                itemType: 'pin',
                voteupCount: 310,
              },
            },
            {
              id: 'zhihu:answer:1004',
              url: 'https://www.zhihu.com/question/9004/answer/1004',
              title: 'Weekend Cat Memes Thread',
              authors: [{ name: 'FunFeed' }],
              date_published: '2026-12-18T11:00:00Z',
              summary: 'Purely casual memes for the weekend.',
              tags: ['Casual Memes'],
              content_html: '<p>Just a funny weekend meme collection.</p>',
              _bridge: {
                collectionName: 'Casual Memes',
                itemType: 'answer',
                voteupCount: 95,
              },
            },
          ],
        };
        res
          .writeHead(200, { 'content-type': 'application/feed+json; charset=utf-8' })
          .end(JSON.stringify(page2));
        return;
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((resolve) => sidecarServer.listen(port, '127.0.0.1', resolve));
  return { origin, state };
}

async function startFakeLlmServer() {
  const port = await freePort();
  fakeLlmServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ object: 'list', data: [{ id: 'demo-triage-llm', object: 'model' }] }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const systemMsg = messages.find((m) => m.role === 'system')?.content ?? '';
    const userMsg = messages.find((m) => m.role === 'user')?.content ?? '';

    let replyText = 'Knowledge Import demo reply: ready to ingest raw notes into the wiki.';
    const fenceMatch = /\n<<<IMPORT_ITEMS [^>]+>>>\s*\n([\s\S]*?)\n<<<END_IMPORT_ITEMS/.exec(userMsg);
    if (fenceMatch?.[1]) {
      const items = JSON.parse(fenceMatch[1]);
      const hasAiTools = systemMsg.includes('"ai-tools"');
      const decisions = items.map((item) => {
        const hosts = Array.isArray(item.outboundHosts) ? item.outboundHosts : [];
        const title = String(item.title ?? '');
        if (hosts.includes('github.com') || /repos/i.test(title)) {
          return {
            id: item.id,
            category: 'github-repos',
            confidence: 0.94,
            reason: 'Contains open-source GitHub repositories for catalog indexing.',
          };
        }
        if (/kv cache|pagedattention|quantization/i.test(title)) {
          return {
            id: item.id,
            category: 'knowledge',
            confidence: 0.92,
            reason: 'Deep technical ML systems explanation suitable for raw wiki ingest.',
          };
        }
        if (hasAiTools && /cli|tooling|workflow/i.test(title)) {
          return {
            id: item.id,
            category: 'ai-tools',
            confidence: 0.89,
            reason: 'Matches custom AI Tools developer workflow rubric.',
          };
        }
        if (/essay|reflection/i.test(title)) {
          return {
            id: item.id,
            category: 'reading',
            confidence: 0.68,
            reason: 'Long-form reflection suited for reading archive.',
          };
        }
        return {
          id: item.id,
          category: 'skip',
          confidence: 0.91,
          reason: 'Low-signal content not needed in vault.',
        };
      });
      replyText = JSON.stringify(decisions);
    }

    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'chatcmpl-import-demo',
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

function createStubGithubFetch() {
  const REPOS = {
    'vllm-project/vllm': {
      full_name: 'vllm-project/vllm',
      description: 'High-throughput and memory-efficient inference engine for LLMs',
      stargazers_count: 42100,
      language: 'Python',
      html_url: 'https://github.com/vllm-project/vllm',
    },
    'sgl-project/sglang': {
      full_name: 'sgl-project/sglang',
      description: 'Fast serving framework for large language models and vision language models',
      stargazers_count: 14800,
      language: 'Python',
      html_url: 'https://github.com/sgl-project/sglang',
    },
  };
  return async (rawUrl) => {
    const m = /\/repos\/([^/]+\/[^/]+)$/i.exec(new URL(rawUrl).pathname);
    const key = m?.[1]?.toLowerCase() ?? '';
    const payload = REPOS[key];
    if (!payload) {
      return {
        url: rawUrl,
        finalUrl: rawUrl,
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/json' },
        contentType: 'application/json',
        body: Buffer.from('{"message":"Not Found"}'),
        pinnedAddress: '127.0.0.1',
      };
    }
    return {
      url: rawUrl,
      finalUrl: rawUrl,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(payload)),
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
  heading('Start stub JSON Feed 1.1 / WebP sidecar, fake LLM, scratch backend, and scratch Hub');
  const sidecar = await startStubSidecar();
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
    POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY,
    POCKETAGENT_TRUSTED_FEED_ORIGINS: sidecar.origin,
    POCKETAGENT_WORKSPACE_ROOTS: workspace,
    POCKETAGENT_DATA_DIR: dataDir,
    POCKETAGENT_BACKEND: 'direct',
    POCKETAGENT_COOKIE_SECURE: 'false',
    POCKETAGENT_ADOPT_TMUX_SOCKET: '',
    POCKETAGENT_WEB_DIST: path.join(REPO_ROOT, 'apps/web/dist'),
  });
  ensureDataDirReady(config);

  const built = await buildApp({
    config,
    notesImportMaterializerOptions: {
      githubSafeFetchImpl: createStubGithubFetch(),
    },
  });
  backendApp = built.app;
  await backendApp.listen({ host: '127.0.0.1', port: backendPort });
  check((await fetch(`${BASE}/health`)).ok, 'Scratch backend healthy', BASE);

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

  // Configure fake LLM provider + model so Auto-Classify Pending works
  const provider = await apiJson(BASE, backendCookie, 'POST', '/api/planner/providers', {
    label: 'Demo Triage LLM',
    kind: 'openai-compatible',
    baseUrl: fakeLlmBaseUrl,
    apiKey: 'demo-key',
  });
  const model = await apiJson(BASE, backendCookie, 'POST', '/api/planner/models', {
    providerId: provider.id,
    modelId: 'demo-triage-llm',
    label: 'Demo Triage LLM',
  });
  await apiJson(BASE, backendCookie, 'PATCH', '/api/planner/settings', {
    defaultModelId: model.id,
    titleModelId: model.id,
  });

  // Bind scratch backend to scratch Hub as `import01`
  await apiJson(HUB_BASE, hubCookie, 'POST', '/api/hub/hosts', {
    id: 'import01',
    label: 'Import Host',
    baseUrl: BASE,
  });
  await apiJson(HUB_BASE, hubCookie, 'POST', '/api/hub/hosts/import01/bind', {
    token: MASTER,
    label: 'demo-hub',
  });
  ok('Bound import01 to scratch Hub via real hub-bind handshake');

  // Seed git-backed fixture Notes vault with `.obsidian/app.json`
  const vault = await apiJson(BASE, backendCookie, 'POST', '/api/notes/vaults', {
    mode: 'new',
    name: 'Knowledge Import Demo',
    parentDir: workspace,
    folderName: 'knowledge-import-demo',
  });
  const vaultDir = vault.path;
  fs.mkdirSync(path.join(vaultDir, '.obsidian'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, '.obsidian/app.json'),
    JSON.stringify({ attachmentFolderPath: 'Assets', useMarkdownLinks: false, newLinkFormat: 'shortest' }, null, 2),
  );
  fs.mkdirSync(path.join(vaultDir, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'wiki/index.md'), '# Wiki Index\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'demo@pocketagent.local'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'PocketAgent Demo'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: vaultDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: initial import fixture vault'], { cwd: vaultDir, stdio: 'ignore' });
  await apiJson(BASE, backendCookie, 'POST', `/api/notes/vaults/${vault.id}/rescan`, {});
  ok('Seeded git-backed fixture vault', vault.id);

  browser = await launchBrowser();

  heading('Desktop (1440x900): Vault Settings -> json_feed source, write-only Bearer token, adminUrl & collection routing');
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await signInContext(desktopCtx, BASE, MASTER);
  const page = await desktopCtx.newPage();

  await page.goto(`${BASE}/#/notes/${vault.id}/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="vault-settings-knowledge-section"]', { timeout: 10_000 });

  // Enable Knowledge Hub
  await page.click('[data-testid="vault-settings-knowledge-enabled"]');
  await until(
    async () =>
      (await page.locator('[data-testid="vault-settings-knowledge-notice"]').textContent())?.includes(
        'Knowledge Hub enabled',
      ),
    10_000,
  );
  ok('Enabled Knowledge Hub in Vault Settings');

  // Add json_feed source + adminUrl + write-only Bearer Token
  await page.click('[data-testid="vault-settings-add-source-btn"]');
  await page.fill('[data-testid="feed-src-name"]', 'Zhihu Favorites');
  await page.selectOption('[data-testid="feed-src-kind"]', 'json_feed');
  await page.fill('[data-testid="feed-src-url"]', `${sidecar.origin}/feeds/all.json`);
  await page.fill('[data-testid="feed-src-admin-url"]', `${sidecar.origin}/auth`);
  await page.fill('[data-testid="feed-src-token-input"]', BRIDGE_TOKEN);
  await page.click('[data-testid="feed-src-save-btn"]');

  const sourceSaved = await until(
    async () => (await page.locator('[data-testid="vault-feed-source-zhihu-favorites"]').count()) > 0,
    10_000,
  );
  check(sourceSaved, 'Created json_feed source in Vault Settings');

  const tokenBadgeVisible = await until(
    async () => (await page.locator('[data-testid="vault-feed-token-saved-zhihu-favorites"]').count()) > 0,
    8_000,
  );
  check(tokenBadgeVisible, 'Write-only bearer token shows "Saved" badge');

  // Verify token is NOT persisted in `.pocketagent-notes/vault.json` and NOT leaked in DOM
  const vaultJsonText = fs.readFileSync(path.join(vaultDir, '.pocketagent-notes/vault.json'), 'utf8');
  check(!vaultJsonText.includes(BRIDGE_TOKEN), 'Bearer token is absent from .pocketagent-notes/vault.json');
  const settingsDom = await page.content();
  check(!settingsDom.includes(BRIDGE_TOKEN), 'Bearer token bytes never revealed in Settings DOM');

  // Re-open source edit to confirm Replace / Clear controls are shown instead of token bytes
  await page.click('[data-testid="vault-feed-edit-zhihu-favorites"]');
  const replaceClearVisible = await until(
    async () =>
      (await page.locator('[data-testid="feed-src-token-saved-badge"]').count()) > 0 &&
      (await page.locator('[data-testid="feed-src-token-replace-btn"]').count()) > 0 &&
      (await page.locator('[data-testid="feed-src-token-clear-btn"]').count()) > 0,
    8_000,
  );
  check(replaceClearVisible, 'Edit source displays write-only Saved badge + Replace & Clear');

  // Add per-collection routing rule: `Casual Memes` -> `skip`
  await page.selectOption('[data-testid="collection-route-source"]', 'zhihu-favorites');
  await page.fill('[data-testid="collection-route-name"]', 'Casual Memes');
  await page.selectOption('[data-testid="collection-route-target"]', 'skip');
  await page.click('[data-testid="collection-route-add-btn"]');
  const routeAdded = await until(
    async () =>
      (await page.locator('[data-testid="vault-collection-routes-list"]').textContent())?.includes(
        'Casual Memes',
      ),
    8_000,
  );
  check(routeAdded, 'Added per-collection default routing rule (Casual Memes -> Skip)');
  await page.screenshot({ path: path.join(SHOTS, 'pa345-desktop-vault-settings.png') });

  heading('Desktop: Knowledge Hub -> Imports tab -> Paginated backfill + auth_required banner + resume');
  await page.goto(`${BASE}/#/notes/${vault.id}/__knowledge__`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="knowledge-tab-imports"]', { timeout: 10_000 });
  await page.click('[data-testid="knowledge-tab-imports"]');
  await page.waitForSelector('[data-testid="import-source-row-zhihu-favorites"]', { timeout: 10_000 });

  // Run Continue Backfill: Page 1 succeeds, Page 2 returns 503 auth_required -> banner appears
  await page.click('[data-testid="import-backfill-zhihu-favorites"]');
  const authBannerShown = await until(
    async () => (await page.locator('[data-testid="import-auth-banner"]').count()) > 0,
    12_000,
  );
  check(authBannerShown, 'Auth-required warning banner displayed when sidecar returned 503 auth_required');
  const reauthHref = await page
    .locator('[data-testid="import-reauth-link-zhihu-favorites"]')
    .getAttribute('href');
  check(reauthHref === `${sidecar.origin}/auth`, 'Re-authenticate → button targets source adminUrl', reauthHref ?? '');
  check(
    sidecar.state.feedBearerHits >= 2 && sidecar.state.page1Hits === 1 && sidecar.state.page2Hits === 1,
    'Sidecar received real Authorization: Bearer header across Page 1 and Page 2',
  );
  const page1CardsVisible = await until(
    async () =>
      (await page.locator('[data-testid="import-card-list"]').textContent())?.includes(
        'KV Cache PagedAttention Memory Layout Explained',
      ),
    8_000,
  );
  check(page1CardsVisible, 'Page 1 items preserved in triage queue despite Page 2 auth_required pause');
  await page.screenshot({ path: path.join(SHOTS, 'pa345-desktop-auth-banner.png') });

  // Simulate user completing re-authentication on sidecar, then resume backfill
  sidecar.state.page2AuthExpired = false;
  await page.click('[data-testid="import-backfill-zhihu-favorites"]');
  const backfillDone = await until(
    async () =>
      (await page.locator('[data-testid="import-source-row-zhihu-favorites"]').textContent())?.includes(
        'Backfill complete',
      ) && (await page.locator('[data-testid="import-auth-banner"]').count()) === 0,
    12_000,
  );
  check(backfillDone, 'Continue Backfill resumed Page 2 after re-auth, completed backfill, and cleared warning banner');

  // Verify Casual Memes was auto-skipped by collection routing
  const skippedTabText = await page.locator('[data-testid="import-filter-status-skipped"]').textContent();
  check(Boolean(skippedTabText?.includes('1')), 'Collection routing auto-skipped "Casual Memes" item', skippedTabText ?? '');

  // Upload a local JSON Feed file via "Import JSON…" (`POST /imports/push`)
  const localPushJsonPath = path.join(scratch, 'local-export.json');
  fs.writeFileSync(
    localPushJsonPath,
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Manual Export',
      items: [
        {
          id: 'manual:essay:2001',
          url: 'https://example.com/essays/systems-taste',
          title: 'Systems Taste Essay on Software Architecture',
          authors: [{ name: 'Essayist' }],
          date_published: '2026-12-22T12:00:00Z',
          summary: 'Reflective essay about simplicity in distributed systems.',
          content_html: '<p>Good architecture minimizes accidental complexity over decades.</p>',
          tags: ['Essays'],
        },
      ],
    }),
  );
  await page.setInputFiles('[data-testid="import-push-json-input"]', localPushJsonPath);
  const pushDone = await until(
    async () =>
      (await page.locator('[data-testid="import-card-list"]').textContent())?.includes(
        'Systems Taste Essay on Software Architecture',
      ),
    10_000,
  );
  check(pushDone, 'Import JSON… uploaded local JSON Feed 1.1 file to POST /imports/push');

  heading('Desktop: Custom Category creation (+ New Category), LLM Auto-Classify, and Bulk Triage');
  await page.click('[data-testid="import-new-category-toolbar-btn"]');
  await page.waitForSelector('[data-testid="import-new-category-dialog"]', { timeout: 8_000 });
  await page.fill('[data-testid="new-cat-label"]', 'AI Tools');
  await page.fill('[data-testid="new-cat-description"]', 'Terminal utilities and CLI agent workflow tools.');
  await page.click('[data-testid="new-cat-save-btn"]');
  const customCatPersisted = await until(async () => {
    const raw = fs.readFileSync(path.join(vaultDir, '.pocketagent-notes/vault.json'), 'utf8');
    return raw.includes('"id": "ai-tools"') && raw.includes('"folder": "resources/ai-tools"');
  }, 8_000);
  check(customCatPersisted, 'Inline + New Category persisted custom "ai-tools" category straight to vault.json');

  // Run Auto-Classify Pending via local fake LLM
  await page.click('[data-testid="import-classify-btn"]');
  const classifyShown = await until(
    async () =>
      (await page.locator('[data-testid="import-classify-summary"]').textContent())?.includes(
        'Classified 4/4',
      ),
    12_000,
  );
  check(classifyShown, 'Auto-Classify Pending classified all 4 pending items via fake LLM');
  const proposalPillText = await page.locator('[data-testid="import-card-list"]').textContent();
  check(
    Boolean(
      proposalPillText?.includes('GitHub Repos · 94%') &&
        proposalPillText?.includes('Knowledge · 92%') &&
        proposalPillText?.includes('AI Tools · 89%') &&
        proposalPillText?.includes('2 GitHub repos') &&
        proposalPillText?.includes('answer') &&
        proposalPillText?.includes('article') &&
        proposalPillText?.includes('1.9k'),
    ),
    'Triage cards render LLM proposed category + confidence pills, type/vote badges, and GitHub repo count',
  );
  await page.locator('[data-testid="import-card-list"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, 'pa345-desktop-triage-classified.png') });

  // Bulk approve high-confidence (>= 0.8) items -> approves 3 items (94%, 92%, 89%)
  await page.click('[data-testid="import-bulk-approve-high-conf-btn"]');
  const highConfApproved = await until(
    async () =>
      (await page.locator('[data-testid="import-materialize-btn"]').textContent())?.includes(
        'Import Approved (3)',
      ),
    10_000,
  );
  check(highConfApproved, 'Approve High-Confidence (>= 0.8) approved 3 qualifying pending items');

  // Remaining pending item (Systems Taste Essay, 68%) -> assign via one-tap Reading Archive chip
  const remainingChip = page.locator('[data-testid^="import-chip-"][data-testid$="-reading"]').first();
  await remainingChip.click();
  const approvedFour = await until(
    async () =>
      (await page.locator('[data-testid="import-materialize-btn"]').textContent())?.includes(
        'Import Approved (4)',
      ),
    10_000,
  );
  check(approvedFour, 'One-tap category chip approved 4th item into Reading Archive');

  heading('Desktop: Batch Materialize -> Local WebP Image, GitHub index.md Catalog, Scoped Git Commit & Ingest in AI Chat');
  await page.click('[data-testid="import-materialize-btn"]');
  const jobCompleted = await until(
    async () =>
      (await page.locator('[data-testid="import-job-panel"]').textContent())?.includes(
        'Import complete',
      ),
    15_000,
  );
  check(jobCompleted, 'Batch materialization job completed with live progress panel');

  const jobText = await page.locator('[data-testid="import-job-panel"]').textContent();
  check(
    Boolean(jobText?.includes('4 notes written') && jobText?.includes('1 images downloaded')),
    'Job summary shows 4 notes written and 1 downloaded WebP image',
  );
  check(
    sidecar.state.mediaBearerHits >= 1,
    'Materializer downloaded /media/kv-diagram.webp using same-origin encrypted Bearer token',
  );

  // Verify local WebP image landed on disk under Assets/imports/*.webp with valid RIFF..WEBP bytes
  const importsMediaDir = path.join(vaultDir, 'Assets/imports');
  const landedWebps = fs.existsSync(importsMediaDir)
    ? fs.readdirSync(importsMediaDir).filter((f) => f.endsWith('.webp'))
    : [];
  check(landedWebps.length === 1, 'Landed content-addressed WebP image under Assets/imports/', landedWebps.join(', '));
  if (landedWebps[0]) {
    const diskBytes = fs.readFileSync(path.join(importsMediaDir, landedWebps[0]));
    check(
      diskBytes.slice(0, 4).toString('ascii') === 'RIFF' && diskBytes.slice(8, 12).toString('ascii') === 'WEBP',
      'Landed WebP file has valid RIFF....WEBP bytes on disk',
    );
  }

  // Verify GitHub repo index.md catalog on disk & clickable from UI
  const catalogPath = path.join(vaultDir, 'resources/github-repos/index.md');
  const catalogExists = fs.existsSync(catalogPath);
  const catalogText = catalogExists ? fs.readFileSync(catalogPath, 'utf8') : '';
  check(
    catalogExists &&
      catalogText.includes('vllm-project/vllm') &&
      catalogText.includes('sgl-project/sglang'),
    'GitHub repo index.md catalog created with enriched vllm & sglang entries',
  );

  // Verify custom category folder note landed on disk
  const customCatFiles = fs.existsSync(path.join(vaultDir, 'resources/ai-tools'))
    ? fs.readdirSync(path.join(vaultDir, 'resources/ai-tools')).filter((f) => f.endsWith('.md'))
    : [];
  check(customCatFiles.length === 1, 'Materialized note into custom category folder resources/ai-tools/', customCatFiles[0] ?? '');

  // Verify single batched scoped git commit
  const lastCommitMsg = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: vaultDir })
    .toString('utf8')
    .trim();
  const gitStatusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: vaultDir })
    .toString('utf8')
    .trim();
  check(
    lastCommitMsg === 'Import 4 notes via PocketAgent',
    'Created single batched git commit for all materialized notes, image, and catalog',
    lastCommitMsg,
  );
  // Only `.pocketagent-notes/vault.json` may be dirty if not yet committed by sync; none of the 4 imported notes/images should be untracked.
  check(
    !gitStatusAfter.includes('resources/') && !gitStatusAfter.includes('raw/') && !gitStatusAfter.includes('Assets/'),
    'All materialized notes, images, and index.md are cleanly committed in git',
  );

  await page.screenshot({ path: path.join(SHOTS, 'pa345-desktop-materialized.png') });

  // Verify post-import "Ingest in AI Chat" button prefills safe path-only prompt
  await page.click('[data-testid="import-ingest-raw-btn"]');
  const ingestPromptOk = await until(async () => {
    const val = await page.locator('.vault-chat-panel textarea').first().inputValue().catch(() => '');
    return val.includes('raw/') && val.includes('wiki/');
  }, 8_000);
  check(ingestPromptOk, 'Post-import "Ingest in AI Chat" opened VaultChatPanel with path-only raw/ ingest prompt');

  const minBtn = page.locator('button[aria-label="Minimize AI chat"]');
  if ((await minBtn.count()) > 0) await minBtn.click();

  // Click catalog link in post-import panel and verify navigation to resources/github-repos/index.md
  await page.click('[data-testid="import-catalog-link-github-repos"]');
  const catalogOpened = await until(
    async () => (await page.locator('.notes-reader, .notes-page').first().textContent())?.includes('vllm-project/vllm'),
    10_000,
  );
  check(catalogOpened, 'Clicked post-import catalog link to open resources/github-repos/index.md');

  heading('Desktop & Phone: Verify Hub /h/import01/... proxy routing and responsive layout');
  const hubDesktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await signInContext(hubDesktopCtx, HUB_BASE, HUB_MASTER);
  const hubDesktopPage = await hubDesktopCtx.newPage();
  await hubDesktopPage.goto(`${HUB_BASE}/#/h/import01/notes/${vault.id}/__knowledge__`, {
    waitUntil: 'domcontentloaded',
  });
  await hubDesktopPage.waitForSelector('[data-testid="knowledge-tab-imports"]', { timeout: 12_000 });
  await hubDesktopPage.click('[data-testid="knowledge-tab-imports"]');
  await hubDesktopPage.click('[data-testid="import-filter-status-imported"]');
  const hubImportedVisible = await until(
    async () =>
      (await hubDesktopPage.locator('[data-testid="import-card-list"]').textContent())?.includes(
        'KV Cache PagedAttention Memory Layout Explained',
      ),
    10_000,
  );
  check(hubImportedVisible, 'Desktop Hub /h/import01/... proxy loaded Imports & Triage queue cleanly');
  await hubDesktopCtx.close();

  // Phone viewport (iPhone 13, 390x844) via Hub `/h/import01/...`
  const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
  await signInContext(phoneCtx, HUB_BASE, HUB_MASTER);
  const phonePage = await phoneCtx.newPage();
  await phonePage.goto(`${HUB_BASE}/#/h/import01/notes/${vault.id}/__knowledge__`, {
    waitUntil: 'domcontentloaded',
  });
  await phonePage.waitForSelector('[data-testid="knowledge-tab-imports"]', { timeout: 12_000 });
  await phonePage.click('[data-testid="knowledge-tab-imports"]');
  await phonePage.click('[data-testid="import-filter-status-imported"]');
  const phoneHubLoaded = await until(
    async () =>
      (await phonePage.locator('[data-testid="import-card-list"]').textContent())?.includes(
        'Top Open-Source LLM Inference Repos for 2026',
      ),
    10_000,
  );
  check(phoneHubLoaded, 'Phone (390x844) Hub /h/import01/... rendered Imports & Triage queue');

  const phoneOverflowPx = await phonePage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  check(
    phoneOverflowPx <= 1,
    `Phone viewport has zero horizontal document overflow (${phoneOverflowPx}px)`,
  );
  await phonePage.locator('[data-testid="import-card-list"]').scrollIntoViewIfNeeded();
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa345-phone-hub-imports.png') });

  // Also check iPad portrait (820x1180) and landscape (1180x820) responsive layout in Chrome
  for (const vp of [
    { name: 'iPad portrait (820x1180)', width: 820, height: 1180 },
    { name: 'iPad landscape (1180x820)', width: 1180, height: 820 },
  ]) {
    const ipadCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await signInContext(ipadCtx, BASE, MASTER);
    const ipadPage = await ipadCtx.newPage();
    await ipadPage.goto(`${BASE}/#/notes/${vault.id}/__knowledge__`, { waitUntil: 'domcontentloaded' });
    await ipadPage.waitForSelector('[data-testid="knowledge-tab-imports"]', { timeout: 10_000 });
    await ipadPage.click('[data-testid="knowledge-tab-imports"]');
    await ipadPage.waitForSelector('[data-testid="import-sync-header"]', { timeout: 10_000 });
    const overflow = await ipadPage.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    check(overflow <= 1, `${vp.name} renders cleanly with zero horizontal overflow (${overflow}px)`);
    await ipadCtx.close();
  }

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
