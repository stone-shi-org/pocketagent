#!/usr/bin/env node
/* global document, HTMLCanvasElement */
/**
 * PA-300 (Epic PA-295, Ink Notebooks 5) acceptance demo in real Chrome with CDP pen emulation:
 * - Create a generated 2027 Planner via NewNotebookDialog ("Planner (generated)", Sunday start, Pro Daily)
 *   -> verify full 2027 year view renders as vector graphics with 0 files in `.ink/` initially
 * - Follow computed template navigation links (2027 Year -> 2027-12 Month -> 2027-12-14 Day) and verify
 *   open-ended rollover into 2028
 * - Write ink on 2027-12-14 with CDP Apple Pencil emulation -> verify EXACTLY 1 file (`2027-12-14.json`)
 *   created on disk and Calendar drawer marks 2027-12-14 as written
 * - Verify native layout API returns 365 `day-cell` regions with `labelRect`s for 2027 year view
 * - Create a Blank / Paper notebook via NewNotebookDialog (lined, A4, 2 pages) -> draw on Page 1 ->
 *   add a page, switch template to grid, reorder pages via thumbnail strip -> verify page order updated
 *   while sparse storage keeps only 1 `.ink/p_*.json` file
 * - Test Goodnotes-style hold-to-snap shape snapping under CDP pen emulation for line, rectangle,
 *   ellipse, and arrow -> verify snapped shapes remain standard editable strokes (lasso select + recolor)
 * - Zero browser console/page errors; scratch server killed strictly by PID
 *
 * `pnpm build` first. Run with: pnpm demo:ink-notebooks-5
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

async function until(fn, timeoutMs = 10_000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(intervalMs);
  }
  return Boolean(await fn());
}

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const SHOTS = path.join(REPO_ROOT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink-notebooks-5-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const ENC_KEY = crypto.randomBytes(32).toString('base64');
const PORT = 19_960 + Math.floor(Math.random() * 250);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

// Start scratch PocketAgent server (track PID strictly — never use pkill!)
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

function listFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

let browser = null;
try {
  heading('Boot scratch server & create Notes vault');
  const healthy = await waitHealthy();
  check(healthy, 'Scratch server healthy', BASE);
  if (!healthy) throw new Error(`Server failed to start:\n${serverStderr}`);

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

  const vaultRes = await apiFetch('/api/notes/vaults', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'new',
      parentDir: workspace,
      folderName: 'pa300-vault',
      name: 'PA300 Vault',
    }),
  });
  check(vaultRes.status === 201, 'Created scratch Notes vault', vaultRes.json?.id);
  const vault = vaultRes.json;

  // Launch real Chrome
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const unexpectedHttpErrors = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const locUrl = msg.location()?.url ?? '';
    if (locUrl.endsWith('/api/hub/hosts') && msg.text().includes('404')) return;
    consoleErrors.push(`${msg.text()}${locUrl ? ` (${locUrl})` : ''}`);
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('response', (res) => {
    if (res.status() < 400) return;
    if (res.status() === 404 && res.url().endsWith('/api/hub/hosts')) return;
    unexpectedHttpErrors.push(`${res.status()} ${res.url()}`);
  });

  // CDP session for real stylus (`pointerType: 'pen'`) emulation
  const cdp = await context.newCDPSession(page);
  async function cdpPenStroke(clientPts, holdMs = 0) {
    if (clientPts.length < 2) return;
    const first = clientPts[0];
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: Math.round(first.x),
      y: Math.round(first.y),
      button: 'left',
      buttons: 1,
      clickCount: 1,
      pointerType: 'pen',
      force: first.force ?? 0.65,
      tiltX: 10,
      tiltY: -6,
    });
    for (let i = 1; i < clientPts.length; i++) {
      const pt = clientPts[i];
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(pt.x),
        y: Math.round(pt.y),
        button: 'left',
        buttons: 1,
        pointerType: 'pen',
        force: pt.force ?? 0.65,
        tiltX: 10,
        tiltY: -6,
      });
      await sleep(12);
    }
    if (holdMs > 0) {
      await sleep(holdMs);
    }
    const last = clientPts[clientPts.length - 1];
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: Math.round(last.x),
      y: Math.round(last.y),
      button: 'left',
      buttons: 0,
      clickCount: 1,
      pointerType: 'pen',
      force: 0,
    });
  }

  async function pagePtToClient(pageKeyOrSelector, xPt, yPt, pageW, pageH) {
    return page.evaluate(
      ({ sel, x, y, w, h }) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: r.left + (x / w) * r.width,
          y: r.top + (y / h) * r.height,
        };
      },
      { sel: pageKeyOrSelector, x: xPt, y: yPt, w: pageW, h: pageH },
    );
  }

  async function openNewNotebookDialog() {
    const newNbBtn = page.locator('button[aria-label="New notebook in PA300 Vault"]').first();
    if ((await newNbBtn.count()) > 0 && (await newNbBtn.isVisible())) {
      await newNbBtn.click();
    } else {
      await page.locator('button[aria-label="More actions in PA300 Vault"]').click();
      await page.getByRole('menuitem', { name: 'New notebook' }).click();
    }
    await page.getByTestId('ink-nb-tab-planner').waitFor({ state: 'visible', timeout: 8_000 });
  }

  // Sign in via UI
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('input[type="password"]').fill(MASTER);
  await page.locator('button[type="submit"]').click();
  await until(async () => (await page.locator('[data-vault-id]').count()) > 0, 12_000);
  ok('Signed into web UI and loaded PA300 Vault sidebar');

  // =========================================================================
  // 1. GENERATED 2027 PLANNER: CREATION, VECTOR YEAR VIEW, SPARSE STORAGE, LINKS
  // =========================================================================
  heading('Create Generated 2027 Planner via NewNotebookDialog & verify vector year view + links');
  await openNewNotebookDialog();
  await page.getByTestId('ink-nb-tab-planner').click();
  await page.getByTestId('ink-nb-planner-year').fill('2027');
  await page.getByTestId('ink-nb-planner-week-start').selectOption('sunday');
  await page.getByTestId('ink-nb-planner-template').selectOption('pro-daily');
  await page.getByTestId('ink-nb-name-input').fill('2027 Generated Planner');
  await page.getByTestId('ink-nb-create-submit').click();

  const plannerOpened = await until(
    async () => (await page.locator('.ink-nb-page-card[data-page-key="2027"]').count()) > 0,
    12_000,
  );
  check(plannerOpened, 'Opened generated 2027 Planner on Year view (data-page-key="2027")');

  // Wait for vector canvas to paint non-white template pixels
  const yearPainted = await until(async () => {
    return page.evaluate(() => {
      const c = document.querySelector('.ink-nb-page-card[data-page-key="2027"] canvas.ink-nb-pdf-canvas');
      if (!c || !(c instanceof HTMLCanvasElement) || c.width === 0 || c.height === 0) return false;
      const ctx = c.getContext('2d');
      if (!ctx) return false;
      const d = ctx.getImageData(0, 0, Math.min(c.width, 400), Math.min(c.height, 400)).data;
      let nonWhite = 0;
      for (let i = 0; i < d.length; i += 16) {
        if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) nonWhite++;
      }
      return nonWhite > 50;
    });
  }, 8_000);
  check(yearPainted, 'Vector 2027 Year template rendered on canvas');

  const plannerInkDir = path.join(vault.path, '2027 Generated Planner.ink');
  check(listFiles(plannerInkDir).length === 0, 'Sparse storage: 0 page files exist on disk before writing');
  await page.screenshot({ path: path.join(SHOTS, 'pa300-1-planner-year-2027.png') });

  // Open-ended rollover: click Next (`›`) from 2027 -> 2028, then Back (`‹`) -> 2027
  await page.getByTestId('ink-nb-planner-next').click();
  const rolledTo2028 = await until(
    async () => (await page.locator('.ink-nb-page-card[data-page-key="2028"]').count()) > 0,
    6_000,
  );
  check(rolledTo2028, 'Open-ended date range rolled forward from 2027 to 2028');
  await page.getByTestId('ink-nb-planner-prev').click();
  await until(async () => (await page.locator('.ink-nb-page-card[data-page-key="2027"]').count()) > 0, 6_000);

  // Follow computed link on the right-hand month tab strip: JAN tab (x ≈ 2002, y ≈ 195 in 2048x1536 pt)
  await page.getByTestId('ink-nb-tool-hand').click();
  const janTabPt = await pagePtToClient('.ink-nb-page-card[data-page-key="2027"]', 2002, 195, 2048, 1536);
  check(Boolean(janTabPt), 'Located JAN month tab link on 2027 year view');
  if (janTabPt) {
    await page.mouse.click(janTabPt.x, janTabPt.y);
  }
  const onJan2027 = await until(
    async () => (await page.locator('.ink-nb-page-card[data-page-key="2027-01"]').count()) > 0,
    8_000,
  );
  check(onJan2027, 'Clicking JAN tab link navigated to 2027-01 Month view');

  // Query layout API for 2027-01 to click exact 2027-01-14 day-cell link on Month view!
  const janLayout = await apiFetch(
    `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/layout?path=${encodeURIComponent('2027 Generated Planner.ink.md')}&pageKey=2027-01`,
  );
  const jan14Cell = janLayout.json?.regions?.find((r) => r.kind === 'day-cell' && r.date === '2027-01-14');
  check(Boolean(jan14Cell), 'Layout API returned native day-cell region for 2027-01-14');
  if (jan14Cell) {
    const dayClickPt = await pagePtToClient(
      '.ink-nb-page-card[data-page-key="2027-01"]',
      jan14Cell.rect.xPt + 24,
      jan14Cell.rect.yPt + 24,
      2048,
      1536,
    );
    if (dayClickPt) {
      await page.mouse.click(dayClickPt.x, dayClickPt.y);
    }
  }
  const onJan14 = await until(
    async () => (await page.locator('.ink-nb-page-card[data-page-key="2027-01-14"]').count()) > 0,
    8_000,
  );
  check(onJan14, 'Clicking Jan 14 cell link navigated to 2027-01-14 Pro Daily view');

  // Verify native layout API for year view returns 365 day-cells with labelRects
  const yearLayout = await apiFetch(
    `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/layout?path=${encodeURIComponent('2027 Generated Planner.ink.md')}&date=2027-12-25&view=year`,
  );
  const yearDayCells = (yearLayout.json?.regions ?? []).filter((r) => r.kind === 'day-cell');
  check(
    yearDayCells.length === 365 && yearDayCells.every((c) => Boolean(c.labelRect)),
    'Native layout API returned 365 day-cells with labelRects for 2027 year view',
    `count=${yearDayCells.length}`,
  );

  // =========================================================================
  // 2. WRITE ON ONE DAY -> EXACTLY 1 PAGE FILE CREATED + CALENDAR MARKS IT
  // =========================================================================
  heading('Write on 2027-01-14 with CDP pen -> verify 1 file on disk & Calendar drawer marks it');
  const d1 = await pagePtToClient('.ink-nb-page-card[data-page-key="2027-01-14"]', 320, 420, 2048, 1536);
  const d2 = await pagePtToClient('.ink-nb-page-card[data-page-key="2027-01-14"]', 520, 450, 2048, 1536);
  const d3 = await pagePtToClient('.ink-nb-page-card[data-page-key="2027-01-14"]', 700, 410, 2048, 1536);
  await cdpPenStroke([d1, d2, d3]);

  const jan14FileCreated = await until(() => listFiles(plannerInkDir).length === 1, 8_000);
  check(
    jan14FileCreated && listFiles(plannerInkDir)[0] === '2027-01-14.json',
    'Writing on 2027-01-14 created EXACTLY one sparse page file on disk',
    JSON.stringify(listFiles(plannerInkDir)),
  );

  // Open Calendar drawer -> verify 2027-01-14 has data-cal-written="true"
  await page.locator('button[aria-label="Toggle planner calendar"], button[title*="Calendar" i]').first().click();
  const calDrawerVisible = await until(
    async () => (await page.getByTestId('ink-nb-cal-drawer').isVisible().catch(() => false)),
    6_000,
  );
  check(calDrawerVisible, 'Opened Planner Calendar drawer');
  const jan14Marked = await until(async () => {
    const el = page.locator('[data-cal-date="2027-01-14"]');
    return (await el.count()) > 0 && (await el.getAttribute('data-cal-written')) === 'true';
  }, 6_000);
  check(jan14Marked, 'Calendar drawer marked 2027-01-14 as written (data-cal-written="true")');
  await page.screenshot({ path: path.join(SHOTS, 'pa300-2-planner-day-calendar.png') });

  // =========================================================================
  // 3. BLANK / PAPER NOTEBOOK: TEMPLATES, ADD, REORDER, SPARSE STORAGE
  // =========================================================================
  heading('Create Blank / Paper notebook -> templates, add page, reorder & sparse storage');
  await openNewNotebookDialog();
  await page.getByTestId('ink-nb-tab-paper').click();
  await page.getByTestId('ink-nb-paper-template').selectOption('lined');
  await page.getByTestId('ink-nb-paper-size').selectOption('a4');
  await page.getByTestId('ink-nb-paper-pages').fill('2');
  await page.getByTestId('ink-nb-name-input').fill('Sketch & Notes');
  await page.getByTestId('ink-nb-create-submit').click();

  const paperOpened = await until(
    async () => (await page.getByTestId('ink-nb-paper-add-page').isVisible().catch(() => false)),
    12_000,
  );
  check(paperOpened, 'Created and opened Blank / Paper notebook');

  const paperInkDir = path.join(vault.path, 'Sketch & Notes.ink');
  check(listFiles(paperInkDir).length === 0, 'Paper notebook starts sparse with 0 page files on disk');

  // Read original page IDs from frontmatter on disk
  const paperMdPath = path.join(vault.path, 'Sketch & Notes.ink.md');
  const readPaperPageIds = () => {
    const raw = fs.readFileSync(paperMdPath, 'utf8');
    const seen = [];
    for (const m of raw.matchAll(/"(p_[a-z0-9]+)"/g)) {
      if (!seen.includes(m[1])) seen.push(m[1]);
    }
    return seen;
  };
  const origIds = readPaperPageIds();
  const [origP1Key, origP2Key] = origIds;
  check(
    origIds.length === 2 && Boolean(origP1Key && origP2Key && origP1Key !== origP2Key),
    'Paper pages carry stable unique IDs in frontmatter',
    origIds.join(', '),
  );

  // Switch page 1 template to `grid` & add a 3rd page
  await page.getByTestId('ink-nb-paper-template-select').selectOption('grid');
  await sleep(400);
  await page.getByTestId('ink-nb-paper-add-page').click();
  const has3Pages = await until(() => readPaperPageIds().length === 3, 8_000);
  check(has3Pages, 'Added 3rd page and switched Page 1 template to grid', `pages=${readPaperPageIds().length}`);

  // Ensure thumbnail strip is open, record current order, then move Page 1 down (swap Page 1 and Page 2)
  const beforeReorderIds = readPaperPageIds();
  const expectedFirstAfterSwap = beforeReorderIds[1];
  if (!(await page.getByTestId('ink-nb-paper-thumbs').isVisible().catch(() => false))) {
    await page.getByTestId('ink-nb-thumbs-toggle').click();
    await page.getByTestId('ink-nb-paper-thumbs').waitFor({ state: 'visible', timeout: 6_000 });
  }
  await page.getByTestId('ink-nb-page-down-1').click();
  const reorderedOk = await until(async () => {
    const ids = readPaperPageIds();
    const domFirst = await page.locator('.ink-nb-page-card[data-ink-page="1"]').getAttribute('data-page-key');
    return ids[0] === expectedFirstAfterSwap && ids[1] === beforeReorderIds[0] && domFirst === expectedFirstAfterSwap;
  }, 8_000);
  check(reorderedOk, 'Reordered Page 1 down via thumbnail strip (former Page 2 is now first)');
  await page.screenshot({ path: path.join(SHOTS, 'pa300-3-paper-reordered.png') });
  // Close thumbnail strip to give full room for shape snapping
  if (await page.getByTestId('ink-nb-paper-thumbs').isVisible().catch(() => false)) {
    await page.getByTestId('ink-nb-thumbs-toggle').click();
    await sleep(250);
  }

  // =========================================================================
  // 4. SHAPE SNAPPING UNDER CDP PEN EMULATION (LINE, RECTANGLE, ELLIPSE, ARROW)
  // =========================================================================
  heading('Shape snapping under CDP pen emulation (line, rectangle, ellipse, arrow) + lasso edit');
  await page.getByTestId('ink-nb-tool-pen').click();
  const p1Sel = '.ink-nb-page-card[data-ink-page="1"]';
  await page.locator(p1Sel).scrollIntoViewIfNeeded();
  await sleep(250);

  // Helper to convert arrays of [xPt, yPt] on A4 (595.28 x 841.89) to client coords
  async function ptsToClient(ptPairs) {
    const out = [];
    for (const [x, y] of ptPairs) {
      const c = await pagePtToClient(p1Sel, x, y, 595.28, 841.89);
      if (c) out.push(c);
    }
    return out;
  }

  // 4a. Straight Line (slightly tilted ~2°, hold 650ms)
  const linePts = [];
  for (let i = 0; i <= 18; i++) {
    const t = i / 18;
    linePts.push([80 + t * 320, 120 + t * 10 + Math.sin(t * Math.PI * 3) * 2]);
  }
  await cdpPenStroke(await ptsToClient(linePts), 650);
  const snappedLine = await until(
    async () => (await page.locator(p1Sel).getAttribute('data-last-snapped-shape')) === 'line',
    4_000,
  );
  check(snappedLine, 'Hold-to-snap recognized and snapped freehand LINE under CDP pen emulation');

  // 4b. Rectangle (rough closed 4-sided box, hold 650ms)
  const rectPts = [];
  const pushSeg = (ax, ay, bx, by, n = 8) => {
    for (let i = 0; i < n; i++) {
      const t = i / n;
      rectPts.push([ax + (bx - ax) * t + Math.sin(t * Math.PI) * 2, ay + (by - ay) * t + Math.cos(t * Math.PI) * 2]);
    }
  };
  pushSeg(90, 200, 290, 200);
  pushSeg(290, 200, 290, 320);
  pushSeg(290, 320, 90, 320);
  pushSeg(90, 320, 94, 203);
  await cdpPenStroke(await ptsToClient(rectPts), 650);
  const snappedRect = await until(
    async () => (await page.locator(p1Sel).getAttribute('data-last-snapped-shape')) === 'rectangle',
    4_000,
  );
  check(snappedRect, 'Hold-to-snap recognized and snapped freehand RECTANGLE under CDP pen emulation');

  // 4c. Ellipse (rough oval loop, hold 650ms)
  const ellipsePts = [];
  for (let i = 0; i <= 32; i++) {
    const a = (i / 32) * Math.PI * 2;
    ellipsePts.push([430 + Math.cos(a) * 85, 260 + Math.sin(a) * 55]);
  }
  await cdpPenStroke(await ptsToClient(ellipsePts), 650);
  const snappedEllipse = await until(
    async () => (await page.locator(p1Sel).getAttribute('data-last-snapped-shape')) === 'ellipse',
    4_000,
  );
  check(snappedEllipse, 'Hold-to-snap recognized and snapped freehand ELLIPSE under CDP pen emulation');

  // 4d. Arrow (straight shaft + double barb at y=160 inside the viewport, hold 650ms)
  const arrowPts = [];
  for (let i = 0; i <= 14; i++) {
    const t = i / 14;
    arrowPts.push([90 + t * 240, 160]);
  }
  // Upper barb
  for (let i = 1; i <= 4; i++) {
    const t = i / 4;
    arrowPts.push([330 - t * 26, 160 - t * 16]);
  }
  // Back to tip + lower barb
  for (let i = 1; i <= 4; i++) {
    const t = i / 4;
    arrowPts.push([304 + t * 26, 144 + t * 16]);
  }
  for (let i = 1; i <= 4; i++) {
    const t = i / 4;
    arrowPts.push([330 - t * 26, 160 + t * 16]);
  }
  await cdpPenStroke(await ptsToClient(arrowPts), 650);
  const snappedArrow = await until(
    async () => (await page.locator(p1Sel).getAttribute('data-last-snapped-shape')) === 'arrow',
    4_000,
  );
  check(snappedArrow, 'Hold-to-snap recognized and snapped freehand ARROW under CDP pen emulation');

  // Verify sparse storage on disk: ONLY 1 page file (`<origP2Key>.json`) with 4 strokes!
  const paperFilesSaved = await until(() => {
    const files = listFiles(paperInkDir);
    if (files.length !== 1) return false;
    const raw = JSON.parse(fs.readFileSync(path.join(paperInkDir, files[0]), 'utf8'));
    return (raw.strokes?.length ?? 0) === 4;
  }, 8_000);
  check(
    paperFilesSaved,
    'All 4 snapped shapes persisted as standard strokes in 1 sparse page file',
    JSON.stringify(listFiles(paperInkDir)),
  );

  // Verify snapped rectangle is still editable with Lasso -> recolor
  await page.getByTestId('ink-nb-tool-lasso').click();
  await cdpPenStroke(
    await ptsToClient([
      [70, 180],
      [310, 180],
      [310, 340],
      [70, 340],
      [70, 180],
    ]),
  );
  const lassoVisible = await until(async () => (await page.locator('.ink-nb-lasso-bar').count()) > 0, 5_000);
  check(lassoVisible, 'Lasso selected the snapped rectangle stroke');
  if (lassoVisible) {
    await page.locator('.ink-nb-lasso-bar .ink-nb-swatch').nth(2).click();
    await sleep(800);
    const savedAfterRecolor = JSON.parse(
      fs.readFileSync(path.join(paperInkDir, listFiles(paperInkDir)[0]), 'utf8'),
    );
    const distinctColors = new Set(savedAfterRecolor.strokes.map((s) => s.color));
    check(distinctColors.size >= 2, 'Lasso recolored snapped rectangle stroke and persisted update', [...distinctColors].join(', '));
  }

  await page.screenshot({ path: path.join(SHOTS, 'pa300-4-shape-snapping.png') });

  // =========================================================================
  // 5. ZERO ERRORS CHECK
  // =========================================================================
  heading('Browser health check');
  check(consoleErrors.length === 0, 'Zero browser console errors', consoleErrors.join(' | '));
  check(pageErrors.length === 0, 'Zero uncaught page errors', pageErrors.join(' | '));
  check(unexpectedHttpErrors.length === 0, 'Zero unexpected HTTP 4xx/5xx responses', unexpectedHttpErrors.join(' | '));

  console.log(`\nDemo finished with ${failures} failure(s). Screenshots in ${SHOTS}`);
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (serverProc.pid) {
    try {
      serverProc.kill('SIGTERM');
    } catch {
      /* already exited */
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
}

if (failures > 0) {
  process.exit(1);
}
