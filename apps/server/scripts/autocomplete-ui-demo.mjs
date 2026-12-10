#!/usr/bin/env node
/* global document */
/**
 * PA-242 + PA-243 + PA-244 + PA-245 + PA-246 + PA-247 acceptance criteria in real Chrome
 * at both desktop (`1440×900`) and phone (`iPhone 13`, `390×844`) viewports
 * against a scratch backend + fake LLM.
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
 *   8. PA-243 model-free prediction (zero network requests while typing):
 *      - Frecency ranking: frequent prompt (`useCount = 4`) beats newer one-off (`useCount = 1`).
 *      - N-gram next-word predictor: predicts 1-3 words when no whole history entry matches,
 *        suppresses low-confidence contexts, accepts cleanly with Tab.
 *      - Mid-word vocabulary completion on both Desktop and Phone: `fix the Prom` -> `ptBox.tsx`
 *        (from project files), plus Jira key (`PA-243`), branch (`epic/pa-241`), and slash
 *        command (`/compact`), and `GET /api/prompt-history/vocabulary` on a git project.
 *      - 500-entry n-gram build benchmark stays well under one 16.67ms frame.
 *   9. Settings → "Clear prompt history" clears server-side history (`DELETE /api/prompt-history?scope=all`).
 *
 * `pnpm build` first. Run with: pnpm demo:autocomplete-ui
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
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-autocomplete-demo-')));
const dataDir = path.join(scratch, 'data');
const workspace = path.join(scratch, 'workspace');
const project = path.join(workspace, 'demo-project');
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(project, 'apps/web/src/components'), { recursive: true });
fs.writeFileSync(
  path.join(project, 'apps/web/src/components/PromptBox.tsx'),
  'export function PromptBox() { return null; }\n',
);
execFileSync('git', ['init'], { cwd: project, stdio: 'ignore' });
execFileSync('git', ['add', '.'], { cwd: project, stdio: 'ignore' });
execFileSync(
  'git',
  ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', 'commit', '-m', 'init'],
  { cwd: project, stdio: 'ignore' },
);
execFileSync('git', ['branch', 'epic/pa-241'], { cwd: project, stdio: 'ignore' });
fs.mkdirSync(shots, { recursive: true });
const keepShots = process.env.PA_SCREENSHOTS !== undefined;

const MASTER = crypto.randomBytes(32).toString('base64url');
const PORT = 18800 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;

// Fake OpenAI-compatible LLM so Pocket Agent turns & PA-244/PA-245 completions run fast with zero external calls.
let llmWarmupCount = 0;
let llmCompletionCount = 0;
let llmCapturedPrompts = [];
let omniCompletionsProbeCount = 0;
let omniChatCompletionCount = 0;
const llm = http.createServer((req, res) => {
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
    // PA-245 OmniRoute-like path: returns HTTP 200 on /omni/v1/completions with high prompt_tokens
    // and an assistant reply, while /omni/v1/chat/completions gives a clean continuation.
    if (req.url && req.url.startsWith('/omni/v1/')) {
      if (req.url.endsWith('/chat/completions')) {
        omniChatCompletionCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'release checklist and smoke tests' } }],
          }),
        );
        return;
      }
      if (req.url.endsWith('/completions')) {
        omniCompletionsProbeCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'text_completion',
            usage: { prompt_tokens: 31, completion_tokens: 6, total_tokens: 37 },
            choices: [{ text: "I'm sorry, but I need more" }],
          }),
        );
        return;
      }
    }
    if (req.url && req.url.endsWith('/completions') && !req.url.endsWith('/chat/completions')) {
      if (body.max_tokens === 1) {
        llmWarmupCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ text: 'ok' }] }));
        return;
      }
      llmCompletionCount += 1;
      const prompt = String(body.prompt ?? '');
      llmCapturedPrompts.push(prompt);
      const text = prompt.includes('Summarize the ')
        ? 'deployment metrics and alerts'
        : prompt.includes('Inspect rich ')
          ? 'context pipeline and fencing'
          : 'push the changes now';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 },
          choices: [{ text }],
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Acknowledged.' } }] })}\n\ndata: [DONE]\n\n`,
    );
  });
});
await new Promise((resolve) => llm.listen(0, '127.0.0.1', resolve));
const LLM_URL = `http://127.0.0.1:${llm.address().port}/v1`;
const OMNI_URL = `http://127.0.0.1:${llm.address().port}/omni/v1`;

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
    headers: { origin: BASE, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { data: body } : {}),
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
  const phoneReqsWhileTyping = [];
  const countPhoneReq = (req) => {
    phoneReqsWhileTyping.push(new URL(req.url()).pathname);
  };
  await sleep(500);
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
    phoneReqsWhileTyping.length === 0,
    'Zero network requests while typing on Phone',
    `requests=${phoneReqsWhileTyping.length}${phoneReqsWhileTyping.length ? ` (${phoneReqsWhileTyping.join(', ')})` : ''}`,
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

  // ---- PA-243: Frecency ranking, n-gram next-word prediction, and mid-word vocabulary completion ----
  heading('PA-243 Desktop & Phone: frecency, n-gram prediction, mid-word vocabulary, and 500-entry benchmark');
  const createdWs = await apiJson(desktopCtx, 'POST', '/api/doc-workspaces', {
    name: 'Demo Repo',
    path: project,
  });
  check(createdWs.status === 201, 'Created doc workspace for project vocabulary', createdWs.json?.id);
  const attachedWs = await apiJson(desktopCtx, 'PATCH', `/api/planner/chats/${chatId}`, {
    docWorkspaceId: createdWs.json.id,
  });
  check(attachedWs.status === 200, 'Attached project workspace to chat for preloaded file vocabulary');

  const vocabEndpoint = await apiJson(
    desktopCtx,
    'GET',
    `/api/prompt-history/vocabulary?projectPath=${encodeURIComponent(project)}`,
  );
  check(
    vocabEndpoint.status === 200 &&
      vocabEndpoint.json?.files?.includes('apps/web/src/components/PromptBox.tsx') &&
      vocabEndpoint.json?.branches?.includes('epic/pa-241'),
    'GET /api/prompt-history/vocabulary returns git project files and branches',
    `files=${vocabEndpoint.json?.files?.length ?? 0}, branches=${vocabEndpoint.json?.branches?.length ?? 0}`,
  );

  // Seed history where "Review staging metrics daily..." has useCount=4 and a newer one-off has useCount=1.
  for (let i = 0; i < 4; i += 1) {
    await apiJson(desktopCtx, 'POST', '/api/prompt-history', {
      scope: 'planner',
      text: 'Review staging metrics daily for PA-243 on epic/pa-241',
    });
  }
  await apiJson(desktopCtx, 'POST', '/api/prompt-history', {
    scope: 'planner',
    text: 'Review staging one-off check',
  });

  // Full reload on Desktop so PromptBox loads the freshly seeded history + workspace files once.
  const desktopHistoryLoaded = desktopPage.waitForResponse(
    (res) => res.url().includes('/api/prompt-history') && res.status() === 200,
    { timeout: 15_000 },
  );
  const desktopFilesLoaded = desktopPage.waitForResponse(
    (res) => res.url().includes(`/api/doc-workspaces/${createdWs.json.id}/files`) && res.status() === 200,
    { timeout: 15_000 },
  );
  await desktopPage.reload({ waitUntil: 'domcontentloaded' });
  await Promise.all([desktopHistoryLoaded, desktopFilesLoaded]);
  await desktopTextarea.waitFor({ state: 'visible', timeout: 15_000 });
  await sleep(500);

  const phase2DesktopReqs = [];
  const countPhase2Desktop = (req) => {
    phase2DesktopReqs.push(new URL(req.url()).pathname);
  };
  desktopPage.on('request', countPhase2Desktop);

  // 1. Frecency ranking: frequent entry beats newer one-off
  await desktopTextarea.click();
  await desktopTextarea.fill('');
  await desktopTextarea.type('Review staging ', { delay: 15 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  const frecencySource = await ghostLocator.getAttribute('data-source');
  const frecencyRem = await ghostLocator.locator('.prompt-ghost-remainder').textContent();
  check(
    frecencySource === 'history' && frecencyRem === 'metrics daily for PA-243 on epic/pa-241',
    'Frecency ranking picks frequent prompt (useCount=4) over newer one-off (useCount=1)',
    `source=${frecencySource}, rem=${JSON.stringify(frecencyRem)}`,
  );

  // 2. N-gram next-word prediction when no whole history entry matches
  await desktopTextarea.fill('');
  await desktopTextarea.type('please review staging ', { delay: 15 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  const ngramSource = await ghostLocator.getAttribute('data-source');
  const ngramRem = await ghostLocator.locator('.prompt-ghost-remainder').textContent();
  check(
    ngramSource === 'ngram' && ngramRem === 'metrics daily for',
    'N-gram predictor offers 3-word continuation above confidence threshold',
    `source=${ngramSource}, rem=${JSON.stringify(ngramRem)}`,
  );
  await desktopPage.screenshot({ path: path.join(shots, '04-desktop-ngram-prediction.png') });
  await desktopPage.keyboard.press('Tab');
  const afterNgramTab = await desktopTextarea.inputValue();
  check(
    afterNgramTab === 'please review staging metrics daily for',
    'Tab accepted n-gram next-word prediction',
    JSON.stringify(afterNgramTab),
  );

  // Low-confidence / unseen context shows nothing (no noise)
  await desktopTextarea.fill('');
  await desktopTextarea.type('unseen random words ', { delay: 15 });
  await sleep(100);
  check((await ghostLocator.count()) === 0, 'Low-confidence / unseen n-gram context displays nothing');

  // 3. Mid-word vocabulary completion: "fix the Prom" -> "ptBox.tsx"
  await desktopTextarea.fill('');
  await desktopTextarea.type('fix the Prom', { delay: 15 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  const vocabSource = await ghostLocator.getAttribute('data-source');
  const vocabRem = await ghostLocator.locator('.prompt-ghost-remainder').textContent();
  check(
    vocabSource === 'vocabulary' && vocabRem === 'ptBox.tsx',
    'Mid-word vocabulary completes "fix the Prom" -> "ptBox.tsx" on Desktop',
    `source=${vocabSource}, rem=${JSON.stringify(vocabRem)}`,
  );
  await desktopPage.screenshot({ path: path.join(shots, '05-desktop-midword-vocab.png') });
  await desktopPage.keyboard.press('Tab');
  check(
    (await desktopTextarea.inputValue()) === 'fix the PromptBox.tsx',
    'Tab accepted mid-word file completion on Desktop',
  );

  // Mid-word Jira key, branch, and slash command completion
  await desktopTextarea.fill('');
  await desktopTextarea.type('check PA-2', { delay: 15 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  check(
    (await ghostLocator.getAttribute('data-source')) === 'vocabulary' &&
      (await ghostLocator.locator('.prompt-ghost-remainder').textContent()) === '43',
    'Mid-word Jira key completion ("check PA-2" -> "43")',
  );

  await desktopTextarea.fill('');
  await desktopTextarea.type('merge epic/p', { delay: 15 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  check(
    (await ghostLocator.getAttribute('data-source')) === 'vocabulary' &&
      (await ghostLocator.locator('.prompt-ghost-remainder').textContent()) === 'a-241',
    'Mid-word branch completion ("merge epic/p" -> "a-241")',
  );

  await desktopTextarea.fill('');
  await desktopTextarea.type('then run /com', { delay: 15 });
  await ghostLocator.waitFor({ state: 'visible', timeout: 5_000 });
  check(
    (await ghostLocator.getAttribute('data-source')) === 'vocabulary' &&
      (await ghostLocator.locator('.prompt-ghost-remainder').textContent()) === 'pact',
    'Mid-word slash command completion ("then run /com" -> "pact")',
  );

  check(
    phase2DesktopReqs.length === 0,
    'Zero network requests during all PA-243 Desktop typing checks',
    `requests=${phase2DesktopReqs.length}${phase2DesktopReqs.length ? ` (${phase2DesktopReqs.join(', ')})` : ''}`,
  );
  desktopPage.off('request', countPhase2Desktop);

  // Phone viewport PA-243 check: full reload to load workspace files + history once, then type with zero requests.
  const phoneHistoryLoaded = phonePage.waitForResponse(
    (res) => res.url().includes('/api/prompt-history') && res.status() === 200,
    { timeout: 15_000 },
  );
  const phoneFilesLoaded = phonePage.waitForResponse(
    (res) => res.url().includes(`/api/doc-workspaces/${createdWs.json.id}/files`) && res.status() === 200,
    { timeout: 15_000 },
  );
  await phonePage.reload({ waitUntil: 'domcontentloaded' });
  await Promise.all([phoneHistoryLoaded, phoneFilesLoaded]);
  await phoneTextarea.waitFor({ state: 'visible', timeout: 15_000 });
  await sleep(500);
  const phase2PhoneReqs = [];
  const countPhase2Phone = (req) => {
    phase2PhoneReqs.push(new URL(req.url()).pathname);
  };
  phonePage.on('request', countPhase2Phone);
  await phoneTextarea.click();
  await phoneTextarea.fill('');
  await phoneTextarea.type('fix the Prom', { delay: 15 });
  await phoneGhost.waitFor({ state: 'visible', timeout: 5_000 });
  const phoneVocabRem = await phoneGhost.locator('.prompt-ghost-remainder').textContent();
  await phoneUseBtn.waitFor({ state: 'visible', timeout: 5_000 });
  const phoneVocabUseLabel = (await phoneUseBtn.textContent())?.trim() ?? '';
  check(
    (await phoneGhost.getAttribute('data-source')) === 'vocabulary' &&
      phoneVocabRem === 'ptBox.tsx' &&
      phoneVocabUseLabel.includes('ptBox.tsx'),
    'Phone renders mid-word vocabulary ghost and Use ptBox.tsx button',
    `rem=${JSON.stringify(phoneVocabRem)}, btn=${JSON.stringify(phoneVocabUseLabel)}`,
  );
  check(
    phase2PhoneReqs.length === 0,
    'Zero network requests while typing PA-243 completion on Phone',
    `requests=${phase2PhoneReqs.length}${phase2PhoneReqs.length ? ` (${phase2PhoneReqs.join(', ')})` : ''}`,
  );
  await phonePage.screenshot({ path: path.join(shots, '06-phone-midword-vocab.png') });
  phonePage.off('request', countPhase2Phone);
  await phoneUseBtn.click();
  check(
    (await phoneTextarea.inputValue()) === 'fix the PromptBox.tsx',
    'Tapping Use button completed "fix the PromptBox.tsx" on Phone',
  );

  // Benchmark: measure building the n-gram table for 500 history entries inside Chrome's V8 engine.
  const benchMs = await desktopPage.evaluate(() => {
    const verbs = ['fix', 'update', 'refactor', 'review', 'test', 'check', 'debug', 'add', 'clean', 'verify'];
    const targets = ['PromptBox.tsx', 'inline-completion.ts', 'prompt-history.ts', 'AgentPane.tsx', 'PlannerChatPane.tsx'];
    const tails = ['and run the unit tests', 'for PA-243 autocomplete phase', 'before committing on epic/pa-241'];
    const entries = Array.from({ length: 500 }, (_, i) => ({
      text: `${verbs[i % verbs.length]} the ${targets[i % targets.length]} ${tails[i % tails.length]} case ${i}`,
      useCount: (i % 5) + 1,
    }));
    function runBuild() {
      const bi = new Map();
      const tri = new Map();
      const record = (m, k, w, l, wt) => {
        let inner = m.get(k);
        if (!inner) { inner = new Map(); m.set(k, inner); }
        const cur = inner.get(l);
        if (!cur) inner.set(l, { count: wt, word: w, wordWeight: wt });
        else { cur.count += wt; if (wt > cur.wordWeight) { cur.word = w; cur.wordWeight = wt; } }
      };
      for (const e of entries) {
        const toks = e.text.split(/\s+/);
        const lows = toks.map((t) => t.toLowerCase());
        for (let i = 2; i < toks.length; i += 1) {
          record(bi, `${lows[i - 2]}\0${lows[i - 1]}`, toks[i], lows[i], e.useCount);
          if (i >= 3) record(tri, `${lows[i - 3]}\0${lows[i - 2]}\0${lows[i - 1]}`, toks[i], lows[i], e.useCount);
        }
      }
      return bi.size + tri.size;
    }
    runBuild();
    const samples = [];
    for (let r = 0; r < 5; r += 1) {
      const t0 = performance.now();
      runBuild();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return Number(samples[2].toFixed(2));
  });
  check(
    benchMs < 16.67,
    '500-entry n-gram table build in Chrome stays well under one 16.67ms frame',
    `median=${benchMs}ms`,
  );

  // ---- PA-244: Autocomplete model setting, disclosure, warm-up & model continuation ----
  heading('PA-244: Autocomplete model picker, disclosure, warm-up & model continuation');
  check(
    llmWarmupCount === 0 && llmCompletionCount === 0,
    'Zero /v1/completions requests while autocompleteModelId is unset',
    `warmups=${llmWarmupCount}, completions=${llmCompletionCount}`,
  );
  const createdAcModel = await apiJson(desktopCtx, 'POST', '/api/planner/models', {
    modelId: 'llamacpp/qwen2.5-0.5b',
    label: 'Qwen 2.5 0.5B',
  });
  check(createdAcModel.status === 201, 'Created mock autocomplete model row', createdAcModel.json?.id);
  const acModelId = createdAcModel.json.id;

  await desktopPage.goto(`${BASE}/#/providers`, { waitUntil: 'networkidle' });
  const acSelect = desktopPage.locator('#planner-autocomplete-model');
  await acSelect.waitFor({ state: 'visible', timeout: 15_000 });
  await acSelect.selectOption(acModelId);

  const disclosureEl = desktopPage.locator('[data-testid="autocomplete-model-disclosure"]');
  await disclosureEl.waitFor({ state: 'visible', timeout: 10_000 });
  const disclosureText = (await disclosureEl.textContent()) ?? '';
  check(
    disclosureText.includes(LLM_URL) && /drafts and recent prompt context/i.test(disclosureText),
    'Autocomplete model card renders provider base URL and drafts/context disclosure',
    disclosureText,
  );
  const modeStatusEl = desktopPage.locator('[data-testid="autocomplete-mode-status"]');
  await desktopPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="autocomplete-mode-status"]')
        ?.textContent?.includes('Using: Plain completion') ?? false,
    null,
    { timeout: 10_000 },
  );
  check(
    ((await modeStatusEl.textContent()) ?? '').includes('Using: Plain completion'),
    'PA-245: Auto probe on llama.cpp-like selection displays Using: Plain completion',
    (await modeStatusEl.textContent()) ?? '',
  );
  await desktopPage.screenshot({ path: path.join(shots, '06b-providers-autocomplete-model.png') });

  // Return to the Pocket Agent chat: focus triggers warm-up, typing pause fetches model continuation
  await desktopPage.goto(`${BASE}/#/planner/${chatId}`, { waitUntil: 'networkidle' });
  const pa244Textarea = desktopPage.locator('.promptbar:visible textarea');
  await pa244Textarea.waitFor({ state: 'visible', timeout: 15_000 });
  await pa244Textarea.fill('');
  await pa244Textarea.focus();
  await sleep(300);
  check(
    llmWarmupCount >= 1,
    'Focusing prompt box fired warm-up request to /v1/completions',
    `warmups=${llmWarmupCount}`,
  );

  const afterWarmupSettings = await apiJson(desktopCtx, 'GET', '/api/planner/settings');
  check(
    typeof afterWarmupSettings.json?.autocompleteModelLatencyMs === 'number',
    'Warm-up call recorded autocompleteModelLatencyMs in settings',
    `latencyMs=${afterWarmupSettings.json?.autocompleteModelLatencyMs}`,
  );

  // Type a prompt with no local phase 1-2 match and wait >300ms pause
  await pa244Textarea.type('Summarize the depl', { delay: 15 });
  const pa244Ghost = desktopPage.locator('.promptbar:visible [data-testid="prompt-ghost"]');
  await pa244Ghost.waitFor({ state: 'visible', timeout: 5_000 });
  const modelSource = await pa244Ghost.getAttribute('data-source');
  const modelRem = await pa244Ghost.locator('.prompt-ghost-remainder').textContent();
  check(
    modelSource === 'model' && modelRem === 'oyment metrics and alerts',
    'Model continuation filled empty ghost after 300ms pause (partial word matched)',
    `source=${modelSource}, rem=${JSON.stringify(modelRem)}`,
  );
  await desktopPage.screenshot({ path: path.join(shots, '06c-desktop-model-ghost.png') });
  await pa244Textarea.press('Tab');
  check(
    (await pa244Textarea.inputValue()) === 'Summarize the deployment metrics and alerts',
    'Tab accepted model continuation into composer',
  );

  // Local phase 1-2 ghost is never replaced by model continuation
  const completionsBeforeLocal = llmCompletionCount;
  await pa244Textarea.fill('');
  await pa244Textarea.type('Dep', { delay: 15 });
  await sleep(500);
  check(
    (await pa244Ghost.getAttribute('data-source')) === 'history' &&
      llmCompletionCount === completionsBeforeLocal,
    'Model never replaces an existing phase 1-2 history ghost',
    `source=${await pa244Ghost.getAttribute('data-source')}`,
  );

  // PA-245: OmniRoute-like gateway detection & Request type selector in Settings
  heading('PA-245: Request type selector & OmniRoute-like gateway auto-detection');
  const omniProv = await apiJson(desktopCtx, 'POST', '/api/planner/providers', {
    label: 'Fake OmniRoute',
    kind: 'openai-compatible',
    baseUrl: OMNI_URL,
  });
  check(omniProv.status === 201, 'Created fake OmniRoute provider', omniProv.json?.id);
  const omniMod = await apiJson(desktopCtx, 'POST', '/api/planner/models', {
    providerId: omniProv.json.id,
    modelId: 'ds/deepseek-flash-none',
    label: 'DeepSeek Flash (none)',
  });
  check(omniMod.status === 201, 'Created fake OmniRoute model', omniMod.json?.id);

  await desktopPage.goto(`${BASE}/#/providers`, { waitUntil: 'networkidle' });
  const reqTypeSelect = desktopPage.locator('#planner-autocomplete-request-type');
  await reqTypeSelect.waitFor({ state: 'visible', timeout: 15_000 });
  // Set explicit Plain on llama.cpp model first, then switch to OmniRoute model -> resets to Auto & probes
  await reqTypeSelect.selectOption('completions');
  await desktopPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="autocomplete-mode-status"]')
        ?.textContent?.includes('Selected manually') ?? false,
    null,
    { timeout: 10_000 },
  );
  await desktopPage.locator('#planner-autocomplete-model').selectOption(omniMod.json.id);
  await desktopPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="autocomplete-mode-status"]')
        ?.textContent?.includes('Using: Chat. This endpoint converts plain completions to chat.') ??
      false,
    null,
    { timeout: 10_000 },
  );
  check(
    (await reqTypeSelect.inputValue()) === 'auto' && omniCompletionsProbeCount === 1,
    'Switching model reset Request type to Auto and probed OmniRoute-like endpoint once -> Chat',
    `probes=${omniCompletionsProbeCount}, chatCalls=${omniChatCompletionCount}`,
  );
  await desktopPage.screenshot({ path: path.join(shots, '06d-providers-omniroute-auto-chat.png') });

  // Explicit Chat choice requires zero extra /completions probing
  const probesBeforeExplicit = omniCompletionsProbeCount;
  await reqTypeSelect.selectOption('chat');
  await desktopPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="autocomplete-mode-status"]')
        ?.textContent?.includes('Using: Chat. Selected manually.') ?? false,
    null,
    { timeout: 10_000 },
  );
  check(
    omniCompletionsProbeCount === probesBeforeExplicit,
    'Explicit Chat selection triggers zero /v1/completions probes',
    `probes=${omniCompletionsProbeCount}`,
  );

  // ---- PA-246: Autocomplete metrics table, JSONL event log download, opt-in log-text switch, and Clear ----
  heading('PA-246: Autocomplete metrics table, event log download, log-text toggle & clear');
  const metricsTable = desktopPage.locator('[data-testid="autocomplete-metrics-table"]');
  await metricsTable.waitFor({ state: 'visible', timeout: 10_000 });
  const metricsTableText = (await metricsTable.textContent()) ?? '';
  const statsApiRes = await apiJson(desktopCtx, 'GET', '/api/autocomplete/stats?days=7');
  const historyStatsRow = statsApiRes.json?.rows?.find((r) => r.source === 'history');
  const modelStatsRow = statsApiRes.json?.rows?.find(
    (r) => r.source === 'model' && r.modelId === acModelId,
  );
  check(
    statsApiRes.status === 200 &&
      (historyStatsRow?.acceptedPartial ?? 0) >= 1 &&
      (historyStatsRow?.acceptedFull ?? 0) >= 1 &&
      historyStatsRow?.contextLevel === 'basic',
    'Counters recorded after Tab full accept and Ctrl+Right partial accept (context_level=basic)',
    `history shown=${historyStatsRow?.shown ?? 0}, full=${historyStatsRow?.acceptedFull ?? 0}, partial=${historyStatsRow?.acceptedPartial ?? 0}`,
  );
  check(
    metricsTableText.includes('History') &&
      metricsTableText.includes('N-gram') &&
      metricsTableText.includes('Vocabulary') &&
      metricsTableText.includes('Qwen 2.5 0.5B') &&
      (modelStatsRow?.requests?.answered ?? 0) >= 1 &&
      typeof modelStatsRow?.latencyP50Ms === 'number',
    'Settings -> Providers and Models renders 7-day metrics table per source and model with latency p50/p95',
    `rows=${statsApiRes.json?.rows?.length ?? 0}, modelLatencyP50=${modelStatsRow?.latencyP50Ms ?? 'null'}ms`,
  );

  const logTextToggle = desktopPage.locator('[data-testid="autocomplete-log-text-toggle"]');
  const logTextDisclosure = desktopPage.locator('[data-testid="autocomplete-log-text-disclosure"]');
  check(
    !(await logTextToggle.isChecked()) &&
      ((await logTextDisclosure.textContent()) ?? '').includes('never in server logs'),
    'autocompleteLogText switch is off by default with disclosure on the card',
  );
  await desktopPage.screenshot({ path: path.join(shots, '06e-providers-autocomplete-metrics.png') });

  // Download event log -> verify valid JSONL with null text columns by default
  const downloadBtn = desktopPage.locator('[data-testid="autocomplete-download-events"]');
  const [download] = await Promise.all([
    desktopPage.waitForEvent('download', { timeout: 10_000 }),
    downloadBtn.click(),
  ]);
  const downloadPath = await download.path();
  const downloadedRaw = downloadPath ? fs.readFileSync(downloadPath, 'utf8') : '';
  const downloadedEvents = downloadedRaw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  check(
    download.suggestedFilename() === 'autocomplete-events.jsonl' &&
      downloadedEvents.length >= 3 &&
      downloadedEvents.some((e) => e.outcome === 'accepted_partial') &&
      downloadedEvents.some((e) => e.outcome === 'accepted_full') &&
      downloadedEvents.every((e) => e.contextLevel === 'basic') &&
      downloadedEvents.every((e) => e.typedText === null && e.suggestionText === null),
    'Download event log produced valid JSONL with null text columns when autocompleteLogText is off',
    `file=${download.suggestedFilename()}, events=${downloadedEvents.length}`,
  );

  // Toggle autocompleteLogText on and back off via Settings switch
  await logTextToggle.click({ force: true });
  await desktopPage.waitForFunction(
    () => Boolean(document.querySelector('[data-testid="autocomplete-log-text-toggle"]')?.checked),
    null,
    { timeout: 10_000 },
  );
  const logTextOnSettings = await apiJson(desktopCtx, 'GET', '/api/planner/settings');
  await logTextToggle.click({ force: true });
  await desktopPage.waitForFunction(
    () => !document.querySelector('[data-testid="autocomplete-log-text-toggle"]')?.checked,
    null,
    { timeout: 10_000 },
  );
  const logTextOffSettings = await apiJson(desktopCtx, 'GET', '/api/planner/settings');
  check(
    logTextOnSettings.json?.autocompleteLogText === true &&
      logTextOffSettings.json?.autocompleteLogText === false,
    'autocompleteLogText toggle persists on/off cleanly',
  );

  // ---- PA-247: Context level setting (Basic / Rich), updated disclosure, rich completion & metrics row ----
  heading('PA-247: Autocomplete context level (Basic / Rich), disclosure & rich request');
  await desktopPage.locator('#planner-autocomplete-model').selectOption(acModelId);
  await desktopPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="autocomplete-mode-status"]')
        ?.textContent?.includes('Using: Plain completion') ?? false,
    null,
    { timeout: 10_000 },
  );
  const contextLevelSelect = desktopPage.locator('#planner-autocomplete-context-level');
  await contextLevelSelect.waitFor({ state: 'visible', timeout: 10_000 });
  check(
    (await contextLevelSelect.inputValue()) === 'basic',
    'autocompleteContextLevel defaults to basic on the Settings card',
  );
  await contextLevelSelect.selectOption('rich');
  await desktopPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="autocomplete-model-disclosure"]')
        ?.textContent?.includes('Raw tool output, attachments, and note content are never sent.') ??
      false,
    null,
    { timeout: 10_000 },
  );
  const richDisclosureText =
    (await desktopPage.locator('[data-testid="autocomplete-model-disclosure"]').textContent()) ?? '';
  const richSettings = await apiJson(desktopCtx, 'GET', '/api/planner/settings');
  check(
    richSettings.json?.autocompleteContextLevel === 'rich' &&
      richDisclosureText.includes(LLM_URL) &&
      richDisclosureText.includes('file names') &&
      richDisclosureText.includes('recent prompts') &&
      richDisclosureText.includes('last assistant reply'),
    'Switching Context to Rich persists setting and updates disclosure with fields + base URL',
    richDisclosureText,
  );
  await desktopPage.screenshot({ path: path.join(shots, '06f-providers-autocomplete-rich.png') });

  // Fire a rich completion from the Pocket Agent chat and accept it via Tab
  const promptsBeforeRich = llmCapturedPrompts.length;
  await desktopPage.goto(`${BASE}/#/planner/${chatId}`, { waitUntil: 'networkidle' });
  const richTextarea = desktopPage.locator('.promptbar:visible textarea');
  await richTextarea.waitFor({ state: 'visible', timeout: 15_000 });
  await richTextarea.fill('');
  await richTextarea.type('Inspect rich cont', { delay: 15 });
  const richGhost = desktopPage.locator('.promptbar:visible [data-testid="prompt-ghost"]');
  await richGhost.waitFor({ state: 'visible', timeout: 5_000 });
  const richGhostRem = await richGhost.locator('.prompt-ghost-remainder').textContent();
  check(
    (await richGhost.getAttribute('data-source')) === 'model' &&
      richGhostRem === 'ext pipeline and fencing',
    'Rich completion filled empty ghost after typing pause',
    `rem=${JSON.stringify(richGhostRem)}`,
  );
  const richPromptSent =
    llmCapturedPrompts
      .slice(promptsBeforeRich)
      .find((p) => p.includes('Next user prompt:\nInspect rich ')) ?? '';
  const idxRichTop = richPromptSent.indexOf('Top user prompts:');
  const idxRichTail = richPromptSent.indexOf('<<<CONVERSATION tail ');
  const idxRichEnd = richPromptSent.indexOf('<<<END ');
  const idxRichTyped = richPromptSent.indexOf('Next user prompt:\nInspect rich ');
  check(
    idxRichTop >= 0 &&
      idxRichTail > idxRichTop &&
      idxRichEnd > idxRichTail &&
      idxRichTyped > idxRichEnd,
    'Rich upstream prompt includes top frecency prompts and nonce-fenced conversation tail in cache-friendly order',
    `chars=${richPromptSent.length}`,
  );
  await richTextarea.press('Tab');
  check(
    (await richTextarea.inputValue()) === 'Inspect rich context pipeline and fencing',
    'Tab accepted rich model continuation',
  );

  // Navigate back to Providers & Models (flushes metrics) and verify a `rich` row appears beside `basic`
  await desktopPage.goto(`${BASE}/#/providers`, { waitUntil: 'networkidle' });
  await desktopPage
    .locator('tr[data-source="model"][data-context-level="rich"]')
    .waitFor({ state: 'visible', timeout: 10_000 });
  const richStatsRes = await apiJson(desktopCtx, 'GET', '/api/autocomplete/stats?days=7');
  const richModelRow = richStatsRes.json?.rows?.find(
    (r) => r.source === 'model' && r.modelId === acModelId && r.contextLevel === 'rich',
  );
  const basicModelRow = richStatsRes.json?.rows?.find(
    (r) => r.source === 'model' && r.modelId === acModelId && r.contextLevel === 'basic',
  );
  check(
    Boolean(richModelRow) &&
      Boolean(basicModelRow) &&
      (richModelRow?.requests?.answered ?? 0) >= 1 &&
      (richModelRow?.acceptedFull ?? 0) >= 1,
    '7-day metrics table separates basic vs rich rows for the same model',
    `basic_req=${basicModelRow?.requests?.answered ?? 0}, rich_req=${richModelRow?.requests?.answered ?? 0}, rich_accepted=${richModelRow?.acceptedFull ?? 0}`,
  );
  await desktopPage.locator('#planner-autocomplete-context-level').selectOption('basic');

  // Clear metrics -> empties both metrics table and event log
  const clearMetricsBtn = desktopPage.locator('[data-testid="autocomplete-clear-metrics"]');
  await clearMetricsBtn.click();
  await desktopPage
    .getByLabel('Clear autocomplete metrics?')
    .getByRole('button', { name: 'Clear', exact: true })
    .click();
  await desktopPage.locator('[data-testid="autocomplete-metrics-empty"]').waitFor({
    state: 'visible',
    timeout: 10_000,
  });
  const afterClearStats = await apiJson(desktopCtx, 'GET', '/api/autocomplete/stats?days=7');
  const afterClearEventsRes = await desktopCtx.request.fetch(`${BASE}/api/autocomplete/events`);
  const afterClearEventsBody = await afterClearEventsRes.text();
  check(
    afterClearStats.status === 200 &&
      afterClearStats.json?.rows?.length === 0 &&
      afterClearStats.json?.eventCount === 0 &&
      afterClearEventsRes.status() === 200 &&
      afterClearEventsBody === '',
    'Clear metrics emptied both daily counters and the JSONL event log',
    `rows=${afterClearStats.json?.rows?.length ?? -1}, eventsBytes=${afterClearEventsBody.length}`,
  );

  // Restore llama.cpp model and verify deleting the model clears autocompleteModelId cleanly
  await apiJson(desktopCtx, 'PATCH', '/api/planner/settings', { autocompleteModelId: acModelId });
  await apiJson(desktopCtx, 'DELETE', `/api/planner/models/${encodeURIComponent(acModelId)}`);
  const clearedAc = await apiJson(desktopCtx, 'GET', '/api/planner/settings');
  check(
    clearedAc.json?.autocompleteModelId === null && clearedAc.json?.autocompleteRequestType === 'auto',
    'Deleting autocomplete model row cleared autocompleteModelId and reset autocompleteRequestType',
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
  await desktopPage.screenshot({ path: path.join(shots, '07-desktop-settings-cleared.png') });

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
