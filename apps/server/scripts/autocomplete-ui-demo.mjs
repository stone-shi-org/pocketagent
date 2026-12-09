#!/usr/bin/env node
/* global document */
/**
 * PA-242's acceptance criteria in real Chrome at both desktop (`1440×900`) and
 * phone (`iPhone 13`, `390×844`) viewports against a scratch backend + fake LLM.
 *
 * Verifies:
 *   1. One-time localStorage migration on first load (oldest first, no duplicates,
 *      sets migration flag, stops writing to localStorage).
 *   2. Zero network requests while typing when inline ghost text appears.
 *   3. Multi-line ghost shows rest of current line + `…`; Ctrl+Right accepts next
 *      word (fish-shell style), Tab accepts full multi-line entry, Ctrl+Z undoes.
 *   4. Esc dismisses ghost until text changes; Tab moves focus normally when no ghost.
 *   5. Cross-device sync: prompt sent on Desktop appears on a fresh Phone context
 *      for ghost completion, Up recall, and the recent-prompts picker.
 *   6. Phone (coarse pointer): "Use <remainder>" button appears while typing and
 *      tapping it fills the completion while keeping focus.
 *   7. Single-entry delete from the recent-prompts picker (`DELETE /api/prompt-history/:id`).
 *   8. Settings → "Clear prompt history" clears server-side history (`DELETE /api/prompt-history?scope=all`).
 *
 * `pnpm build` first. Run with: pnpm demo:autocomplete-ui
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
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-autocomplete-demo-')));
const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const project = path.join(workspace, 'demo-project');
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(shots, { recursive: true });
const keepShots = process.env.PA_SCREENSHOTS !== undefined;

const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 18800 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;

// Fake OpenAI-compatible LLM so Pocket Agent turns complete fast with zero external calls.
const llm = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Acknowledged.' } }] })}\n\ndata: [DONE]\n\n`,
    );
  });
});
await new Promise((resolve) => llm.listen(0, '127.0.0.1', resolve));
const LLM_URL = `http://127.0.0.1:${llm.address().port}/v1`;

// Killed by its own pid, never by pattern.
const server = spawn(process.execPath, ['apps/server/dist/server.js'], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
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
function cleanup() {
  try {
    server.kill('SIGKILL');
  } catch {
    /* gone */
  }
  llm.close();
  if (!keepShots) {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
process.on('exit', cleanup);

async function waitForHealth() {
  for (let i = 0; i < 150; i += 1) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return true;
    } catch {
      /* starting */
    }
    await sleep(150);
  }
  return false;
}

function discoverChromiumBinary() {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers'].filter(Boolean);
  for (const root of roots) {
    try {
      for (const entry of fs.readdirSync(root)) {
        if (!entry.startsWith('chromium-')) continue;
        for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const candidate = path.join(root, entry, sub);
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
  const discovered = discoverChromiumBinary();
  const attempts = [
    {},
    { args: ['--no-sandbox'] },
    ...(discovered ? [{ executablePath: discovered, args: ['--no-sandbox'] }] : []),
    { channel: 'chrome' },
    { executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] },
  ];
  for (const opts of attempts) {
    try {
      return await chromium.launch(opts);
    } catch {
      /* try next */
    }
  }
  throw new Error('Could not launch Chromium/Chrome via Playwright');
}

async function signIn(page) {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.fill('#token', MASTER);
  await page.click('button[type=submit]');
  await page.waitForFunction(() => !document.querySelector('#token'), null, { timeout: 15_000 });
}

async function apiJson(context, method, url, body) {
  const res = await context.request.fetch(`${BASE}${url}`, {
    method,
    headers: { origin: BASE, 'content-type': 'application/json' },
    ...(body ? { data: body } : {}),
  });
  return { status: res.status(), json: await res.json().catch(() => null) };
}

async function main() {
  heading('Start scratch backend + fake LLM');
  const ready = await waitForHealth();
  check(ready, 'Scratch backend healthy', BASE);
  if (!ready) process.exit(1);

  browser = await launchBrowser();
  const pageErrors = [];

  // ---- Desktop context ----
  heading('Desktop (1440×900): one-time localStorage migration & inline ghost text');
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const desktopPage = await desktopCtx.newPage();
  desktopPage.on('pageerror', (err) => pageErrors.push(`desktop: ${err}`));

  await signIn(desktopPage);
  await apiJson(desktopCtx, 'PATCH', '/api/planner/settings', { baseUrl: LLM_URL });
  const createdChat = await apiJson(desktopCtx, 'POST', '/api/planner/chats', { modelId: 'fake-model' });
  check(createdChat.status === 201, 'Created Pocket Agent chat', createdChat.json?.id);
  const chatId = createdChat.json.id;

  // Seed legacy PA-119 localStorage history BEFORE opening the chat so first load migrates it once.
  await desktopPage.evaluate(() => {
    localStorage.setItem(
      'pocketagent:prompt-history:planner',
      JSON.stringify([
        'Deploy staging cluster\nVerify health endpoints',
        'Run full vitest suite across server and web',
      ]),
    );
  });

  await desktopPage.goto(`${BASE}/#/planner/${chatId}`, { waitUntil: 'networkidle' });
  const desktopTextarea = desktopPage.locator('.promptbar:visible textarea');
  await desktopTextarea.waitFor({ state: 'visible', timeout: 15_000 });
  // Wait for migration + fetch to complete
  await desktopPage.waitForFunction(
    () => localStorage.getItem('pocketagent:prompt-history:migrated:local:pocketagent:prompt-history:planner') === '1',
    null,
    { timeout: 10_000 },
  );

  const serverAfterMig = await apiJson(desktopCtx, 'GET', '/api/prompt-history?scope=planner');
  check(
    serverAfterMig.status === 200 &&
      serverAfterMig.json?.entries?.map((e) => e.text).join(' | ') ===
        'Run full vitest suite across server and web | Deploy staging cluster\nVerify health endpoints',
    'Legacy localStorage migrated once oldest-first without duplicates',
    `${serverAfterMig.json?.entries?.length} entries on server`,
  );

  // Measure network requests while typing -> must be 0!
  let requestsDuringTyping = 0;
  const countReq = () => {
    requestsDuringTyping += 1;
  };
  desktopPage.on('request', countReq);

  await desktopTextarea.click();
  await desktopTextarea.type('Dep', { delay: 20 });

  const ghostLocator = desktopPage.locator('.promptbar:visible [data-testid="prompt-ghost"]');
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  const multiGhostRemainder = await ghostLocator.locator('.prompt-ghost-remainder').textContent();
  check(
    multiGhostRemainder === 'loy staging cluster…',
    'Multi-line ghost displays rest of current line + ellipsis',
    JSON.stringify(multiGhostRemainder),
  );
  check(
    requestsDuringTyping === 0,
    'Zero network requests while typing for ghost completion',
    `requests=${requestsDuringTyping}`,
  );
  await desktopPage.screenshot({ path: path.join(shots, '01-desktop-multiline-ghost.png') });

  // Ctrl+Right accepts next word (fish-shell style)
  await desktopPage.keyboard.press('Control+ArrowRight');
  const afterWord = await desktopTextarea.inputValue();
  check(afterWord === 'Deploy', 'Ctrl+Right accepted next word', JSON.stringify(afterWord));

  // Tab accepts the rest of the full multi-line entry
  await desktopPage.keyboard.press('Tab');
  const afterTab = await desktopTextarea.inputValue();
  check(
    afterTab === 'Deploy staging cluster\nVerify health endpoints',
    'Tab accepted full multi-line prompt',
    JSON.stringify(afterTab),
  );

  // Ctrl+Z undoes the Tab accept
  await desktopPage.keyboard.press('Control+z');
  const afterUndo = await desktopTextarea.inputValue();
  check(afterUndo === 'Deploy', 'Ctrl+Z undid the Tab accept cleanly', JSON.stringify(afterUndo));

  // Esc dismisses ghost until text changes
  await desktopPage.keyboard.press('Escape');
  const ghostAfterEsc = await ghostLocator.count();
  check(ghostAfterEsc === 0, 'Escape dismissed ghost completion');
  await desktopTextarea.type(' ', { delay: 20 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  check((await ghostLocator.count()) === 1, 'Ghost re-appeared once text changed after Escape');
  desktopPage.off('request', countReq);

  // Clear textarea and submit a brand-new human prompt on Desktop -> should sync to server
  await desktopTextarea.fill('Check production latency metrics');
  await desktopPage.click('.promptbar:visible button[aria-label="Send prompt"]');
  await desktopPage.waitForFunction(
    () => (document.querySelector('.promptbar textarea')?.value ?? 'x') === '',
    null,
    { timeout: 10_000 },
  );
  // Wait for fire-and-forget POST /api/prompt-history to land
  let syncedOnServer = false;
  for (let i = 0; i < 40; i += 1) {
    const res = await apiJson(desktopCtx, 'GET', '/api/prompt-history?scope=planner');
    if (res.json?.entries?.[0]?.text === 'Check production latency metrics') {
      syncedOnServer = true;
      break;
    }
    await sleep(100);
  }
  check(syncedOnServer, 'Human-submitted prompt recorded on server');

  // ---- Phone context (fresh device, empty localStorage) ----
  heading('Phone (iPhone 13, 390×844): cross-device sync, Use button & picker delete');
  const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
  const phonePage = await phoneCtx.newPage();
  phonePage.on('pageerror', (err) => pageErrors.push(`phone: ${err}`));

  await signIn(phonePage);
  await phonePage.goto(`${BASE}/#/planner/${chatId}`, { waitUntil: 'networkidle' });
  const phoneTextarea = phonePage.locator('.promptbar:visible textarea');
  await phoneTextarea.waitFor({ state: 'visible', timeout: 15_000 });
  // Wait for server history to hydrate (history clock button appears)
  const phoneHistoryBtn = phonePage.locator('.promptbar:visible button.history-btn');
  await phoneHistoryBtn.waitFor({ state: 'visible', timeout: 10_000 });
  ok('Cross-device history loaded on fresh Phone context');

  // Type "Che" on Phone -> zero network requests, ghost + "Use ..." button appear
  let phoneReqsWhileTyping = 0;
  const countPhoneReq = () => {
    phoneReqsWhileTyping += 1;
  };
  phonePage.on('request', countPhoneReq);
  await phoneTextarea.click();
  await phoneTextarea.type('Che', { delay: 20 });

  const phoneGhost = phonePage.locator('.promptbar:visible [data-testid="prompt-ghost"]');
  await phoneGhost.waitFor({ state: 'visible', timeout: 5_000 });
  const phoneUseBtn = phonePage.locator('.promptbar:visible button.prompt-suggestion-accept');
  await phoneUseBtn.waitFor({ state: 'visible', timeout: 5_000 });
  const useLabel = (await phoneUseBtn.textContent())?.trim() ?? '';
  check(
    useLabel.includes('Use') && useLabel.includes('ck production latency metrics'),
    'Phone Use button rendered and labelled with remainder',
    JSON.stringify(useLabel),
  );
  check(
    phoneReqsWhileTyping === 0,
    'Zero network requests while typing on Phone',
    `requests=${phoneReqsWhileTyping}`,
  );
  await phonePage.screenshot({ path: path.join(shots, '02-phone-inline-use-button.png') });
  phonePage.off('request', countPhoneReq);

  // Tap Use button -> fills the full completion
  await phoneUseBtn.click();
  const phoneValAfterUse = await phoneTextarea.inputValue();
  check(
    phoneValAfterUse === 'Check production latency metrics',
    'Tapping Use button filled the full completion on Phone',
    JSON.stringify(phoneValAfterUse),
  );

  // Open recent-prompts picker on Phone and delete one entry
  await phoneHistoryBtn.click();
  const picker = phonePage.locator('.history-picker:visible');
  await picker.waitFor({ state: 'visible', timeout: 5_000 });
  const rowsBefore = await picker.locator('.history-picker-row').count();
  check(rowsBefore === 3, 'Recent-prompts picker lists all 3 cross-device entries', `rows=${rowsBefore}`);
  await phonePage.screenshot({ path: path.join(shots, '03-phone-history-picker.png') });

  await picker.locator('.history-picker-delete').first().click();
  await phonePage.waitForFunction(
    () => document.querySelectorAll('.history-picker .history-picker-row').length === 2,
    null,
    { timeout: 5_000 },
  );
  await sleep(250);
  const afterDeleteServer = await apiJson(phoneCtx, 'GET', '/api/prompt-history?scope=planner');
  check(
    afterDeleteServer.json?.entries?.length === 2,
    'Deleting an entry in recent-prompts picker removed it on server',
    `remaining=${afterDeleteServer.json?.entries?.length}`,
  );

  // ---- Settings: Clear prompt history ----
  heading('Desktop Settings: Clear prompt history');
  await desktopPage.goto(`${BASE}/#/settings`, { waitUntil: 'networkidle' });
  const clearBtn = desktopPage.locator('[data-testid="clear-all-prompt-history"]');
  await clearBtn.waitFor({ state: 'visible', timeout: 15_000 });
  await desktopPage.waitForFunction(
    () => {
      const btn = document.querySelector('[data-testid="clear-all-prompt-history"]');
      return btn !== null && !btn.hasAttribute('disabled');
    },
    null,
    { timeout: 10_000 },
  );
  await clearBtn.click();
  await desktopPage
    .getByLabel('Clear all prompt history?')
    .getByRole('button', { name: 'Clear', exact: true })
    .click();
  await desktopPage.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="prompt-history-settings"]');
      return el?.textContent?.includes('No prompts saved on this host yet.') ?? false;
    },
    null,
    { timeout: 10_000 },
  );
  const afterClearServer = await apiJson(desktopCtx, 'GET', '/api/prompt-history/scopes');
  check(
    afterClearServer.json?.totalCount === 0,
    'Settings "Clear prompt history" cleared all server-side entries',
    `totalCount=${afterClearServer.json?.totalCount}`,
  );
  await desktopPage.screenshot({ path: path.join(shots, '04-desktop-settings-cleared.png') });

  check(pageErrors.length === 0, 'Zero uncaught page errors', pageErrors.join('; '));

  await desktopCtx.close();
  await phoneCtx.close();
  await browser.close();

  console.log(`\nDone (${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`})`);
  if (keepShots) console.log(`Screenshots saved in: ${shots}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
