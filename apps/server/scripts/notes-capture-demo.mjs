#!/usr/bin/env node
/**
 * PA-195 (Notes 8) acceptance criteria, in real Chrome, at phone (`iPhone 13`)
 * and desktop (`1440×900`) viewports:
 * - Capture button visible on Notes home (both layouts, even when Notes is
 *   collapsed) without opening a vault first.
 * - Vault picker remembers the last chosen vault across sheet reopen & reload.
 * - Daily note target honors `.obsidian/daily-notes.json` (folder, format,
 *   template), appends under a timestamp, lands staged photo/file attachments
 *   into `.obsidian/app.json`'s `attachmentFolderPath` with `![[...]]`, and
 *   syncs out to a real bare git remote so an Obsidian desktop clone sees it.
 * - Push-to-talk mic button is present when `liveSttUrl` is configured and
 *   `POST /api/voice/transcribe` transcribes against a local stub `live-stt`.
 * - Inbox target creates a new note in `doc_workspaces.inbox_dir`.
 * - Canceling with a staged attachment leaves zero orphaned files in any vault.
 *
 * Self-contained: starts a scratch backend with throwaway data root, workspace,
 * and HOME (never touches prod state; killed strictly by its own pid).
 *
 * `pnpm build` first. Run with: pnpm demo:notes-capture-ui
 */
import { execFileSync, spawn } from 'node:child_process';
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
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-notes-capture-demo-')));
const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 19_200 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;

const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
const bareRemote = path.join(scratch, 'remote.git');
const obsidianDesktop = path.join(scratch, 'obsidian-desktop');
for (const dir of [dataDir, workspace, home, bareRemote]) fs.mkdirSync(dir, { recursive: true });

// Minimal valid 1×1 PNG.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

// Local stub live-stt server for push-to-talk dictation verification.
const sttServer = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url?.startsWith('/v1/audio/transcriptions')) {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Dictated voice capture note' }));
    });
    return;
  }
  res.writeHead(404).end();
});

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
    sttServer.close();
  } catch {
    /* ignore */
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
      /* ignore */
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

async function run() {
  heading('Start scratch backend, stub live-stt, and git Obsidian desktop peer');
  await new Promise((resolve) => sttServer.listen(0, '127.0.0.1', resolve));
  const sttPort = sttServer.address().port;
  check(await waitForHealth(), 'Scratch server healthy', BASE);

  // Set up bare remote + simulated Obsidian desktop clone.
  git(bareRemote, ['init', '--bare', '--initial-branch=main']);
  git(scratch, ['clone', bareRemote, obsidianDesktop]);
  git(obsidianDesktop, ['config', 'user.name', 'Obsidian Desktop']);
  git(obsidianDesktop, ['config', 'user.email', 'obsidian@example.com']);
  fs.mkdirSync(path.join(obsidianDesktop, '.obsidian'), { recursive: true });
  fs.writeFileSync(
    path.join(obsidianDesktop, '.obsidian', 'daily-notes.json'),
    JSON.stringify({ folder: 'Daily', format: 'YYYY-MM-DD', template: 'Templates/Daily' }, null, 2),
  );
  fs.writeFileSync(
    path.join(obsidianDesktop, '.obsidian', 'app.json'),
    JSON.stringify({ attachmentFolderPath: 'Assets', useMarkdownLinks: false }, null, 2),
  );
  fs.mkdirSync(path.join(obsidianDesktop, 'Templates'), { recursive: true });
  fs.writeFileSync(
    path.join(obsidianDesktop, 'Templates', 'Daily.md'),
    '# {{title}}\n\n## Highlights\n',
  );
  git(obsidianDesktop, ['add', '-A']);
  git(obsidianDesktop, ['commit', '-m', 'Initial Obsidian vault']);
  git(obsidianDesktop, ['push', '-u', 'origin', 'main']);

  const cookie = await apiLogin();

  // Configure liveSttUrl so push-to-talk mic button renders.
  const sttPatch = await fetch(`${BASE}/api/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({ liveSttUrl: `http://127.0.0.1:${sttPort}` }),
  });
  check(sttPatch.ok, 'Configured stub live-stt URL', `http://127.0.0.1:${sttPort}`);

  // Create two vaults: "Work Vault" (new local) and "Personal Vault" (cloned from bare remote).
  const v1Res = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({ mode: 'new', name: 'Work Vault', parentDir: workspace, folderName: 'work-vault' }),
  });
  const workVault = await v1Res.json();
  const v2Res = await fetch(`${BASE}/api/notes/vaults`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({
      mode: 'clone',
      remoteUrl: bareRemote,
      parentDir: workspace,
      folderName: 'personal-vault',
      name: 'Personal Vault',
    }),
  });
  const personalVault = await v2Res.json();
  git(personalVault.path, ['config', 'user.name', 'Phone User']);
  git(personalVault.path, ['config', 'user.email', 'phone@example.com']);
  check(Boolean(workVault.id && personalVault.id), 'Created Work Vault and cloned Personal Vault');

  const photoFixture = path.join(scratch, 'phone-photo.png');
  fs.writeFileSync(photoFixture, PNG_BYTES);

  browser = await launchBrowser();

  heading('Phone viewport (iPhone 13): Capture button on Notes home, remembered vault, photo + daily note sync');
  const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
  const phonePage = await phoneCtx.newPage();
  await phonePage.goto(BASE, { waitUntil: 'networkidle' });
  await phonePage.fill('input[type="password"]', MASTER);
  await phonePage.click('button[type="submit"]');
  await phonePage.waitForSelector('.notes-capture-btn', { timeout: 10_000 });
  check(await phonePage.locator('.notes-capture-btn').isVisible(), 'Phone Notes home shows Capture button without opening a vault');

  // Collapse Notes section and verify Capture button stays directly accessible!
  await phonePage.click('.notes-section .shell-head-toggle');
  check(await phonePage.locator('.notes-capture-btn').isVisible(), 'Capture button remains visible when Notes section is collapsed');

  // Tap Capture -> select Personal Vault, attach a photo, cancel, and verify ZERO files landed!
  await phonePage.click('.notes-capture-btn');
  await phonePage.waitForSelector('.notes-capture-sheet');
  await phonePage.selectOption('.notes-capture-vault-select', personalVault.id);
  const destPreview = await phonePage.locator('.notes-capture-dest-path').textContent();
  check(Boolean(destPreview?.includes('Daily/')), 'Live destination preview shows Daily/ folder from .obsidian/daily-notes.json', destPreview ?? '');
  check(await phonePage.locator('.notes-capture-sheet .mic-btn').isVisible(), 'Push-to-talk MicButton visible when liveSttUrl is configured');

  // Verify standalone push-to-talk endpoint from the browser session.
  const sttResult = await phonePage.evaluate(async () => {
    const r = await fetch('/api/voice/transcribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: { data: btoa('0123456789abcdef'), durationMs: 400 } }),
    });
    return { status: r.status, body: await r.json() };
  });
  check(
    sttResult.status === 200 && sttResult.body.text === 'Dictated voice capture note',
    'Browser session calls POST /api/voice/transcribe cleanly',
    sttResult.body.text,
  );

  // Attach photo then cancel -> zero files in Personal Vault Assets/.
  await phonePage.locator('.notes-capture-sheet input[type="file"]').setInputFiles(photoFixture);
  await phonePage.waitForSelector('.notes-capture-sheet .file-chip.ready', { timeout: 5000 });
  await phonePage.click('.notes-capture-actions button:has-text("Cancel")');
  await phonePage.waitForSelector('.notes-capture-sheet', { state: 'detached' });
  check(!fs.existsSync(path.join(personalVault.path, 'Assets')), 'Canceling after staging a photo leaves zero files in vault');

  // Reload phone page -> vault picker must remember Personal Vault!
  await phonePage.reload({ waitUntil: 'networkidle' });
  await phonePage.waitForSelector('.notes-capture-btn');
  await phonePage.click('.notes-capture-btn');
  await phonePage.waitForSelector('.notes-capture-sheet');
  const rememberedVault = await phonePage.locator('.notes-capture-vault-select').inputValue();
  check(rememberedVault === personalVault.id, 'Vault picker remembers last selected vault across reload');

  // Capture text + photo to today's daily note.
  await phonePage.fill('.notes-capture-textarea', 'Captured from iPhone 13 viewport');
  await phonePage.locator('.notes-capture-sheet input[type="file"]').setInputFiles(photoFixture);
  await phonePage.waitForSelector('.notes-capture-sheet .file-chip.ready', { timeout: 5000 });
  check(await phonePage.locator('.notes-capture-thumb img').isVisible(), 'Photo thumbnail preview renders inside Quick Capture sheet');
  await phonePage.click('.notes-capture-submit');
  await phonePage.waitForSelector('.notes-capture-banner', { timeout: 10_000 });
  const bannerText = (await phonePage.locator('.notes-capture-banner').textContent()) ?? '';
  check(bannerText.includes('Daily/') && bannerText.includes('Synced'), 'Post-capture banner confirms daily note path and sync', bannerText.trim());

  // Pull on simulated Obsidian desktop clone and verify daily note + embedded photo arrived!
  git(obsidianDesktop, ['pull', '--rebase']);
  const dailyFiles = fs.readdirSync(path.join(obsidianDesktop, 'Daily')).filter((f) => f.endsWith('.md'));
  check(dailyFiles.length === 1, 'Obsidian desktop clone received today’s daily note after git sync', dailyFiles[0] ?? 'none');
  const desktopDailyContent = fs.readFileSync(path.join(obsidianDesktop, 'Daily', dailyFiles[0]), 'utf8');
  check(
    desktopDailyContent.includes('## Highlights') &&
      desktopDailyContent.includes('Captured from iPhone 13 viewport') &&
      /!\[\[phone-photo_.*\.png\]\]/.test(desktopDailyContent),
    'Obsidian desktop daily note contains template header, timestamped capture text, and ![[...]] photo embed',
  );
  const desktopAssets = fs.readdirSync(path.join(obsidianDesktop, 'Assets'));
  check(desktopAssets.length === 1, 'Obsidian desktop clone received landed attachment in Assets/', desktopAssets[0] ?? 'none');

  // Capture to Inbox target with explicit title.
  await phonePage.click('.notes-capture-btn');
  await phonePage.waitForSelector('.notes-capture-sheet');
  await phonePage.click('.notes-capture-target-tabs button:has-text("Inbox")');
  await phonePage.fill('.notes-capture-title-input', 'Phone Inbox Idea');
  await phonePage.fill('.notes-capture-textarea', 'Inbox capture body from phone');
  await phonePage.click('.notes-capture-submit');
  await phonePage.waitForSelector('.notes-capture-banner', { timeout: 10_000 });
  const inboxPath = path.join(personalVault.path, 'inbox', 'Phone Inbox Idea.md');
  check(
    fs.existsSync(inboxPath) && fs.readFileSync(inboxPath, 'utf8').includes('Inbox capture body from phone'),
    'Inbox target created new note inside doc_workspaces.inbox_dir',
    'inbox/Phone Inbox Idea.md',
  );

  // Tap "Open" in confirmation banner -> navigates straight to the captured note!
  await phonePage.click('.notes-capture-banner button:has-text("Open")');
  await phonePage.waitForSelector('.notes-vault-page', { timeout: 10_000 });
  check(
    phonePage.url().includes('Phone%20Inbox%20Idea.md'),
    'Clicking Open in capture confirmation navigates directly to the captured note',
    phonePage.url(),
  );
  await phoneCtx.close();

  heading('Desktop viewport (1440×900): Capture button in DesktopShell sidebar');
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const desktopPage = await desktopCtx.newPage();
  await desktopPage.goto(BASE, { waitUntil: 'networkidle' });
  await desktopPage.fill('input[type="password"]', MASTER);
  await desktopPage.click('button[type="submit"]');
  await desktopPage.waitForSelector('.sidebar .notes-capture-btn', { timeout: 10_000 });
  check(await desktopPage.locator('.sidebar .notes-capture-btn').isVisible(), 'Desktop sidebar Notes section shows Capture button');

  await desktopPage.click('.sidebar .notes-capture-btn');
  await desktopPage.waitForSelector('.notes-capture-sheet');
  await desktopPage.selectOption('.notes-capture-vault-select', personalVault.id);
  await desktopPage.click('.notes-capture-target-tabs button:has-text("daily note")');
  await desktopPage.fill('.notes-capture-textarea', 'Follow-up capture from desktop layout');
  await desktopPage.click('.notes-capture-submit');
  await desktopPage.waitForSelector('.notes-capture-banner', { timeout: 10_000 });

  git(obsidianDesktop, ['pull', '--rebase']);
  const updatedDaily = fs.readFileSync(path.join(obsidianDesktop, 'Daily', dailyFiles[0]), 'utf8');
  check(
    updatedDaily.includes('Captured from iPhone 13 viewport') &&
      updatedDaily.includes('Follow-up capture from desktop layout'),
    'Desktop capture appended cleanly to same daily note and synced to Obsidian desktop clone',
  );
  await desktopCtx.close();

  await browser.close();
  browser = null;

  console.log(`\nSummary: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
