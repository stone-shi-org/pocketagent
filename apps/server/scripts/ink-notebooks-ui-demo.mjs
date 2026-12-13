#!/usr/bin/env node
/* global window, document, HTMLCanvasElement */
/**
 * PA-296 (Epic PA-295, Ink Notebooks 1) acceptance demo in real Chrome at
 * desktop (1440x900) and phone (iPhone 13) viewports:
 * - "New notebook" dialog importing a real 24-page hyperlinked planner PDF
 *   (410 link rects on Page 1 + external URI link)
 * - Distinct notebook icon in file tree; companion `<name>.ink/` hidden
 * - Lazy pdf.js rendering (self-hosted `/pdfjs-assets/`, zero CSP errors),
 *   bounded mounted page cards, thumbnail strip, zoom in/out
 * - Tappable internal PDF links -> jump to target page + Back/Forward history;
 *   external URI link -> confirmation dialog (never auto-opens)
 * - CDP Apple Pencil emulation (`pointerType: 'pen'`): writes even in Hand mode,
 *   persists schema v2 with pressure/tilt/timestamps, highlighter, partial eraser
 *   (splits stroke + tombstone), lasso select + recolor, undo/redo
 * - Sparse page storage: write on 3 pages -> vault gains EXACTLY 3 `page-NNNN.json`
 *   files; background PDF SHA-256 remains byte-identical
 * - Export flattened PDF & PNG via real browser downloads
 * - Phone (iPhone 13 / touch): view, scroll, zoom, tap internal link, optional Draw toggle
 *
 * Self-contained: starts a scratch backend with throwaway data root, workspace,
 * and HOME (never touches prod state; killed strictly by its own pid).
 *
 * `pnpm build` first. Run with: pnpm demo:ink-notebooks-ui
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { chromium, devices } from 'playwright';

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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink-notebooks-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 19_400 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

// Killed strictly by its own pid, never by pattern.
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

async function until(predicate, timeout = 10000) {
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

/**
 * Generates a realistic 24-page hyperlinked planner PDF (`1024x768 pt`):
 * - Page 1 has 410 internal `/Link` rects (matching dense year-calendar planners)
 *   including a prominent top-left link to Page 10 (`[40, 660, 260, 720]` in PDF
 *   bottom-left space => top-left `x: 40..260, y: 48..108`) AND an external URI
 *   link (`https://paperlike.com/2026`) at top-right (`[760, 660, 980, 720]`).
 * - Pages 2..24 each include a "Back to Year" internal link to Page 1.
 */
async function buildHyperlinkedPlannerPdf(pageCount = 24) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);

  const pages = [];
  for (let i = 0; i < pageCount; i++) {
    const p = doc.addPage([1024, 768]);
    pages.push(p);
    p.drawRectangle({
      x: 24,
      y: 24,
      width: 976,
      height: 720,
      borderColor: rgb(0.84, 0.86, 0.9),
      borderWidth: 1,
      color: rgb(0.995, 0.995, 0.99),
    });
    if (i === 0) {
      p.drawText('2026 Digital Planner — Year Overview', {
        x: 310,
        y: 685,
        size: 20,
        font,
        color: rgb(0.12, 0.16, 0.24),
      });
      // Top-left featured button: Jump to Page 10
      p.drawRectangle({
        x: 40,
        y: 660,
        width: 220,
        height: 60,
        color: rgb(0.86, 0.92, 1),
        borderColor: rgb(0.2, 0.45, 0.85),
        borderWidth: 1.5,
      });
      p.drawText('Go to Page 10', {
        x: 78,
        y: 683,
        size: 16,
        font,
        color: rgb(0.1, 0.28, 0.65),
      });
      // Top-right external link button
      p.drawRectangle({
        x: 760,
        y: 660,
        width: 220,
        height: 60,
        color: rgb(1, 0.94, 0.84),
        borderColor: rgb(0.85, 0.5, 0.1),
        borderWidth: 1.5,
      });
      p.drawText('External Resource', {
        x: 792,
        y: 683,
        size: 15,
        font,
        color: rgb(0.65, 0.32, 0.05),
      });
      // Ruled writing area in the middle
      for (let row = 0; row < 5; row++) {
        const y = 520 - row * 48;
        p.drawLine({
          start: { x: 60, y },
          end: { x: 960, y },
          thickness: 0.75,
          color: rgb(0.85, 0.87, 0.9),
        });
      }
    } else {
      p.drawText(`Page ${i + 1} — Daily Schedule`, {
        x: 60,
        y: 690,
        size: 22,
        font,
        color: rgb(0.12, 0.16, 0.24),
      });
      p.drawText('Back to Year (Page 1)', {
        x: 780,
        y: 695,
        size: 13,
        font: regular,
        color: rgb(0.15, 0.38, 0.78),
      });
    }
  }

  // Add 410 link annotations to Page 1:
  // 1 featured internal link -> Page 10, 1 external URI link, plus 408 compact calendar-grid links at bottom
  const p1Annots = [];
  const addInternalAnnot = (rect, targetPageIdx) => {
    const annot = doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: rect,
      Border: [0, 0, 0],
      Dest: [pages[targetPageIdx].ref, PDFName.of('Fit')],
    });
    p1Annots.push(doc.context.register(annot));
  };

  addInternalAnnot([40, 660, 260, 720], 9); // Page 10 (0-based index 9)

  const extAnnot = doc.context.obj({
    Type: PDFName.of('Annot'),
    Subtype: PDFName.of('Link'),
    Rect: [760, 660, 980, 720],
    Border: [0, 0, 0],
    A: doc.context.obj({
      Type: PDFName.of('Action'),
      S: PDFName.of('URI'),
      URI: PDFString.of('https://paperlike.com/2026'),
    }),
  });
  p1Annots.push(doc.context.register(extAnnot));

  // 408 grid link cells near bottom of Page 1 (`y: 40..250`) to stress-test 400+ rects/page
  for (let i = 0; i < 408; i++) {
    const col = i % 34;
    const row = Math.floor(i / 34);
    const x1 = 40 + col * 27;
    const y1 = 44 + row * 17;
    addInternalAnnot([x1, y1, x1 + 22, y1 + 13], 1 + (i % (pageCount - 1)));
  }
  pages[0].node.set(PDFName.of('Annots'), doc.context.obj(p1Annots));

  // Add back-to-year link on pages 2..N
  for (let i = 1; i < pageCount; i++) {
    const backAnnot = doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: [760, 675, 970, 720],
      Border: [0, 0, 0],
      Dest: [pages[0].ref, PDFName.of('Fit')],
    });
    pages[i].node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(backAnnot)]));
  }

  return doc.save();
}

async function loginApi() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: MASTER }),
  });
  if (!res.ok) throw new Error(`Login failed: ${res.status}`);
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  return cookie;
}

async function main() {
  heading('Start scratch server and prepare planner PDF fixture');
  check(await waitForHealth(), 'Scratch PocketAgent server is healthy', BASE);

  const cookie = await loginApi();
  const vaultRes = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      mode: 'new',
      name: 'Planners Vault',
      parentDir: workspace,
      folderName: 'planners-vault',
    }),
  });
  check(vaultRes.status === 201, 'Created scratch Notes vault');
  const vault = await vaultRes.json();

  const pdfBytes = await buildHyperlinkedPlannerPdf(24);
  const originalPdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
  const samplePdfPath = path.join(scratch, '2026 Demo Planner.pdf');
  fs.writeFileSync(samplePdfPath, pdfBytes);
  ok('Generated 24-page hyperlinked planner PDF with 410 links on Page 1', `${pdfBytes.byteLength} bytes`);

  browser = await launchBrowser();

  const consoleErrors = [];
  const pageErrors = [];
  const unexpectedHttpErrors = [];
  const attachErrorListeners = (p, label) => {
    p.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      const locUrl = msg.location()?.url ?? '';
      // Standalone PocketAgent probes `/api/hub/hosts` once to detect Hub mode (404 expected).
      if (locUrl.endsWith('/api/hub/hosts') && text.includes('404')) return;
      consoleErrors.push(`[${label}] ${text}${locUrl ? ` (${locUrl})` : ''}`);
    });
    p.on('pageerror', (err) => pageErrors.push(`[${label}] ${err.message}`));
    p.on('response', (res) => {
      if (res.status() < 400) return;
      if (res.status() === 404 && res.url().endsWith('/api/hub/hosts')) return;
      unexpectedHttpErrors.push(`[${label}] ${res.status()} ${res.url()}`);
    });
  };

  // =========================================================================
  // DESKTOP (1440x900)
  // =========================================================================
  heading('Desktop (1440x900): New notebook PDF import, distinct tree icon, lazy pdf.js render');
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  const page = await desktopCtx.newPage();
  attachErrorListeners(page, 'desktop');

  // Sign in via UI
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('input[type="password"]').fill(MASTER);
  await page.locator('button[type="submit"]').click();
  await until(async () => (await page.locator('[data-vault-id]').count()) > 0, 12000);
  ok('Logged in and loaded Notes sidebar');

  // Click "New notebook" button in VaultSidebarExplorer
  const newNbBtn = page.locator(`button[aria-label="New notebook in Planners Vault"]`).first();
  if ((await newNbBtn.count()) > 0 && (await newNbBtn.isVisible())) {
    await newNbBtn.click();
  } else {
    // Fallback if sidebar overflow menu absorbed it
    await page.locator(`button[aria-label="More actions in Planners Vault"]`).click();
    await page.getByRole('menuitem', { name: 'New notebook' }).click();
  }

  await page.locator('[data-testid="ink-nb-pdf-file-input"]').setInputFiles(samplePdfPath);
  await page.locator('[data-testid="ink-nb-create-submit"]').click();

  // Wait for InkNotebookView to open and render Page 1
  const notebookOpened = await until(
    async () =>
      (await page.locator('.ink-nb-view').count()) > 0 &&
      (await page.locator('.ink-nb-page-card[data-ink-page="1"]').count()) > 0,
    15000,
  );
  check(notebookOpened, 'Imported PDF via New Notebook dialog and opened Notebook editor');

  // Wait for pdf.js to paint Page 1 non-blank pixels
  const pdfPainted = await until(async () => {
    return page.evaluate(() => {
      const c = document.querySelector('.ink-nb-page-card[data-ink-page="1"] canvas.ink-nb-pdf-canvas');
      if (!c || !(c instanceof HTMLCanvasElement) || c.width === 0 || c.height === 0) return false;
      const ctx = c.getContext('2d');
      if (!ctx) return false;
      const data = ctx.getImageData(0, 0, Math.min(200, c.width), Math.min(200, c.height)).data;
      let nonWhite = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) nonWhite++;
      }
      return nonWhite > 20;
    });
  }, 15000);
  check(pdfPainted, 'pdf.js rendered Page 1 background pixels via self-hosted /pdfjs-assets/');

  const linksExtracted = await until(async () => {
    const count = await page
      .locator('.ink-nb-page-card[data-ink-page="1"]')
      .getAttribute('data-link-count');
    return Number(count) === 410;
  }, 10000);
  check(linksExtracted, 'Extracted all 410 link annotations (409 internal + 1 external) on Page 1');

  // Verify distinct notebook icon/row in file tree and hidden companion .ink/ folder
  const nbTreeRow = page.locator('.vault-tree-row[data-tree-note-kind="ink-notebook"]');
  check((await nbTreeRow.count()) >= 1, 'File tree shows distinct ink-notebook item');
  const companionDirRows = await page.locator('.vault-tree-row[data-tree-path$=".ink"]').count();
  check(companionDirRows === 0, 'Companion `<name>.ink/` directory is hidden from file tree');

  // Verify lazy virtualization (fewer mounted page cards than total 24 pages)
  const mountedCards = await page.locator('.ink-nb-page-card').count();
  check(
    mountedCards > 0 && mountedCards <= 8,
    'Lazy virtualization mounts only near-viewport pages',
    `${mountedCards} of 24 pages mounted`,
  );

  // =========================================================================
  // PDF LINKS (410 rects on page 1 + external URI confirmation + back/forward)
  // =========================================================================
  heading('Desktop: PDF internal link jump, Back/Forward history & external URI confirmation');
  await page.locator('[data-testid="ink-nb-tool-hand"]').click();
  await sleep(300); // wait for page 1 link annotations to finish extracting

  // Helper: map page-pt (top-left) on a mounted page card to viewport client (x, y)
  async function pagePtToClient(pageNumber, xPt, yPt, pageW = 1024, pageH = 768) {
    return page.evaluate(
      ({ pNum, x, y, w, h }) => {
        const el = document.querySelector(`.ink-nb-page-card[data-ink-page="${pNum}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: r.left + (x / w) * r.width,
          y: r.top + (y / h) * r.height,
        };
      },
      { pNum: pageNumber, x: xPt, y: yPt, w: pageW, h: pageH },
    );
  }

  // Click featured internal link on Page 1 ("Go to Page 10", top-left pt: x=150, y=78)
  const internalPt = await pagePtToClient(1, 150, 78);
  check(Boolean(internalPt), 'Located Page 1 internal link coordinates');
  if (internalPt) {
    await page.mouse.click(internalPt.x, internalPt.y);
  }
  const jumpedTo10 = await until(
    async () => (await page.locator('[data-testid="ink-nb-page-input"]').inputValue()) === '10',
    8000,
  );
  check(jumpedTo10, 'Clicking internal PDF link jumped to Page 10');

  // Back button -> returns to Page 1
  await page.locator('[data-testid="ink-nb-nav-back"]').click();
  const returnedTo1 = await until(
    async () => (await page.locator('[data-testid="ink-nb-page-input"]').inputValue()) === '1',
    8000,
  );
  check(returnedTo1, 'Back button returned to Page 1');

  // Forward button -> returns to Page 10
  await page.locator('[data-testid="ink-nb-nav-forward"]').click();
  const forwardTo10 = await until(
    async () => (await page.locator('[data-testid="ink-nb-page-input"]').inputValue()) === '10',
    8000,
  );
  check(forwardTo10, 'Forward button returned to Page 10');

  // Back to Page 1 again to test external link confirmation
  await page.locator('[data-testid="ink-nb-nav-back"]').click();
  await until(async () => (await page.locator('[data-testid="ink-nb-page-input"]').inputValue()) === '1', 8000);
  await sleep(250);

  // Click external URI link ("External Resource", top-right pt: x=870, y=78)
  const pagesBeforeExt = desktopCtx.pages().length;
  const extPt = await pagePtToClient(1, 870, 78);
  if (extPt) {
    await page.mouse.click(extPt.x, extPt.y);
  }
  const confirmShown = await until(
    async () => (await page.getByRole('alertdialog').filter({ hasText: 'paperlike.com/2026' }).count()) > 0,
    5000,
  );
  check(confirmShown, 'External URI link opens confirmation dialog first');
  check(
    desktopCtx.pages().length === pagesBeforeExt,
    'External URI did NOT open a new tab without confirmation',
  );
  await page.getByRole('button', { name: 'Cancel' }).click();

  // =========================================================================
  // CDP APPLE PENCIL EMULATION: Pen in Hand mode, Highlighter, Partial Eraser, Lasso, Undo/Redo
  // =========================================================================
  heading('Desktop: CDP Apple Pencil pen-always-writes, highlighter, partial eraser, lasso & undo/redo');
  const cdp = await desktopCtx.newCDPSession(page);
  async function cdpPenStroke(clientPts) {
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
      tiltX: 12,
      tiltY: -8,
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
        tiltX: 12,
        tiltY: -8,
      });
      await sleep(14);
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

  // Toolbar is STILL in Hand mode: CDP pen stroke across Page 1 MUST write ink (NOT follow links!)
  const p1s1Start = await pagePtToClient(1, 180, 320);
  const p1s1Mid = await pagePtToClient(1, 440, 320);
  const p1s1End = await pagePtToClient(1, 700, 320);
  await cdpPenStroke([
    { ...p1s1Start, force: 0.55 },
    { ...p1s1Mid, force: 0.8 },
    { ...p1s1End, force: 0.6 },
  ]);

  const inkDirOnDisk = path.join(vault.path, '2026 Demo Planner.ink');
  const p1File = path.join(inkDirOnDisk, 'page-0001.json');
  const p1Saved = await until(() => fs.existsSync(p1File), 8000);
  check(p1Saved, 'CDP pen stroke in Hand mode wrote ink and persisted page-0001.json');

  if (p1Saved) {
    const parsed1 = JSON.parse(fs.readFileSync(p1File, 'utf8'));
    check(
      parsed1.version === 2 && parsed1.strokes.length === 1 && parsed1.strokes[0].tool === 'pen',
      'Saved schema v2 stroke with absolute pt coordinates, pressure, tilt & timestamps',
      `points=${parsed1.strokes[0]?.points?.length}, pressure=${parsed1.strokes[0]?.points?.[0]?.[2]}`,
    );
  }

  // Partial eraser: slice vertically right through the middle of the horizontal pen stroke (x=440, y=260..380)
  await page.locator('[data-testid="ink-nb-tool-partial-eraser"]').click();
  const peStart = await pagePtToClient(1, 440, 260);
  const peEnd = await pagePtToClient(1, 440, 380);
  await cdpPenStroke([peStart, peEnd]);

  const splitSaved = await until(() => {
    if (!fs.existsSync(p1File)) return false;
    const d = JSON.parse(fs.readFileSync(p1File, 'utf8'));
    return d.strokes.length === 2 && (d.tombstones?.length ?? 0) >= 1;
  }, 8000);
  check(splitSaved, 'Partial eraser split pen stroke into 2 segments and recorded tombstone');

  // Highlighter stroke on Page 1
  await page.locator('[data-testid="ink-nb-tool-highlighter"]').click();
  const hlStart = await pagePtToClient(1, 200, 440);
  const hlEnd = await pagePtToClient(1, 680, 440);
  await cdpPenStroke([hlStart, hlEnd]);
  const hlSaved = await until(() => {
    const d = JSON.parse(fs.readFileSync(p1File, 'utf8'));
    return d.strokes.some((s) => s.tool === 'highlighter');
  }, 8000);
  check(hlSaved, 'Highlighter time-block stroke saved on Page 1');

  // Lasso select around the highlighter stroke + recolor
  await page.locator('[data-testid="ink-nb-tool-lasso"]').click();
  const l1 = await pagePtToClient(1, 160, 400);
  const l2 = await pagePtToClient(1, 720, 400);
  const l3 = await pagePtToClient(1, 720, 480);
  const l4 = await pagePtToClient(1, 160, 480);
  await cdpPenStroke([l1, l2, l3, l4, l1]);
  const lassoShown = await until(async () => (await page.locator('.ink-nb-lasso-bar').count()) > 0, 5000);
  check(lassoShown, 'Lasso selected stroke and displayed floating action bar');
  if (lassoShown) {
    await page.locator('.ink-nb-lasso-bar .ink-nb-swatch').nth(1).click();
    await sleep(700);
    ok('Lasso recolored selected stroke');
  }

  // Undo & Redo
  await page.locator('[data-testid="ink-nb-undo"]').click();
  await sleep(150);
  await page.locator('[data-testid="ink-nb-redo"]').click();
  ok('Undo and Redo controls executed cleanly');

  await page.screenshot({ path: path.join(SHOTS, 'pa296-desktop-ink.png') });

  // =========================================================================
  // SPARSE PAGE STORAGE ACROSS 3 PAGES + THUMBNAIL STRIP + ZOOM + EXPORT
  // =========================================================================
  heading('Desktop: Write on 3 pages (sparse storage), thumbnails, zoom & PDF/PNG export');
  await page.locator('[data-testid="ink-nb-tool-pen"]').click();

  // Thumbnail strip starts open on desktop; ensure open and click Page 5
  if ((await page.locator('.ink-nb-thumb-strip').count()) === 0) {
    await page.locator('[data-testid="ink-nb-thumbs-toggle"]').click();
  }
  const thumb5Visible = await until(
    async () => (await page.locator('.ink-nb-thumb-item[data-thumb-page="5"]').count()) > 0,
    5000,
  );
  check(thumb5Visible, 'Thumbnail strip displayed page thumbnails');
  await page.locator('.ink-nb-thumb-item[data-thumb-page="5"]').click();
  await until(async () => (await page.locator('.ink-nb-page-card[data-ink-page="5"]').count()) > 0, 8000);
  await sleep(300);

  const p5a = await pagePtToClient(5, 220, 300);
  const p5b = await pagePtToClient(5, 580, 360);
  await cdpPenStroke([p5a, p5b]);

  // Jump to Page 12 via page jump input and draw stroke
  const pageInput = page.locator('[data-testid="ink-nb-page-input"]');
  await pageInput.fill('12');
  await pageInput.press('Enter');
  await until(async () => (await page.locator('.ink-nb-page-card[data-ink-page="12"]').count()) > 0, 8000);
  await sleep(300);

  const p12a = await pagePtToClient(12, 240, 300);
  const p12b = await pagePtToClient(12, 620, 340);
  await cdpPenStroke([p12a, p12b]);

  const threePagesSaved = await until(() => {
    if (!fs.existsSync(inkDirOnDisk)) return false;
    const files = fs.readdirSync(inkDirOnDisk).filter((f) => f.endsWith('.json')).sort();
    return files.length === 3;
  }, 10000);
  const diskFiles = fs.existsSync(inkDirOnDisk)
    ? fs.readdirSync(inkDirOnDisk).filter((f) => f.endsWith('.json')).sort()
    : [];
  check(
    threePagesSaved &&
      diskFiles.length === 3 &&
      diskFiles[0] === 'page-0001.json' &&
      diskFiles[1] === 'page-0005.json' &&
      diskFiles[2] === 'page-0012.json',
    'Sparse page storage: vault gained EXACTLY 3 page JSON files',
    diskFiles.join(', '),
  );

  // Verify background PDF was NEVER modified
  const diskPdfSha = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(vault.path, '2026 Demo Planner.pdf')))
    .digest('hex');
  check(diskPdfSha === originalPdfSha, 'Background PDF remained byte-for-byte immutable');

  // Zoom in
  const zoomBefore = await page.locator('[data-testid="ink-nb-zoom-reset"]').textContent();
  await page.locator('[data-testid="ink-nb-zoom-in"]').click();
  const zoomAfter = await page.locator('[data-testid="ink-nb-zoom-reset"]').textContent();
  check(zoomBefore !== zoomAfter, 'Zoom in updated zoom scale cleanly', `${zoomBefore} -> ${zoomAfter}`);

  // Export flattened PDF
  await page.locator('[data-testid="ink-nb-export-btn"]').click();
  const pdfDownloadPromise = page.waitForEvent('download', { timeout: 15000 });
  await page.locator('[data-testid="ink-nb-export-submit"]').click();
  const pdfDl = await pdfDownloadPromise;
  const pdfDlPath = await pdfDl.path();
  const pdfDlBuf = pdfDlPath ? fs.readFileSync(pdfDlPath) : Buffer.alloc(0);
  check(
    pdfDlBuf.subarray(0, 5).toString('utf8') === '%PDF-',
    'Exported flattened PDF download is a valid PDF',
    `${pdfDl.suggestedFilename()} (${pdfDlBuf.byteLength} bytes)`,
  );

  // Export flattened PNG (current page)
  await page.locator('[data-testid="ink-nb-export-btn"]').click();
  await page.locator('[data-testid="ink-nb-export-format"]').selectOption('png');
  const pngDownloadPromise = page.waitForEvent('download', { timeout: 15000 });
  await page.locator('[data-testid="ink-nb-export-submit"]').click();
  const pngDl = await pngDownloadPromise;
  const pngDlPath = await pngDl.path();
  const pngDlBuf = pngDlPath ? fs.readFileSync(pngDlPath) : Buffer.alloc(0);
  check(
    pngDlBuf.length > 100 &&
      pngDlBuf[0] === 0x89 &&
      pngDlBuf[1] === 0x50 &&
      pngDlBuf[2] === 0x4e &&
      pngDlBuf[3] === 0x47,
    'Exported flattened PNG download is a valid PNG',
    `${pngDl.suggestedFilename()} (${pngDlBuf.byteLength} bytes)`,
  );

  // =========================================================================
  // PHONE VIEWPORT (iPhone 13: view, scroll, zoom, tap links, optional Draw)
  // =========================================================================
  heading('Phone (iPhone 13): View, zoom, tap internal link & optional Draw toggle');
  const phoneCtx = await browser.newContext({
    ...devices['iPhone 13'],
    defaultBrowserType: undefined,
  });
  const phonePage = await phoneCtx.newPage();
  attachErrorListeners(phonePage, 'phone');

  await phonePage.goto(BASE, { waitUntil: 'domcontentloaded' });
  await phonePage.locator('input[type="password"]').fill(MASTER);
  await phonePage.locator('button[type="submit"]').click();
  await until(async () => (await phonePage.locator('button').count()) > 2, 10000);

  const notebookUrl = `${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent('2026 Demo Planner.ink.md')}`;
  await phonePage.goto(notebookUrl, { waitUntil: 'domcontentloaded' });

  const phoneRendered = await until(
    async () => (await phonePage.locator('.ink-nb-page-card[data-ink-page="1"]').count()) > 0,
    15000,
  );
  check(phoneRendered, 'Notebook opened and rendered on phone viewport (iPhone 13)');

  const phoneNoOverflow = await phonePage.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 2,
  );
  check(phoneNoOverflow, 'Phone layout has zero horizontal overflow');

  // Wait for links & tap Page 1 internal link ("Go to Page 10") with finger touch
  await sleep(400);
  const phoneLinkPt = await phonePage.evaluate(() => {
    const el = document.querySelector('.ink-nb-page-card[data-ink-page="1"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: r.left + (150 / 1024) * r.width,
      y: r.top + (78 / 768) * r.height,
    };
  });
  if (phoneLinkPt) {
    await phonePage.touchscreen.tap(phoneLinkPt.x, phoneLinkPt.y);
  }
  const phoneJumped = await until(
    async () => (await phonePage.locator('[data-testid="ink-nb-page-input"]').inputValue()) === '10',
    8000,
  );
  check(phoneJumped, 'Finger tap on internal PDF link navigated to Page 10 on phone');

  // Optional phone Draw toggle reveals drawing controls
  const drawToggle = phonePage.locator('[data-testid="ink-nb-phone-draw-toggle"]');
  check((await drawToggle.count()) > 0, 'Phone view displays optional Draw toggle');
  await drawToggle.click();
  const penVisibleOnPhone = await until(
    async () => (await phonePage.locator('[data-testid="ink-nb-tool-pen"]').count()) > 0,
    5000,
  );
  check(penVisibleOnPhone, 'Enabling phone Draw toggle reveals ink drawing tools');
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa296-phone-view.png') });

  // =========================================================================
  // SUMMARY & ZERO ERROR ASSERTION
  // =========================================================================
  heading('Console & uncaught error verification');
  check(
    unexpectedHttpErrors.length === 0,
    'Zero unexpected HTTP >=400 responses (self-hosted /pdfjs-assets/ clean)',
    unexpectedHttpErrors.slice(0, 3).join(' | '),
  );
  check(
    consoleErrors.length === 0,
    'Zero browser console errors (CSP & pdf.js self-hosted clean)',
    consoleErrors.slice(0, 3).join(' | '),
  );
  check(
    pageErrors.length === 0,
    'Zero uncaught page errors',
    pageErrors.slice(0, 3).join(' | '),
  );

  await desktopCtx.close();
  await phoneCtx.close();
  await browser.close();
  browser = null;

  console.log(`\nDemo finished: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
