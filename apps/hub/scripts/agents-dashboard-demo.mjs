#!/usr/bin/env node
/* global document, window */
/**
 * PA-251 (Epic PA-249) acceptance criteria in real Chrome against two real
 * scratch backends (`dev01`, `mac01`) behind a real scratch Hub:
 *
 *   1. Starts two scratch backends and a scratch Hub on loopback with throwaway
 *      state (killed strictly by child pid on exit; never touches prod).
 *   2. Registers & binds both backends through the real `hub-bind` handshake.
 *   3. Desktop (1440×900):
 *      - Signs in, navigates to `#/hub/agents` via `HubSidebar` ("Agents dashboard").
 *      - Verifies 5 fleet KPI cards (Need you, Running, Unread, Idle, Queued with
 *        hollow grey ring), per-host rows for `dev01` & `mac01`, `updated Ns ago`
 *        freshness line, and that only Hub-origin `/api/hub/agents/summary` is polled.
 *      - Clicks `mac01` row and confirms navigation to `#/h/mac01/agents`.
 *      - Navigates back to `#/hub/agents` via the Hub overflow menu.
 *   4. Phone (390×844):
 *      - Opens `HostSheet`, verifies the `Agents dashboard` Hub entry and clicks it.
 *      - Verifies stacked-card layout with zero horizontal overflow and visible
 *        text labels for every count.
 *      - Stops `mac01` and verifies its row renders dashes (`—`) and `unreachable`
 *        (never `0`).
 *
 * `pnpm build` first. Run with: pnpm demo:agents-dashboard
 * Screenshots land in $PA_SCREENSHOTS (default: temp dir, removed unless set).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

const token = () => crypto.randomBytes(32).toString('base64url');
const HUB_TOKEN = token();
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const BACKEND_TOKENS = { dev01: token(), mac01: token() };

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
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

async function signInBrowser(page, hubUrl) {
  await page.goto(`${hubUrl}/#/hub`, { waitUntil: 'domcontentloaded' });
  const input = page.locator('input[type="password"], input[placeholder*="token" i]');
  await input.waitFor({ timeout: 15_000 });
  await input.fill(HUB_TOKEN);
  await page.locator('button[type="submit"]').click();
  await page.waitForFunction(() => !document.querySelector('input[type="password"]'), {
    timeout: 15_000,
  });
}

async function main() {
  heading('Start two scratch backends (dev01, mac01) and a scratch Hub');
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

  heading('Register and bind dev01 + mac01 to the Hub');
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

  const summaryReady = await waitFor(async () => {
    const res = await apiJson(hubUrl, hubCookie, 'GET', '/api/hub/agents/summary');
    return (
      res.ok &&
      res.body?.hosts?.length === 2 &&
      res.body.hosts.every((h) => h.status === 'ok')
    );
  });
  check(summaryReady, 'Hub /api/hub/agents/summary reports both hosts ok');

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    heading('Desktop (1440×900): HubSidebar → Agents dashboard → click host row');
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const desktopPage = await desktopCtx.newPage();

    const summaryRequests = [];
    const badHostSummaryRequests = [];
    desktopPage.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname === '/api/hub/agents/summary') summaryRequests.push(u.pathname);
      if (/^\/h\/[^/]+\/api\/agents\/summary$/.test(u.pathname)) {
        badHostSummaryRequests.push(u.pathname);
      }
    });

    await signInBrowser(desktopPage, hubUrl);
    const navBtn = desktopPage.locator('.hub-nav-item', { hasText: 'Agents dashboard' });
    await navBtn.waitFor({ timeout: 15_000 });
    await navBtn.click();

    await desktopPage.locator('h1', { hasText: 'Agents across the fleet' }).waitFor({ timeout: 15_000 });
    await desktopPage.locator('[data-host-id="dev01"]').waitFor({ timeout: 15_000 });
    await desktopPage.locator('[data-host-id="mac01"]').waitFor({ timeout: 15_000 });

    check(desktopPage.url().endsWith('#/hub/agents'), 'URL is #/hub/agents', desktopPage.url());
    check(summaryRequests.length > 0, 'polled Hub-origin /api/hub/agents/summary', `${summaryRequests.length} req(s)`);
    check(badHostSummaryRequests.length === 0, 'never called host-scoped /h/<id>/api/agents/summary');

    const kpiCount = await desktopPage.locator('.hub-agents-kpi').count();
    check(kpiCount === 5, 'renders 5 top-row KPI tiles', `found ${kpiCount}`);

    const queuedHollow = await desktopPage
      .locator('.hub-agents-kpi--queued .agent-bucket-dot--queued.is-hollow')
      .count();
    check(queuedHollow === 1, 'Queued tile renders hollow grey ring');

    const subtitleText = (await desktopPage.locator('.hub-agents-subtitle').textContent()) ?? '';
    check(
      /updated \d+s ago/.test(subtitleText),
      'subtitle shows updated-N-seconds-ago freshness',
      subtitleText,
    );

    const desktopOverflow = await desktopPage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    check(!desktopOverflow, 'desktop has no horizontal overflow');

    await desktopPage.screenshot({ path: path.join(shots, 'desktop-agents-dashboard.png') });

    // Clicking mac01 row opens #/h/mac01/agents.
    await desktopPage.locator('[data-host-id="mac01"]').click();
    await desktopPage.waitForFunction(() => window.location.hash === '#/h/mac01/agents', {
      timeout: 10_000,
    });
    check(
      await desktopPage.evaluate(() => window.location.hash === '#/h/mac01/agents'),
      'clicking mac01 row opens #/h/mac01/agents',
    );

    // Return via Hub overflow menu.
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

    heading('Phone (390×844): HostSheet Hub entry → stacked cards + offline host state');
    const phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const phonePage = await phoneCtx.newPage();

    await signInBrowser(phonePage, hubUrl);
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
    check(!phoneOverflow, 'phone (390×844) has no horizontal overflow');

    const visibleLabels = await phonePage.locator('[data-host-id="dev01"] .hub-agents-count-label').count();
    check(visibleLabels === 5, 'phone host card displays text labels for all 5 counts', `${visibleLabels} labels`);

    await phonePage.screenshot({ path: path.join(shots, 'phone-agents-dashboard.png') });

    // Kill mac01 and verify unreachable state renders dashes and "unreachable", never 0.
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

    await phonePage.screenshot({ path: path.join(shots, 'phone-agents-dashboard-offline.png') });
    await phoneCtx.close();
  } finally {
    await browser.close();
  }

  console.log(`\nScreenshots: ${shots}`);
  cleanup();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll PA-251 checks passed.');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
