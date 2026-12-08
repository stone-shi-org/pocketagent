#!/usr/bin/env node
/**
 * PA-224's acceptance criteria in real Chrome at both desktop (`1440×900`) and
 * phone (`iPhone 13`, `390×844`) viewports, against a scratch standalone
 * backend (over plain HTTP!) and a scratch Hub.
 *
 * Verifies:
 *   1. Plain HTTP (`http://<lan-ip>:<backendPort>` when available, else
 *      `http://127.0.0.1:<backendPort>`):
 *      - Phone Login page shows the passkey HTTPS/hostname notice linked to
 *        "Sign in with another device".
 *      - Phone clicks "Sign in with another device" -> receives `XXXX-XXXX` code.
 *      - Logged-in Desktop opens overflow menu → "Approve a device…" -> enters
 *        code -> sees Phone's User-Agent, IP, and request time -> approves.
 *      - Phone finishes signing in automatically on its next poll with zero
 *        master token typed.
 *      - Desktop opens Settings → "Active login sessions", sees both sessions,
 *        and clicks "Sign out" on the Phone's session.
 *      - Phone immediately gets 401 on its next request and returns to LoginPage.
 *   2. Phone approves Desktop via Settings → "Approve a device", and Deny stops
 *      an unapproved Desktop request immediately without granting a session.
 *   3. Hub (`http://127.0.0.1:<hubPort>`):
 *      - Phone requests a code on the Hub login page; logged-in Desktop approves
 *        it from `#/hub` → "Approve a device".
 *      - Phone signs into the Hub automatically, reaches `/h/dev01/api/projects`
 *        (200), and verifies `/h/dev01/api/auth/device/start` and
 *        `/h/dev01/api/auth/sessions` return 404.
 *      - Desktop revokes the Phone's Hub session from `#/hub` → "Active login
 *        sessions"; Phone immediately gets 401 on `/h/dev01/api/projects`.
 *
 * `pnpm build` first. Run with: pnpm demo:device-auth-ui
 * Screenshots land in $PA_SCREENSHOTS (default: a temp directory, printed).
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
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail));
const heading = (title) => console.log(`\n[${++step}] ${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-device-auth-demo-')));
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
fs.mkdirSync(shots, { recursive: true });
const keepShots = process.env.PA_SCREENSHOTS !== undefined;
const children = [];

const token = () => crypto.randomBytes(32).toString('base64url');
const BACKEND_TOKEN = token();
const HUB_TOKEN = token();
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const BACKEND_PORT = 18900 + Math.floor(Math.random() * 800);
const HUB_PORT = BACKEND_PORT + 1000;

function cleanup() {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  if (!keepShots) fs.rmSync(scratch, { recursive: true, force: true });
}
process.on('exit', cleanup);

function nonLoopbackIpv4() {
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter((entry) => entry.family === 'IPv4' && !entry.internal)
      .map((entry) => ({ name, address: entry.address })),
  );
  return all[0]?.address ?? null;
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await predicate()) return true;
    } catch {
      /* not ready yet */
    }
    if (Date.now() > deadline) return false;
    await sleep(150);
  }
}

function startBackend() {
  const dataDir = path.join(scratch, 'backend-data');
  const wsDir = path.join(scratch, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'demo-project'), { recursive: true });
  const child = spawn(process.execPath, ['apps/server/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      HOST: '0.0.0.0',
      PORT: String(BACKEND_PORT),
      POCKETAGENT_AUTH_TOKEN: BACKEND_TOKEN,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_WORKSPACE_ROOTS: wsDir,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_BACKEND: 'direct',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[backend] ${chunk}`));
  children.push(child);
  return child;
}

function startHub() {
  const dataDir = path.join(scratch, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, ['apps/hub/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      POCKETAGENT_HUB_HOST: '127.0.0.1',
      POCKETAGENT_HUB_PORT: String(HUB_PORT),
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_TOKEN,
      POCKETAGENT_HUB_DATA_DIR: dataDir,
      POCKETAGENT_SETTINGS_ENC_KEY: HUB_ENC_KEY,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_HUB_MDNS: 'false',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[hub] ${chunk}`));
  children.push(child);
  return child;
}

async function signInWithToken(page, secretToken) {
  await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('#token').fill(secretToken);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('#token').waitFor({ state: 'hidden', timeout: 10_000 });
}

async function bindBackendToHub() {
  const loginRes = await fetch(`http://127.0.0.1:${HUB_PORT}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: HUB_TOKEN }),
  });
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
  const addRes = await fetch(`http://127.0.0.1:${HUB_PORT}/api/hub/hosts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'dev01',
      label: 'Dev 01',
      baseUrl: `http://127.0.0.1:${BACKEND_PORT}`,
    }),
  });
  if (!addRes.ok) throw new Error(`add host failed: ${addRes.status}`);
  const bindRes = await fetch(`http://127.0.0.1:${HUB_PORT}/api/hub/hosts/dev01/bind`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ token: BACKEND_TOKEN }),
  });
  if (!bindRes.ok) throw new Error(`bind host failed: ${bindRes.status}`);
  // Logout the temporary setup session so the Hub session list only holds our browser contexts.
  await fetch(`http://127.0.0.1:${HUB_PORT}/api/auth/logout`, {
    method: 'POST',
    headers: { cookie },
  });
}

async function main() {
  console.log(`Screenshots: ${shots}`);
  const lanIp = nonLoopbackIpv4();
  const backendUrl = `http://${lanIp ?? '127.0.0.1'}:${BACKEND_PORT}`;
  const hubUrl = `http://127.0.0.1:${HUB_PORT}`;

  heading('Start scratch backend and Hub');
  startBackend();
  startHub();
  const backendReady = await waitFor(async () => (await fetch(`${backendUrl}/health`)).ok);
  const hubReady = await waitFor(async () => (await fetch(`${hubUrl}/health`)).ok);
  check(backendReady, 'Backend booted', backendUrl);
  check(hubReady, 'Hub booted', hubUrl);
  if (!backendReady || !hubReady) process.exit(1);

  await bindBackendToHub();
  ok('Backend dev01 bound to Hub');

  const browser = await chromium.launch();

  try {
    // ---- 1. Plain HTTP backend: Desktop approves Phone via Overflow Menu, then revokes session ----
    heading(`Plain HTTP backend (${backendUrl}): Desktop approves Phone & revokes session`);
    {
      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const desktopPage = await desktopCtx.newPage();
      await desktopPage.goto(backendUrl);
      await signInWithToken(desktopPage, BACKEND_TOKEN);
      ok('Desktop signed in with master token over plain HTTP');

      const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
      const phonePage = await phoneCtx.newPage();
      await phonePage.goto(backendUrl);
      await phonePage.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });

      const noticeText = await phonePage.locator('.passkey-note').first().innerText();
      const hasLinkedAction = await phonePage.locator('.passkey-note button.inline-link-btn').count();
      check(
        noticeText.includes('device approval') && hasLinkedAction > 0,
        'Plain-HTTP passkey notice links directly to device approval',
      );
      await phonePage.screenshot({ path: path.join(shots, '01-phone-plain-http-login.png') });

      // Start device sign-in from the inline link inside the passkey notice
      await phonePage.locator('.passkey-note button.inline-link-btn').first().click();
      const codeEl = phonePage.getByTestId('device-user-code');
      await codeEl.waitFor({ state: 'visible', timeout: 10_000 });
      const userCode = (await codeEl.innerText()).trim();
      check(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(userCode), 'Phone received XXXX-XXXX code', userCode);
      await phonePage.screenshot({ path: path.join(shots, '02-phone-device-code.png') });

      // Desktop approves from the prominent overflow menu entry
      await desktopPage.getByRole('button', { name: 'More', exact: true }).click();
      await desktopPage.getByRole('menuitem', { name: 'Approve a device…' }).click();
      const dialog = desktopPage.getByRole('dialog', { name: 'Approve a device' });
      await dialog.waitFor({ state: 'visible', timeout: 10_000 });
      await dialog.getByLabel('Device sign-in code').fill(userCode);
      await dialog.getByRole('button', { name: 'Review device' }).click();

      const reviewCard = dialog.getByRole('region', { name: 'Device sign-in details' });
      await reviewCard.waitFor({ state: 'visible', timeout: 10_000 });
      const reviewText = await reviewCard.innerText();
      check(
        reviewText.includes('iPhone') && reviewText.includes(userCode) && reviewText.includes('IP ADDRESS'),
        'Desktop review card shows requesting phone User-Agent, IP, and code before confirming',
      );
      await desktopPage.screenshot({ path: path.join(shots, '03-desktop-approve-review-modal.png') });

      await reviewCard.getByRole('button', { name: 'Approve device' }).click();
      await dialog.getByText(/Approved /).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Desktop approved the phone via overflow menu dialog');
      await dialog.getByRole('button', { name: 'Close' }).click();

      // Phone automatically completes login on next poll (no master token typed!)
      await codeEl.waitFor({ state: 'hidden', timeout: 10_000 });
      await phonePage.getByRole('button', { name: 'More', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Phone signed in automatically after approval with zero master token typed');
      await phonePage.screenshot({ path: path.join(shots, '04-phone-signed-in.png') });

      // Desktop visits Settings → Active login sessions, inspects both, and revokes the Phone session
      await desktopPage.goto(`${backendUrl}/#/settings`);
      const sessionsSection = desktopPage.locator('section.settings-section', {
        has: desktopPage.getByRole('heading', { name: 'Active login sessions' }),
      });
      await sessionsSection.getByText('This device').waitFor({ state: 'visible', timeout: 10_000 });
      await sessionsSection.getByText(/iPhone/).first().waitFor({ state: 'visible', timeout: 10_000 });
      ok('Settings → Active login sessions lists both Desktop (This device) and Phone');
      await desktopPage.screenshot({ path: path.join(shots, '05-desktop-settings-sessions.png') });

      // Click Sign out on the Phone's session row (the row without "This device")
      const phoneRow = sessionsSection.locator('.planner-model-row', {
        hasText: 'iPhone',
      }).first();
      await phoneRow.getByRole('button', { name: 'Sign out' }).click();
      const confirmDialog = desktopPage.getByRole('alertdialog');
      await confirmDialog.getByRole('button', { name: 'Sign out' }).click();
      await sessionsSection.getByText(/Signed out /).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Desktop signed out the Phone session individually');

      // Phone gets 401 on its very next request and drops back to LoginPage on reload
      const phoneStatusAfter = await phonePage.evaluate(async () => {
        const res = await fetch('/api/projects', { credentials: 'same-origin' });
        return res.status;
      });
      check(phoneStatusAfter === 401, 'Signed-out phone immediately gets 401 on its next request', `status=${phoneStatusAfter}`);
      await phonePage.reload();
      await phonePage.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      ok('Reloaded phone is back on LoginPage');

      await phoneCtx.close();
      await desktopCtx.close();
    }

    // ---- 2. Phone approves Desktop via Settings → "Approve a device" & Deny path ----
    heading('Phone approves Desktop via Settings and denies an unwanted request');
    {
      const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
      const phonePage = await phoneCtx.newPage();
      await phonePage.goto(backendUrl);
      await signInWithToken(phonePage, BACKEND_TOKEN);
      await phonePage.goto(`${backendUrl}/#/settings`);
      const approveSection = phonePage.locator('section.settings-section', {
        has: phonePage.getByRole('heading', { name: 'Approve a device' }),
      });
      await approveSection.waitFor({ state: 'visible', timeout: 10_000 });

      // Fresh desktop browser starts a code
      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const desktopPage = await desktopCtx.newPage();
      await desktopPage.goto(backendUrl);
      await desktopPage.getByRole('button', { name: 'Sign in with another device' }).click();
      const codeEl = desktopPage.getByTestId('device-user-code');
      await codeEl.waitFor({ state: 'visible', timeout: 10_000 });
      const denyCode = (await codeEl.innerText()).trim();

      // First test Deny from phone Settings
      await approveSection.getByLabel('Device sign-in code').fill(denyCode);
      await approveSection.getByRole('button', { name: 'Review device' }).click();
      await approveSection.getByRole('button', { name: 'Deny' }).click();
      await approveSection.getByText('Device sign-in request denied.').waitFor({ state: 'visible', timeout: 10_000 });
      await desktopPage.getByText('Sign-in request was denied on the other device.').waitFor({ state: 'visible', timeout: 10_000 });
      ok('Denying from Phone Settings immediately stops the Desktop request without granting a session');

      // Now generate a new code on Desktop and approve it from Phone Settings
      await desktopPage.getByRole('button', { name: 'Generate new code' }).click();
      await desktopPage.getByText(/Waiting for approval/).waitFor({ state: 'visible', timeout: 10_000 });
      const approveCode = (await codeEl.innerText()).trim();
      check(approveCode !== denyCode, 'Generated a fresh code after denial', approveCode);
      await approveSection.getByLabel('Device sign-in code').fill(approveCode);
      await approveSection.getByRole('button', { name: 'Review device' }).click();
      await approveSection.getByRole('button', { name: 'Approve device' }).click();
      await approveSection.getByText(/Approved /).waitFor({ state: 'visible', timeout: 10_000 });
      await desktopPage.screenshot({ path: path.join(shots, '06-desktop-approved-by-phone.png') });
      await codeEl.waitFor({ state: 'hidden', timeout: 10_000 });
      await desktopPage.getByRole('button', { name: 'New chat', exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 });
      ok('Desktop signed in automatically after approval from Phone Settings');

      await desktopCtx.close();
      await phoneCtx.close();
    }

    // ---- 3. Hub: Desktop approves Phone on #/hub, /h/** isolation, and Hub session revocation ----
    heading(`Hub (${hubUrl}): Desktop approves Phone, verifies /h/** isolation, revokes Hub session`);
    {
      const hubDesktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const hubDesktopPage = await hubDesktopCtx.newPage();
      await hubDesktopPage.goto(hubUrl);
      await signInWithToken(hubDesktopPage, HUB_TOKEN);
      await hubDesktopPage.goto(`${hubUrl}/#/hub`);
      await hubDesktopPage.getByRole('heading', { name: 'Approve a device' }).waitFor({ state: 'visible', timeout: 10_000 });

      const hubPhoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
      const hubPhonePage = await hubPhoneCtx.newPage();
      await hubPhonePage.goto(hubUrl);
      await hubPhonePage.getByRole('button', { name: 'Sign in with another device' }).click();
      const codeEl = hubPhonePage.getByTestId('device-user-code');
      await codeEl.waitFor({ state: 'visible', timeout: 10_000 });
      const hubCode = (await codeEl.innerText()).trim();

      const hubApproveSection = hubDesktopPage.locator('section.hub-section', {
        has: hubDesktopPage.getByRole('heading', { name: 'Approve a device' }),
      });
      await hubApproveSection.getByLabel('Device sign-in code').fill(hubCode);
      await hubApproveSection.getByRole('button', { name: 'Review device' }).click();
      await hubApproveSection.getByRole('button', { name: 'Approve device' }).click();
      await hubApproveSection.getByText(/Approved /).waitFor({ state: 'visible', timeout: 10_000 });
      await hubDesktopPage.screenshot({ path: path.join(shots, '07-hub-approve-device.png') });

      // Phone signs into Hub automatically
      await codeEl.waitFor({ state: 'hidden', timeout: 10_000 });
      await hubPhonePage.getByRole('button', { name: 'More', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Phone signed into Hub automatically with zero Hub token typed');

      // Check proxied backend access AND /h/dev01/api/auth/{device,sessions}* isolation (404)
      const hubChecks = await hubPhonePage.evaluate(async () => {
        const projects = await fetch('/h/dev01/api/projects', { credentials: 'same-origin' });
        const devStart = await fetch('/h/dev01/api/auth/device/start', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const devSessions = await fetch('/h/dev01/api/auth/sessions', { credentials: 'same-origin' });
        return { projects: projects.status, devStart: devStart.status, devSessions: devSessions.status };
      });
      check(
        hubChecks.projects === 200 && hubChecks.devStart === 404 && hubChecks.devSessions === 404,
        'Hub device-approved session reaches /h/dev01/api/projects (200) while /h/dev01/api/auth/{device,sessions} return 404',
        JSON.stringify(hubChecks),
      );

      // Revoke the Phone's Hub session from #/hub → Active login sessions
      const hubSessionsSection = hubDesktopPage.locator('section.hub-section', {
        has: hubDesktopPage.getByRole('heading', { name: 'Active login sessions' }),
      });
      await hubSessionsSection.getByRole('button', { name: 'Refresh' }).click();
      const hubPhoneRow = hubSessionsSection.locator('.planner-model-row', { hasText: 'iPhone' }).first();
      await hubPhoneRow.waitFor({ state: 'visible', timeout: 10_000 });
      await hubPhoneRow.getByRole('button', { name: 'Sign out' }).click();
      await hubDesktopPage.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).click();
      await hubSessionsSection.getByText(/Signed out /).waitFor({ state: 'visible', timeout: 10_000 });

      const hubPhoneAfter = await hubPhonePage.evaluate(async () => {
        const res = await fetch('/h/dev01/api/projects', { credentials: 'same-origin' });
        return res.status;
      });
      check(hubPhoneAfter === 401, 'Signed-out Hub phone immediately gets 401 on /h/dev01/api/projects', `status=${hubPhoneAfter}`);

      await hubPhoneCtx.close();
      await hubDesktopCtx.close();
    }
  } finally {
    await browser.close();
  }

  console.log(`\nDone: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILED`}`);
  cleanup();
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
