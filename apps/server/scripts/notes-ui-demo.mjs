#!/usr/bin/env node
/* global window, document, getComputedStyle, DataTransfer, ClipboardEvent */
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

  // PA-256: Long multi-section note (H1/H2/H3 + paragraphs + lists + code) for scroll/cursor & Outline tests
  const longSections = [];
  for (let s = 1; s <= 10; s++) {
    longSections.push(
      `## Section ${s}`,
      '',
      `Section ${s} opening paragraph with enough text to occupy multiple vertical lines cleanly on desktop and phone viewports.`,
      '',
      `### Detail ${s}.1`,
      '',
      `- Item ${s}.A discussing subsystem behavior and invariants.`,
      `- Item ${s}.B verifying round-trip mode switching.`,
      '',
      '```ts',
      `export const section${s} = ${s};`,
      '```',
      '',
    );
  }
  const longGuideMd = [
    '---',
    'title: Long Guide',
    'tags:',
    '  - guide',
    '---',
    '',
    '# Long Guide',
    '',
    ...longSections,
  ].join('\n');

  // PA-256: Note with H1 + H3 only (no H2) to verify nearest-shallower fallback without overwriting H2 pref
  const shallowGuideMd = [
    '# Shallow Chapter 1',
    '',
    '### Deep Detail A',
    '',
    'Paragraph under deep detail A.',
    '',
    '# Shallow Chapter 2',
    '',
    '### Deep Detail B',
    '',
    'Paragraph under deep detail B.',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(vault.path, 'Welcome.md'), welcomeMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Topics', 'Architecture.md'), archMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Topics', 'Summary.md'), summaryMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Topics', 'LongGuide.md'), longGuideMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Topics', 'ShallowGuide.md'), shallowGuideMd, 'utf8');

  // Force vault rescan so link & tag index has every fixture file immediately
  await fetch(`${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/rescan`, {
    method: 'POST',
    headers: { origin: BASE, cookie },
  });

  return { vault, archMd, longGuideMd };
}

try {
  heading('Start scratch server and seed fixture Obsidian vault');
  check(await waitForHealth(), 'scratch server healthy', BASE);
  const cookie = await apiLogin();
  const { vault, archMd, longGuideMd } = await createFixtureVault(cookie);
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

  heading('PA-256 Desktop: mode switch keeps scroll & cursor, Outline remembers heading level');
  const longGuideDiskPath = path.join(vault.path, 'Topics', 'LongGuide.md');
  const longGuideBeforeBytes = Buffer.from(longGuideMd, 'utf8');

  // Open LongGuide.md and switch to Live mode
  await page.locator('.vault-tree-row[data-tree-path="Topics/LongGuide.md"] .vault-tree-item-btn').dblclick();
  await until(async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Topics/LongGuide.md', 6000);
  await page.click('[data-note-mode="live"]');
  await page.waitForSelector('.cm-notes-mode-live .cm-editor', { timeout: 8000 });
  await sleep(200);

  // Scroll halfway down LongGuide.md in Live mode and place cursor on a visible line in Section 5
  const readCmViewportInfo = async () =>
    page.locator('.cm-notes-editor').evaluate((el) => {
      const scroller = el.querySelector('.cm-scroller');
      const scrollerRect = scroller?.getBoundingClientRect();
      const visibleLines = Array.from(el.querySelectorAll('.cm-lineNumbers .cm-gutterElement'))
        .map((n) => ({
          num: Number((n.textContent ?? '').trim()),
          rect: n.getBoundingClientRect(),
          active: n.classList.contains('cm-activeLineGutter'),
          hidden: getComputedStyle(n).visibility === 'hidden',
        }))
        .filter(
          (item) =>
            !item.hidden &&
            Number.isInteger(item.num) &&
            item.num >= 1 &&
            scrollerRect &&
            item.rect.bottom > scrollerRect.top + 2 &&
            item.rect.top < scrollerRect.bottom - 2,
        );
      const activeEl = el.querySelector('.cm-activeLineGutter');
      return {
        scrollTop: scroller?.scrollTop ?? 0,
        topLine: visibleLines[0]?.num ?? 1,
        bottomLine: visibleLines[visibleLines.length - 1]?.num ?? 1,
        activeLine: activeEl ? Number((activeEl.textContent ?? '').trim()) : null,
      };
    });

  await page.locator('.cm-notes-editor .cm-scroller').evaluate((scroller) => {
    scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) * 0.5);
  });
  await sleep(250);
  const sec5LineEl = page.locator('.cm-content .cm-line', { hasText: 'Section 5 opening paragraph' }).first();
  const sec5Box = await sec5LineEl.boundingBox();
  if (sec5Box) {
    await page.mouse.click(sec5Box.x + 24, sec5Box.y + sec5Box.height / 2);
  }
  await sleep(200);
  const liveBefore = await readCmViewportInfo();

  // Live -> Source: same lines on screen, cursor line unchanged
  await page.click('[data-note-mode="source"]');
  await page.waitForSelector('.cm-notes-mode-source .cm-editor', { timeout: 6000 });
  await sleep(250);
  const sourceAfter = await readCmViewportInfo();
  check(
    sourceAfter.scrollTop > 100 &&
      Math.abs(sourceAfter.topLine - liveBefore.topLine) <= 4 &&
      sourceAfter.activeLine === liveBefore.activeLine,
    'Live -> Source preserves visible lines and cursor position',
    JSON.stringify({ liveBefore, sourceAfter }),
  );

  // Source -> Live: same lines on screen, cursor line unchanged
  await page.click('[data-note-mode="live"]');
  await page.waitForSelector('.cm-notes-mode-live .cm-editor', { timeout: 6000 });
  await sleep(250);
  const liveAfterBack = await readCmViewportInfo();
  check(
    liveAfterBack.scrollTop > 100 &&
      Math.abs(liveAfterBack.topLine - liveBefore.topLine) <= 4 &&
      liveAfterBack.activeLine === liveBefore.activeLine,
    'Source -> Live preserves visible lines and cursor position',
    JSON.stringify({ liveBefore, liveAfterBack }),
  );

  // Live -> Read: same section on screen (not reset to top)
  await page.click('[data-note-mode="read"]');
  await page.waitForSelector('.notes-reader-scroll', { timeout: 6000 });
  await sleep(250);
  const readAfterLive = await page.locator('.notes-reader-scroll').evaluate((scroller) => {
    const scrollerRect = scroller.getBoundingClientRect();
    const visibleHeadings = Array.from(scroller.querySelectorAll('h1, h2, h3'))
      .filter((h) => {
        const r = h.getBoundingClientRect();
        return r.bottom > scrollerRect.top && r.top < scrollerRect.bottom;
      })
      .map((h) => (h.textContent ?? '').trim());
    const sec5Para = Array.from(scroller.querySelectorAll('p')).find((p) =>
      (p.textContent ?? '').includes('Section 5 opening paragraph'),
    );
    const sec5Rect = sec5Para?.getBoundingClientRect();
    const sec5Visible = Boolean(
      sec5Rect && sec5Rect.bottom > scrollerRect.top && sec5Rect.top < scrollerRect.bottom,
    );
    return { scrollTop: scroller.scrollTop, visibleHeadings, sec5Visible };
  });
  check(
    readAfterLive.scrollTop > 150 && readAfterLive.sec5Visible,
    'Live -> Read keeps the same section on screen instead of resetting to top',
    JSON.stringify(readAfterLive),
  );

  // Read -> Live (without scrolling in Read, via Ctrl+E): cursor restored where it was, same section on screen
  await page.keyboard.press('Control+e');
  await page.waitForSelector('.cm-notes-mode-live .cm-editor', { timeout: 6000 });
  await sleep(250);
  const liveAfterReadRoundTrip = await readCmViewportInfo();
  check(
    liveAfterReadRoundTrip.scrollTop > 100 &&
      liveAfterReadRoundTrip.activeLine === liveBefore.activeLine,
    'Read -> Live via Ctrl+E restores prior cursor and keeps section on screen',
    JSON.stringify({ liveBefore, liveAfterReadRoundTrip }),
  );

  // Switch back to Read, scroll to Section 8, switch Read -> Live: cursor lands at Section 8 and stays on screen
  await page.click('[data-note-mode="read"]');
  await page.waitForSelector('.notes-reader-scroll', { timeout: 6000 });
  await sleep(150);
  await page.locator('.notes-reader-scroll').evaluate((scroller) => {
    const h = scroller.querySelector('#section-8');
    if (h) {
      const scrollerRect = scroller.getBoundingClientRect();
      const hRect = h.getBoundingClientRect();
      scroller.scrollTop += hRect.top - scrollerRect.top - 16;
    }
  });
  await sleep(150);
  const sec8SourceLine = await page.locator('.notes-reader #section-8').getAttribute('data-source-line');
  await page.click('[data-note-mode="live"]');
  await page.waitForSelector('.cm-notes-mode-live .cm-editor', { timeout: 6000 });
  await sleep(250);
  const liveAtSec8 = await readCmViewportInfo();
  check(
    sec8SourceLine !== null &&
      liveAtSec8.activeLine === Number(sec8SourceLine) &&
      Math.abs(liveAtSec8.topLine - Number(sec8SourceLine)) <= 3,
    'Read -> Live after scrolling in Read places cursor at top visible block and keeps height',
    JSON.stringify({ sec8SourceLine, liveAtSec8 }),
  );

  // Plain mode switches must not alter file bytes on disk
  const longGuideAfterBytes = fs.readFileSync(longGuideDiskPath);
  check(
    Buffer.compare(longGuideBeforeBytes, longGuideAfterBytes) === 0,
    'switching Read / Live / Source leaves LongGuide.md byte-identical on disk',
  );

  // Outline heading-level preference persistence
  const outlineToggle = page.locator('button[aria-label="Toggle outline"]');
  await outlineToggle.click();
  await page.waitForSelector('[data-testid="notes-outline-docked"]', { timeout: 5000 });
  const outlinePanel = page.locator('[data-testid="notes-outline-docked"]');
  await outlinePanel.locator('.notes-outline-level-btn', { hasText: 'H2' }).click();
  await sleep(150);
  check(
    (await outlinePanel.locator('.notes-outline-level-btn', { hasText: 'H2' }).getAttribute('aria-pressed')) === 'true' &&
      (await outlinePanel.locator('.notes-outline-item.level-3').count()) === 0,
    'Outline H2 selector hides H3 items',
  );

  // Close outline, open ShallowGuide (only H1 + H3, no H2), reopen outline -> falls back to H1 without overwriting H2
  await outlineToggle.click();
  await until(async () => (await outlinePanel.count()) === 0, 4000);
  await page.locator('.vault-tree-row[data-tree-path="Topics/ShallowGuide.md"] .vault-tree-item-btn').dblclick();
  await until(async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Topics/ShallowGuide.md', 6000);
  await outlineToggle.click();
  await page.waitForSelector('[data-testid="notes-outline-docked"]', { timeout: 5000 });
  await sleep(150);
  check(
    (await outlinePanel.locator('.notes-outline-level-btn', { hasText: 'H1' }).getAttribute('aria-pressed')) === 'true' &&
      (await outlinePanel.locator('.notes-outline-item.level-3').count()) === 0,
    'Outline on H1+H3 note falls back to nearest shallower level (H1) without losing saved H2',
  );

  // Switch back to LongGuide.md -> still H2!
  await page.locator('.vault-tree-row[data-tree-path="Topics/LongGuide.md"] .vault-tree-item-btn').dblclick();
  await until(async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Topics/LongGuide.md', 6000);
  const restoredH2OnSwitch = await until(
    async () =>
      (await outlinePanel.locator('.notes-outline-level-btn', { hasText: 'H2' }).getAttribute('aria-pressed')) === 'true' &&
      (await outlinePanel.locator('.notes-outline-item.level-3').count()) === 0,
    5000,
  );
  check(restoredH2OnSwitch, 'Outline restores saved H2 choice when opening another note with H2 headings');

  // Reload page -> Outline H2 survives full page reload!
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="notes-outline-docked"]', { timeout: 15_000 });
  const survivedReloadH2 = await until(
    async () =>
      (await page.locator('[data-testid="notes-outline-docked"] .notes-outline-level-btn', { hasText: 'H2' }).getAttribute('aria-pressed')) === 'true' &&
      (await page.locator('[data-testid="notes-outline-docked"] .notes-outline-item.level-3').count()) === 0,
    6000,
  );
  check(survivedReloadH2, 'Outline heading-level choice (H2) survives full page reload');

  // ---- PA-255: Notes breakout mode (desktop popup, reuse, Zen, persistence isolation, conflict, full-app return) ----
  heading('PA-255 Desktop breakout: popup window, reuse, shortcuts, Zen persistence, live sync/conflict');
  // Verify breakout URL response headers match normal app shell (no framing allowed)
  const breakoutHeadRes = await fetch(`${BASE}/`);
  const breakoutXfo = (breakoutHeadRes.headers.get('x-frame-options') || '').toUpperCase();
  const breakoutCsp = breakoutHeadRes.headers.get('content-security-policy') || '';
  check(
    breakoutXfo === 'DENY' && breakoutCsp.includes("frame-ancestors 'none'"),
    'breakout route keeps normal app shell framing headers (X-Frame-Options: DENY + frame-ancestors none)',
    `xfo=${breakoutXfo}`,
  );

  // Switch main window to Welcome.md and verify Breakout button sits next to star/pin
  await page.locator('.vault-tree-row[data-tree-path="Welcome.md"] .vault-tree-item-btn').dblclick();
  await until(async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Welcome.md', 6000);
  const breakoutBtn = page.locator('[data-note-action="breakout"]');
  check(
    (await breakoutBtn.isVisible()) &&
      (await breakoutBtn.getAttribute('title')) === 'Breakout (open in focused window)',
    'Breakout button renders in note head next to star/pin with expected tooltip',
  );

  // Click Breakout -> opens focused popup window on #/breakout/notes/<vault>/<note>
  const [breakoutPage] = await Promise.all([
    desktopCtx.waitForEvent('page'),
    breakoutBtn.click(),
  ]);
  await breakoutPage.waitForSelector('[data-testid="notes-breakout-page"]', { timeout: 15_000 });
  await breakoutPage.waitForSelector('.notes-reader', { timeout: 10_000 });
  await breakoutPage.waitForSelector('[data-testid="notes-breakout-tree"]', { timeout: 10_000 });

  check(
    breakoutPage.url().includes(`#/breakout/notes/${encodeURIComponent(vault.id)}/Welcome.md`) &&
      !breakoutPage.url().includes('/embed/'),
    'Breakout popup opens on #/breakout/notes/<vault>/<note> (not /embed/)',
    breakoutPage.url(),
  );
  check(
    (await breakoutPage.locator('.desktop-shell').count()) === 0 &&
      (await breakoutPage.locator('.host-rail').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-floating-chat-launcher"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-chat-toggle-btn"]').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-chat-toggle-btn"]').getAttribute('aria-expanded')) === 'false',
    'Breakout omits app shell, host rail, and floating chat pill; chat panel is collapsed by default with toggle button visible',
  );
  check(
    (await breakoutPage.locator('[data-testid="notes-breakout-tree"]').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-tab-bar"]').isVisible()),
    'Breakout shows vault file tree and vault-scoped note tabs',
  );
  const breakoutTitle1 = await until(async () => (await breakoutPage.title()) === 'Welcome', 5000);
  check(breakoutTitle1, 'Breakout document.title matches active note name', await breakoutPage.title());
  const desktopBreakoutBox = await breakoutPage.evaluate(() => {
    const vw = window.innerWidth;
    const tree = document.querySelector('[data-testid="notes-breakout-tree"]');
    const treeRect = tree?.getBoundingClientRect();
    const treeActions = tree?.querySelector('.notes-breakout-tree-actions');
    const treeActionsRect = treeActions?.getBoundingClientRect();
    const titleEl = document.querySelector('.notes-topbar--breakout .notes-topbar-title strong');
    const titleRect = titleEl?.getBoundingClientRect();
    const fullAppEl = document.querySelector('[data-testid="notes-breakout-full-app-btn"]');
    const fullAppRect = fullAppEl?.getBoundingClientRect();
    const moreEl = document.querySelector('.notes-topbar--breakout button[aria-label="Vault actions"]');
    const moreRect = moreEl?.getBoundingClientRect();
    return {
      vw,
      treeRight: treeRect ? Math.round(treeRect.right) : 0,
      actionsRight: treeActionsRect ? Math.round(treeActionsRect.right) : 0,
      titleWidth: titleRect ? Math.round(titleRect.width) : 0,
      fullAppRight: fullAppRect ? Math.round(fullAppRect.right) : 0,
      moreRight: moreRect ? Math.round(moreRect.right) : 0,
    };
  });
  check(
    desktopBreakoutBox.actionsRight <= desktopBreakoutBox.treeRight + 1 &&
      desktopBreakoutBox.titleWidth >= 30 &&
      desktopBreakoutBox.fullAppRight <= desktopBreakoutBox.vw &&
      desktopBreakoutBox.moreRight <= desktopBreakoutBox.vw,
    'Desktop breakout tree and slim head fit cleanly without overflow or clipped buttons',
    JSON.stringify(desktopBreakoutBox),
  );
  await breakoutPage.screenshot({ path: path.join(SHOTS, 'notes-breakout-desktop.png') });

  // Clicking Breakout again in main window on a different note reuses the same popup window
  const pageCountBeforeReuse = desktopCtx.pages().length;
  await page.locator('.vault-tree-row[data-tree-path="Topics/Architecture.md"] .vault-tree-item-btn').dblclick();
  await until(
    async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Topics/Architecture.md',
    6000,
  );
  await breakoutBtn.click();
  const reusedPopup = await until(
    async () =>
      breakoutPage.url().includes('Architecture.md') && (await breakoutPage.title()) === 'Architecture',
    6000,
  );
  check(
    reusedPopup && desktopCtx.pages().length === pageCountBeforeReuse,
    'Clicking Breakout again reuses the existing per-vault popup window and navigates it',
    `pages=${desktopCtx.pages().length}, title=${await breakoutPage.title()}`,
  );

  // ---- PA-263: Desktop breakout AI chat panel (collapsed by default, Ctrl+Shift+L, resize, isolated persistence, Zen, promote) ----
  // Seed a Pocket Agent chat attached to this vault so the breakout panel can open and promote a real chat.
  const seededChatRes = await fetch(`${BASE}/api/planner/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({ docWorkspaceId: vault.id, title: 'Breakout Assistant' }),
  });
  check(seededChatRes.ok, 'Seeded Pocket Agent vault chat for PA-263 breakout checks', `status=${seededChatRes.status}`);
  const seededChat = await seededChatRes.json();

  // Ctrl+Shift+L opens the right-hand AI chat panel in breakout, and toggles it closed again
  await breakoutPage.bringToFront();
  await breakoutPage.keyboard.press('Control+Shift+L');
  const chatOpenedByShortcut = await until(
    async () =>
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] .vault-chat-panel').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-chat-toggle-btn"]').getAttribute('aria-expanded')) === 'true',
    5000,
  );
  check(chatOpenedByShortcut, 'Ctrl/Cmd+Shift+L opens the right-hand AI chat panel in desktop breakout');

  await breakoutPage.keyboard.press('Control+Shift+L');
  const chatClosedByShortcut = await until(
    async () =>
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-chat-toggle-btn"]').getAttribute('aria-expanded')) === 'false',
    4000,
  );
  check(chatClosedByShortcut, 'Ctrl/Cmd+Shift+L collapses the breakout AI chat panel');

  // Reopen via topbar toggle, select the seeded Pocket Agent chat, verify note context chip & resize persistence
  await breakoutPage.locator('[data-testid="notes-chat-toggle-btn"]').click();
  await breakoutPage.waitForSelector('[data-testid="notes-breakout-chat-panel"] .vault-chat-row', { timeout: 8000 });
  await breakoutPage
    .locator('[data-testid="notes-breakout-chat-panel"] .vault-chat-row', { hasText: 'Breakout Assistant' })
    .click();
  const chatContextVisible = await until(
    async () => {
      const chip = breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] [aria-label="Current note context"]');
      return (await chip.isVisible()) && (await chip.innerText()).includes('Architecture.md');
    },
    6000,
  );
  check(chatContextVisible, 'Breakout AI chat pane displays current-note context chip for Architecture.md');

  // Resize right-hand chat panel via keyboard on resizer (ArrowRight narrows by 16px × 4 = 64px: 420 -> 356px)
  const chatPanelEl = breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]');
  const chatWidthBefore = Math.round((await chatPanelEl.boundingBox()).width);
  const chatResizer = breakoutPage.locator('[data-testid="notes-breakout-chat-resizer"]');
  await chatResizer.focus();
  for (let i = 0; i < 4; i += 1) {
    await breakoutPage.keyboard.press('ArrowRight');
  }
  const chatResized = await until(async () => {
    const box = await chatPanelEl.boundingBox();
    return box && Math.round(box.width) <= chatWidthBefore - 48;
  }, 4000);
  const chatWidthAfter = Math.round((await chatPanelEl.boundingBox()).width);
  check(
    chatResized,
    'Breakout right-hand AI chat panel is resizable',
    `before=${chatWidthBefore}px after=${chatWidthAfter}px`,
  );
  await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] textarea').click();
  await breakoutPage.screenshot({ path: path.join(SHOTS, 'notes-breakout-desktop-chat.png') });

  // Verify breakout chat state is persisted under `pocketagent:breakout:*` and did not touch main `chat-panel-pref`
  const storageIsolation = await breakoutPage.evaluate((vId) => {
    const breakoutKey = `pocketagent:breakout:local:${encodeURIComponent(vId)}`;
    const breakoutRaw = window.localStorage.getItem(breakoutKey);
    const mainOpen = window.localStorage.getItem(`pocketagent:vault-chat-open:local:${vId}`);
    const mainActive = window.localStorage.getItem(`pocketagent:vault-chat-active:local:${vId}`);
    const parsed = breakoutRaw ? JSON.parse(breakoutRaw) : null;
    return { parsed, mainOpen, mainActive };
  }, vault.id);
  check(
    storageIsolation.parsed?.chatOpen === true &&
      storageIsolation.parsed?.chatWidth === chatWidthAfter &&
      storageIsolation.parsed?.activeChat?.kind === 'pocket' &&
      storageIsolation.parsed?.activeChat?.chatId === seededChat.id &&
      storageIsolation.mainOpen === null &&
      storageIsolation.mainActive === null,
    'Breakout chat open/width/activeChat persist under pocketagent:breakout:* without altering main chat-panel-pref',
    JSON.stringify(storageIsolation),
  );

  // Ctrl+\ collapses and restores the breakout file tree
  await breakoutPage.keyboard.press('Control+Backslash');
  const treeHiddenByShortcut = await until(
    async () => (await breakoutPage.locator('[data-testid="notes-breakout-tree"]').count()) === 0,
    4000,
  );
  await breakoutPage.keyboard.press('Control+Backslash');
  const treeRestoredByShortcut = await until(
    async () => await breakoutPage.locator('[data-testid="notes-breakout-tree"]').isVisible(),
    4000,
  );
  check(
    treeHiddenByShortcut && treeRestoredByShortcut,
    'Ctrl/Cmd+\\ collapses and restores breakout file tree',
  );

  // Collapse Topics folder in breakout and confirm main app's folder expansion stays independent
  const breakoutTopicsToggle = breakoutPage.locator(
    '[data-testid="notes-breakout-tree"] .vault-tree-row[data-tree-path="Topics"] .vault-tree-item-btn',
  );
  if (await breakoutTopicsToggle.isVisible()) {
    await breakoutTopicsToggle.click();
    await sleep(150);
  }
  const mainStillExpandedTopics = await page
    .locator('.vault-tree-row[data-tree-path="Topics/Architecture.md"]')
    .isVisible();
  check(
    mainStillExpandedTopics,
    'Breakout collapsed folders persist independently from main app tree',
  );

  // Zen toggle hides tree, tab strip, status bar, AND the open AI chat panel, and survives full reload
  await breakoutPage.locator('[data-testid="notes-breakout-zen-btn"]').click();
  const zenEntered = await until(
    async () =>
      (await breakoutPage.locator('[data-testid="notes-breakout-page"]').getAttribute('data-zen')) === '1' &&
      (await breakoutPage.locator('[data-testid="notes-breakout-tree"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-tab-bar"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-status-bar"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').count()) === 0,
    4000,
  );
  check(zenEntered, 'Zen toggle hides file tree, tab strip, status bar, and AI chat panel');
  await breakoutPage.screenshot({ path: path.join(SHOTS, 'notes-breakout-zen.png') });

  await breakoutPage.reload({ waitUntil: 'domcontentloaded' });
  await breakoutPage.waitForSelector('[data-testid="notes-breakout-page"]', { timeout: 15_000 });
  const zenPersisted = await until(
    async () =>
      (await breakoutPage.locator('[data-testid="notes-breakout-page"]').getAttribute('data-zen')) === '1' &&
      (await breakoutPage.locator('[data-testid="notes-breakout-tree"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-tab-bar"]').count()) === 0 &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').count()) === 0,
    5000,
  );
  check(zenPersisted, 'Zen state persists across breakout reload independently of main app');
  check(
    await page.locator('.sidebar').isVisible(),
    'Main app sidebar remains unaffected by breakout Zen mode',
  );

  // Exit Zen mode -> restores tree, tab strip, AND the AI chat panel with its saved width & active chat
  await breakoutPage.locator('[data-testid="notes-breakout-zen-btn"]').click();
  const zenExited = await until(
    async () =>
      (await breakoutPage.locator('[data-testid="notes-breakout-tree"]').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-tab-bar"]').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').isVisible()) &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] .planner-chat-pane--embedded').isVisible()),
    6000,
  );
  const restoredChatWidth = Math.round((await chatPanelEl.boundingBox()).width);
  check(
    zenExited && Math.abs(restoredChatWidth - chatWidthAfter) <= 2,
    'Exiting Zen mode restores file tree, note tab strip, and AI chat panel with saved width and active chat',
    `restoredWidth=${restoredChatWidth}px expected=${chatWidthAfter}px`,
  );

  // Reload breakout with chat open -> chat open/width/activeChat survive reload independently of main app
  await breakoutPage.reload({ waitUntil: 'domcontentloaded' });
  await breakoutPage.waitForSelector('[data-testid="notes-breakout-chat-panel"]', { timeout: 15_000 });
  const chatSurvivedReload = await until(
    async () =>
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] .planner-chat-pane--embedded').isVisible()) &&
      Math.abs(Math.round((await chatPanelEl.boundingBox()).width) - chatWidthAfter) <= 2,
    6000,
  );
  check(chatSurvivedReload, 'Breakout chat open state, width, and active chat survive page reload');
  check(
    (await page.locator('[data-testid="notes-floating-chat-window"]').count()) === 0,
    'Main app chat panel remains closed while breakout chat panel is open',
  );

  // Promote to full tab -> opens the chat in the main app opener window and detaches breakout pane
  await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] button[aria-label="Open chat in full view"]').click();
  const promotedToOpener = await until(
    async () =>
      page.url().includes(`#/planner/${encodeURIComponent(seededChat.id)}`) &&
      (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"] .planner-chat-pane--embedded').count()) === 0,
    6000,
  );
  check(
    promotedToOpener,
    '"Promote to full tab" opens the chat in the main app opener window and detaches the breakout pane',
    page.url(),
  );

  // Collapse breakout chat panel and return main window to the vault before conflict & full-app tests
  await breakoutPage.locator('[data-testid="notes-chat-toggle-btn"]').click();
  await until(async () => (await breakoutPage.locator('[data-testid="notes-breakout-chat-panel"]').count()) === 0, 4000);
  await page.bringToFront();
  await page.goto(`${BASE}/#/notes/${encodeURIComponent(vault.id)}/Welcome.md`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('.vault-tree-row[data-tree-path="Topics/Summary.md"]', { timeout: 10_000 });

  // Simultaneous editing between breakout and main app: no lost edits, conflict banner surfaces cleanly
  await page.bringToFront();
  await page.locator('.vault-tree-row[data-tree-path="Topics/Summary.md"] .vault-tree-item-btn').dblclick();
  await until(
    async () => (await page.locator('.notes-topbar-path').innerText()).trim() === 'Topics/Summary.md',
    6000,
  );
  await page.locator('[data-note-mode="source"]').click();
  await page.waitForSelector('.cm-content', { timeout: 6000 });

  await breakoutPage.bringToFront();
  await breakoutPage.locator('[data-testid="notes-breakout-tree"] .vault-tree-row[data-tree-path="Topics"] .vault-tree-item-btn').click();
  await breakoutPage.waitForSelector(
    '[data-testid="notes-breakout-tree"] .vault-tree-row[data-tree-path="Topics/Summary.md"]',
    { timeout: 6000 },
  );
  await breakoutPage
    .locator('[data-testid="notes-breakout-tree"] .vault-tree-row[data-tree-path="Topics/Summary.md"] .vault-tree-item-btn')
    .dblclick();
  await until(
    async () => (await breakoutPage.locator('.notes-topbar-path').innerText()).trim() === 'Topics/Summary.md',
    6000,
  );
  await breakoutPage.locator('[data-note-mode="source"]').click();
  await breakoutPage.waitForSelector('.cm-content', { timeout: 6000 });

  // Type an unsaved draft in breakout, then save a competing edit from main app -> conflict banner in breakout without losing draft
  await breakoutPage.locator('.cm-content').click();
  await breakoutPage.keyboard.press('End');
  await breakoutPage.keyboard.type('\nBreakout draft line');

  await page.bringToFront();
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type('\nMain window saved line');
  await page.keyboard.press('Control+s');
  await until(
    async () => (await page.locator('.notes-save-pill').innerText()).trim() === 'Saved',
    6000,
  );

  await breakoutPage.bringToFront();
  const conflictInBreakout = await until(
    async () =>
      (await breakoutPage.locator('.notes-conflict-banner').isVisible()) &&
      (await breakoutPage.locator('.cm-content').innerText()).includes('Breakout draft line'),
    8000,
  );
  check(
    conflictInBreakout,
    'Concurrent edit between main window and breakout triggers conflict banner with unsaved draft preserved',
  );
  // Reload disk version in breakout so the window is clean before testing Open in full app
  await breakoutPage.locator('.notes-conflict-banner button:has-text("Reload")').click();
  await until(
    async () => (await breakoutPage.locator('.notes-conflict-banner').count()) === 0,
    5000,
  );

  // Open a different note in breakout and click "Open in full app" -> navigates the opener to that note
  await breakoutPage
    .locator('[data-testid="notes-breakout-tree"] .vault-tree-row[data-tree-path="Welcome.md"] .vault-tree-item-btn')
    .dblclick();
  await until(
    async () => (await breakoutPage.locator('.notes-topbar-path').innerText()).trim() === 'Welcome.md',
    6000,
  );
  await breakoutPage.locator('[data-testid="notes-breakout-full-app-btn"]').click();
  const openerNavigated = await until(
    async () =>
      page.url().includes(`#/notes/${encodeURIComponent(vault.id)}/Welcome.md`) &&
      (await page.locator('.notes-topbar-path').innerText()).trim() === 'Welcome.md',
    6000,
  );
  check(
    openerNavigated,
    '"Open in full app" navigates the opener window to the normal #/notes/... route',
    page.url(),
  );
  await breakoutPage.close();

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

  // PA-256 Phone: Read <-> plain <textarea> preserves scroll and selection
  await phonePage.locator('button[aria-label="Back to files"]').click();
  await phonePage.waitForSelector('.vault-tree-row[data-tree-path="Topics/LongGuide.md"]', { timeout: 6000 });
  await phonePage.locator('.vault-tree-row[data-tree-path="Topics/LongGuide.md"] .vault-tree-item-btn').click();
  await phonePage.waitForSelector('.notes-reader #section-5', { timeout: 6000 });
  await phonePage.locator('.notes-reader-scroll').evaluate((scroller) => {
    const h = scroller.querySelector('#section-5');
    if (h) {
      const scrollerRect = scroller.getBoundingClientRect();
      const hRect = h.getBoundingClientRect();
      scroller.scrollTop += hRect.top - scrollerRect.top - 16;
    }
  });
  await sleep(150);
  await phonePage.locator('button:has-text("Edit")').click();
  await phonePage.waitForSelector('.notes-plain-editor', { timeout: 5000 });
  await sleep(200);
  const phoneEditState = await phonePage.locator('.notes-plain-editor').evaluate((ta) => ({
    scrollTop: ta.scrollTop,
    selectionStart: ta.selectionStart,
    atCursor: ta.value.slice(ta.selectionStart, ta.selectionStart + 12),
  }));
  check(
    phoneEditState.scrollTop > 150 && phoneEditState.atCursor.startsWith('## Section 5'),
    'Phone Read -> Edit places textarea cursor at top visible block and keeps scroll position',
    JSON.stringify(phoneEditState),
  );
  await phonePage.locator('button:has-text("Read")').click();
  await phonePage.waitForSelector('.notes-reader-scroll', { timeout: 5000 });
  await sleep(200);
  const phoneReadBack = await phonePage.locator('.notes-reader-scroll').evaluate((scroller) => {
    const scrollerRect = scroller.getBoundingClientRect();
    const h = scroller.querySelector('#section-5');
    const r = h?.getBoundingClientRect();
    return {
      scrollTop: scroller.scrollTop,
      sec5InView: Boolean(r && r.bottom > scrollerRect.top - 80 && r.top < scrollerRect.bottom),
    };
  });
  check(
    phoneReadBack.scrollTop > 150 && phoneReadBack.sec5InView,
    'Phone Edit -> Read keeps the same section on screen',
    JSON.stringify(phoneReadBack),
  );

  // ---- PA-255 / PA-263: Phone breakout mode (chrome-less slim head + ☰ tree sheet + AI chat sheet, no new window) ----
  heading('PA-255 / PA-263 Phone breakout: slim head with ☰ tree sheet, AI chat sheet, and in-place full-app return');
  const phonePagesBeforeBreakout = phoneCtx.pages().length;
  await phonePage.goto(`${BASE}/#/breakout/notes/${encodeURIComponent(vault.id)}/Welcome.md`, {
    waitUntil: 'domcontentloaded',
  });
  await phonePage.waitForSelector('[data-testid="notes-breakout-page"]', { timeout: 15_000 });
  await phonePage.waitForSelector('.notes-reader', { timeout: 10_000 });
  await phonePage.waitForSelector('[data-testid="notes-chat-toggle-btn"]', { timeout: 10_000 });

  check(
    (await phonePage.locator('[data-testid="notes-breakout-menu-btn"]').isVisible()) &&
      (await phonePage.locator('[data-testid="notes-chat-toggle-btn"]').isVisible()) &&
      (await phonePage.locator('[data-testid="notes-chat-toggle-btn"]').getAttribute('aria-expanded')) === 'false' &&
      (await phonePage.locator('[data-testid="notes-chat-sheet"]').count()) === 0 &&
      (await phonePage.locator('.desktop-shell').count()) === 0 &&
      (await phonePage.locator('[data-testid="notes-tab-bar"]').count()) === 0 &&
      (await phonePage.locator('.agent-live-pill').count()) === 0,
    'Phone breakout renders slim head with ☰ and collapsed AI chat button, and no desktop shell, tabs, or LIVE pill',
  );
  check(
    (await phonePage.title()) === 'Welcome',
    'Phone breakout document.title matches note name',
    await phonePage.title(),
  );
  const phoneBreakoutBox = await phonePage.evaluate(() => {
    const vw = window.innerWidth;
    const titleEl = document.querySelector('.notes-topbar--breakout .notes-topbar-title strong');
    const titleRect = titleEl?.getBoundingClientRect();
    const fullAppEl = document.querySelector('[data-testid="notes-breakout-full-app-btn"]');
    const fullAppRect = fullAppEl?.getBoundingClientRect();
    const moreEl = document.querySelector('.notes-topbar--breakout button[aria-label="Vault actions"]');
    const moreRect = moreEl?.getBoundingClientRect();
    return {
      vw,
      titleWidth: titleRect ? Math.round(titleRect.width) : 0,
      fullAppRight: fullAppRect ? Math.round(fullAppRect.right) : 0,
      moreRight: moreRect ? Math.round(moreRect.right) : 0,
    };
  });
  check(
    phoneBreakoutBox.titleWidth >= 30 &&
      phoneBreakoutBox.fullAppRight <= phoneBreakoutBox.vw &&
      phoneBreakoutBox.moreRight > 0 &&
      phoneBreakoutBox.moreRight <= phoneBreakoutBox.vw,
    'Phone breakout slim head displays note title and fits all controls within viewport',
    JSON.stringify(phoneBreakoutBox),
  );
  await phonePage.screenshot({ path: path.join(SHOTS, 'notes-breakout-phone.png') });

  // Tap AI Chat button on phone breakout -> opens full-screen chat sheet with note context chip
  await phonePage.locator('[data-testid="notes-chat-toggle-btn"]').click();
  await phonePage.waitForSelector('[data-testid="notes-chat-sheet"] .vault-chat-row', { timeout: 8000 });
  check(
    await phonePage.locator('[data-testid="notes-chat-sheet"]').isVisible(),
    'Phone breakout chat toggle opens full-screen AI chat sheet',
  );
  await phonePage
    .locator('[data-testid="notes-chat-sheet"] .vault-chat-row', { hasText: 'Breakout Assistant' })
    .click();
  const phoneChatContext = await until(
    async () => {
      const chip = phonePage.locator('[data-testid="notes-chat-sheet"] [aria-label="Current note context"]');
      return (await chip.isVisible()) && (await chip.innerText()).includes('Welcome.md');
    },
    6000,
  );
  check(phoneChatContext, 'Phone breakout AI chat sheet opens vault chat with current-note context chip');
  await phonePage.screenshot({ path: path.join(SHOTS, 'notes-breakout-phone-chat.png') });
  await phonePage.locator('[data-testid="notes-chat-sheet"] button[aria-label="Close AI chat panel"]').click();
  const phoneChatClosed = await until(
    async () => (await phonePage.locator('[data-testid="notes-chat-sheet"]').count()) === 0,
    4000,
  );
  check(phoneChatClosed, 'Closing phone breakout AI chat sheet returns cleanly to the note');

  // Tap ☰ -> opens tree sheet; pick Architecture.md -> loads note & closes sheet
  await phonePage.locator('[data-testid="notes-breakout-menu-btn"]').click();
  await phonePage.waitForSelector('[data-testid="notes-breakout-tree-sheet"]', { timeout: 5000 });
  check(
    await phonePage.locator('[data-testid="notes-breakout-tree-sheet"]').isVisible(),
    'Phone ☰ button opens the file tree as a slide-over sheet',
  );
  await phonePage
    .locator('[data-testid="notes-breakout-tree-sheet"] .vault-tree-row[data-tree-path="Topics/Architecture.md"] .vault-tree-item-btn')
    .click();
  const phoneBreakoutSwitched = await until(
    async () =>
      (await phonePage.locator('[data-testid="notes-breakout-tree-sheet"]').count()) === 0 &&
      (await phonePage.title()) === 'Architecture',
    6000,
  );
  check(
    phoneBreakoutSwitched,
    'Selecting a note from the phone tree sheet loads it and closes the sheet',
    await phonePage.title(),
  );

  // Tap "Open in full app" on phone -> navigates in-place without spawning a new window
  await phonePage.locator('[data-testid="notes-breakout-full-app-btn"]').click();
  const phoneReturnedToFull = await until(
    async () =>
      phonePage.url().includes(`#/notes/${encodeURIComponent(vault.id)}/`) &&
      !phonePage.url().includes('#/breakout/'),
    6000,
  );
  check(
    phoneReturnedToFull && phoneCtx.pages().length === phonePagesBeforeBreakout,
    'Phone "Open in full app" returns to #/notes/... in-place with no new window',
    `pages=${phoneCtx.pages().length}, url=${phonePage.url()}`,
  );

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
