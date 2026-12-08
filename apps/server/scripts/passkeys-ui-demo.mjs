#!/usr/bin/env node
/**
 * PA-225's acceptance criteria, in real Chrome with Chrome DevTools Protocol's
 * virtual WebAuthn authenticator (`WebAuthn.addVirtualAuthenticator`), at both
 * desktop (`1440×900`) and phone (`iPhone 13`, `390×844`) viewports.
 *
 * Starts a scratch backend and a scratch Hub (each with throwaway data dirs,
 * never touching the real database), and verifies:
 *
 *   1. Desktop (`http://localhost:<backendPort>`): fresh install has no
 *      passkeys; master token login creates the first session; Settings →
 *      Passkeys registers "Desktop Mac" via virtual authenticator, renames it
 *      to "MacBook Pro"; signing out shows "Sign in with passkey" with
 *      `autocomplete="current-password webauthn"`; signing back in with the
 *      passkey succeeds with zero token typed and updates "Last used";
 *      deleting the passkey takes effect immediately and master token login
 *      still works.
 *   2. Phone (`iPhone 13` viewport, `http://localhost:<backendPort>`): register
 *      "iPhone 13" passkey from Settings, sign out, sign back in with passkey.
 *   3. Plain HTTP (`http://<non-loopback-ip>:<backendPort>` where
 *      `window.isSecureContext === false`) and raw IP (`http://127.0.0.1:...`):
 *      Login page and Settings show the "Passkeys need HTTPS" / "Passkeys need
 *      a hostname" explanation (pointing to device approval) instead of a
 *      broken button or error alert.
 *   4. Hub (`http://localhost:<hubPort>`, desktop & phone): Hub has its own
 *      passkeys on the Hub page; register "Hub MacBook", sign out, sign back
 *      in to Hub via passkey, reach the bound backend through the Hub session,
 *      and confirm `/h/<id>/api/auth/passkeys*` returns 404.
 *
 * `pnpm build` first. Run with: pnpm demo:passkeys-ui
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
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-passkeys-demo-')));
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
fs.mkdirSync(shots, { recursive: true });
const keepShots = process.env.PA_SCREENSHOTS !== undefined;
const children = [];

const token = () => crypto.randomBytes(32).toString('base64url');
const BACKEND_TOKEN = token();
const HUB_TOKEN = token();
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const BACKEND_PORT = 18100 + Math.floor(Math.random() * 800);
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

async function attachVirtualAuthenticator(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return {
    cdp,
    authenticatorId,
    async setAutoPresence(enabled) {
      await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled });
    },
  };
}

async function signInWithToken(page, secretToken) {
  await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('#token').fill(secretToken);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('#token').waitFor({ state: 'hidden', timeout: 10_000 });
}

async function clickPasskeyLogin(page, authn) {
  // Keep auto-presence paused until the explicit button click fires its
  // `{ conditional: false }` login/start request so background conditional UI
  // cannot race the click and detach the button mid-action.
  const handler = async (route) => {
    const body = route.request().postDataJSON();
    if (body && body.conditional === false) {
      await authn.setAutoPresence(true);
    }
    await route.continue();
  };
  await page.route('**/api/auth/passkeys/login/start', handler);
  try {
    await page.getByRole('button', { name: 'Sign in with passkey' }).click();
    await page.locator('#token').waitFor({ state: 'hidden', timeout: 10_000 });
  } finally {
    await page.unroute('**/api/auth/passkeys/login/start', handler);
  }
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
}

async function main() {
  console.log(`Screenshots: ${shots}`);
  const backendLocalhost = `http://localhost:${BACKEND_PORT}`;
  const hubLocalhost = `http://localhost:${HUB_PORT}`;

  heading('Start scratch backend and Hub');
  startBackend();
  startHub();
  const backendReady = await waitFor(async () => (await fetch(`${backendLocalhost}/health`)).ok);
  const hubReady = await waitFor(async () => (await fetch(`${hubLocalhost}/health`)).ok);
  check(backendReady, 'Backend booted', backendLocalhost);
  check(hubReady, 'Hub booted', hubLocalhost);
  if (!backendReady || !hubReady) process.exit(1);

  await bindBackendToHub();
  ok('Backend dev01 bound to Hub');

  const browser = await chromium.launch();

  try {
    // ---- 1. Desktop: standalone backend passkey register, rename, login, delete ----
    heading('Desktop (1440×900): backend passkey register, rename, login, delete');
    {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const authn = await attachVirtualAuthenticator(context, page);

      await page.goto(backendLocalhost);
      await page.locator('#token').waitFor({ state: 'visible' });
      const passkeyBtnFresh = await page.getByRole('button', { name: 'Sign in with passkey' }).count();
      check(passkeyBtnFresh === 0, 'Fresh install shows no passkey login button before registration');

      await signInWithToken(page, BACKEND_TOKEN);
      ok('Master token creates first session on fresh install');

      await page.goto(`${backendLocalhost}/#/settings`);
      await page.getByRole('heading', { name: 'Passkeys' }).waitFor({ state: 'visible', timeout: 10_000 });
      const nameInput = page.getByLabel('Passkey name');
      await nameInput.fill('Desktop Mac');
      await page.getByRole('button', { name: 'Add passkey' }).click();
      await page.getByText('Desktop Mac', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Registered "Desktop Mac" passkey via virtual authenticator');
      await page.screenshot({ path: path.join(shots, '01-desktop-settings-registered.png') });

      // Rename
      await page.getByRole('button', { name: 'Rename' }).click();
      await page.getByLabel('New passkey name').fill('MacBook Pro');
      await page.getByRole('button', { name: 'Save' }).click();
      await page.getByText('MacBook Pro', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Renamed passkey to "MacBook Pro"');

      // Pause auto-presence so background conditional UI waits like a real
      // human while we inspect and screenshot the Login page.
      await authn.setAutoPresence(false);
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(backendLocalhost);
      await page.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ state: 'visible', timeout: 10_000 });
      const autocompleteAttr = await page.locator('#token').getAttribute('autocomplete');
      check(
        autocompleteAttr === 'current-password webauthn',
        'Login input enables conditional UI webauthn autofill',
        `autocomplete="${autocompleteAttr}"`,
      );
      await page.screenshot({ path: path.join(shots, '02-desktop-login-passkey.png') });

      // Explicit "Sign in with passkey" button click (cancels pending
      // conditional UI ceremony and authenticates via explicit assertion).
      await clickPasskeyLogin(page, authn);
      ok('Signed in on desktop via "Sign in with passkey" button (no master token typed)');

      // Also verify background conditional UI signs in automatically when a
      // passkey is selected via browser autofill.
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(backendLocalhost);
      await page.getByRole('button', { name: 'New chat', exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 });
      ok('Conditional UI (browser autofill) also signed in automatically');

      // Check Last used and delete
      await page.goto(`${backendLocalhost}/#/settings`);
      const passkeysSection = page.locator('section.settings-section', {
        has: page.getByRole('heading', { name: 'Passkeys' }),
      });
      await passkeysSection.getByText('MacBook Pro', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      const lastUsedVisible = await passkeysSection.getByText(/Last used /).isVisible();
      check(lastUsedVisible, 'Settings shows Last used timestamp after passkey login');

      await passkeysSection.getByRole('button', { name: 'Delete' }).click();
      await page.getByRole('button', { name: 'Delete passkey' }).click();
      await passkeysSection.getByText('No passkeys registered yet.').waitFor({ state: 'visible', timeout: 10_000 });
      ok('Deleted "MacBook Pro" passkey from Settings');

      // Verify token login still works after deleting passkey
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(backendLocalhost);
      await signInWithToken(page, BACKEND_TOKEN);
      ok('Master token login still works after deleting passkey');

      await context.close();
    }

    // ---- 2. Phone (iPhone 13 viewport): register & sign in with passkey ----
    heading('Phone (iPhone 13, 390×844): register and sign in with passkey');
    {
      const context = await browser.newContext({ ...devices['iPhone 13'] });
      const page = await context.newPage();
      const authn = await attachVirtualAuthenticator(context, page);

      await page.goto(backendLocalhost);
      await signInWithToken(page, BACKEND_TOKEN);

      await page.goto(`${backendLocalhost}/#/settings`);
      await page.getByRole('heading', { name: 'Passkeys' }).waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByLabel('Passkey name').fill('iPhone 13');
      await page.getByRole('button', { name: 'Add passkey' }).click();
      await page.getByText('iPhone 13', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Registered "iPhone 13" passkey at phone viewport');
      await page.screenshot({ path: path.join(shots, '03-phone-settings-passkey.png') });

      await authn.setAutoPresence(false);
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(backendLocalhost);
      await page.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ state: 'visible', timeout: 10_000 });
      await page.screenshot({ path: path.join(shots, '04-phone-login-passkey.png') });

      await clickPasskeyLogin(page, authn);
      ok('Signed in at phone viewport with passkey');

      await context.close();
    }

    // ---- 3. Plain HTTP & raw IP disclosures ----
    heading('Plain HTTP & raw IP: shows explanation instead of broken button or error');
    {
      const lanIp = nonLoopbackIpv4();
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();

      if (lanIp) {
        const plainHttpUrl = `http://${lanIp}:${BACKEND_PORT}`;
        await page.goto(plainHttpUrl);
        await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
        const isSecure = await page.evaluate(() => window.isSecureContext);
        const bodyText = await page.locator('.login-card').innerText();
        const alertCount = await page.locator('.login-card [role="alert"]').count();
        const passkeyBtnCount = await page.getByRole('button', { name: 'Sign in with passkey' }).count();
        check(isSecure === false, 'Non-loopback plain HTTP is genuinely insecure context', plainHttpUrl);
        check(
          bodyText.includes('Passkeys need HTTPS') && bodyText.includes('device approval'),
          'Plain-HTTP login shows "Passkeys need HTTPS" pointing to device approval',
        );
        check(passkeyBtnCount === 0 && alertCount === 0, 'No broken passkey button and no error alert on plain HTTP');
        await page.screenshot({ path: path.join(shots, '05-plain-http-login.png') });

        // Also check Settings over plain HTTP
        await signInWithToken(page, BACKEND_TOKEN);
        await page.goto(`${plainHttpUrl}/#/settings`);
        await page.getByRole('heading', { name: 'Passkeys' }).waitFor({ state: 'visible', timeout: 10_000 });
        const addBtnCount = await page.getByRole('button', { name: 'Add passkey' }).count();
        const settingsHasHttpsNote = await page.getByText('Passkeys need HTTPS.').isVisible();
        check(
          settingsHasHttpsNote && addBtnCount === 0,
          'Plain-HTTP Settings shows "Passkeys need HTTPS" and hides Add passkey button',
        );
      } else {
        ok('Skipped non-loopback plain HTTP check (no non-loopback IPv4 interface)');
      }

      // Raw 127.0.0.1 check (isSecureContext is true in Chrome, yet WebAuthn rejects IP RP IDs)
      await page.goto(`http://127.0.0.1:${BACKEND_PORT}`);
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(`http://127.0.0.1:${BACKEND_PORT}`);
      await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      const ipText = await page.locator('.login-card').innerText();
      check(
        ipText.includes('Passkeys need a hostname') && (await page.getByRole('button', { name: 'Sign in with passkey' }).count()) === 0,
        'Raw 127.0.0.1 shows "Passkeys need a hostname" instead of a broken button',
      );
      await context.close();
    }

    // ---- 4. Hub passkeys + /h/** isolation ----
    heading('Hub (desktop & phone): Hub own passkeys and /h/** blocked');
    {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const authn = await attachVirtualAuthenticator(context, page);

      await page.goto(hubLocalhost);
      await signInWithToken(page, HUB_TOKEN);

      await page.goto(`${hubLocalhost}/#/hub`);
      await page.getByRole('heading', { name: 'Passkeys' }).waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByLabel('Passkey name').fill('Hub MacBook');
      await page.getByRole('button', { name: 'Add passkey' }).click();
      await page.getByText('Hub MacBook', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      ok('Registered "Hub MacBook" passkey on Hub page');
      await page.screenshot({ path: path.join(shots, '06-hub-passkeys.png') });

      // Sign out and sign back in to Hub with passkey button
      await authn.setAutoPresence(false);
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(hubLocalhost);
      await page.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ state: 'visible', timeout: 10_000 });
      await clickPasskeyLogin(page, authn);
      ok('Signed in to Hub with passkey');

      // Verify proxied backend works AND /h/dev01/api/auth/passkeys* is blocked (404)
      const proxyChecks = await page.evaluate(async () => {
        const projects = await fetch('/h/dev01/api/projects', { credentials: 'same-origin' });
        const pkList = await fetch('/h/dev01/api/auth/passkeys', { credentials: 'same-origin' });
        const pkLogin = await fetch('/h/dev01/api/auth/passkeys/login/start', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        return { projects: projects.status, pkList: pkList.status, pkLogin: pkLogin.status };
      });
      check(
        proxyChecks.projects === 200 && proxyChecks.pkList === 404 && proxyChecks.pkLogin === 404,
        'Hub passkey session reaches /h/dev01/api/projects (200) while /h/dev01/api/auth/passkeys* is refused (404)',
        JSON.stringify(proxyChecks),
      );

      // Verify phone viewport on Hub login with passkey
      await page.setViewportSize({ width: 390, height: 844 });
      await authn.setAutoPresence(false);
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      });
      await page.goto(hubLocalhost);
      await page.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ state: 'visible', timeout: 10_000 });
      await clickPasskeyLogin(page, authn);
      ok('Signed in to Hub with passkey at phone viewport');

      await context.close();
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
