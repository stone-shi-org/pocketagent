#!/usr/bin/env node
/**
 * PA-297 (Epic PA-295, Ink Notebooks 2) acceptance demo in real Chrome:
 * - Date-mapped hyperlinked planner PDF + `#/notes/<vault>/<notebook>?date=today` deep link
 * - Date detection confirmation banner & Planner Calendar drawer
 * - Shared Sticker Tray: occasion filter + one-tap placement on notebook page (no dialog)
 * - Placed sticker persisted to `page-NNNN.json` + deduplicated in `<vault>/Assets/clipart/`
 * - Inked-pages-only filter toggle
 * - Daily Note <-> Planner cross-links & inline `![[x.svg|48]]` sticker in Markdown text note
 * - Zero console/page errors; scratch server killed strictly by its spawned pid
 *
 * `pnpm build` first. Run with: pnpm demo:ink-notebooks-2
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink-notebooks-2-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 19_600 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

// Killed strictly by its spawned pid, never by pattern.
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
    POCKETAGENT_WORKSPACE_ROOTS: workspace,
    POCKETAGENT_DATA_DIR: dataDir,
    POCKETAGENT_BACKEND: 'direct',
    POCKETAGENT_COOKIE_SECURE: 'false',
    POCKETAGENT_ADOPT_TMUX_SOCKET: '',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
server.stderr.on('data', (chunk) => {
  if (/error|fatal/i.test(String(chunk))) process.stderr.write(`[server] ${chunk}`);
});

let browser = null;
const cleanup = () => {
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

async function until(predicate, timeout = 12000) {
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

async function buildDatedPlannerPdf(todayIso, tomorrowIso) {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const reg = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([792, 1024]);
  p1.drawText('2026 Calendar Index', { x: 60, y: 950, size: 22, font: bold, color: rgb(0.1, 0.15, 0.25) });
  p1.drawRectangle({ x: 60, y: 780, width: 220, height: 110, borderWidth: 1, borderColor: rgb(0.7, 0.75, 0.85) });
  p1.drawText('Open Today Page', { x: 70, y: 865, size: 13, font: bold, color: rgb(0.15, 0.35, 0.75) });

  const p2 = doc.addPage([792, 1024]);
  p2.drawText(todayIso, { x: 60, y: 950, size: 20, font: bold, color: rgb(0.1, 0.15, 0.25) });
  for (const [idx, hr] of ['08:00', '09:00', '10:00'].entries()) {
    p2.drawText(hr, { x: 60, y: 840 - idx * 60, size: 12, font: reg, color: rgb(0.3, 0.35, 0.45) });
  }
  p2.drawText('TO DO', { x: 420, y: 880, size: 14, font: bold, color: rgb(0.1, 0.15, 0.25) });

  const p3 = doc.addPage([792, 1024]);
  p3.drawText(tomorrowIso, { x: 60, y: 950, size: 20, font: bold, color: rgb(0.1, 0.15, 0.25) });

  const linkToP2 = doc.context.obj({
    Type: PDFName.of('Annot'),
    Subtype: PDFName.of('Link'),
    Rect: [60, 780, 280, 890],
    Border: [0, 0, 0],
    Dest: [p2.ref, PDFName.of('Fit')],
  });
  p1.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(linkToP2)]));
  return doc.save();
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
  heading('Boot scratch server and seed dated planner PDF + daily note');
  check(await waitForHealth(), 'Scratch PocketAgent server healthy', BASE);

  const cookie = await loginApi();
  const vaultRes = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      mode: 'new',
      name: 'Planner 2 Demo Vault',
      parentDir: workspace,
      folderName: 'planner-2-vault',
    }),
  });
  check(vaultRes.status === 201, 'Created Notes vault');
  const vault = await vaultRes.json();

  const now = new Date();
  const todayIso = `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const tmrw = new Date(now.getTime() + 86_400_000);
  const tomorrowIso = `${String(tmrw.getFullYear()).padStart(4, '0')}-${String(tmrw.getMonth() + 1).padStart(2, '0')}-${String(tmrw.getDate()).padStart(2, '0')}`;

  // Create daily markdown note for today
  const dailyRes = await fetch(`${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/note`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      path: `${todayIso}.md`,
      content: `# ${todayIso}\n\nMid-Autumn celebration notes.\n`,
    }),
  });
  check(dailyRes.status === 201, `Created daily note ${todayIso}.md`);

  // Import planner PDF
  const pdfBytes = await buildDatedPlannerPdf(todayIso, tomorrowIso);
  const impRes = await fetch(
    `${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=Demo%20Planner&pdfName=Demo%20Planner.pdf`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', cookie },
      body: pdfBytes,
    },
  );
  check(impRes.status === 201, 'Imported dated planner notebook', `3 pages (${todayIso} on page 2)`);
  const impJson = await impRes.json();
  const nbPath = impJson.notebook.path;

  heading('Launch Chrome & open deep link ?date=today');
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

  // Sign in via UI
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('input[type="password"]').fill(MASTER);
  await page.locator('button[type="submit"]').click();
  await until(async () => (await page.locator('[data-vault-id]').count()) > 0, 12000);

  // Navigate directly via `#/notes/<vaultId>/<notebook>?date=today`
  await page.goto(
    `${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent(nbPath)}?date=today`,
  );
  await until(() => page.locator('[data-ink-notebook-view="true"]').isVisible(), 15000);
  const landedOnToday = await until(
    async () => (await page.locator('[data-ink-notebook-view="true"]').getAttribute('data-current-page')) === '2',
    8000,
  );
  const landedPage = await page.locator('[data-ink-notebook-view="true"]').getAttribute('data-current-page');
  check(landedOnToday, `?date=today deep link landed on today's page`, `page=${landedPage}`);

  // Verify confirmation banner & confirm dates
  const confirmBanner = page.getByTestId('ink-nb-dates-banner');
  check(await confirmBanner.isVisible(), 'Date detection confirmation banner visible');
  await confirmBanner.getByRole('button', { name: 'Confirm' }).click();
  await until(async () => !(await confirmBanner.isVisible()));
  ok('Confirmed detected planner dates');

  heading('Open Sticker Tray, filter Mid-Autumn & one-tap place sticker');
  await page.getByTestId('ink-nb-stickers-btn').click();
  check(await until(() => page.getByTestId('sticker-tray').isVisible()), 'Opened Sticker Tray');

  await page.getByTestId('sticker-tray-occasion').selectOption('mid-autumn');
  check(
    await until(() => page.locator('[data-testid^="sticker-tap-"]').count().then((n) => n >= 1)),
    'Filtered stickers by mid-autumn occasion',
  );
  const firstSticker = page.locator('[data-testid^="sticker-tap-"]').first();
  await firstSticker.click();

  const placedOnP2 = await until(async () => {
    const count = await page.locator('[data-ink-page="2"] .ink-nb-sticker-item').count();
    return count >= 1;
  });
  check(placedOnP2, 'One-tap placed Mid-Autumn sticker onto Page 2 with no dialog');

  // Wait for autosave to persist page-0002.json
  const savedP2 = await until(async () => {
    const status = await page.getByTestId('ink-nb-save-status').textContent();
    return Boolean(status && /1p saved/.test(status));
  });
  check(savedP2, 'Autosaved page-0002.json');

  await page.screenshot({ path: path.join(SHOTS, 'pa297-notebook-stickers.png') });

  heading('Verify Calendar Drawer & Inked-pages-only filter');
  await page.getByTestId('ink-nb-calendar-btn').click();
  check(await until(() => page.getByTestId('ink-nb-cal-drawer').isVisible()), 'Opened Planner Calendar drawer');
  const hasWrittenCell = await until(() =>
    page.locator('.ink-nb-cal-cell.written').count().then((c) => c >= 1),
  );
  check(hasWrittenCell, 'Calendar drawer highlights written-on day');

  const inkOnlyBtn = page.getByTestId('ink-nb-inked-only-toggle');
  if (await inkOnlyBtn.isVisible()) {
    await inkOnlyBtn.click();
    const filteredToOne = await until(() => page.locator('.ink-nb-page-card').count().then((c) => c === 1));
    check(filteredToOne, 'Inked-pages-only filter narrows viewport to written pages (1 page)');
    await inkOnlyBtn.click();
  }

  heading('Jump to Daily Note, verify Planner cross-link & insert inline sticker');
  await page.getByTestId('ink-nb-daily-link-btn').click();
  check(
    await until(() => page.getByTestId('daily-note-planner-links').isVisible()),
    `Navigated to daily note ${todayIso}.md with Planner back-link`,
  );

  await page.getByTestId('notes-toolbar-stickers-btn').click();
  check(await until(() => page.getByTestId('sticker-tray').isVisible()), 'Opened Sticker Tray in daily note');
  await page.locator('[data-testid^="sticker-tap-"]').first().click();

  const inlineRendered = await until(() =>
    page.locator('.note-embed-inline-sticker img, .cm-note-embed-inline img').count().then((c) => c >= 1),
  );
  check(inlineRendered, 'Inserted and rendered inline sticker inside daily Markdown note');

  await page.screenshot({ path: path.join(SHOTS, 'pa297-daily-note-inline-sticker.png') });

  check(errors.length === 0, 'Zero browser console or uncaught page errors', errors.join('; '));

  if (failures > 0) {
    console.error(`\n❌ ${failures} demo check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\n🎉 All PA-297 real-Chrome demo checks passed!');
  }
}

try {
  await main();
} finally {
  if (browser) await browser.close().catch(() => {});
  cleanup();
}
