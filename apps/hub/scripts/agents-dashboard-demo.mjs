#!/usr/bin/env node
/* global document, window */
/**
 * PA-251 + PA-252 (Epic PA-249) acceptance criteria in real Chrome against two
 * real scratch backends (`dev01`, `mac01`) behind a real scratch Hub, plus
 * standalone desktop & phone checks directly against `dev01`:
 *
 *   1. Starts a tiny fake OpenAI-compatible LLM, two scratch backends (`dev01`,
 *      `mac01`), and a scratch Hub on loopback with throwaway state (killed
 *      strictly by child pid on exit; never touches prod).
 *   2. Registers & binds both backends through the real `hub-bind` handshake
 *      and parks one Pocket Agent turn on a real `bash` tool approval on `dev01`
 *      so `needYou === 1` with a real amber dot and approval deep link.
 *   3. Desktop Hub (1440×900):
 *      - Verifies PA-252 `LIVE` dock tile directly under the `Hub` tile in
 *        `HostRail` (red `LIVE`, pulsing amber dot, spelled-out `aria-label`).
 *      - Clicks `LIVE` tile to open the translucent ~252px floating mini panel,
 *        verifies `Agents · 2 hosts`, 5 totals (`need`/`run`/`new`/`idle`/`queue`),
 *        host dot rows, and visibility across Hub AND host views.
 *      - Drags the floating panel, reloads, and verifies remembered position + open state.
 *      - Clicks `need` → opens the pending approval chat deep link on `dev01`.
 *      - Clicks `mac01` host row → opens `#/h/mac01/agents`.
 *      - Clicks expand → opens `#/hub/agents` (PA-251 dashboard).
 *      - Verifies PA-251 dashboard (5 KPIs, hollow queued ring, freshness line,
 *        shared single poller with mini panel mounted, overflow menu navigation).
 *      - Minimises floating panel back to the `LIVE` dock tile, reloads to verify
 *        remembered docked state, and clicks the tile to restore.
 *   4. Desktop Standalone (1440×900, directly against `dev01` without Hub):
 *      - Verifies no `HostRail`, compact `LIVE` pill in sidebar header (zero clipping),
 *        polling `/api/agents/summary` (never `/api/hub/agents/summary`).
 *      - Restores floating mini panel in standalone mode (`Coding agents` /
 *        `Pocket Agents` / `Queued`), drags & reloads for remembered position,
 *        clicks `need` → `#/planner/<chatId>`, clicks expand → `#/agents`,
 *        minimises back to sidebar pill & restores.
 *   5. Phone (390×844, Hub AND Standalone):
 *      - Phone Hub: header `LIVE` pill → bottom sheet (not floating window),
 *        host row deep link, `HostSheet` → Agents dashboard, stopped `mac01`
 *        renders dashes/`unreachable` on dashboard and `offline` in phone sheet.
 *      - Phone Standalone: header `LIVE` pill → standalone bottom sheet
 *        (`Coding agents`/`Pocket Agents`/`Queued`), expand → `#/agents`,
 *        zero horizontal overflow.
 *
 * `pnpm build` first. Run with: pnpm demo:agents-dashboard
 * Screenshots land in $PA_SCREENSHOTS (default: temp dir, removed unless set).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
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

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-agents-dash-demo-')));
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
const keepShots = process.env.PA_SCREENSHOTS !== undefined;
fs.mkdirSync(shots, { recursive: true });
const children = [];
const httpServers = [];

const token = () => crypto.randomBytes(32).toString('base64url');
const HUB_TOKEN = token();
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const BACKEND_TOKENS = { dev01: token(), mac01: token() };

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  for (const srv of httpServers) {
    try {
      srv.close();
    } catch {
      /* ignore */
    }
  }
  for (const child of children) {
    try {
      if (child.exitCode === null) child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  if (!keepShots) {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  return false;
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) return undefined;
  const pwRoot = '/opt/pw-browsers';
  if (fs.existsSync(pwRoot)) {
    for (const entry of fs.readdirSync(pwRoot)) {
      if (!entry.startsWith('chromium-')) continue;
      const candidate = path.join(pwRoot, entry, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Tiny OpenAI-compatible streaming server that asks for one `bash` tool approval. */
async function startFakeLlm() {
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        /* ignore */
      }
      const first = parsed.messages?.[0];
      const isTitle =
        first?.role === 'system' &&
        String(first.content ?? '').startsWith('You write titles for chat conversations');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (isTitle) {
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Demo approval task' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      const call = {
        index: 0,
        id: `call_${crypto.randomUUID().slice(0, 8)}`,
        function: {
          name: 'exec_command',
          arguments: JSON.stringify({ command: 'echo approval-demo' }),
        },
      };
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  httpServers.push(server);
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function startBackend(name, port) {
  const dataDir = path.join(scratch, name, 'data');
  const workspace = path.join(scratch, name, 'workspace');
  const home = path.join(scratch, name, 'home');
  for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['apps/server/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: home,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      POCKETAGENT_AUTH_TOKEN: BACKEND_TOKENS[name],
      POCKETAGENT_WORKSPACE_ROOTS: workspace,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_BACKEND: 'direct',
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_ADOPT_TMUX_SOCKET: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/error|fatal/i.test(text)) process.stderr.write(`[${name}] ${text}`);
  });
  children.push(child);
  return child;
}

function startHub(port) {
  const dataDir = path.join(scratch, 'hub');
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, ['apps/hub/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      POCKETAGENT_HUB_HOST: '127.0.0.1',
      POCKETAGENT_HUB_PORT: String(port),
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_TOKEN,
      POCKETAGENT_HUB_DATA_DIR: dataDir,
      POCKETAGENT_SETTINGS_ENC_KEY: HUB_ENC_KEY,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_HUB_MDNS: 'false',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/error|fatal/i.test(text)) process.stderr.write(`[hub] ${text}`);
  });
  children.push(child);
  return child;
}

async function loginCookie(baseUrl, authToken) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: authToken }),
  });
  if (!res.ok) throw new Error(`login to ${baseUrl} failed: ${res.status}`);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function apiJson(baseUrl, cookie, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      cookie,
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, body: text ? JSON.parse(text) : null };
}

async function signInBrowser(page, baseUrl, authToken, initialHash = '#/') {
  await page.goto(`${baseUrl}/${initialHash}`, { waitUntil: 'domcontentloaded' });
  const input = page.locator('input[type="password"], input[placeholder*="token" i]');
  await input.waitFor({ timeout: 15_000 });
  await input.fill(authToken);
  await page.locator('button[type="submit"]').click();
  await page.waitForFunction(() => !document.querySelector('input[type="password"]'), {
    timeout: 15_000,
  });
}

async function dragPanelHeader(page, dx, dy) {
  const header = page.locator('.agent-status-panel .agent-status-header');
  const before = await page.locator('.agent-status-panel').boundingBox();
  const hbox = await header.boundingBox();
  if (!before || !hbox) throw new Error('floating panel not visible for drag');
  const startX = hbox.x + Math.min(hbox.width * 0.4, 80);
  const startY = hbox.y + hbox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + dx, startY + dy, { steps: 10 });
  await page.mouse.up();
  await sleep(150);
  const after = await page.locator('.agent-status-panel').boundingBox();
  return { before, after };
}

async function main() {
  heading('Start fake LLM, two scratch backends (dev01, mac01), and a scratch Hub');
  const llmUrl = await startFakeLlm();
  const devPort = await freePort();
  const macPort = await freePort();
  const hubPort = await freePort();
  const devUrl = `http://127.0.0.1:${devPort}`;
  const macUrl = `http://127.0.0.1:${macPort}`;
  const hubUrl = `http://127.0.0.1:${hubPort}`;

  startBackend('dev01', devPort);
  const macChild = startBackend('mac01', macPort);
  startHub(hubPort);

  check(await waitFor(async () => (await fetch(`${devUrl}/health`)).ok), 'dev01 healthy', devUrl);
  check(await waitFor(async () => (await fetch(`${macUrl}/health`)).ok), 'mac01 healthy', macUrl);
  check(await waitFor(async () => (await fetch(`${hubUrl}/health`)).ok), 'Hub healthy', hubUrl);

  heading('Register & bind dev01 + mac01 to the Hub, and park a real approval on dev01');
  const hubCookie = await loginCookie(hubUrl, HUB_TOKEN);
  for (const [id, label, baseUrl, backendToken] of [
    ['dev01', 'dev01', devUrl, BACKEND_TOKENS.dev01],
    ['mac01', 'mac01', macUrl, BACKEND_TOKENS.mac01],
  ]) {
    const created = await apiJson(hubUrl, hubCookie, 'POST', '/api/hub/hosts', {
      id,
      label,
      baseUrl,
    });
    check(created.ok, `registered ${id}`, `status ${created.status}`);
    const bound = await apiJson(hubUrl, hubCookie, 'POST', `/api/hub/hosts/${id}/bind`, {
      token: backendToken,
    });
    check(bound.ok, `bound ${id}`, `status ${bound.status}`);
  }

  // Park one real Pocket Agent turn on an `exec_command` approval on `dev01`.
  const devCookie = await loginCookie(devUrl, BACKEND_TOKENS.dev01);
  const patchSettings = await apiJson(devUrl, devCookie, 'PATCH', '/api/planner/settings', {
    baseUrl: llmUrl,
  });
  check(patchSettings.ok, 'configured fake LLM on dev01', `status ${patchSettings.status}`);
  const createdChat = await apiJson(devUrl, devCookie, 'POST', '/api/planner/chats', {
    modelId: 'fake-model',
  });
  const approvalChatId = createdChat.body?.id ?? '';
  check(Boolean(approvalChatId), 'created Pocket Agent chat on dev01', approvalChatId);

  // Fire the turn asynchronously (the SSE response stays open while parked on approval).
  const turnAbort = new AbortController();
  void fetch(`${devUrl}/api/planner/chats/${encodeURIComponent(approvalChatId)}/messages`, {
    method: 'POST',
    headers: { cookie: devCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'Run echo approval-demo' }),
    signal: turnAbort.signal,
  }).catch(() => undefined);

  const devNeedReady = await waitFor(async () => {
    const res = await apiJson(devUrl, devCookie, 'GET', '/api/agents/summary');
    return res.ok && res.body?.needYou === 1;
  }, 15_000);
  check(devNeedReady, 'dev01 /api/agents/summary reports needYou === 1');

  const summaryReady = await waitFor(async () => {
    const res = await apiJson(hubUrl, hubCookie, 'GET', '/api/hub/agents/summary');
    return (
      res.ok &&
      res.body?.hosts?.length === 2 &&
      res.body.hosts.every((h) => h.status === 'ok') &&
      res.body.totals?.needYou === 1
    );
  }, 20_000);
  check(summaryReady, 'Hub /api/hub/agents/summary reports both hosts ok and totals.needYou === 1');

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    // =========================================================================
    // 1. Desktop Hub (1440×900): LIVE dock tile, floating mini panel, PA-251
    // =========================================================================
    heading('Desktop Hub (1440×900): LIVE dock tile, drag/persist, deep links & PA-251 dashboard');
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const desktopPage = await desktopCtx.newPage();

    const hubSummaryRequests = [];
    const badHostSummaryRequests = [];
    desktopPage.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname === '/api/hub/agents/summary') hubSummaryRequests.push(Date.now());
      if (/^\/h\/[^/]+\/api\/agents\/summary$/.test(u.pathname)) {
        badHostSummaryRequests.push(u.pathname);
      }
    });

    await signInBrowser(desktopPage, hubUrl, HUB_TOKEN, '#/hub');

    // LIVE dock tile sits directly under Hub tile in HostRail and shows active amber dot.
    const liveTile = desktopPage.locator('.host-rail .agent-live-tile');
    await liveTile.waitFor({ timeout: 15_000 });
    await waitFor(
      async () => (await liveTile.getAttribute('data-live-state')) === 'active',
      10_000,
    );
    const tileAria = (await liveTile.getAttribute('aria-label')) ?? '';
    check(tileAria.includes('1 need you'), 'Hub HostRail LIVE tile spells out counts in aria-label', tileAria);
    const tileOrderOk = await desktopPage.evaluate(() => {
      const buttons = [...document.querySelectorAll('.host-rail > button')];
      const hubIdx = buttons.findIndex((b) => b.classList.contains('hub'));
      const liveIdx = buttons.findIndex((b) => b.classList.contains('agent-live-tile'));
      return hubIdx === 0 && liveIdx === 1;
    });
    check(tileOrderOk, 'LIVE dock tile sits directly under Hub tile in HostRail');
    check(
      (await liveTile.locator('.agent-live-dot--needYou.is-pulsing').count()) === 1,
      'LIVE dock tile renders pulsing amber dot for needYou',
    );
    await desktopPage.screenshot({ path: path.join(shots, 'desktop-hub-live-tile.png') });

    // Click LIVE dock tile -> restores translucent ~252px floating mini panel.
    await liveTile.click();
    const miniPanel = desktopPage.locator('.agent-status-panel');
    await miniPanel.waitFor({ timeout: 10_000 });
    check((await liveTile.count()) === 0, 'LIVE dock tile hides while floating panel is open');
    const panelMetrics = await desktopPage.evaluate(() => {
      const el = document.querySelector('.agent-status-panel');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      return { width: Math.round(rect.width), backdrop: cs.backdropFilter };
    });
    check(
      panelMetrics !== null && panelMetrics.width >= 240 && panelMetrics.width <= 264,
      'floating mini panel is ~250px wide',
      JSON.stringify(panelMetrics),
    );
    check(
      Boolean(panelMetrics?.backdrop?.includes('blur')),
      'floating mini panel has translucent backdrop blur',
      panelMetrics?.backdrop ?? '',
    );
    check(
      ((await miniPanel.locator('.agent-status-header-title').textContent()) ?? '').includes('Agents · 2 hosts'),
      'floating mini panel header shows "Agents · 2 hosts"',
    );
    check(
      (await miniPanel.locator('.agent-status-total').count()) === 5,
      'floating mini panel shows 5 totals (need/run/new/idle/queue)',
    );
    await desktopPage.screenshot({ path: path.join(shots, 'desktop-hub-floating-panel.png') });

    // Drag panel & reload -> remembers both open state and position per origin.
    const { before: dragBefore, after: dragAfter } = await dragPanelHeader(desktopPage, -240, -180);
    check(
      Math.abs(dragAfter.x - dragBefore.x) > 150 && Math.abs(dragAfter.y - dragBefore.y) > 120,
      'floating mini panel drags smoothly',
      `(${Math.round(dragBefore.x)},${Math.round(dragBefore.y)}) -> (${Math.round(dragAfter.x)},${Math.round(dragAfter.y)})`,
    );
    await desktopPage.reload({ waitUntil: 'domcontentloaded' });
    await miniPanel.waitFor({ timeout: 15_000 });
    const afterReload = await miniPanel.boundingBox();
    check(
      afterReload !== null &&
        Math.abs(afterReload.x - dragAfter.x) <= 4 &&
        Math.abs(afterReload.y - dragAfter.y) <= 4,
      'floating mini panel remembers open state & position across reload',
      afterReload ? `(${Math.round(afterReload.x)},${Math.round(afterReload.y)})` : 'missing',
    );

    // Click `need` -> opens first pending approval's deep link (dev01's Pocket Agent chat).
    await miniPanel.locator('button[data-bucket="needYou"]').click();
    await desktopPage.waitForFunction(
      (cid) => window.location.hash.includes(`/planner/${cid}`),
      approvalChatId,
      { timeout: 10_000 },
    );
    check(
      await desktopPage.evaluate((cid) => window.location.hash.includes(`/planner/${cid}`), approvalChatId),
      'clicking need opens first pending approval deep link',
      await desktopPage.evaluate(() => window.location.hash),
    );
    check(await miniPanel.isVisible(), 'floating mini panel remains visible on host chat view');

    // Click mac01 row in floating mini panel -> opens #/h/mac01/agents.
    await miniPanel.locator('[data-panel-host-id="mac01"]').click();
    await desktopPage.waitForFunction(() => window.location.hash === '#/h/mac01/agents', {
      timeout: 10_000,
    });
    check(
      await desktopPage.evaluate(() => window.location.hash === '#/h/mac01/agents'),
      'clicking mac01 line in mini panel opens #/h/mac01/agents',
    );

    // Click expand in floating mini panel -> opens #/hub/agents (PA-251 dashboard).
    await miniPanel.locator('button[aria-label="Open Agents dashboard"]').click();
    await desktopPage.locator('h1', { hasText: 'Agents across the fleet' }).waitFor({ timeout: 15_000 });
    await desktopPage.locator('[data-host-id="dev01"]').waitFor({ timeout: 15_000 });
    await desktopPage.locator('[data-host-id="mac01"]').waitFor({ timeout: 15_000 });
    check(desktopPage.url().endsWith('#/hub/agents'), 'expand button opens #/hub/agents', desktopPage.url());
    check(await miniPanel.isVisible(), 'floating mini panel remains visible on Hub dashboard');

    // Shared poller check: with BOTH dashboard AND mini panel mounted, 1 request per 5 s tick.
    const countBeforeWait = hubSummaryRequests.length;
    await sleep(5_600);
    const deltaReqs = hubSummaryRequests.length - countBeforeWait;
    check(
      deltaReqs >= 1 && deltaReqs <= 2,
      'dashboard + mini panel share a single 5 s poller',
      `${deltaReqs} request(s) in 5.6s`,
    );
    check(badHostSummaryRequests.length === 0, 'never called host-scoped /h/<id>/api/agents/summary');

    // PA-251 dashboard assertions.
    check((await desktopPage.locator('.hub-agents-kpi').count()) === 5, 'PA-251 renders 5 top-row KPI tiles');
    check(
      (await desktopPage.locator('.hub-agents-kpi--queued .agent-bucket-dot--queued.is-hollow').count()) === 1,
      'PA-251 Queued tile renders hollow grey ring',
    );
    const subtitleText = (await desktopPage.locator('.hub-agents-subtitle').textContent()) ?? '';
    check(/updated \d+s ago/.test(subtitleText), 'PA-251 subtitle shows updated-N-seconds-ago', subtitleText);
    await desktopPage.screenshot({ path: path.join(shots, 'desktop-agents-dashboard.png') });

    // Minimise floating panel back to LIVE dock tile, reload to confirm docked state, then restore.
    await miniPanel.locator('button[aria-label="Minimize status panel"]').click();
    await liveTile.waitFor({ timeout: 10_000 });
    check((await miniPanel.count()) === 0, 'minimise docks floating panel back to LIVE tile');
    await desktopPage.reload({ waitUntil: 'domcontentloaded' });
    await liveTile.waitFor({ timeout: 15_000 });
    check((await miniPanel.count()) === 0, 'docked state persists across reload');
    await liveTile.click();
    await miniPanel.waitFor({ timeout: 10_000 });
    check(await miniPanel.isVisible(), 'clicking LIVE tile restores floating panel');
    // Re-dock before overflow menu check so nothing overlaps.
    await miniPanel.locator('button[aria-label="Minimize status panel"]').click();
    await liveTile.waitFor({ timeout: 10_000 });

    // PA-251: click mac01 row on dashboard & return via Hub overflow menu.
    await desktopPage.locator('[data-host-id="mac01"]').click();
    await desktopPage.waitForFunction(() => window.location.hash === '#/h/mac01/agents', { timeout: 10_000 });
    await desktopPage.goto(`${hubUrl}/#/hub`, { waitUntil: 'domcontentloaded' });
    await desktopPage.locator('button[aria-label="More"]').click();
    const menuAgents = desktopPage.locator('[role="menuitem"]', { hasText: 'Agents dashboard' });
    await menuAgents.waitFor({ timeout: 5_000 });
    await menuAgents.click();
    await desktopPage.locator('h1', { hasText: 'Agents across the fleet' }).waitFor({ timeout: 10_000 });
    check(
      await desktopPage.evaluate(() => window.location.hash === '#/hub/agents'),
      'Hub overflow menu opens #/hub/agents',
    );
    await desktopCtx.close();

    // =========================================================================
    // 2. Desktop Standalone (1440×900, directly against dev01 — no Hub)
    // =========================================================================
    heading('Desktop Standalone (1440×900): sidebar LIVE pill, kind-split floating panel & deep links');
    const standaloneCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const standalonePage = await standaloneCtx.newPage();

    const standaloneSummaryReqs = [];
    const unexpectedHubReqs = [];
    standalonePage.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname === '/api/agents/summary') standaloneSummaryReqs.push(u.pathname);
      if (u.pathname === '/api/hub/agents/summary') unexpectedHubReqs.push(u.pathname);
    });

    await signInBrowser(standalonePage, devUrl, BACKEND_TOKENS.dev01, '#/');
    check((await standalonePage.locator('.host-rail').count()) === 0, 'standalone desktop has no HostRail');

    const sidebarPill = standalonePage.locator('.sidebar .agent-live-pill--sidebar');
    await sidebarPill.waitFor({ timeout: 15_000 });
    await waitFor(
      async () => (await sidebarPill.getAttribute('data-live-state')) === 'active',
      10_000,
    );
    check(standaloneSummaryReqs.length > 0, 'standalone polled /api/agents/summary', `${standaloneSummaryReqs.length} req(s)`);
    check(unexpectedHubReqs.length === 0, 'standalone never polled /api/hub/agents/summary');
    const sidebarPillFits = await standalonePage.evaluate(() => {
      const pill = document.querySelector('.sidebar .agent-live-pill--sidebar');
      const sidebar = document.querySelector('.sidebar');
      if (!pill || !sidebar) return false;
      const pr = pill.getBoundingClientRect();
      const sr = sidebar.getBoundingClientRect();
      return pr.right <= sr.right && pr.width > 30 && pr.height > 18;
    });
    check(sidebarPillFits, 'standalone sidebar header LIVE pill fits without clipping');
    await standalonePage.screenshot({ path: path.join(shots, 'desktop-standalone-live-pill.png') });

    // Open floating mini panel from standalone sidebar LIVE pill.
    await sidebarPill.click();
    const standalonePanel = standalonePage.locator('.agent-status-panel');
    await standalonePanel.waitFor({ timeout: 10_000 });
    check(
      (await standalonePanel.locator('[data-panel-mode="standalone"]').count()) === 1,
      'standalone floating panel renders in standalone mode',
    );
    check(
      (await standalonePanel.locator('[data-kind-row="coding"]').count()) === 1 &&
        (await standalonePanel.locator('[data-kind-row="pocket"]').count()) === 1 &&
        (await standalonePanel.locator('[data-kind-row="queued"]').count()) === 1,
      'standalone floating panel splits by Coding agents / Pocket Agents / Queued',
    );
    await standalonePage.screenshot({ path: path.join(shots, 'desktop-standalone-floating-panel.png') });

    // Drag & reload on standalone origin -> remembers position.
    const sDrag = await dragPanelHeader(standalonePage, -180, -140);
    await standalonePage.reload({ waitUntil: 'domcontentloaded' });
    await standalonePanel.waitFor({ timeout: 15_000 });
    const sReloadBox = await standalonePanel.boundingBox();
    check(
      sReloadBox !== null &&
        Math.abs(sReloadBox.x - sDrag.after.x) <= 4 &&
        Math.abs(sReloadBox.y - sDrag.after.y) <= 4,
      'standalone floating panel remembers position across reload',
    );

    // Click `need` on standalone -> opens #/planner/<approvalChatId>.
    await standalonePanel.locator('button[data-bucket="needYou"]').click();
    await standalonePage.waitForFunction(
      (cid) => window.location.hash === `#/planner/${cid}`,
      approvalChatId,
      { timeout: 10_000 },
    );
    check(
      await standalonePage.evaluate((cid) => window.location.hash === `#/planner/${cid}`, approvalChatId),
      'standalone need click opens #/planner/<chatId>',
    );

    // Click expand on standalone -> opens #/agents.
    await standalonePanel.locator('button[aria-label="Open Agents view"]').click();
    await standalonePage.waitForFunction(() => window.location.hash === '#/agents', { timeout: 10_000 });
    check(
      await standalonePage.evaluate(() => window.location.hash === '#/agents'),
      'standalone expand opens host Agents view (#/agents)',
    );

    // Minimise back to sidebar LIVE pill and restore.
    await standalonePanel.locator('button[aria-label="Minimize status panel"]').click();
    await sidebarPill.waitFor({ timeout: 10_000 });
    check((await standalonePanel.count()) === 0, 'standalone panel minimises back to sidebar pill');
    await sidebarPill.click();
    await standalonePanel.waitFor({ timeout: 10_000 });
    check(await standalonePanel.isVisible(), 'clicking standalone sidebar pill restores floating panel');
    await standaloneCtx.close();

    // =========================================================================
    // 3. Phone Standalone (390×844): header LIVE pill -> bottom sheet
    // =========================================================================
    heading('Phone Standalone (390×844): header LIVE pill → bottom sheet & deep link');
    const phoneStandaloneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const phoneStandalonePage = await phoneStandaloneCtx.newPage();

    await signInBrowser(phoneStandalonePage, devUrl, BACKEND_TOKENS.dev01, '#/');
    const psPill = phoneStandalonePage.locator('.home-bar .agent-live-pill--phone');
    await psPill.waitFor({ timeout: 15_000 });
    await waitFor(async () => (await psPill.getAttribute('data-live-state')) === 'active', 10_000);
    const psOverflow = await phoneStandalonePage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    check(!psOverflow, 'phone standalone header has no horizontal overflow');
    await phoneStandalonePage.screenshot({ path: path.join(shots, 'phone-standalone-pill.png') });

    await psPill.click();
    const psSheet = phoneStandalonePage.locator('.sheet.agent-status-sheet');
    await psSheet.waitFor({ timeout: 10_000 });
    check(
      (await phoneStandalonePage.locator('.agent-status-panel').count()) === 0,
      'phone opens bottom sheet instead of floating window',
    );
    check(
      (await psSheet.locator('[data-kind-row="coding"]').count()) === 1 &&
        (await psSheet.locator('[data-kind-row="pocket"]').count()) === 1 &&
        (await psSheet.locator('[data-kind-row="queued"]').count()) === 1,
      'phone standalone sheet displays Coding agents / Pocket Agents / Queued',
    );
    await phoneStandalonePage.screenshot({ path: path.join(shots, 'phone-standalone-sheet.png') });

    await psSheet.locator('button[aria-label="Open Agents view"]').click();
    await phoneStandalonePage.waitForFunction(() => window.location.hash === '#/agents', { timeout: 10_000 });
    check(
      await phoneStandalonePage.evaluate(() => window.location.hash === '#/agents'),
      'phone standalone sheet expand opens #/agents',
    );
    await phoneStandaloneCtx.close();

    // =========================================================================
    // 4. Phone Hub (390×844): header LIVE pill -> bottom sheet + PA-251 offline
    // =========================================================================
    heading('Phone Hub (390×844): header LIVE pill → bottom sheet, HostSheet & offline state');
    const phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const phonePage = await phoneCtx.newPage();

    await signInBrowser(phonePage, hubUrl, HUB_TOKEN, '#/hub');
    const phPill = phonePage.locator('.home-bar .agent-live-pill--phone');
    await phPill.waitFor({ timeout: 15_000 });
    await waitFor(async () => (await phPill.getAttribute('data-live-state')) === 'active', 10_000);
    await phPill.click();
    const phSheet = phonePage.locator('.sheet.agent-status-sheet');
    await phSheet.waitFor({ timeout: 10_000 });
    check(
      (await phSheet.locator('[data-panel-host-id="dev01"]').count()) === 1 &&
        (await phSheet.locator('[data-panel-host-id="mac01"]').count()) === 1,
      'phone Hub sheet lists dev01 & mac01 host rows',
    );
    await phonePage.screenshot({ path: path.join(shots, 'phone-hub-sheet.png') });

    // Tapping mac01 in phone Hub sheet navigates to #/h/mac01/agents.
    await phSheet.locator('[data-panel-host-id="mac01"]').click();
    await phonePage.waitForFunction(() => window.location.hash === '#/h/mac01/agents', { timeout: 10_000 });
    check(
      await phonePage.evaluate(() => window.location.hash === '#/h/mac01/agents'),
      'phone Hub sheet host row opens #/h/mac01/agents',
    );

    // Return to #/hub -> open HostSheet -> Agents dashboard (PA-251).
    await phonePage.goto(`${hubUrl}/#/hub`, { waitUntil: 'domcontentloaded' });
    await phonePage.locator('button[aria-label="Switch host"]').click();
    const sheetAgents = phonePage.locator('.host-sheet .sheet-option', {
      hasText: 'Agents dashboard',
    });
    await sheetAgents.waitFor({ timeout: 10_000 });
    await sheetAgents.click();

    await phonePage.locator('h1', { hasText: 'Agents across the fleet' }).waitFor({ timeout: 15_000 });
    await phonePage.locator('[data-host-id="dev01"]').waitFor({ timeout: 15_000 });

    const phoneOverflow = await phonePage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    check(!phoneOverflow, 'phone (390×844) dashboard has no horizontal overflow');

    const visibleLabels = await phonePage.locator('[data-host-id="dev01"] .hub-agents-count-label').count();
    check(visibleLabels === 5, 'phone host card displays text labels for all 5 counts', `${visibleLabels} labels`);
    await phonePage.screenshot({ path: path.join(shots, 'phone-agents-dashboard.png') });

    // Kill mac01 and verify unreachable state renders dashes and "unreachable" on dashboard
    // AND "offline" in the phone status sheet.
    macChild.kill('SIGKILL');
    const offlineVisible = await waitFor(async () => {
      const row = phonePage.locator('[data-host-id="mac01"]');
      const status = await row.getAttribute('data-host-status');
      return status === 'unreachable';
    }, 35_000);
    check(offlineVisible, 'stopped mac01 updates to unreachable state');

    const macNums = await phonePage
      .locator('[data-host-id="mac01"] .hub-agents-count-num')
      .allTextContents();
    check(
      macNums.length === 5 && macNums.every((t) => t.trim() === '—'),
      'unreachable mac01 shows dashes (never 0) for all 5 counts',
      JSON.stringify(macNums),
    );
    const macStatusText = (
      await phonePage.locator('[data-host-id="mac01"] .hub-agents-status-text').textContent()
    )?.trim();
    check(macStatusText === 'unreachable', 'unreachable mac01 displays "unreachable"', macStatusText);

    await phonePage.goto(`${hubUrl}/#/hub`, { waitUntil: 'domcontentloaded' });
    await phPill.waitFor({ timeout: 10_000 });
    await phPill.click();
    await phSheet.waitFor({ timeout: 10_000 });
    const offlineRowText = (
      await phSheet.locator('[data-panel-host-id="mac01"] .agent-status-row-status').textContent()
    )?.trim();
    check(offlineRowText === 'offline', 'phone status sheet displays "offline" for stopped mac01', offlineRowText);

    await phonePage.screenshot({ path: path.join(shots, 'phone-hub-sheet-offline.png') });
    await phoneCtx.close();
  } finally {
    turnAbort.abort();
    await browser.close();
  }

  console.log(`\nScreenshots: ${shots}`);
  cleanup();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll PA-251 + PA-252 checks passed.');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
