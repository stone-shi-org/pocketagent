#!/usr/bin/env node
/* global window, document, NodeFilter */
/**
 * PA-282 / PA-283 / PA-284 (Epic PA-280, Notes Annotations 2/5, 3/5, 4/5)
 * acceptance criteria in real Chrome at desktop (1440x900) and phone (iPhone 13) viewports:
 * - Read mode: highlight, remark, callout, match-all, inline callout cards, wikilink navigation,
 *   Annotations dock tab, outside-edit re-anchor, rename follow, unanchored re-attach, invalid sidecar
 * - Ask AI -> Annotate & agent create_note_annotation approval preview (PA-284)
 * - Live & Source modes (PA-283): CodeMirror 6 marks, widget dots, inline callout block widgets,
 *   no-op byte-identical note & zero sidecar write, annotate in Live, type above and inside a
 *   highlight, save (batched anchor write-back), reload in Read mode confirming identical spans
 * - Phone (iPhone 13 / coarse pointer): docked bottom selection bar, highlight creation,
 *   Annotations phone sheet, and plain `<textarea>` edit mode with no CodeMirror mounted
 *
 * Self-contained: starts a scratch backend with throwaway data root, workspace,
 * and HOME (never touches prod state; killed strictly by its own pid).
 *
 * `pnpm build` first. Run with: pnpm demo:annotations-ui
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-annotations-ui-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 19_400 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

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
let fakeLlmServer = null;
const cleanup = () => {
  try {
    fakeLlmServer?.close();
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

async function signInContext(context) {
  const cookie = await apiLogin();
  const [name, ...rest] = cookie.split('=');
  await context.addCookies([
    {
      name,
      value: rest.join('='),
      url: BASE,
    },
  ]);
  return cookie;
}

async function createFixtureVault(cookie) {
  const createRes = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({
      mode: 'new',
      name: 'Annotations Demo Vault',
      parentDir: workspace,
      folderName: 'annotations-demo',
    }),
  });
  if (!createRes.ok) {
    throw new Error(`Create vault failed: ${createRes.status} ${await createRes.text()}`);
  }
  const vault = await createRes.json();

  const consensusMd = [
    '---',
    'title: Distributed Systems',
    'tags:',
    '  - distributed',
    '  - study',
    '---',
    '',
    '# Distributed Systems',
    '',
    '## Consistent Hashing',
    '',
    'Consistent hashing maps keys onto a ring using virtual nodes to smooth shard skew across servers.',
    '',
    'Adding more virtual nodes reduces variance whenever a host joins or leaves the cluster, and see [[Replication]] for durability.',
    '',
    '## Consensus Safety',
    '',
    'Leader election uses randomized election timeouts so split votes resolve quickly without livelock.',
    '',
    'Quorum reads ensure linearizable visibility even during transient network partitions.',
    '',
    'Legacy sentence scheduled for deletion during external disk edit.',
    '',
    '```ts',
    'export function quorumSize(n: number): number {',
    '  return Math.floor(n / 2) + 1;',
    '}',
    '```',
  ].join('\n');

  const replicationMd = [
    '# Replication',
    '',
    'State-machine replication copies committed log entries to followers.',
    '',
    'Back to [[Distributed Systems]].',
  ].join('\n');

  const brokenMd = [
    '# Broken Sidecar Note',
    '',
    'This note has an unreadable annotation sidecar on disk.',
  ].join('\n');

  fs.writeFileSync(path.join(vault.path, 'Distributed Systems.md'), consensusMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Replication.md'), replicationMd, 'utf8');
  fs.writeFileSync(path.join(vault.path, 'Broken.md'), brokenMd, 'utf8');

  // Seed corrupt sidecar for Broken.md
  fs.mkdirSync(path.join(vault.path, '.annotations'), { recursive: true });
  fs.writeFileSync(
    path.join(vault.path, '.annotations', 'Broken.md.json'),
    '{ "version": 1, "note": "Broken.md", broken json!!!',
    'utf8',
  );

  // Trigger rescan so link index sees all seeded notes
  await fetch(`${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/rescan`, {
    method: 'POST',
    headers: { origin: BASE, cookie },
  });

  return { vault, consensusMd };
}

/**
 * Selects a specific substring inside `.notes-reader` using the browser Selection API
 * and dispatches `mouseup` (desktop) or `selectionchange` (touch) so AnnotationSelectionBar opens.
 */
async function selectTextInReader(page, needle, opts = {}) {
  const { occurrence = 0, touch = false } = opts;
  const okSel = await page.evaluate(
    ({ target, occ, isTouch }) => {
      const article = document.querySelector('article.notes-reader');
      if (!article) return false;
      const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parentEl = node.parentElement;
          if (!parentEl) return NodeFilter.FILTER_REJECT;
          if (parentEl.closest('[data-annotation-ui="true"], .code-block-header, .notes-properties-card')) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      const nodes = [];
      let full = '';
      let cur;
      while ((cur = walker.nextNode())) {
        const text = cur.textContent || '';
        nodes.push({ node: cur, start: full.length, end: full.length + text.length });
        full += text;
      }
      let searchFrom = 0;
      let matchIdx = -1;
      for (let i = 0; i <= occ; i++) {
        matchIdx = full.indexOf(target, searchFrom);
        if (matchIdx === -1) return false;
        searchFrom = matchIdx + 1;
      }
      const endIdx = matchIdx + target.length;
      const startSeg = nodes.find((n) => matchIdx >= n.start && matchIdx < n.end);
      const endSeg = nodes.find((n) => endIdx > n.start && endIdx <= n.end);
      if (!startSeg || !endSeg) return false;

      const range = document.createRange();
      range.setStart(startSeg.node, matchIdx - startSeg.start);
      range.setEnd(endSeg.node, endIdx - endSeg.start);
      const sel = window.getSelection();
      if (!sel) return false;
      sel.removeAllRanges();
      sel.addRange(range);

      if (isTouch) {
        document.dispatchEvent(new Event('selectionchange'));
        document.dispatchEvent(new Event('touchend'));
      } else {
        document.dispatchEvent(new Event('selectionchange'));
        document.dispatchEvent(new Event('mouseup'));
      }
      return true;
    },
    { target: needle, occ: occurrence, isTouch: touch },
  );
  if (!okSel) throw new Error(`Could not select text "${needle}" in article.notes-reader`);
  await sleep(touch ? 220 : 80);
}

try {
  heading('Start scratch backend & create fixture vault');
  check(await waitForHealth(), 'Scratch server healthy', BASE);
  const cookie = await apiLogin();
  const { vault } = await createFixtureVault(cookie);
  ok('Fixture vault created', `${vault.id} at ${vault.path}`);

  browser = await launchBrowser();

  // ---- DESKTOP (1440x900) ----
  heading('Desktop (1440×900): Highlight, Remark, Match-all Callout, Inline Card, Wikilink inside mark');
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  await signInContext(desktopCtx);
  const page = await desktopCtx.newPage();

  const noteUrl = `${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent('Distributed Systems.md')}`;
  await page.goto(noteUrl, { waitUntil: 'domcontentloaded' });
  check(
    await until(async () => (await page.locator('article.notes-reader').count()) > 0),
    'Note opened in Read mode',
  );
  const initialNoteBytes = fs.readFileSync(path.join(vault.path, 'Distributed Systems.md'), 'utf8');

  // 1. Highlight across a wikilink (`see Replication`)
  await selectTextInReader(page, 'see Replication');
  check(
    await until(async () => (await page.locator('.pa-selection-bar').isVisible())),
    'Desktop floating selection bar appeared',
  );
  await page.locator('.pa-selection-bar button[aria-label="Highlight Yellow"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"].pa-ann-color-yellow').count()) > 0),
    '1-click yellow highlight painted on DOM',
  );

  // Verify wikilink inside <mark> still navigates!
  await page.locator('article.notes-reader a.note-wikilink[data-note-path="Replication.md"]').click();
  check(
    await until(async () => {
      const txt = await page.locator('article.notes-reader').textContent();
      return Boolean(txt && txt.includes('State-machine replication'));
    }),
    'Wikilink inside <mark> navigated to Replication.md',
  );
  // Navigate back to Distributed Systems.md
  await page.locator('article.notes-reader a.note-wikilink[data-note-path="Distributed Systems.md"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"].pa-ann-color-yellow').count()) > 0),
    'Returned to Distributed Systems.md with highlight restored from sidecar',
  );

  // 2. Create a Remark via selection bar + composer
  await selectTextInReader(page, 'randomized election timeouts');
  await page.locator('.pa-selection-bar button', { hasText: 'Remark' }).click();
  check(
    await until(async () => await page.locator('.pa-ann-composer').isVisible()),
    'AnnotationComposer opened for Remark',
  );
  await page.locator('.pa-ann-composer button[aria-label="Color Green"]').click();
  await page.locator('.pa-ann-composer textarea').fill('Typically **150-300 ms** in Raft.');
  await page.locator('.pa-ann-composer button[type="submit"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"].pa-ann-kind-remark').count()) === 1),
    'Green remark mark painted',
  );

  // 3. Create a short-term Callout with match-all enabled ("virtual nodes" appears twice!)
  await selectTextInReader(page, 'virtual nodes', { occurrence: 0 });
  await page.locator('.pa-selection-bar button', { hasText: 'Callout' }).click();
  check(
    await until(async () => await page.locator('.pa-ann-composer').isVisible()),
    'AnnotationComposer opened for short-term Callout',
  );
  const prefilledTitle = await page.locator('.pa-ann-composer input.pa-ann-title-input').inputValue();
  check(prefilledTitle === 'virtual nodes', 'Short-term callout prefilled title', prefilledTitle);
  const matchAllBox = page.locator('.pa-ann-composer input[type="checkbox"]');
  check(await matchAllBox.isVisible(), 'Match-all checkbox offered for <=4-word term');
  await matchAllBox.check();
  await page.locator('.pa-ann-composer textarea').fill('Multiple logical positions per physical server.');
  await page.locator('.pa-ann-composer button[type="submit"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"].pa-ann-kind-callout').count()) >= 2),
    'Match-all painted both primary and secondary occurrences of "virtual nodes"',
  );
  check(
    (await page.locator('mark[data-pa-ann-mark="1"][data-ann-secondary="1"]').count()) >= 1,
    'Secondary match-all mark carries data-ann-secondary="1"',
  );

  // 4. Create an Inline Callout card on a longer phrase
  await selectTextInReader(page, 'Quorum reads ensure linearizable visibility');
  await page.locator('.pa-selection-bar button', { hasText: 'Callout' }).click();
  await page.locator('.pa-ann-composer button', { hasText: 'Inline card' }).click();
  await page.locator('.pa-ann-composer input.pa-ann-title-input').fill('Linearizability Note');
  await page.locator('.pa-ann-composer textarea').fill('Requires `R + W > N` overlap.');
  await page.locator('.pa-ann-composer button[type="submit"]').click();
  check(
    await until(async () => (await page.locator('.pa-ann-inline-host .callout.pa-ann-inline-card').count()) === 1),
    'Inline callout card portaled below paragraph with .callout class',
  );
  const inlineCardText = await page.locator('.pa-ann-inline-host .callout.pa-ann-inline-card').textContent();
  check(
    Boolean(inlineCardText && inlineCardText.includes('Personal') && inlineCardText.includes('Linearizability Note')),
    'Inline callout card displays Personal badge and title',
  );

  // Also add one highlight on the legacy sentence so we can test the Unanchored bucket later
  await selectTextInReader(page, 'Legacy sentence scheduled for deletion');
  await page.locator('.pa-selection-bar button[aria-label="Highlight Pink"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"].pa-ann-color-pink').count()) === 1),
    'Pink highlight created on legacy sentence',
  );

  // Verify non-destructive invariant: original note bytes on disk are byte-identical!
  const afterAnnotateBytes = fs.readFileSync(path.join(vault.path, 'Distributed Systems.md'), 'utf8');
  check(afterAnnotateBytes === initialNoteBytes, 'Note Markdown bytes on disk strictly unchanged');

  // 5. Open Outline + Annotations tabs in NotesRightDock
  heading('Desktop: Annotations tab in NotesRightDock, filter, search, show/hide, popover');
  await page.locator('button[aria-label="Toggle outline"]').click();
  await page.locator('[data-testid="notes-annotations-toggle-btn"]').click();
  check(
    await until(async () => (await page.locator('[data-testid="pa-ann-docked"]').isVisible())),
    'Annotations tab opened in NotesRightDock beside Outline',
  );
  const tabCount = await page.locator('.notes-right-dock-tab').count();
  check(tabCount >= 2, 'Right dock renders tabbed header (Outline + Annotations)', `${tabCount} tabs`);

  // Filter chips
  await page.locator('.pa-ann-filter-chip', { hasText: 'Callouts' }).click();
  check(
    (await page.locator('[data-testid="pa-ann-docked"] .pa-ann-card').count()) === 2,
    'Filter chip "Callouts" narrows list to 2 callouts',
  );
  await page.locator('.pa-ann-filter-chip', { hasText: /^All/ }).click();

  // Search box
  await page.locator('.pa-ann-search-input').fill('150-300');
  check(
    (await page.locator('[data-testid="pa-ann-docked"] .pa-ann-card').count()) === 1,
    'Search input filters annotations by body text',
  );
  await page.locator('.pa-ann-search-clear').click();

  // Click card -> opens pinned popover
  await page.locator('[data-testid="pa-ann-docked"] .pa-ann-card-main', { hasText: 'randomized election timeouts' }).click();
  check(
    await until(async () => await page.locator('.pa-ann-popover.is-pinned').isVisible()),
    'Clicking annotation card in dock opens pinned AnnotationPopover',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa282-desktop-annotations.png') });
  await page.locator('.pa-ann-popover button[aria-label="Close popover"]').click();

  // Show/hide toggle
  await page.locator('[data-testid="pa-ann-docked"] button[aria-label="Hide annotations in note"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"]').count()) === 0),
    'Hide annotations toggle unwraps marks cleanly',
  );
  await page.locator('[data-testid="pa-ann-docked"] button[aria-label="Show annotations in note"]').click();
  check(
    await until(async () => (await page.locator('mark[data-pa-ann-mark="1"]').count()) >= 5),
    'Show annotations toggle restores marks',
  );

  // 6. Outside disk edit shifts offsets -> watcher reloads & re-anchors; removed sentence moves to Unanchored bucket
  heading('Desktop: Outside disk edit -> re-anchor with shifted offsets + Unanchored bucket + Re-attach');
  const editedMd = [
    '---',
    'title: Distributed Systems',
    'tags:',
    '  - distributed',
    '  - study',
    '---',
    '',
    '# Distributed Systems',
    '',
    '## Preface (Added From Disk)',
    '',
    'This brand-new preface paragraph was inserted externally on disk to shift every character offset downstream by over 150 characters.',
    '',
    '## Consistent Hashing',
    '',
    'Consistent hashing maps keys onto a ring using virtual nodes to smooth shard skew across servers.',
    '',
    'Adding more virtual nodes reduces variance whenever a host joins or leaves the cluster, and see [[Replication]] for durability.',
    '',
    '## Consensus Safety',
    '',
    'Leader election uses randomized election timeouts so split votes resolve quickly without livelock.',
    '',
    'Quorum reads ensure linearizable visibility even during transient network partitions.',
    '',
    'Fresh replacement paragraph ready for manual re-attachment.',
    '',
    '```ts',
    'export function quorumSize(n: number): number {',
    '  return Math.floor(n / 2) + 1;',
    '}',
    '```',
  ].join('\n');
  fs.writeFileSync(path.join(vault.path, 'Distributed Systems.md'), editedMd, 'utf8');

  check(
    await until(async () => {
      const txt = await page.locator('article.notes-reader').textContent();
      return Boolean(txt && txt.includes('Preface (Added From Disk)'));
    }, 10000),
    'Watcher live-reloaded outside edit in Read mode',
  );
  check(
    await until(async () => {
      const remarkCount = await page.locator('mark[data-pa-ann-mark="1"].pa-ann-kind-remark').count();
      const inlineCount = await page.locator('.pa-ann-inline-host .callout.pa-ann-inline-card').count();
      return remarkCount === 1 && inlineCount === 1;
    }),
    'Existing remark and inline callout re-anchored cleanly after offset shift',
  );
  check(
    await until(async () => await page.locator('[data-testid="pa-ann-unanchored-bucket"]').isVisible()),
    'Removed legacy highlight appeared in "Unanchored (note edited)" bucket',
  );

  // Re-attach by selection
  await page.locator('[data-testid="pa-ann-unanchored-bucket"] .pa-ann-reattach-btn').click();
  check(
    await until(async () => await page.locator('[data-testid="pa-ann-note-reattach-banner"]').isVisible()),
    'Re-attach banner prompted user to select replacement text',
  );
  await selectTextInReader(page, 'Fresh replacement paragraph');
  check(
    await until(async () => await page.locator('.pa-selection-bar button', { hasText: 'Re-attach here' }).isVisible()),
    'Selection bar switched to "Re-attach here" button',
  );
  await page.locator('.pa-selection-bar button', { hasText: 'Re-attach here' }).click();
  check(
    await until(async () => (await page.locator('[data-testid="pa-ann-unanchored-bucket"]').count()) === 0),
    'Re-attached annotation moved out of Unanchored bucket and painted on replacement text',
  );

  // 7. Rename note -> annotations follow!
  heading('Desktop: Rename note -> annotations & sidecar follow');
  const renameRes = await fetch(`${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({
      fromPath: 'Distributed Systems.md',
      toPath: 'Distributed Systems v2.md',
    }),
  });
  check(renameRes.ok, 'Rename API succeeded', `HTTP ${renameRes.status}`);
  check(
    fs.existsSync(path.join(vault.path, '.annotations', 'Distributed Systems v2.md.json')),
    'Sidecar moved to .annotations/Distributed Systems v2.md.json',
  );
  check(
    await until(async () => {
      const hash = await page.evaluate(() => window.location.hash);
      return decodeURIComponent(hash).includes('Distributed Systems v2.md');
    }, 10000),
    'Browser followed rename to Distributed Systems v2.md',
  );
  check(
    await until(async () => {
      const marks = await page.locator('mark[data-pa-ann-mark="1"]').count();
      const cards = await page.locator('[data-testid="pa-ann-docked"] .pa-ann-card').count();
      return marks >= 5 && cards === 5;
    }),
    'All 5 annotations followed renamed note in DOM and dock',
  );

  // 8. PA-284: Fake LLM — Select -> Ask AI -> Annotate -> appears live on note
  heading('Desktop (PA-284): Select -> Ask AI -> Annotate -> appears on note');
  fakeLlmServer = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const lastUserText =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
          : '';
    const hasToolResultAfterLastUser = (() => {
      const lastUserIdx = messages.lastIndexOf(lastUser);
      return messages.slice(lastUserIdx + 1).some((m) => m.role === 'tool');
    })();

    const sendSse = (frames) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    if (lastUserText.includes('Propose an annotation for linearizable visibility')) {
      if (!hasToolResultAfterLastUser) {
        sendSse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_demo_create_ann',
                      type: 'function',
                      function: {
                        name: 'create_note_annotation',
                        arguments: JSON.stringify({
                          path: 'Distributed Systems v2.md',
                          quote: 'linearizable visibility',
                          kind: 'callout',
                          calloutStyle: 'tip',
                          displayMode: 'inline',
                          color: 'green',
                          title: 'Linearizable Reads',
                          body: 'Quorum reads observe the latest committed write.',
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
        return;
      }
      sendSse([
        { choices: [{ delta: { content: 'Added the Linearizable Reads callout annotation.' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
      return;
    }

    sendSse([
      {
        choices: [
          {
            delta: {
              content:
                'Split votes occur when multiple candidates request votes at once; randomized timeouts break symmetry.\n\n:::suggestions\n- Compare with Paxos\n:::',
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
  });
  await new Promise((resolve) => fakeLlmServer.listen(0, '127.0.0.1', resolve));
  const fakeLlmPort = fakeLlmServer.address().port;

  const settingsPatch = await fetch(`${BASE}/api/planner/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({ baseUrl: `http://127.0.0.1:${fakeLlmPort}/v1` }),
  });
  check(settingsPatch.ok, 'Configured fake OpenAI-compatible LLM for Pocket Agent', `HTTP ${settingsPatch.status}`);

  // Create a vault-attached Pocket Agent chat so opening Ask AI lands right in chat
  const wsListRes = await fetch(`${BASE}/api/planner/workspaces`, { headers: { cookie } });
  const wsList = await wsListRes.json();
  const plannerWsId = wsList.workspaces[0]?.id;
  const chatCreateRes = await fetch(`${BASE}/api/planner/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({
      workspaceId: plannerWsId,
      docWorkspaceId: vault.id,
      modelId: 'demo-fake-model',
      title: 'Annotations Demo Chat',
    }),
  });
  check(chatCreateRes.ok, 'Created vault-attached Pocket Agent chat', `HTTP ${chatCreateRes.status}`);

  // Select "split votes" in Read mode and click "Ask AI"
  await selectTextInReader(page, 'split votes');
  check(
    await until(async () => await page.locator('.pa-selection-bar button', { hasText: 'Ask AI' }).isVisible()),
    'Selection bar showed Ask AI button for "split votes"',
  );
  await page.locator('.pa-selection-bar button', { hasText: 'Ask AI' }).click();

  // Open the Pocket Agent chat inside the floating vault chat panel
  check(
    await until(async () => await page.locator('.vault-chat-panel').isVisible()),
    'Vault AI chat panel opened from Ask AI',
  );
  const chatRowBtn = page.locator('.vault-chat-panel button', { hasText: 'Annotations Demo Chat' }).first();
  if (await until(async () => await chatRowBtn.isVisible(), 4000)) {
    await chatRowBtn.click();
  }
  const composerBox = page.locator('.vault-chat-panel textarea').first();
  check(await until(async () => await composerBox.isVisible(), 8000), 'Pocket Agent chat composer ready');
  await composerBox.fill('Explain split votes');
  await composerBox.press('Enter');

  // Assistant reply arrives -> Annotate button appears
  check(
    await until(async () => await page.locator('[data-testid="ask-ai-annotate-btn"]').isVisible(), 10000),
    'Annotate button appeared on assistant reply for selection turn',
  );
  await page.locator('[data-testid="ask-ai-annotate-btn"]').click();
  check(
    await until(async () => await page.locator('[data-testid="ask-ai-annotate-popover"]').isVisible()),
    'AskAiAnnotatePopover opened with Callout default',
  );
  const prefilledBody = await page.locator('[data-testid="ask-ai-body-input"]').inputValue();
  check(
    prefilledBody.includes('randomized timeouts break symmetry') && !prefilledBody.includes(':::suggestions'),
    'AskAiAnnotatePopover prefilled reply body with trailing suggestions stripped',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa284-ask-ai-annotate-popover.png') });
  await page.locator('[data-testid="ask-ai-save-btn"]').click();

  check(
    await until(async () => await page.locator('[data-testid="ask-ai-annotated-btn"]').isVisible(), 8000),
    'Annotate button flipped to "✓ Annotated" after saving',
  );
  check(
    await until(async () => (await page.locator('[data-testid="pa-ann-docked"] .pa-ann-card').count()) === 6, 8000),
    'Ask AI annotation painted live on open note (6 annotations in dock)',
  );

  // 9. PA-284: Agent create_note_annotation -> approval preview -> approve -> appears live on note
  heading('Desktop (PA-284): Agent create_note_annotation -> approve -> appears on note');
  await composerBox.fill('Propose an annotation for linearizable visibility');
  await composerBox.press('Enter');

  check(
    await until(async () => await page.locator('[data-testid="note-annotation-approval-preview"]').isVisible(), 10000),
    'Approval card rendered structured annotation preview for create_note_annotation',
  );
  const previewText = await page.locator('[data-testid="note-annotation-approval-preview"]').textContent();
  check(
    Boolean(
      previewText &&
        previewText.includes('Tip Callout') &&
        previewText.includes('linearizable visibility') &&
        previewText.includes('Quorum reads observe the latest committed write.'),
    ),
    'Approval preview showed quote, kind/style, and body',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa284-agent-annotation-approval.png') });
  await page.locator('.planner-approval-card button', { hasText: 'Allow once' }).click();

  check(
    await until(async () => {
      const cards = await page.locator('[data-testid="pa-ann-docked"] .pa-ann-card').count();
      const inlineCards = await page.locator('.pa-ann-inline-host .callout.pa-ann-inline-card').count();
      return cards === 7 && inlineCards >= 2;
    }, 10000),
    'Approved agent annotation painted live as inline callout card on open note (7 annotations total)',
  );

  const verifyApiRes = await fetch(
    `${BASE}/api/notes/vaults/${encodeURIComponent(vault.id)}/annotations?path=${encodeURIComponent('Distributed Systems v2.md')}`,
    { headers: { cookie } },
  );
  const verifyApiBody = await verifyApiRes.json();
  check(
    verifyApiBody.annotations.some((a) => a.source === 'ask_ai' && a.quote.exact === 'split votes'),
    'Persisted sidecar contains source="ask_ai" annotation on "split votes"',
  );
  check(
    verifyApiBody.annotations.some((a) => a.source === 'agent' && a.quote.exact === 'linearizable visibility'),
    'Persisted sidecar contains source="agent" annotation on "linearizable visibility"',
  );

  // Close floating chat panel before Live/Source checks
  const minBtn = page.locator('button[aria-label="Minimize AI chat"]').first();
  if (await minBtn.isVisible().catch(() => false)) {
    await minBtn.click();
  }

  // 10. PA-283: Desktop Live & Source modes — no-op byte-identity & zero sidecar write
  heading('Desktop (PA-283): Live & Source mode decorations + byte-identical no-op (zero sidecar write)');
  const noteDiskPath = path.join(vault.path, 'Distributed Systems v2.md');
  const sidecarDiskPath = path.join(vault.path, '.annotations', 'Distributed Systems v2.md.json');
  const noteBytesBeforeNoop = fs.readFileSync(noteDiskPath);
  const sidecarBytesBeforeNoop = fs.readFileSync(sidecarDiskPath);
  const sidecarMtimeBeforeNoop = fs.statSync(sidecarDiskPath).mtimeMs;

  await page.locator('[data-note-mode="live"]').click();
  check(
    await until(async () => {
      const marks = await page.locator('.cm-content .pa-ann-cm-mark[data-pa-ann-mark="1"]').count();
      const dots = await page.locator('.cm-content .pa-ann-cm-dot[data-pa-ann-dot="1"]').count();
      const inlineCards = await page
        .locator('.cm-content .pa-ann-cm-inline-host .callout.pa-ann-inline-card')
        .count();
      const highlightedWikilink = await page
        .locator('.cm-content a.note-wikilink.pa-ann-cm-mark')
        .count();
      return marks >= 6 && dots >= 3 && inlineCards >= 2 && highlightedWikilink >= 1;
    }, 10000),
    'Live mode painted annotation marks (incl. highlighted wikilink), widget dots, and inline callout block widgets',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa283-live-preview-annotations.png') });

  // Switch to Source mode -> marks & inline callouts remain visible
  await page.locator('[data-note-mode="source"]').click();
  check(
    await until(async () => {
      const marks = await page.locator('.cm-content .pa-ann-cm-mark[data-pa-ann-mark="1"]').count();
      const inlineCards = await page
        .locator('.cm-content .pa-ann-cm-inline-host .callout.pa-ann-inline-card')
        .count();
      return marks >= 6 && inlineCards >= 2;
    }, 8000),
    'Source mode painted annotation marks and inline callout block widgets',
  );

  // Switch back to Read mode with zero edits -> byte-identical note AND zero sidecar write!
  await page.locator('[data-note-mode="read"]').click();
  check(
    await until(async () => (await page.locator('article.notes-reader').isVisible())),
    'Switched back to Read mode after no-op Live/Source visit',
  );
  await sleep(300);
  check(
    fs.readFileSync(noteDiskPath).equals(noteBytesBeforeNoop),
    'No-op Live/Source open/close produced byte-identical note on disk',
  );
  check(
    fs.readFileSync(sidecarDiskPath).equals(sidecarBytesBeforeNoop) &&
      fs.statSync(sidecarDiskPath).mtimeMs === sidecarMtimeBeforeNoop,
    'No-op Live/Source open/close performed zero sidecar writes',
  );

  // 11. PA-283: Annotate in Live, type above & inside highlight, save, reload in Read mode
  heading('Desktop (PA-283): Annotate in Live, type above & inside highlight, save, reload in Read');
  await page.locator('[data-note-mode="live"]').click();
  check(
    await until(async () => (await page.locator('.cm-content').isVisible()), 8000),
    'Re-entered Live mode for editing test',
  );

  // Select an un-annotated phrase "transient network partitions" using a real mouse drag inside CodeMirror 6 `.cm-content`
  const dragBox = await page.evaluate((needle) => {
    const content = document.querySelector('.cm-content');
    if (!content) return null;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || p.closest('[data-annotation-ui="true"]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let full = '';
    let cur;
    while ((cur = walker.nextNode())) {
      const start = full.length;
      const text = cur.textContent || '';
      full += text;
      nodes.push({ node: cur, start, end: full.length });
    }
    const idx = full.indexOf(needle);
    if (idx === -1) return null;
    const endIdx = idx + needle.length;
    const startEntry = nodes.find((n) => idx >= n.start && idx < n.end);
    const endEntry = nodes.find((n) => endIdx > n.start && endIdx <= n.end);
    if (!startEntry || !endEntry) return null;

    const range = document.createRange();
    range.setStart(startEntry.node, idx - startEntry.start);
    range.setEnd(endEntry.node, endIdx - endEntry.start);
    const r = range.getBoundingClientRect();
    if (!r || r.width === 0) return null;
    return { x1: r.left + 1, x2: r.right - 1, y: r.top + r.height / 2 };
  }, 'transient network partitions');
  check(Boolean(dragBox), 'Located "transient network partitions" coordinates in Live Preview');
  if (dragBox) {
    await page.mouse.move(dragBox.x1, dragBox.y);
    await page.mouse.down();
    await page.mouse.move(dragBox.x2, dragBox.y, { steps: 8 });
    await page.mouse.up();
  }
  check(
    await until(async () => await page.locator('.pa-selection-bar').isVisible(), 8000),
    'Desktop selection bar appeared for Live Preview editor selection',
  );
  await page.locator('.pa-selection-bar button[aria-label="Highlight Pink"]').click();
  check(
    await until(async () => {
      const pink = page
        .locator('.cm-content .pa-ann-cm-mark.pa-ann-color-pink')
        .filter({ hasText: 'transient network partitions' });
      return (await pink.count()) >= 1;
    }, 8000),
    'Pink highlight created from Live Preview selection bar and painted immediately',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa283-live-annotate-new.png') });

  // Capture stored offset of an existing annotation before editing above it
  const sidecarBeforeEdit = JSON.parse(fs.readFileSync(sidecarDiskPath, 'utf8'));
  const splitVotesBefore = sidecarBeforeEdit.annotations.find(
    (a) => a.quote?.exact === 'split votes',
  );

  // Type ABOVE the highlights (click on "# Distributed Systems" heading line, press Home, insert preamble)
  const headingCoords = await page.evaluate(() => {
    const lines = Array.from(document.querySelectorAll('.cm-content .cm-line'));
    const target = lines.find((l) => (l.textContent || '').includes('Distributed Systems'));
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + 8, y: r.top + r.height / 2 };
  });
  check(Boolean(headingCoords), 'Located heading line above highlights in Live Preview');
  if (headingCoords) {
    await page.mouse.click(headingCoords.x, headingCoords.y);
  }
  await page.keyboard.press('Home');
  await page.keyboard.type('Live edit preamble line.');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');

  // Now type INSIDE the newly created pink highlight ("transient network partitions" -> "transient brief network partitions")
  const insideCoords = await page.evaluate(() => {
    const pinks = Array.from(document.querySelectorAll('.cm-content .pa-ann-cm-mark.pa-ann-color-pink'));
    const pink = pinks.find((el) => (el.textContent || '').includes('transient network partitions'));
    if (!pink) return null;
    const walker = document.createTreeWalker(pink, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.textContent || '';
      const pos = txt.indexOf('network');
      if (pos >= 0) {
        const range = document.createRange();
        range.setStart(node, pos);
        range.setEnd(node, Math.min(txt.length, pos + 1));
        const r = range.getBoundingClientRect();
        if (r && r.height > 0) {
          return { x: r.left + 1, y: r.top + r.height / 2 };
        }
      }
    }
    return null;
  });
  check(Boolean(insideCoords), 'Located cursor coordinates inside pink highlight in Live Preview');
  if (insideCoords) {
    await page.mouse.click(insideCoords.x, insideCoords.y);
  }
  await page.keyboard.type('brief ');

  check(
    await until(async () => {
      const pink = page
        .locator('.cm-content .pa-ann-cm-mark.pa-ann-color-pink')
        .filter({ hasText: 'transient brief network partitions' });
      return (await pink.count()) >= 1;
    }, 8000),
    'Live mapping expanded pink highlight in-place to "transient brief network partitions"',
  );

  // Trigger explicit Save (Ctrl+S) -> saves note AND runs batched PATCH write-back
  await page.keyboard.press('Control+s');
  check(
    await until(async () => {
      const noteText = fs.readFileSync(noteDiskPath, 'utf8');
      if (
        !noteText.includes('Live edit preamble line.') ||
        !noteText.includes('transient brief network partitions')
      ) {
        return false;
      }
      const sc = JSON.parse(fs.readFileSync(sidecarDiskPath, 'utf8'));
      const pinkSaved = sc.annotations.find(
        (a) => a.color === 'pink' && a.quote?.exact === 'transient brief network partitions',
      );
      const splitAfter = sc.annotations.find((a) => a.quote?.exact === 'split votes');
      return Boolean(
        pinkSaved &&
          splitAfter &&
          splitVotesBefore &&
          splitAfter.startOffset > splitVotesBefore.startOffset,
      );
    }, 10000),
    'Save committed edited note and batched sidecar anchor write-back (updated quote + shifted offsets)',
  );

  // Reload page in Read mode and confirm identical spans!
  await page.reload({ waitUntil: 'domcontentloaded' });
  if (await page.locator('[data-note-mode="read"]').isVisible().catch(() => false)) {
    const isReadActive = await page
      .locator('[data-note-mode="read"]')
      .getAttribute('aria-pressed')
      .catch(() => null);
    if (isReadActive !== 'true') {
      await page.locator('[data-note-mode="read"]').click();
    }
  }
  check(
    await until(async () => {
      const pink = page
        .locator('article.notes-reader mark[data-pa-ann-mark="1"].pa-ann-color-pink')
        .filter({ hasText: 'transient brief network partitions' });
      if ((await pink.count()) < 1) return false;
      const inlineCards = await page
        .locator('article.notes-reader .pa-ann-inline-host .callout.pa-ann-inline-card')
        .count();
      const unanchored = await page.locator('[data-testid="pa-ann-unanchored-bucket"]').count();
      return inlineCards >= 2 && unanchored === 0;
    }, 10000),
    'Reloaded Read mode confirmed identical edited highlight span ("transient brief network partitions") and zero orphaned annotations',
  );
  await page.screenshot({ path: path.join(SHOTS, 'pa283-read-after-live-save.png') });

  // 12. Invalid sidecar banner
  heading('Desktop: Invalid sidecar state shows read-only banner without overwriting file');
  const brokenBefore = fs.readFileSync(path.join(vault.path, '.annotations', 'Broken.md.json'), 'utf8');
  await page.goto(`${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent('Broken.md')}`, {
    waitUntil: 'domcontentloaded',
  });
  check(
    await until(async () => await page.locator('[data-testid="pa-ann-note-invalid-banner"]').isVisible()),
    'Read-only invalid sidecar banner displayed on Broken.md',
  );
  const brokenAfter = fs.readFileSync(path.join(vault.path, '.annotations', 'Broken.md.json'), 'utf8');
  check(brokenAfter === brokenBefore, 'Invalid sidecar file left untouched on disk');

  await desktopCtx.close();

  // ---- PHONE (iPhone 13: 390x844, coarse pointer) ----
  heading('Phone (iPhone 13, coarse pointer): Docked selection bar, touch highlight, Annotations sheet');
  const iphone = devices['iPhone 13'];
  const phoneCtx = await browser.newContext({
    ...iphone,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await signInContext(phoneCtx);
  const phonePage = await phoneCtx.newPage();
  await phonePage.goto(
    `${BASE}/#/notes/${encodeURIComponent(vault.id)}/${encodeURIComponent('Distributed Systems v2.md')}`,
    { waitUntil: 'domcontentloaded' },
  );
  check(
    await until(async () => (await phonePage.locator('mark[data-pa-ann-mark="1"]').count()) >= 5),
    'Phone Read mode painted existing annotations',
  );

  // Select text on phone -> docked bottom selection bar
  await selectTextInReader(phonePage, 'smooth shard skew', { touch: true });
  check(
    await until(async () => await phonePage.locator('.pa-selection-dock').isVisible()),
    'Phone coarse-pointer docked bottom selection bar appeared',
  );
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa282-phone-selection-dock.png') });
  await phonePage.locator('.pa-selection-dock button[aria-label="Highlight Blue"]').click();
  check(
    await until(async () => (await phonePage.locator('mark[data-pa-ann-mark="1"].pa-ann-color-blue').count()) >= 1),
    'Phone 1-tap blue highlight created from docked bar',
  );

  // Open Annotations phone sheet
  await phonePage.locator('[data-testid="notes-annotations-toggle-btn"]').click();
  check(
    await until(async () => await phonePage.locator('[data-testid="pa-ann-sheet"]').isVisible()),
    'Phone Annotations bottom sheet opened',
  );
  await phonePage.screenshot({ path: path.join(SHOTS, 'pa282-phone-annotations-sheet.png') });
  await phonePage.locator('[data-testid="pa-ann-sheet"] button[aria-label="Close annotations panel"]').click();

  // PA-283: Phone Edit mode keeps plain <textarea> with zero CodeMirror / annotation decorations
  const phoneEditBtn = phonePage.locator('button[aria-label="Edit note"], button:has-text("Edit")').first();
  if (await phoneEditBtn.isVisible().catch(() => false)) {
    await phoneEditBtn.click();
    check(
      await until(async () => await phonePage.locator('textarea.notes-plain-editor').isVisible(), 6000),
      'Phone Edit mode kept plain <textarea> editor',
    );
    check(
      (await phonePage.locator('.cm-content').count()) === 0,
      'Phone Edit mode mounted zero CodeMirror annotation decorations',
    );
  }

  await phoneCtx.close();

  console.log(`\nDone: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURE(S)`}`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (err) {
  console.error('\nFATAL:', err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  cleanup();
}
