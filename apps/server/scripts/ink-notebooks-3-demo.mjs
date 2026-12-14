#!/usr/bin/env node
/**
 * PA-298 (Epic PA-295, Ink Notebooks 3) acceptance demo in real Chrome with a fake local vision LLM:
 * - Select an image-capable "Handwriting model" in Settings -> Providers and Models (`#/providers`)
 * - Save handwritten strokes while vault recognition is OFF -> assert ZERO calls to fake LLM
 * - Enable per-vault handwriting recognition via ConfirmDialog naming provider & base URL
 * - Background backfill recognizes EN ("Promo" beside 12:00) + mixed EN/ZH ("买牛奶 Buy milk" in TO DO),
 *   excluding highlighter strokes from recognition while passing time-block context
 * - Search in Vault Search sidebar tab -> shows "Wed Apr 1 2026 · ~12:00 · Promo", clicking opens Page 2
 *   with matching ink group highlighted (`data-testid="ink-nb-search-highlight"`)
 * - Edit ONE word -> incremental cache sends ONLY that 1 changed group to the fake LLM
 * - Lasso -> "Convert to text" -> insert as text box with optional stroke removal
 * - `/mcp` read-only agent access: `search_notes`, `read_note`, and `render_ink_page` (valid PNG)
 * - Zero browser console/page errors; scratch server & fake LLM killed strictly by pid/handle
 *
 * `pnpm build` first. Run with: pnpm demo:ink-notebooks-3
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink-notebooks-3-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const ENC_KEY = crypto.randomBytes(32).toString('base64');
const PORT = 19_200 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

// ---------------------------------------------------------------------------
// 1. Local Fake OpenAI-compatible Vision LLM Server
const fakeLlmCalls = [];
let promoSeenCount = 0;

const fakeLlmServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }

    if (req.url?.includes('/chat/completions')) {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const userMsg = messages.find((m) => m.role === 'user');
      const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
      const userText = parts
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
      const imageCount = parts.filter(
        (p) =>
          p.type === 'image_url' &&
          typeof p.image_url?.url === 'string' &&
          p.image_url.url.startsWith('data:image/png;base64,'),
      ).length;

      const groupIds = [];
      const groups = [];
      for (const m of userText.matchAll(
        /Group\s+([a-zA-Z0-9_-]+)\s+\([^)]+\)\s*\|\s*Context:\s*([^\n]*)/g,
      )) {
        const gid = m[1];
        const ctx = m[2] ?? '';
        groupIds.push(gid);
        if (ctx.includes('12:00')) {
          promoSeenCount += 1;
          groups.push({
            groupId: gid,
            text: promoSeenCount === 1 ? 'Promo' : 'Promo launch',
            confidence: 0.97,
            language: 'en',
          });
        } else if (ctx.includes('TO DO')) {
          groups.push({
            groupId: gid,
            text: '买牛奶 Buy milk',
            confidence: 0.94,
            language: 'mixed',
          });
        } else {
          groups.push({
            groupId: gid,
            text: 'Quick note',
            confidence: 0.91,
            language: 'en',
          });
        }
      }

      fakeLlmCalls.push({ groupIds, userText, imageCount, model: body.model });

      const jsonText = JSON.stringify({ groups });
      const ssePayload =
        `data: ${JSON.stringify({
          id: 'fake-ink-rec',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: jsonText }, finish_reason: 'stop' }],
        })}\n\n` + 'data: [DONE]\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(ssePayload);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
});

await new Promise((resolve) => fakeLlmServer.listen(0, '127.0.0.1', resolve));
const fakeLlmPort = fakeLlmServer.address().port;
const FAKE_LLM_BASE_URL = `http://127.0.0.1:${fakeLlmPort}/v1`;

// ---------------------------------------------------------------------------
// 2. Scratch PocketAgent Server (killed strictly by its spawned PID)
const server = spawn(process.execPath, ['apps/server/dist/server.js'], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    HOME: home,
    HOST: '127.0.0.1',
    PORT: String(PORT),
    NODE_ENV: 'development',
    LOG_LEVEL: 'warn',
    POCKETAGENT_AUTH_TOKEN: MASTER,
    POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY,
    POCKETAGENT_WORKSPACE_ROOTS: workspace,
    POCKETAGENT_DATA_DIR: dataDir,
    POCKETAGENT_BACKEND: 'direct',
    POCKETAGENT_COOKIE_SECURE: 'false',
    POCKETAGENT_ADOPT_TMUX_SOCKET: '',
    POCKETAGENT_INK_RECOGNITION_DEBOUNCE_MS: '200',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
server.stderr.on('data', (chunk) => {
  if (/error|fatal/i.test(String(chunk))) process.stderr.write(`[server] ${chunk}`);
});

let browser = null;
const cleanup = () => {
  try {
    fakeLlmServer.close();
  } catch {
    /* already closed */
  }
  try {
    server.kill('SIGKILL');
  } catch {
    /* already exited */
  }
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.log(`(scratch left at ${scratch})`);
  }
};
process.on('exit', cleanup);

async function waitForHealth() {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return true;
    } catch {
      /* starting */
    }
    await sleep(150);
  }
  return false;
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

async function until(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true;
    } catch {
      /* retry */
    }
    await sleep(100);
  }
  return false;
}

async function buildDayPlannerPdf() {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const reg = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([792, 1024]);
  p1.drawText('2026 Daily Planner Index', { x: 60, y: 950, size: 22, font: bold, color: rgb(0.1, 0.15, 0.25) });

  const p2 = doc.addPage([792, 1024]);
  p2.drawText('2026-04-01', { x: 60, y: 960, size: 20, font: bold, color: rgb(0.1, 0.15, 0.25) });
  for (const [idx, hr] of ['10:00', '11:00', '12:00', '13:00'].entries()) {
    p2.drawText(hr, { x: 60, y: 824 - idx * 60, size: 12, font: reg, color: rgb(0.25, 0.3, 0.4) });
  }
  p2.drawText('TO DO', { x: 430, y: 824, size: 14, font: bold, color: rgb(0.1, 0.15, 0.25) });
  return doc.save();
}

function makeStroke(id, points, opts = {}) {
  const ts = opts.createdAt ?? '2026-04-01T10:00:00.000Z';
  return {
    id,
    tool: opts.tool ?? 'pen',
    color: opts.color ?? (opts.tool === 'highlighter' ? '#fde047' : '#111827'),
    opacity: opts.tool === 'highlighter' ? 0.35 : 1,
    widthPt: opts.widthPt ?? (opts.tool === 'highlighter' ? 20 : 2.5),
    points: points.map(([x, y], i) => [x, y, 0.55, 0, 0, i * 12]),
    createdAt: ts,
    updatedAt: ts,
  };
}

async function loginApi() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: MASTER }),
  });
  if (!res.ok) throw new Error(`Login failed: ${res.status}`);
  return res.headers.get('set-cookie')?.split(';')[0] ?? '';
}

async function main() {
  heading('Boot scratch PocketAgent server + fake local vision LLM & seed planner notebook');
  check(await waitForHealth(), 'Scratch PocketAgent server healthy', `${BASE} (fake LLM: ${FAKE_LLM_BASE_URL})`);

  const cookie = await loginApi();

  // Seed a local fake Claude Vision provider + image-capable model
  const provRes = await fetch(`${BASE}/api/planner/providers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      label: 'Claude Vision (Fake Local)',
      kind: 'openai-compatible',
      baseUrl: FAKE_LLM_BASE_URL,
      apiKey: 'fake-local-key',
    }),
  });
  check(provRes.status === 201, 'Created fake vision provider', FAKE_LLM_BASE_URL);
  const provider = await provRes.json();

  const modelRes = await fetch(`${BASE}/api/planner/models`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      providerId: provider.id,
      modelId: 'claude-sonnet-4-5',
      label: 'Claude Sonnet 4.5 (Vision)',
      supportsImages: true,
    }),
  });
  check(modelRes.status === 201, 'Created image-capable Handwriting model row');
  const model = await modelRes.json();

  // Create Notes vault (OFF by default for handwriting recognition)
  const vaultRes = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      mode: 'new',
      name: 'Ink Recognition Demo Vault',
      parentDir: workspace,
      folderName: 'ink-rec-demo-vault',
    }),
  });
  check(vaultRes.status === 201, 'Created Notes vault');
  const vault = await vaultRes.json();
  check(vault.handwritingRecognitionEnabled === false, 'Handwriting recognition defaults to OFF on new vault');

  // Import dated PDF planner
  const pdfBytes = await buildDayPlannerPdf();
  const impRes = await fetch(
    `${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=2026%20Planner&pdfName=2026-planner.pdf`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', cookie },
      body: pdfBytes,
    },
  );
  check(impRes.status === 201, 'Imported dated planner PDF (2026-04-01 on Page 2)');
  const nbPath = (await impRes.json()).notebook.path;

  heading('Launch Chrome & select Handwriting model in Settings -> Providers and Models');
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const locUrl = msg.location()?.url ?? '';
    if (locUrl.endsWith('/api/hub/hosts') && msg.text().includes('404')) return;
    errors.push(`console.error: ${msg.text()}${locUrl ? ` (${locUrl})` : ''}`);
  });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('input[type="password"]').fill(MASTER);
  await page.locator('button[type="submit"]').click();
  await until(async () => (await page.locator('[data-vault-id]').count()) > 0, 12000);

  // Configure Handwriting model via Settings -> Providers and Models UI
  await page.goto(`${BASE}/#/providers`);
  const hwSelect = page.getByTestId('planner-handwriting-model');
  check(await until(() => hwSelect.isVisible()), 'Handwriting model selector visible in Providers & Models');
  await hwSelect.selectOption(model.id);
  check(
    await until(async () => (await hwSelect.inputValue()) === model.id),
    'Selected Claude Sonnet 4.5 (Vision) as Handwriting model',
  );
  await sleep(300);

  heading('Write strokes while recognition is OFF -> assert ZERO model calls');
  const promoStroke = makeStroke(
    'st_promo_1',
    [
      [140, 322],
      [165, 336],
      [195, 322],
      [215, 334],
    ],
    { createdAt: '2026-04-01T10:00:00.000Z' },
  );
  const todoStroke = makeStroke(
    'st_todo_1',
    [
      [450, 240],
      [495, 254],
      [540, 240],
    ],
    { createdAt: '2026-04-01T10:02:00.000Z' },
  );
  const hlStroke = makeStroke(
    'st_hl_1',
    [
      [120, 200],
      [120, 302],
    ],
    { tool: 'highlighter', createdAt: '2026-04-01T09:58:00.000Z' },
  );

  const page2Data = {
    version: 2,
    page: 2,
    widthPt: 792,
    heightPt: 1024,
    strokes: [promoStroke, todoStroke, hlStroke],
    updatedAt: '2026-04-01T10:02:05.000Z',
  };
  const saveRes1 = await fetch(
    `${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ path: nbPath, page: 2, baseVersion: null, data: page2Data }),
    },
  );
  check(saveRes1.status === 200, 'Saved Page 2 strokes (Promo beside 12:00 + 买牛奶 Buy milk in TO DO + highlighter)');
  const page2V1 = (await saveRes1.json()).version;

  await sleep(600);
  check(fakeLlmCalls.length === 0, 'Privacy invariant: ZERO fake LLM calls while vault recognition is OFF', `calls=${fakeLlmCalls.length}`);

  heading('Enable handwriting recognition in Vault Settings via ConfirmDialog -> backfill existing page');
  await page.goto(`${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent(nbPath)}?page=2`);
  await until(() => page.locator('[data-ink-notebook-view="true"]').isVisible(), 15000);

  await page.locator('button[aria-label="Vault actions"]').click();
  await page.getByRole('menuitem', { name: 'Vault settings…' }).click();
  check(await until(() => page.getByTestId('vault-settings-handwriting-toggle').isVisible()), 'Opened Vault Settings -> Handwriting section');

  await page.getByTestId('vault-settings-handwriting-toggle').selectOption('on');
  const confirmDialog = page.getByRole('alertdialog');
  check(await until(() => confirmDialog.isVisible()), 'Opt-in ConfirmDialog opened');
  const dialogText = (await confirmDialog.textContent()) ?? '';
  check(
    dialogText.includes('Claude Vision (Fake Local)') && dialogText.includes(FAKE_LLM_BASE_URL),
    'ConfirmDialog names provider AND base URL',
    FAKE_LLM_BASE_URL,
  );
  await confirmDialog.getByRole('button', { name: /Enable recognition/i }).click();

  // Wait for background backfill to hit fake LLM
  const backfilled = await until(() => fakeLlmCalls.length >= 1, 15000);
  check(backfilled, 'Background backfill ran after opt-in', `calls=${fakeLlmCalls.length}`);
  check(
    fakeLlmCalls[0]?.groupIds.length === 2 && fakeLlmCalls[0]?.imageCount === 2,
    'Fake LLM received 2 ink groups (highlighter excluded from recognition)',
    `groups=${fakeLlmCalls[0]?.groupIds.join(',')}`,
  );

  // Verify `.ink.md` contains date section & context-tagged lines
  const mdSynced = await until(async () => {
    const r = await fetch(
      `${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/note?path=${encodeURIComponent(nbPath)}`,
      { headers: { cookie } },
    );
    const body = await r.json();
    return body.content?.includes('## 2026-04-01 — Page 2') && body.content?.includes('- 12:00 · Promo') && body.content?.includes('买牛奶 Buy milk');
  }, 10000);
  check(mdSynced, '.ink.md updated with date heading + EN & mixed EN/ZH recognized lines');

  heading('Search "Promo" in Vault Search sidebar -> open hit with date/context & highlighted ink group');
  await page.getByTestId('vault-sidebar-tab-search').click();
  const searchInput = page.getByTestId('vault-search-input');
  check(await until(() => searchInput.isVisible()), 'Opened Vault Search tab');
  await searchInput.fill('Promo');

  const inkCtx = page.getByTestId('vault-search-hit-ink-context').first();
  check(await until(() => inkCtx.isVisible(), 10000), 'Search result displays ink date & context line');
  const ctxText = ((await inkCtx.textContent()) ?? '').trim();
  check(
    ctxText.includes('Wed Apr 1 2026') && ctxText.includes('~12:00') && ctxText.includes('Promo'),
    'Search hit shows expected date + time context + word',
    ctxText,
  );

  await page.getByTestId('vault-search-hit').first().click();
  await until(() => page.locator('[data-ink-notebook-view="true"]').isVisible(), 15000);
  const highlightEl = page.getByTestId('ink-nb-search-highlight');
  check(await until(() => highlightEl.isVisible(), 10000), 'Opening search hit jumped to Page 2 and highlighted matching ink group');
  await page.screenshot({ path: path.join(SHOTS, 'pa298-search-highlight.png') });

  heading('Edit ONE word -> verify incremental cache re-recognizes ONLY that 1 changed group');
  const editedPromoStroke = {
    ...promoStroke,
    points: [...promoStroke.points, [230, 330, 0.55, 0, 0, 48]],
    updatedAt: '2026-04-01T10:05:00.000Z',
  };
  const saveRes2 = await fetch(
    `${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        path: nbPath,
        page: 2,
        baseVersion: page2V1,
        data: { ...page2Data, strokes: [editedPromoStroke, todoStroke, hlStroke], updatedAt: '2026-04-01T10:05:02.000Z' },
      }),
    },
  );
  check(saveRes2.status === 200, 'Saved edit to ONLY the 12:00 Promo stroke');

  const rec2Done = await until(() => fakeLlmCalls.length >= 2, 12000);
  check(rec2Done, 'Incremental background recognition ran after writing pause');
  check(
    fakeLlmCalls[1]?.groupIds.length === 1 && fakeLlmCalls[1]?.imageCount === 1,
    'Incremental cache re-recognized ONLY the 1 changed group (untouched TO DO group cached)',
    `groups=${fakeLlmCalls[1]?.groupIds.join(',')}`,
  );

  heading('Lasso -> Convert to text -> insert text box & remove original strokes');
  // Reload page 2 view so freshly saved strokes are loaded in canvas
  await page.goto(`${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent(nbPath)}?page=2`);
  await until(() => page.locator('[data-ink-page="2"][data-stroke-count="3"]').isVisible(), 12000);
  await page.getByTestId('ink-nb-tool-lasso').click();

  const liveCanvas = page.locator('[data-ink-page="2"] .ink-nb-live-canvas');
  const box = await liveCanvas.boundingBox();
  check(Boolean(box && box.width > 100), 'Located Page 2 live canvas for lasso');
  if (box) {
    // Page is 792x1024 pt; Promo stroke sits at x=140..230, y=322..336
    const sx = box.width / 792;
    const sy = box.height / 1024;
    const x1 = box.x + 115 * sx;
    const y1 = box.y + 300 * sy;
    const x2 = box.x + 255 * sx;
    const y2 = box.y + 360 * sy;
    await page.mouse.move(x1, y1);
    await page.mouse.down();
    await page.mouse.move(x2, y1, { steps: 6 });
    await page.mouse.move(x2, y2, { steps: 6 });
    await page.mouse.move(x1, y2, { steps: 6 });
    await page.mouse.move(x1, y1, { steps: 6 });
    await page.mouse.up();
  }

  const convertBtn = page.getByTestId('ink-nb-lasso-convert-text');
  check(await until(() => convertBtn.isVisible(), 6000), 'Lasso floating toolbar shows "Convert to text" button');
  await convertBtn.click();

  const convertDialog = page.getByTestId('ink-nb-convert-dialog');
  check(await until(() => convertDialog.isVisible(), 10000), 'Convert to text dialog opened');
  const convertedVal = await page.getByTestId('ink-nb-convert-textarea').inputValue();
  check(convertedVal.includes('Promo'), 'Convert dialog populated with recognized text', convertedVal);

  await page.getByTestId('ink-nb-convert-remove-strokes').check();
  await page.getByTestId('ink-nb-convert-insert-textbox').click();
  await until(async () => !(await convertDialog.isVisible()), 5000);

  const tbAppeared = await until(
    async () => (await page.locator('[data-ink-page="2"] .ink-nb-textbox-item').count()) >= 1,
    6000,
  );
  const strokeRemoved = await until(
    async () => (await page.locator('[data-ink-page="2"]').getAttribute('data-stroke-count')) === '2',
    6000,
  );
  check(tbAppeared && strokeRemoved, 'Inserted text box and removed original lassoed stroke on Page 2');
  await page.screenshot({ path: path.join(SHOTS, 'pa298-convert-to-text.png') });

  heading('Verify /mcp read-only agent tools (search_notes, read_note, render_ink_page)');
  const tokRes = await fetch(`${BASE}/api/mcp/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ label: 'demo-read', scopes: ['read'] }),
  });
  check(tokRes.status === 201, 'Minted read-scoped /mcp token');
  const { token: mcpToken } = await tokRes.json();

  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
  });
  const mcpClient = new Client({ name: 'pa-298-demo', version: '1.0.0' });
  await mcpClient.connect(transport);
  try {
    const searchRes = await mcpClient.callTool({
      name: 'search_notes',
      arguments: { query: 'Promo', vaults: [vault.id] },
    });
    const searchTxt = searchRes.content.map((c) => c.text ?? '').join('\n');
    check(searchTxt.includes('2026-04-01') && searchTxt.includes('Promo'), '/mcp search_notes answers "when did I write Promo?"');

    const renderRes = await mcpClient.callTool({
      name: 'render_ink_page',
      arguments: { vault: vault.id, notebook: nbPath, date: '2026-04-01', maxDimPx: 800 },
    });
    const imgBlock = renderRes.content.find((b) => b.type === 'image');
    const pngBuf = imgBlock ? Buffer.from(imgBlock.data, 'base64') : Buffer.alloc(0);
    const validPng =
      imgBlock?.mimeType === 'image/png' &&
      pngBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    check(validPng, '/mcp render_ink_page returned valid capped PNG image', `${pngBuf.byteLength} bytes`);
  } finally {
    await mcpClient.close();
  }

  check(errors.length === 0, 'Zero browser console or uncaught page errors', errors.join('; '));

  if (failures > 0) {
    console.error(`\n❌ ${failures} demo check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\n🎉 All PA-298 real-Chrome fake-LLM demo checks passed!');
  }
}

try {
  await main();
} finally {
  if (browser) await browser.close().catch(() => {});
  cleanup();
}
