#!/usr/bin/env node
/* global getComputedStyle, DataTransfer, ClipboardEvent */
/**
 * PA-194 (Notes 7) acceptance criteria, in real Chrome, at desktop and phone
 * viewports:
 * - Desktop Read | Live | Source segmented switch backed by CodeMirror 6.
 * - Live preview: hidden markdown syntax off the active line, revealed on the
 *   active line/selection; Properties frontmatter block; light syntax-highlighted code block;
 *   rendered GFM table editable on click; interactive checkbox toggle; inline
 *   image & `![[note]]` embeds.
 * - `[[` wikilink autocomplete & `#` tag autocomplete from Notes 6's index.
 * - Obsidian keyboard shortcuts (Mod-b bold, Mod-o Quick Switcher).
 * - Wikilink click navigation directly inside Live Preview.
 * - Image paste landing in `.obsidian/app.json`'s `attachmentFolderPath`
 *   through PA-136's attachment landing rules and rendering inline.
 * - Byte-identical round-trip when opened, edited, undone, and saved.
 * - Phone viewport (`iPhone 13` / coarse pointer) keeping Notes 1's plain
 *   `<textarea>` editor with no CodeMirror mounted.
 *
 * Self-contained: starts a scratch backend with throwaway data root, workspace,
 * and HOME (never touches prod state; killed strictly by its own pid).
 *
 * `pnpm build` first. Run with: pnpm demo:notes-ui
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-notes-ui-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 19_200 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

// Minimal valid 1×1 blue PNG.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

// Killed strictly by its own pid, never by pattern — see CLAUDE.md's 2026-09-17 note.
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

async function until(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if (await predicate()) return true;
    } catch {
      /* retry */
    }
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
}

async function apiLogin() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ token: MASTER }),
  });
  if (!res.ok) throw new Error(`Login failed: ${res.status}`);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('No auth cookie returned');
  return cookie;
}

async function createFixtureVault(cookie) {
  const createRes = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({
      mode: 'new',
      name: 'Notes 7 Demo Vault',
      parentDir: workspace,
      folderName: 'notes7-demo',
    }),
  });
  if (!createRes.ok) {
    throw new Error(`Create vault failed: ${createRes.status} ${await createRes.text()}`);
  }
  const vault = await createRes.json();

  // Seed `.obsidian/app.json` + rich fixture notes + image attachment
  fs.mkdirSync(path.join(vault.path, '.obsidian'), { recursive: true });
  fs.writeFileSync(
    path.join(vault.path, '.obsidian', 'app.json'),
    JSON.stringify(
      {
        newFileLocation: 'root',
        attachmentFolderPath: 'Assets',
        useMarkdownLinks: false,
        newLinkFormat: 'shortest',
      },
      null,
      2,
    ),
  );
  fs.mkdirSync(path.join(vault.path, 'Topics'), { recursive: true });
  fs.mkdirSync(path.join(vault.path, 'Assets'), { recursive: true });
  fs.writeFileSync(path.join(vault.path, 'Assets', 'diagram.png'), PNG_BYTES);

  const welcomeMd = [
    '---',
    'title: Welcome',
    'tags:',
    '  - home',
    '  - project/alpha',
    'status: active',
    '---',
    '',
    '# Welcome to Notes 7',
    '',
    'Explore **bold text**, *italic*, `inline()`, [[Architecture]], and #design here.',
    '',
    '* quirky star bullet   ',
    '- [ ] Ship live preview',
    '- [x] Already finished',
    '',
    '| Area|Status  |',
    '|---|---:|',
    '| Editor |  Live |',
    '',
    '```ts',
    'export const mode = "live-preview";',
    '```',
    '',
    '![[diagram.png]]',
    '![[Summary]]',
    '',
    'End of note.',
  ].join('\n');

  const archMd = [
    '---',
    'title: Architecture',
    'aliases:',
    '  - System Design',
    'tags:',
    '  - design',
    '---',
    '',
    '# Architecture',
    '',
    '## Overview',
    '',
    '* star bullet stays exact',
    'Back to [[Welcome]].',
  ].join('\n');

  const summaryMd = '## Highlights\n\nEmbedded summary content from Summary.md.\n';

  fs.writeFileSync(path.join(vault.path, 'Welcome.md'), welcomeMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Topics', 'Architecture.md'), archMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Topics', 'Summary.md'), summaryMd, 'utf8');

  // Force vault rescan so link & tag index has every fixture file immediately
  await fetch(`${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/rescan`, {
    method: 'POST',
    headers: { origin: BASE, cookie },
  });

  return { vault, archMd };
}

try {
  heading('Start scratch server and seed fixture Obsidian vault');
  check(await waitForHealth(), 'scratch server healthy', BASE);
  const cookie = await apiLogin();
  const { vault, archMd } = await createFixtureVault(cookie);
  ok('fixture vault created', `${vault.name} (${vault.path})`);

  browser = await launchBrowser();

  // ---- Desktop session ----
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktopCtx.newPage();

  heading('Desktop: login and open Welcome.md with Read / Live / Source switch');
  await page.goto(`${BASE}/#/notes/${encodeURIComponent(vault.id)}/Welcome.md`, {
    waitUntil: 'domcontentloaded',
  });
  await page.fill('input[type="password"]', MASTER);
  await page.click('button[type="submit"]');
  await page.waitForSelector('.notes-mode-switch', { timeout: 15_000 });

  check(await page.locator('[data-note-mode="read"]').isVisible(), 'Read mode button visible');
  check(await page.locator('[data-note-mode="live"]').isVisible(), 'Live mode button visible');
  check(await page.locator('[data-note-mode="source"]').isVisible(), 'Source mode button visible');
  check(
    (await page.locator('.cm-lineNumbers').count()) === 0,
    'Read mode hides editor line numbers',
  );
  const readCodeCheck = await page.locator('.notes-reader .code-block-container').first().evaluate((el) => {
    const pre = el.querySelector('pre');
    const kw = el.querySelector('.note-syn-keyword');
    const str = el.querySelector('.note-syn-string');
    const preCs = pre ? getComputedStyle(pre) : null;
    return {
      bg: preCs?.backgroundColor ?? null,
      fg: preCs?.color ?? null,
      kwColor: kw ? getComputedStyle(kw).color : null,
      strColor: str ? getComputedStyle(str).color : null,
    };
  });
  check(
    readCodeCheck.bg === 'rgb(246, 247, 249)' &&
      readCodeCheck.fg === 'rgb(31, 35, 40)' &&
      Boolean(readCodeCheck.kwColor && readCodeCheck.kwColor !== readCodeCheck.fg) &&
      Boolean(readCodeCheck.strColor && readCodeCheck.strColor !== readCodeCheck.fg),
    'Read mode code block uses light gray surface, normal dark ink, and syntax highlighting',
    JSON.stringify(readCodeCheck),
  );
  await page.screenshot({ path: path.join(SHOTS, 'notes-read-mode.png') });

  heading('Live Preview: block widgets, hidden syntax, highlighted code block, and inline embeds');
  await page.click('[data-note-mode="live"]');
  await page.waitForSelector('.cm-notes-mode-live .cm-editor', { timeout: 15_000 });

  // Place cursor on the last line so all earlier blocks/lines are off-active-line
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await sleep(250);

  const liveLineNums = await page.locator('.cm-notes-mode-live .cm-lineNumbers').evaluate((el) => {
    const gutterEls = Array.from(el.querySelectorAll('.cm-gutterElement'))
      .map((n) => ({
        text: (n.textContent ?? '').trim(),
        hidden: getComputedStyle(n).visibility === 'hidden',
        active: n.classList.contains('cm-activeLineGutter'),
        rect: n.getBoundingClientRect(),
      }))
      .filter((x) => !x.hidden && x.text.length > 0);
    const gutterRect = el.getBoundingClientRect();
    const scroller = el.closest('.cm-scroller');
    const content = scroller?.querySelector('.cm-content');
    const contentRect = content?.getBoundingClientRect();
    const lastLineRect = content?.querySelector('.cm-line:last-of-type')?.getBoundingClientRect();
    const lastGutter = gutterEls[gutterEls.length - 1];
    const lastLineTopDrift =
      lastGutter && lastLineRect ? Math.abs(lastGutter.rect.top - lastLineRect.top) : 999;
    return {
      visible: gutterRect.width > 0 && gutterRect.height > 0,
      leftOfContent: Boolean(contentRect && gutterRect.right <= contentRect.left + 1),
      noHorizontalOverflow: Boolean(scroller && scroller.scrollWidth <= scroller.clientWidth + 1),
      firstText: gutterEls[0]?.text ?? null,
      lastText: lastGutter?.text ?? null,
      hasActive: gutterEls.some((x) => x.active),
      lastLineTopDrift: Math.round(lastLineTopDrift * 10) / 10,
      count: gutterEls.length,
    };
  });
  check(
    liveLineNums.visible &&
      liveLineNums.leftOfContent &&
      liveLineNums.noHorizontalOverflow &&
      liveLineNums.firstText === '1' &&
      liveLineNums.hasActive &&
      liveLineNums.lastLineTopDrift <= 3 &&
      liveLineNums.count > 5,
    'Live mode displays aligned left-column line numbers without horizontal overflow',
    JSON.stringify(liveLineNums),
  );

  check(
    await page.locator('.cm-note-properties-widget').isVisible(),
    'frontmatter renders as Properties block widget',
  );
  check(
    await page.locator('.cm-note-table-widget table').isVisible(),
    'GFM table renders as HTML <table> block widget',
  );
  check(
    await page.locator('.cm-note-code-widget').isVisible(),
    'fenced code block renders as block widget',
  );

  const codeColors = await page.locator('.cm-note-code-widget').evaluate((el) => {
    const cs = getComputedStyle(el);
    const kw = el.querySelector('.note-syn-keyword');
    const str = el.querySelector('.note-syn-string');
    return {
      bg: cs.backgroundColor,
      fg: cs.color,
      kwColor: kw ? getComputedStyle(kw).color : null,
      strColor: str ? getComputedStyle(str).color : null,
    };
  });
  check(
    codeColors.bg === 'rgb(246, 247, 249)' &&
      codeColors.fg === 'rgb(31, 35, 40)' &&
      Boolean(codeColors.kwColor && codeColors.kwColor !== codeColors.fg) &&
      Boolean(codeColors.strColor && codeColors.strColor !== codeColors.fg),
    'Live Preview code block uses light gray surface, normal dark ink, and syntax highlighting',
    JSON.stringify(codeColors),
  );

  check(
    (await page.locator('.cm-note-strong').first().innerText()) === 'bold text',
    'bold syntax markers hidden off-active-line',
  );

  const diagramDecoded = await until(async () => {
    return await page.locator('.cm-note-embed-image img').first().evaluate(
      (img) => img.complete && img.naturalWidth > 0,
    );
  }, 8000);
  check(diagramDecoded, 'inline ![[diagram.png]] image renders and decodes');

  const noteEmbedLoaded = await until(async () => {
    const txt = await page.locator('.cm-note-embed-note').first().innerText();
    return txt.includes('Embedded summary content');
  }, 8000);
  check(noteEmbedLoaded, 'inline ![[Summary]] note embed renders live content');

  // Verify clicking a line below rendered blocks & async embeds places the cursor on that exact line.
  const endLineRect = await page.locator('.cm-content .cm-line', { hasText: 'End of note.' }).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, bottom: r.bottom };
  });
  await page.mouse.click(endLineRect.left + 20, (endLineRect.top + endLineRect.bottom) / 2);
  await sleep(80);
  const clickedEndGutter = await page.locator('.cm-activeLineGutter').innerText();
  check(
    clickedEndGutter.trim() === '28',
    'clicking line below embeds lands cursor on exact target line',
    `activeLineGutter=${clickedEndGutter.trim()}`,
  );

  await page.screenshot({ path: path.join(SHOTS, 'notes-live-preview.png') });

  heading('Click-to-edit table & code block, and active-line syntax reveal');
  await page.locator('.cm-note-table-widget td').first().click();
  await page.waitForSelector('.cm-note-table-source-line', { timeout: 5000 });
  check(
    (await page.locator('.cm-note-table-source-line').count()) === 3,
    'clicking rendered table reveals raw pipe table for editing',
  );

  // Drag-selecting directly on the rendered code widget selects text without collapsing it
  const codeWidgetRect = await page
    .locator('.cm-note-code-widget pre code')
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, bottom: r.bottom, width: r.width };
    });
  const dragY = (codeWidgetRect.top + codeWidgetRect.bottom) / 2;
  await page.mouse.move(codeWidgetRect.left + 2, dragY);
  await page.mouse.down();
  await page.mouse.move(codeWidgetRect.left + Math.min(120, codeWidgetRect.width - 2), dragY, {
    steps: 6,
  });
  await page.mouse.up();
  const widgetSelectedText = await page
    .locator('.cm-note-code-widget pre')
    .first()
    .evaluate((el) => el.ownerDocument.defaultView?.getSelection()?.toString() ?? '');
  check(
    widgetSelectedText.length > 0 && (await page.locator('.cm-note-code-widget').isVisible()),
    'drag-selecting inside rendered code widget selects text cleanly',
    JSON.stringify(widgetSelectedText),
  );

  // Plain click enters edit mode and active-line selection paints visibly above the code background
  await page.locator('.cm-note-code-widget pre').click();
  await page.waitForSelector('.cm-note-code-line', { timeout: 5000 });
  const activeCodeColors = await page
    .locator('.cm-note-code-line:not(.cm-note-code-fence-line)')
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      const kw = el.querySelector('.note-syn-keyword');
      return {
        bg: cs.backgroundColor,
        fg: cs.color,
        kwColor: kw ? getComputedStyle(kw).color : null,
      };
    });
  check(
    activeCodeColors.bg === 'rgb(246, 247, 249)' &&
      activeCodeColors.fg === 'rgb(31, 35, 40)' &&
      Boolean(activeCodeColors.kwColor && activeCodeColors.kwColor !== activeCodeColors.fg),
    'active code block lines keep light gray surface and live syntax highlighting',
    JSON.stringify(activeCodeColors),
  );

  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await sleep(100);
  const codeSelOverlay = await page
    .locator('.cm-notes-mode-live .cm-editor')
    .evaluate((editor) => {
      const layer = editor.querySelector('.cm-selectionLayer');
      const selBg = editor.querySelector('.cm-selectionLayer .cm-selectionBackground');
      const codeLine = editor.querySelector('.cm-note-code-line:not(.cm-note-code-fence-line)');
      const layerCs = layer ? getComputedStyle(layer) : null;
      const selCs = selBg ? getComputedStyle(selBg) : null;
      const selRect = selBg?.getBoundingClientRect();
      const lineRect = codeLine?.getBoundingClientRect();
      const overlaps =
        Boolean(selRect && lineRect) &&
        selRect.width > 10 &&
        selRect.height > 8 &&
        selRect.bottom > lineRect.top &&
        selRect.top < lineRect.bottom;
      return {
        layerZIndex: layerCs ? Number(layerCs.zIndex) : null,
        layerPointerEvents: layerCs?.pointerEvents ?? null,
        selBgColor: selCs?.backgroundColor ?? null,
        overlaps,
      };
    });
  check(
    Boolean(
      codeSelOverlay.layerZIndex !== null &&
        codeSelOverlay.layerZIndex > 0 &&
        codeSelOverlay.layerPointerEvents === 'none' &&
        codeSelOverlay.overlaps &&
        codeSelOverlay.selBgColor &&
        codeSelOverlay.selBgColor !== 'rgba(0, 0, 0, 0)',
    ),
    'selection layer paints visibly above active code block lines',
    JSON.stringify(codeSelOverlay),
  );
  await page.screenshot({ path: path.join(SHOTS, 'notes-live-code-selection.png') });

  heading('Checkbox toggle updates only [ ] -> [x] and leaves quirky markdown byte-identical');
  // Move cursor back to bottom so checkbox widget is shown
  await page.keyboard.press('Control+End');
  await sleep(150);
  await page.locator('.cm-note-checkbox').first().click();
  const checkboxSaved = await until(async () => {
    const disk = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    return disk.includes('- [x] Ship live preview');
  }, 5000);
  const afterCheckboxDisk = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
  check(checkboxSaved, 'checkbox toggle saves [x] to disk');
  check(
    afterCheckboxDisk.includes('* quirky star bullet   ') &&
      afterCheckboxDisk.includes('| Area|Status  |'),
    'untouched star bullet, trailing spaces, and uneven table stay byte-identical',
  );

  heading('[[ wikilink autocomplete, # tag autocomplete, and Obsidian shortcuts');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Link: [[Arch', { delay: 20 });
  await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 5000 });
  const linkMenuText = await page.locator('.cm-tooltip-autocomplete').innerText();
  check(linkMenuText.includes('Architecture'), '[[ autocomplete lists Architecture from link index');
  // Allow CodeMirror's 75ms autocomplete `interactionDelay` to elapse before pressing Enter
  await sleep(100);
  await page.keyboard.press('Enter');
  await sleep(150);

  await page.keyboard.type(' #des', { delay: 20 });
  await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 5000 });
  const tagMenuText = await page.locator('.cm-tooltip-autocomplete').innerText();
  check(tagMenuText.includes('#design'), '# tag autocomplete lists #design');
  await sleep(100);
  await page.keyboard.press('Enter');
  await sleep(150);

  // Test Mod-b bold shortcut on newly typed word
  await page.keyboard.press('Enter');
  await page.keyboard.type('highlight', { delay: 15 });
  await page.keyboard.press('Control+b');
  await page.keyboard.press('Control+s');
  const shortcutsSaved = await until(async () => {
    const disk = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    return (
      disk.includes('Link: [[Architecture]] #design') &&
      disk.includes('**highlight**')
    );
  }, 5000);
  check(shortcutsSaved, '[[ autocomplete, # tag autocomplete, and Mod-b bold saved cleanly');

  // Test Ctrl+O Quick Switcher works while CodeMirror has focus
  await page.keyboard.press('Control+o');
  const switcherVisible = await until(
    () => page.locator('.notes-switcher-dialog').isVisible(),
    4000,
  );
  check(switcherVisible, 'Ctrl+O opens Notes 6 Quick Switcher from inside CodeMirror');
  await page.keyboard.press('Escape');
  await sleep(150);

  heading('Image paste lands in .obsidian/app.json Assets/ folder and renders inline');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');

  // Dispatch a real synthetic ClipboardEvent with an image/png File onto `.cm-content`
  await page.locator('.cm-content').evaluate((el, b64) => {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const file = new File([arr], 'pasted-demo.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const evt = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    el.dispatchEvent(evt);
  }, PNG_BASE64);

  const pastedSaved = await until(async () => {
    const assets = fs.readdirSync(path.join(vault.path, 'Assets'));
    const landed = assets.find((f) => f.startsWith('pasted-demo_') && f.endsWith('.png'));
    if (!landed) return false;
    const disk = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    return disk.includes(`![[${landed}]]`);
  }, 8000);
  const pastedFile = fs
    .readdirSync(path.join(vault.path, 'Assets'))
    .find((f) => f.startsWith('pasted-demo_') && f.endsWith('.png'));
  check(pastedSaved && Boolean(pastedFile), 'pasted image landed in Assets/ and embedded as ![[...]]', pastedFile ?? '');
  if (pastedFile) {
    const landedBytes = fs.readFileSync(path.join(vault.path, 'Assets', pastedFile));
    check(landedBytes.equals(PNG_BYTES), 'landed PNG bytes match pasted clipboard bytes');
  }

  // Move cursor up so the newly pasted image embed renders inline in Live Preview
  await page.keyboard.press('ArrowUp');
  const pastedDecoded = await until(async () => {
    const imgs = page.locator('.cm-note-embed-image img');
    const count = await imgs.count();
    if (count < 2) return false;
    return await imgs.last().evaluate((img) => img.complete && img.naturalWidth > 0);
  }, 6000);
  check(pastedDecoded, 'newly pasted image renders inline in Live Preview');
  await page.screenshot({ path: path.join(SHOTS, 'notes-live-pasted-image.png') });

  heading('Source mode toggle shows raw markdown without block widgets');
  await page.click('[data-note-mode="source"]');
  await page.waitForSelector('.cm-notes-mode-source .cm-editor', { timeout: 5000 });
  check(
    (await page.locator('.cm-note-properties-widget').count()) === 0 &&
      (await page.locator('.cm-note-code-widget').count()) === 0,
    'Source mode removes live-preview block widgets and displays raw markdown',
  );
  const sourceLineNums = await page.locator('.cm-notes-mode-source .cm-lineNumbers').evaluate((el) => {
    const nums = Array.from(el.querySelectorAll('.cm-gutterElement'))
      .filter((n) => getComputedStyle(n).visibility !== 'hidden')
      .map((n) => (n.textContent ?? '').trim())
      .filter((t) => t.length > 0);
    const gutterRect = el.getBoundingClientRect();
    const scroller = el.closest('.cm-scroller');
    const contentRect = scroller?.querySelector('.cm-content')?.getBoundingClientRect();
    return {
      visible: gutterRect.width > 0 && gutterRect.height > 0,
      leftOfContent: Boolean(contentRect && gutterRect.right <= contentRect.left + 1),
      consecutiveFromOne: nums.length > 5 && nums.every((t, i) => t === String(i + 1)),
      count: nums.length,
    };
  });
  check(
    sourceLineNums.visible && sourceLineNums.leftOfContent && sourceLineNums.consecutiveFromOne,
    'Source mode displays consecutive left-column line numbers',
    JSON.stringify(sourceLineNums),
  );
  await page.screenshot({ path: path.join(SHOTS, 'notes-source-mode.png') });

  heading('Wikilink click navigation inside Live Preview + byte-identical round-trip');
  await page.click('[data-note-mode="live"]');
  await page.waitForSelector('.cm-notes-mode-live .cm-editor', { timeout: 5000 });
  // Ensure cursor is not on the wikilink line so the clickable wikilink widget is active
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await sleep(200);

  await page.locator('.cm-note-wikilink[data-note-path="Topics/Architecture.md"]').first().click();
  const navigated = await until(async () => {
    const pathLabel = await page.locator('.notes-topbar-path').innerText();
    return pathLabel.trim() === 'Topics/Architecture.md';
  }, 8000);
  check(navigated, 'clicking wikilink in Live Preview navigates to Topics/Architecture.md');
  const liveStayedOpen = await until(
    () => page.locator('.cm-notes-mode-live .cm-editor').isVisible(),
    6000,
  );
  check(liveStayedOpen, 'navigation from Live Preview keeps Live Preview open');

  // Open, edit, undo (no net change), and save -> Architecture.md stays byte-identical on disk
  const archBeforeBytes = Buffer.from(archMd, 'utf8');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('X');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+s');
  await sleep(400);
  const archAfterBytes = fs.readFileSync(path.join(vault.path, 'Topics', 'Architecture.md'));
  check(
    Buffer.compare(archBeforeBytes, archAfterBytes) === 0,
    'open, edit+undo, and save leaves Architecture.md byte-identical',
  );

  heading('Browser-style Back/Forward navigation and breadcrumb trail');
  const measureTreeRow = async (treePath) =>
    page.locator(`.vault-tree-row[data-tree-path="${treePath}"]`).evaluate((row) => {
      const icon = row.querySelector('.vault-tree-icon')?.getBoundingClientRect();
      const label = row.querySelector('.vault-tree-label')?.getBoundingClientRect();
      return icon && label ? { iconLeft: icon.left, labelLeft: label.left } : null;
    });
  const treeAlignment = {
    topics: await measureTreeRow('Topics'),
    welcome: await measureTreeRow('Welcome.md'),
    arch: await measureTreeRow('Topics/Architecture.md'),
  };
  check(
    Boolean(
      treeAlignment.topics &&
        treeAlignment.welcome &&
        treeAlignment.arch &&
        Math.abs(treeAlignment.topics.iconLeft - treeAlignment.welcome.iconLeft) <= 1 &&
        Math.abs(treeAlignment.topics.labelLeft - treeAlignment.welcome.labelLeft) <= 1 &&
        treeAlignment.arch.iconLeft >= treeAlignment.topics.iconLeft + 14 &&
        treeAlignment.arch.labelLeft >= treeAlignment.topics.labelLeft + 14,
    ),
    'file tree aligns sibling folder/file icons and indents child files right of parent folder',
    JSON.stringify(treeAlignment),
  );

  const statusBar = page.locator('[data-testid="notes-status-bar"]');
  const backBtn = statusBar.locator('[data-note-nav="back"]');
  const fwdBtn = statusBar.locator('[data-note-nav="forward"]');
  check(await statusBar.isVisible(), 'notes status bar is visible under the note');
  check(
    await statusBar.locator('[data-testid="notes-status-watcher"]').isVisible(),
    'watcher status indicator is shown in the status bar',
  );
  const crumbsAfterLink = await statusBar
    .locator('.notes-breadcrumb-link, .notes-breadcrumb-current')
    .allInnerTexts();
  check(
    crumbsAfterLink.join(' > ') === 'Welcome > Architecture',
    'per-tab status bar trail shows Welcome > Architecture after wikilink jump',
    JSON.stringify(crumbsAfterLink),
  );
  check(
    (await backBtn.isEnabled()) && (await fwdBtn.isDisabled()),
    'Back is enabled and Forward is disabled after jumping to a linked note',
  );
  await page.screenshot({ path: path.join(SHOTS, 'notes-nav-breadcrumbs.png') });

  await backBtn.click();
  const wentBack = await until(async () => {
    const pathLabel = await page.locator('.notes-topbar-path').innerText();
    return pathLabel.trim() === 'Welcome.md';
  }, 6000);
  check(wentBack, 'clicking Back returns to Welcome.md');
  check(
    await page.locator('.cm-notes-mode-live .cm-editor').isVisible(),
    'Back navigation keeps Live Preview open',
  );
  check(
    (await backBtn.isDisabled()) && (await fwdBtn.isEnabled()),
    'after stepping Back, Back is disabled and Forward is enabled',
  );

  await fwdBtn.click();
  const wentForward = await until(async () => {
    const pathLabel = await page.locator('.notes-topbar-path').innerText();
    return pathLabel.trim() === 'Topics/Architecture.md';
  }, 6000);
  check(wentForward, 'clicking Forward returns to Topics/Architecture.md');
  check(
    (await backBtn.isEnabled()) && (await fwdBtn.isDisabled()),
    'after stepping Forward, Back is enabled and Forward is disabled',
  );

  await statusBar.locator('.notes-breadcrumb-link[data-note-crumb-path="Welcome.md"]').click();
  const jumpedViaCrumb = await until(async () => {
    const pathLabel = await page.locator('.notes-topbar-path').innerText();
    return pathLabel.trim() === 'Welcome.md';
  }, 6000);
  check(
    jumpedViaCrumb && (await fwdBtn.isEnabled()),
    'clicking earlier breadcrumb jumps directly to Welcome.md and preserves Forward history',
  );

  heading('PA-248 Desktop note tabs: preview reuse, double-click promote, Ctrl+click, pin, Close All, reload');
  const noteTabBar = page.locator('[data-testid="notes-tab-bar"]');
  check(await noteTabBar.isVisible(), 'nested desktop note tab strip is visible inside the vault tab');
  check(
    (await noteTabBar.locator('.tab').count()) === 1 &&
      (await noteTabBar.locator('.tab.preview').count()) === 0,
    'edited Welcome tab was automatically promoted from preview to permanent',
  );

  // Single-click Summary.md in tree -> opens in preview slot with a fresh 1-entry trail (no Welcome > Summary)
  await page.locator('.vault-tree-row[data-tree-path="Topics/Summary.md"] .vault-tree-item-btn').click();
  const openedSummary = await until(async () => {
    const pathLabel = await page.locator('.notes-topbar-path').innerText();
    return pathLabel.trim() === 'Topics/Summary.md';
  }, 6000);
  const summaryCrumbs = await statusBar
    .locator('.notes-breadcrumb-link, .notes-breadcrumb-current')
    .allInnerTexts();
  check(
    openedSummary &&
      (await noteTabBar.locator('.tab').count()) === 2 &&
      (await noteTabBar.locator('.tab.preview').count()) === 1 &&
      summaryCrumbs.join(' > ') === 'Summary',
    'tree single-click opens Summary in preview tab with clean 1-entry trail (no cross-note trail)',
    JSON.stringify({ tabs: await noteTabBar.locator('.tab .tab-title').allInnerTexts(), summaryCrumbs }),
  );

  // Single-click Architecture.md in tree -> reuses preview slot, NO Summary > Architecture trail
  await page.locator('.vault-tree-row[data-tree-path="Topics/Architecture.md"] .vault-tree-item-btn').click();
  const openedArch = await until(async () => {
    const pathLabel = await page.locator('.notes-topbar-path').innerText();
    return pathLabel.trim() === 'Topics/Architecture.md';
  }, 6000);
  const archTreeCrumbs = await statusBar
    .locator('.notes-breadcrumb-link, .notes-breadcrumb-current')
    .allInnerTexts();
  check(
    openedArch &&
      (await noteTabBar.locator('.tab').count()) === 2 &&
      (await noteTabBar.locator('.tab.preview').count()) === 1 &&
      archTreeCrumbs.join(' > ') === 'Architecture',
    'second tree single-click reuses preview slot with no Summary > Architecture trail',
    JSON.stringify({ tabs: await noteTabBar.locator('.tab .tab-title').allInnerTexts(), archTreeCrumbs }),
  );

  // Double-click Architecture.md in tree -> makes preview tab permanent
  await page.locator('.vault-tree-row[data-tree-path="Topics/Architecture.md"] .vault-tree-item-btn').dblclick();
  const promotedArch = await until(
    async () => (await noteTabBar.locator('.tab.preview').count()) === 0,
    4000,
  );
  check(promotedArch, 'double-clicking tree item promotes preview note tab to permanent');

  // Switch back to Welcome tab and Ctrl+click [[Architecture]] or open Summary via tree preview
  await noteTabBar.locator('.tab', { hasText: 'Welcome' }).click();
  await until(async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Welcome.md', 6000);
  // Close Architecture tab so Ctrl+click opens it fresh as a new permanent tab
  await noteTabBar.locator('.tab', { hasText: 'Architecture' }).locator('.tab-close').click();
  await until(async () => (await noteTabBar.locator('.tab').count()) === 1, 4000);

  // Ctrl+click [[Architecture]] in Read mode opens a new permanent tab
  await page.locator('.notes-reader [data-note-path="Topics/Architecture.md"]').first().click({
    modifiers: ['Control'],
  });
  const ctrlOpenedArch = await until(async () => {
    const titles = await noteTabBar.locator('.tab .tab-title').allInnerTexts();
    return titles.length === 2 && titles.includes('Welcome') && titles.includes('Architecture');
  }, 6000);
  check(
    ctrlOpenedArch && (await noteTabBar.locator('.tab.preview').count()) === 0,
    'Ctrl+click on wikilink opens target note in a new permanent tab',
  );

  // Open Summary as a preview tab so we have 3 tabs: Welcome, Architecture, Summary(preview)
  await page.locator('.vault-tree-row[data-tree-path="Topics/Summary.md"] .vault-tree-item-btn').click();
  await until(async () => (await noteTabBar.locator('.tab').count()) === 3, 5000);

  // Right-click Architecture tab -> verify "Pin tab" wording (never "Pin note") and pin it
  await noteTabBar.locator('.tab', { hasText: 'Architecture' }).click({ button: 'right' });
  const tabCtxMenu = page.locator('.tab-context-menu');
  await tabCtxMenu.waitFor({ state: 'visible', timeout: 4000 });
  const ctxLabels = await tabCtxMenu.locator('[role="menuitem"]').allInnerTexts();
  check(
    ctxLabels.includes('Pin tab') && !ctxLabels.includes('Pin note'),
    'tab context menu uses "Pin tab" wording (never "Pin note")',
    JSON.stringify(ctxLabels),
  );
  await tabCtxMenu.locator('[role="menuitem"]', { hasText: 'Pin tab' }).click();
  const pinnedFirst = await until(async () => {
    const first = noteTabBar.locator('.tab').first();
    const cls = (await first.getAttribute('class')) ?? '';
    const txt = await first.locator('.tab-title').innerText();
    return cls.includes('pinned') && txt.trim() === 'Architecture';
  }, 4000);
  check(pinnedFirst, 'pinning a note tab moves it to the front pinned group');

  // Invoke Close All from an unpinned tab -> pinned Architecture tab survives
  await noteTabBar.locator('.tab', { hasText: 'Summary' }).click({ button: 'right' });
  await tabCtxMenu.waitFor({ state: 'visible', timeout: 4000 });
  await tabCtxMenu.getByRole('menuitem', { name: 'Close All', exact: true }).click();
  const onlyPinnedLeft = await until(async () => {
    const titles = await noteTabBar.locator('.tab .tab-title').allInnerTexts();
    return titles.length === 1 && titles[0]?.trim() === 'Architecture';
  }, 5000);
  check(onlyPinnedLeft, 'Close All from an unpinned tab keeps pinned note tabs open');

  // Open Welcome as a second tab, then reload page -> verify layout survives reload
  await page.locator('.vault-tree-row[data-tree-path="Welcome.md"] .vault-tree-item-btn').dblclick();
  await until(async () => (await noteTabBar.locator('.tab').count()) === 2, 5000);
  await page.screenshot({ path: path.join(SHOTS, 'notes-desktop-tabs-statusbar.png') });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="notes-tab-bar"]', { timeout: 15_000 });
  const afterReloadTabs = await until(async () => {
    const tabs = await page.locator('[data-testid="notes-tab-bar"] .tab').evaluateAll((els) =>
      els.map((el) => ({
        title: el.querySelector('.tab-title')?.textContent?.trim() ?? '',
        pinned: el.classList.contains('pinned'),
        active: el.classList.contains('active'),
      })),
    );
    return (
      tabs.length === 2 &&
      tabs[0]?.title === 'Architecture' &&
      tabs[0]?.pinned === true &&
      tabs[1]?.title === 'Welcome' &&
      tabs[1]?.active === true
    );
  }, 8000);
  check(afterReloadTabs, 'desktop note tab layout (open tabs, pinned set, active tab) survives page reload');

  await desktopCtx.close();

  // ---- Phone viewport session (desktop-only gating + PA-248 phone status bar) ----
  heading('Phone viewport: no tab strip, status bar present, link-only trail, plain editor');
  const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
  const phonePage = await phoneCtx.newPage();
  await phonePage.goto(`${BASE}/#/notes/${encodeURIComponent(vault.id)}/Welcome.md`, {
    waitUntil: 'domcontentloaded',
  });
  await phonePage.fill('input[type="password"]', MASTER);
  await phonePage.click('button[type="submit"]');
  await phonePage.waitForSelector('.notes-reader', { timeout: 15_000 });
  const phoneStatusBar = phonePage.locator('[data-testid="notes-status-bar"]');
  check(
    (await phonePage.locator('[data-testid="notes-tab-bar"]').count()) === 0,
    'phone does not render desktop note-tab strip',
  );
  check(
    await phoneStatusBar.isVisible(),
    'status bar is visible on phone',
  );
  check(
    await phoneStatusBar.locator('[data-testid="notes-status-watcher"]').isVisible(),
    'phone status bar shows watcher state',
  );

  // Follow wikilink on phone -> trail extends to Welcome > Architecture
  await phonePage.locator('.notes-reader [data-note-path="Topics/Architecture.md"]').first().click();
  const phoneLinkTrail = await until(async () => {
    const crumbs = await phoneStatusBar
      .locator('.notes-breadcrumb-link, .notes-breadcrumb-current')
      .allInnerTexts();
    return crumbs.join(' > ') === 'Welcome > Architecture';
  }, 6000);
  check(phoneLinkTrail, 'phone wikilink click extends status bar trail to Welcome > Architecture');

  // Open Summary.md directly from phone file tree -> trail resets to Summary (no Architecture > Summary)
  await phonePage.locator('button[aria-label="Back to files"]').click();
  await phonePage.waitForSelector('.vault-tree-row[data-tree-path="Topics/Summary.md"]', { timeout: 6000 });
  await phonePage.locator('.vault-tree-row[data-tree-path="Topics/Summary.md"] .vault-tree-item-btn').click();
  const phoneTreeReset = await until(async () => {
    const crumbs = await phoneStatusBar
      .locator('.notes-breadcrumb-link, .notes-breadcrumb-current')
      .allInnerTexts();
    return crumbs.join(' > ') === 'Summary';
  }, 6000);
  check(phoneTreeReset, 'phone tree open resets status bar trail (no cross-note trail)');

  check(
    (await phonePage.locator('.notes-mode-switch').count()) === 0,
    'phone does not show desktop 3-way Read/Live/Source switch',
  );
  await phonePage.locator('button:has-text("Edit")').click();
  await phonePage.waitForSelector('.notes-plain-editor', { timeout: 5000 });
  check(
    await phonePage.locator('.notes-plain-editor').isVisible(),
    'phone mounts Notes 1 plain <textarea> editor',
  );
  check(
    (await phonePage.locator('.cm-editor').count()) === 0,
    'no CodeMirror editor mounted on phone',
  );
  await phonePage.screenshot({ path: path.join(SHOTS, 'notes-phone-plain-editor.png') });
  await phoneCtx.close();

  console.log(`\nSummary: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURE(S)`}`);
} catch (err) {
  failures += 1;
  console.error('\nDemo crashed:', err);
} finally {
  if (browser) await browser.close().catch(() => undefined);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}
