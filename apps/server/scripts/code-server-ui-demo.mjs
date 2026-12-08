#!/usr/bin/env node
/**
 * PA-228's acceptance criteria in real Chrome at both desktop (`1440×900`) and
 * phone (`iPhone 13`, `390×844`) viewports, against a fake code-server
 * listening ONLY on a private mode-0700 Unix domain socket (never reachable on
 * any network interface), tested over BOTH plain HTTP on a LAN IP and HTTPS
 * behind a local TLS reverse proxy (simulating Traefik).
 *
 * Verifies:
 *   1. Signed-out path:
 *      - Navigating to `/code/?folder=...` redirects to PocketAgent's login page
 *        and NEVER dials code-server (0 HTTP requests).
 *      - Opening a WebSocket to `/code/ws` without a session is refused and
 *        NEVER dials code-server (0 WS connections).
 *      - Navigating to `/codex` still serves the PocketAgent SPA shell.
 *   2. Signed-in desktop (`1440×900`) over plain HTTP (LAN IP when present):
 *      - Project row's "Open in code-server" link targets `/code/?folder=...`.
 *      - Clicking it opens fake code-server directly with no password prompt,
 *        connects a live `/code/ws` WebSocket, and echoes frames live.
 *      - Fake code-server NEVER receives PocketAgent's session cookie, and its
 *        rogue `Set-Cookie` header is dropped before reaching the browser.
 *   3. Signed-in phone (`iPhone 13`, `390×844`) over plain HTTP:
 *      - Clicking "Open in code-server" opens fake code-server with no password
 *        prompt and establishes a live `/code/ws` WebSocket.
 *   4. Session revocation & logout:
 *      - Desktop revokes Phone's session from Settings → Active login sessions
 *        -> Phone's live `/code/ws` WebSocket closes immediately in Chrome, and
 *        reloading `/code/` redirects back to login without dialing code-server.
 *      - Desktop signs out -> Desktop's live `/code/ws` WebSocket closes
 *        immediately in Chrome.
 *   5. HTTPS reverse proxy (simulating Traefik, `POCKETAGENT_COOKIE_SECURE=true`,
 *      `POCKETAGENT_TRUST_PROXY=true`):
 *      - Signs in over HTTPS, clicks "Open in code-server", loads `/code/?folder=...`
 *        and upgrades `wss://.../code/ws` with zero password prompt, and fake
 *        code-server observes `x-forwarded-proto: https`.
 *
 * `pnpm build` first. Run with: pnpm demo:code-server-ui
 * Screenshots land in $PA_SCREENSHOTS (default: a temp directory, printed).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, devices } from 'playwright';
import { WebSocketServer } from 'ws';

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
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-code-server-demo-')));
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
fs.mkdirSync(shots, { recursive: true });
const keepShots = process.env.PA_SCREENSHOTS !== undefined;
const children = [];
const servers = [];

const token = () => crypto.randomBytes(32).toString('base64url');
const HTTP_BACKEND_TOKEN = token();
const HTTPS_BACKEND_TOKEN = token();
const HUB_HTTP_TOKEN = token();
const HUB_HTTPS_TOKEN = token();
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const ALPHA_BACKEND_TOKEN = token();
const BETA_BACKEND_TOKEN = token();
const HTTP_BACKEND_PORT = 19100 + Math.floor(Math.random() * 400);
const HTTPS_BACKEND_PORT = HTTP_BACKEND_PORT + 400;
const TLS_PROXY_PORT = HTTP_BACKEND_PORT + 800;
const ALPHA_BACKEND_PORT = HTTP_BACKEND_PORT + 1200;
const BETA_BACKEND_PORT = HTTP_BACKEND_PORT + 1600;
const HUB_HTTP_PORT = HTTP_BACKEND_PORT + 2000;
const HUB_HTTPS_PORT = HTTP_BACKEND_PORT + 2400;
const HUB_TLS_PROXY_PORT = HTTP_BACKEND_PORT + 2800;

function cleanup() {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  for (const srv of servers) {
    try {
      srv.closeAllConnections?.();
      srv.close();
    } catch {
      /* already closed */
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

/**
 * Fake code-server listening ONLY on a private mode-0700 Unix domain socket.
 * Serves an HTML IDE shell at `/` that opens a live WebSocket to `./ws` and
 * deliberately sends a rogue `Set-Cookie` header so we can verify PocketAgent
 * strips it.
 */
async function startFakeCodeServerOnUnixSocket(label = 'default') {
  const sockDir = path.join(scratch, `cs-run-${label}`);
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(sockDir, 'code-server.sock');

  const httpRequests = [];
  const wsConnections = [];

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>code-server (${label})</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #1e1e1e; color: #d4d4d4; margin: 0; padding: 24px; }
    .card { max-width: 720px; margin: 0 auto; background: #252526; border: 1px solid #3c3c3c; border-radius: 8px; padding: 20px; }
    h1 { margin: 0 0 12px; font-size: 20px; color: #4fc1ff; }
    code { background: #1e1e1e; padding: 2px 6px; border-radius: 4px; color: #ce9178; }
    .row { margin: 10px 0; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 4px; font-weight: 600; font-size: 13px; }
    .ok { background: #1e4620; color: #a5d6a7; }
    .closed { background: #5c1e1e; color: #ef9a9a; }
  </style>
</head>
<body>
  <div class="card">
    <h1>code-server (${label}) · No Password Prompt (SSO)</h1>
    <div class="row">Host: <code id="cs-label">${label}</code></div>
    <div class="row">Folder: <code id="folder">(none)</code></div>
    <div class="row">WebSocket: <span id="ws-status" class="badge">connecting</span></div>
    <div class="row">Echo: <code id="ws-echo">waiting…</code></div>
    <div class="row">Browser cookies visible: <code id="doc-cookie">(empty)</code></div>
  </div>
  <script>
    const params = new URLSearchParams(window.location.search);
    document.getElementById('folder').textContent = params.get('folder') || '(none)';
    document.getElementById('doc-cookie').textContent = document.cookie || '(empty)';
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const base = window.location.pathname.endsWith('/')
      ? window.location.pathname
      : window.location.pathname + '/';
    const ws = new WebSocket(proto + '//' + window.location.host + base + 'ws');
    const statusEl = document.getElementById('ws-status');
    const echoEl = document.getElementById('ws-echo');
    ws.addEventListener('open', () => {
      statusEl.textContent = 'connected';
      statusEl.className = 'badge ok';
      ws.send('hello-from-browser');
    });
    ws.addEventListener('message', (ev) => {
      echoEl.textContent = String(ev.data);
    });
    ws.addEventListener('close', (ev) => {
      statusEl.textContent = 'closed:' + ev.code;
      statusEl.className = 'badge closed';
    });
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    httpRequests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      // Deliberate rogue Set-Cookie — PocketAgent MUST drop it.
      'set-cookie': 'code_server_rogue=should-be-stripped; Path=/',
    });
    res.end(html);
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsConnections.push({
        url: req.url,
        headers: { ...req.headers },
      });
      ws.on('message', (data, isBinary) => {
        ws.send(isBinary ? data : `echo:${data.toString()}`, { binary: isBinary });
      });
    });
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  servers.push(server);

  return { socketPath, httpRequests, wsConnections };
}

/**
 * Local HTTPS TLS reverse proxy simulating Traefik in front of PocketAgent
 * (`https://127.0.0.1:<TLS_PROXY_PORT>` -> `http://127.0.0.1:<HTTPS_BACKEND_PORT>`),
 * setting `X-Forwarded-Proto: https` on both HTTP and WebSocket upgrades.
 */
async function startLocalTlsProxy(upstreamPort, listenPort = TLS_PROXY_PORT) {
  const keyPath = path.join(scratch, `tls-key-${listenPort}.pem`);
  const certPath = path.join(scratch, `tls-cert-${listenPort}.pem`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: 'ignore' },
  );

  const server = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      const headers = {
        ...req.headers,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1',
      };
      const upstream = http.request(
        {
          hostname: '127.0.0.1',
          port: upstreamPort,
          method: req.method,
          path: req.url,
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    },
  );

  server.on('upgrade', (req, clientSocket, head) => {
    const upstreamSocket = net.connect(upstreamPort, '127.0.0.1', () => {
      const raw = req.rawHeaders;
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
      for (let i = 0; i < raw.length; i += 2) {
        const name = raw[i];
        if (!name || name.toLowerCase() === 'x-forwarded-proto') continue;
        lines.push(`${name}: ${raw[i + 1] ?? ''}`);
      }
      lines.push('X-Forwarded-Proto: https');
      lines.push(`X-Forwarded-For: ${req.socket.remoteAddress ?? '127.0.0.1'}`);
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
  });

  await new Promise((resolve) => server.listen(listenPort, '127.0.0.1', resolve));
  servers.push(server);
  return `https://127.0.0.1:${listenPort}`;
}

function startBackend({
  name,
  host,
  port,
  authToken,
  socketPath,
  cookieSecure,
  trustProxy,
  projectName = 'demo-project',
}) {
  const dataDir = path.join(scratch, `${name}-data`);
  const wsDir = path.join(scratch, `${name}-workspace`);
  const projectDir = path.join(wsDir, projectName);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const child = spawn(process.execPath, ['apps/server/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      HOST: host,
      PORT: String(port),
      POCKETAGENT_AUTH_TOKEN: authToken,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_WORKSPACE_ROOTS: projectDir,
      POCKETAGENT_COOKIE_SECURE: cookieSecure ? 'true' : 'false',
      POCKETAGENT_TRUST_PROXY: trustProxy ? 'true' : 'false',
      POCKETAGENT_CODE_SERVER_SOCKET: socketPath,
      POCKETAGENT_BACKEND: 'direct',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[${name}] ${chunk}`));
  children.push(child);
  return { child, projectDir };
}

function startHub({ name, host, port, authToken, cookieSecure, trustProxy }) {
  const dataDir = path.join(scratch, `${name}-data`);
  fs.mkdirSync(dataDir, { recursive: true });

  const child = spawn(process.execPath, ['apps/hub/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      POCKETAGENT_HUB_HOST: host,
      POCKETAGENT_HUB_PORT: String(port),
      POCKETAGENT_HUB_AUTH_TOKEN: authToken,
      POCKETAGENT_SETTINGS_ENC_KEY: HUB_ENC_KEY,
      POCKETAGENT_HUB_DATA_DIR: dataDir,
      POCKETAGENT_COOKIE_SECURE: cookieSecure ? 'true' : 'false',
      POCKETAGENT_TRUST_PROXY: trustProxy ? 'true' : 'false',
      POCKETAGENT_HUB_MDNS: 'false',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[${name}] ${chunk}`));
  children.push(child);
  return { child };
}

async function registerAndBindHost(hubBase, hubToken, host) {
  const login = await fetch(`${hubBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: hubToken }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const addRes = await fetch(`${hubBase}/api/hub/hosts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ id: host.id, label: host.label, baseUrl: host.baseUrl }),
  });
  if (!addRes.ok) {
    throw new Error(`Failed to add host ${host.id}: ${addRes.status} ${await addRes.text()}`);
  }
  const bindRes = await fetch(`${hubBase}/api/hub/hosts/${host.id}/bind`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ token: host.token, label: 'Demo Hub' }),
  });
  if (!bindRes.ok) {
    throw new Error(`Failed to bind host ${host.id}: ${bindRes.status} ${await bindRes.text()}`);
  }
  await fetch(`${hubBase}/api/auth/logout`, { method: 'POST', headers: { cookie } });
}

async function signInWithToken(page, secretToken) {
  await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('#token').fill(secretToken);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('#token').waitFor({ state: 'hidden', timeout: 10_000 });
}

async function main() {
  console.log(`Screenshots: ${shots}`);
  const lanIp = nonLoopbackIpv4();
  const httpBase = `http://${lanIp ?? '127.0.0.1'}:${HTTP_BACKEND_PORT}`;

  heading('Start fake code-server (Unix socket only), plain-HTTP backend, and HTTPS-proxied backend');
  const fake = await startFakeCodeServerOnUnixSocket();
  ok('Fake code-server listening only on private Unix socket', fake.socketPath);

  const plainBackend = startBackend({
    name: 'plain-http',
    host: '0.0.0.0',
    port: HTTP_BACKEND_PORT,
    authToken: HTTP_BACKEND_TOKEN,
    socketPath: fake.socketPath,
    cookieSecure: false,
    trustProxy: false,
  });

  const httpsBackend = startBackend({
    name: 'https-behind-proxy',
    host: '127.0.0.1',
    port: HTTPS_BACKEND_PORT,
    authToken: HTTPS_BACKEND_TOKEN,
    socketPath: fake.socketPath,
    cookieSecure: true,
    trustProxy: true,
  });

  const httpsBase = await startLocalTlsProxy(HTTPS_BACKEND_PORT);

  const plainReady = await waitFor(async () => (await fetch(`${httpBase}/health`)).ok);
  const httpsReady = await waitFor(
    async () => (await fetch(`http://127.0.0.1:${HTTPS_BACKEND_PORT}/health`)).ok,
  );
  check(plainReady, 'Plain-HTTP backend booted', httpBase);
  check(httpsReady, 'HTTPS-proxied backend booted', httpsBase);
  if (!plainReady || !httpsReady) process.exit(1);

  const browser = await chromium.launch();

  try {
    // ---- 1. Signed-out path -------------------------------------------------
    heading('Signed-out path: /code/ redirects to login without dialing code-server; /codex stays SPA');
    {
      const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await anonCtx.newPage();

      await page.goto(`${httpBase}/code/?folder=${encodeURIComponent(plainBackend.projectDir)}`);
      await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      check(
        new URL(page.url()).pathname === '/',
        'Signed-out navigation to /code/ redirected to login screen',
        page.url(),
      );
      await page.screenshot({ path: path.join(shots, '01-signed-out-redirect-to-login.png') });

      // Signed-out WebSocket upgrade to /code/ws must fail without dialing code-server.
      const wsResult = await page.evaluate(async () => {
        return await new Promise((resolve) => {
          const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const ws = new WebSocket(`${proto}//${window.location.host}/code/ws`);
          ws.addEventListener('open', () => resolve('opened'));
          ws.addEventListener('error', () => resolve('error'));
          ws.addEventListener('close', (ev) => resolve(`closed:${ev.code}`));
        });
      });
      check(wsResult !== 'opened', 'Signed-out /code/ws WebSocket rejected', wsResult);

      // Sibling `/codex` remains on the public SPA shell.
      await page.goto(`${httpBase}/codex`);
      await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      check(new URL(page.url()).pathname === '/codex', '/codex stays on public SPA shell');

      // Crucial acceptance assertion: code-server was NEVER dialed!
      check(
        fake.httpRequests.length === 0 && fake.wsConnections.length === 0,
        'Fake code-server was never dialed while signed out',
        `http=${fake.httpRequests.length}, ws=${fake.wsConnections.length}`,
      );

      await anonCtx.close();
    }

    // ---- 2. Signed-in Desktop + Phone over plain HTTP + live revocation -----
    heading(`Plain HTTP (${httpBase}): Desktop & Phone open code-server with SSO, then revoke/logout closes WS`);
    {
      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const desktopPage = await desktopCtx.newPage();
      await desktopPage.goto(httpBase);
      await signInWithToken(desktopPage, HTTP_BACKEND_TOKEN);
      ok('Desktop signed in over plain HTTP');

      await desktopPage.locator('.project-head', { hasText: 'demo-project' }).first().hover();
      const desktopCodeBtn = desktopPage.getByRole('link', {
        name: 'Open demo-project in code-server',
      });
      await desktopCodeBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const desktopHref = await desktopCodeBtn.getAttribute('href');
      check(
        desktopHref === `/code/?folder=${encodeURIComponent(plainBackend.projectDir)}`,
        'Desktop project button links to /code/?folder=...',
        desktopHref ?? '',
      );

      const [desktopCodePage] = await Promise.all([
        desktopCtx.waitForEvent('page'),
        desktopCodeBtn.click(),
      ]);
      await desktopCodePage.waitForLoadState('domcontentloaded');
      await desktopCodePage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      const desktopFolder = await desktopCodePage.locator('#folder').innerText();
      const desktopDocCookie = await desktopCodePage.locator('#doc-cookie').innerText();
      check(
        desktopFolder === plainBackend.projectDir,
        'Desktop opened folder in code-server with no password prompt',
        desktopFolder,
      );
      check(
        desktopDocCookie === '(empty)',
        'code-server Set-Cookie was stripped before reaching browser',
        desktopDocCookie,
      );
      check(
        fake.httpRequests.every((r) => r.headers.cookie === undefined) &&
          fake.wsConnections.every((w) => w.headers.cookie === undefined),
        'PocketAgent session cookie never forwarded to code-server (HTTP or WS)',
      );
      await desktopCodePage.screenshot({ path: path.join(shots, '02-desktop-code-server-sso.png') });

      // Phone viewport over plain HTTP
      const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
      const phonePage = await phoneCtx.newPage();
      await phonePage.goto(httpBase);
      await signInWithToken(phonePage, HTTP_BACKEND_TOKEN);
      ok('Phone signed in over plain HTTP');

      const phoneCodeBtn = phonePage.getByRole('link', {
        name: 'Open demo-project in code-server',
      });
      await phoneCodeBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const [phoneCodePage] = await Promise.all([
        phoneCtx.waitForEvent('page'),
        phoneCodeBtn.click(),
      ]);
      await phoneCodePage.waitForLoadState('domcontentloaded');
      await phoneCodePage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      const phoneFolder = await phoneCodePage.locator('#folder').innerText();
      check(
        phoneFolder === plainBackend.projectDir,
        'Phone opened folder in code-server with no password prompt',
        phoneFolder,
      );
      await phoneCodePage.screenshot({ path: path.join(shots, '03-phone-code-server-sso.png') });

      // Cross-device revocation: Desktop revokes Phone's session in Settings -> Active login sessions
      await desktopPage.bringToFront();
      await desktopPage.goto(`${httpBase}/#/settings`);
      const sessionsSection = desktopPage.locator('section.settings-section', {
        has: desktopPage.getByRole('heading', { name: 'Active login sessions' }),
      });
      await sessionsSection.getByText('This device').waitFor({ state: 'visible', timeout: 10_000 });
      const phoneRow = sessionsSection.locator('.planner-model-row', { hasText: 'iPhone' }).first();
      await phoneRow.getByRole('button', { name: 'Sign out' }).click();
      const confirmDialog = desktopPage.getByRole('alertdialog');
      await confirmDialog.getByRole('button', { name: 'Sign out' }).click();
      await sessionsSection.getByText(/Signed out /).waitFor({ state: 'visible', timeout: 10_000 });

      // Phone's live `/code/ws` WebSocket closes immediately!
      await phoneCodePage.locator('#ws-status').getByText(/^closed:/).waitFor({ timeout: 5_000 });
      const phoneClosedText = await phoneCodePage.locator('#ws-status').innerText();
      check(
        phoneClosedText.startsWith('closed:'),
        'Revoking Phone session from Desktop closed Phone code-server WebSocket immediately',
        phoneClosedText,
      );
      await phoneCodePage.screenshot({ path: path.join(shots, '04-phone-ws-closed-on-revoke.png') });

      // Reloading Phone's `/code/` tab redirects to login WITHOUT dialing code-server!
      const reqCountBeforeReload = fake.httpRequests.length;
      await phoneCodePage.reload();
      await phoneCodePage.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      check(
        new URL(phoneCodePage.url()).pathname === '/' &&
          fake.httpRequests.length === reqCountBeforeReload,
        'Reloading revoked Phone /code/ tab redirected to login without dialing code-server',
      );

      // Desktop logs out -> Desktop's own open `/code/ws` closes immediately!
      const desktopWsBeforeLogout = await desktopCodePage.locator('#ws-status').innerText();
      check(desktopWsBeforeLogout === 'connected', 'Desktop code-server WebSocket stayed open while Phone was revoked');
      await desktopPage.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST' });
      });
      await desktopCodePage.locator('#ws-status').getByText(/^closed:/).waitFor({ timeout: 5_000 });
      const desktopClosedText = await desktopCodePage.locator('#ws-status').innerText();
      check(
        desktopClosedText.startsWith('closed:'),
        'Logging out Desktop closed Desktop code-server WebSocket immediately',
        desktopClosedText,
      );

      await phoneCtx.close();
      await desktopCtx.close();
    }

    // ---- 3. Signed-in over HTTPS reverse proxy (Traefik simulation) ---------
    heading(`HTTPS reverse proxy (${httpsBase}): Secure cookie + wss:// code-server SSO`);
    {
      const httpsCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        ignoreHTTPSErrors: true,
      });
      const page = await httpsCtx.newPage();
      await page.goto(httpsBase);
      await signInWithToken(page, HTTPS_BACKEND_TOKEN);
      ok('Signed in over HTTPS (Secure cookie)');

      const reqCountBeforeHttps = fake.httpRequests.length;
      const wsCountBeforeHttps = fake.wsConnections.length;

      await page.locator('.project-head', { hasText: 'demo-project' }).first().hover();
      const codeBtn = page.getByRole('link', { name: 'Open demo-project in code-server' });
      await codeBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const [codePage] = await Promise.all([httpsCtx.waitForEvent('page'), codeBtn.click()]);
      await codePage.waitForLoadState('domcontentloaded');
      await codePage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      const httpsFolder = await codePage.locator('#folder').innerText();
      const latestHttp = fake.httpRequests[reqCountBeforeHttps];
      const latestWs = fake.wsConnections[wsCountBeforeHttps];
      check(
        httpsFolder === httpsBackend.projectDir,
        'HTTPS click opened code-server folder with no password prompt',
        httpsFolder,
      );
      check(
        latestHttp?.headers['x-forwarded-proto'] === 'https' &&
          latestWs?.headers['x-forwarded-proto'] === 'https',
        'code-server observed X-Forwarded-Proto: https on both HTTP and WSS',
      );
      await codePage.screenshot({ path: path.join(shots, '05-https-code-server-sso.png') });

      await httpsCtx.close();
    }

    // ---- 4. PA-238: Hub SSO proxy (default + named hosts, HTTP + HTTPS, live teardown) ----
    heading('PA-238: Start two Unix-socket backends (alpha default, beta named) + plain-HTTP & HTTPS Hubs');
    const alphaFake = await startFakeCodeServerOnUnixSocket('alpha');
    const betaFake = await startFakeCodeServerOnUnixSocket('beta');
    const alphaBackend = startBackend({
      name: 'hub-alpha',
      host: '127.0.0.1',
      port: ALPHA_BACKEND_PORT,
      authToken: ALPHA_BACKEND_TOKEN,
      socketPath: alphaFake.socketPath,
      cookieSecure: false,
      trustProxy: false,
      projectName: 'alpha-repo',
    });
    const betaBackend = startBackend({
      name: 'hub-beta',
      host: '127.0.0.1',
      port: BETA_BACKEND_PORT,
      authToken: BETA_BACKEND_TOKEN,
      socketPath: betaFake.socketPath,
      cookieSecure: false,
      trustProxy: false,
      projectName: 'beta-repo',
    });

    const hubHttpBase = `http://${lanIp ?? '127.0.0.1'}:${HUB_HTTP_PORT}`;
    startHub({
      name: 'hub-http',
      host: '0.0.0.0',
      port: HUB_HTTP_PORT,
      authToken: HUB_HTTP_TOKEN,
      cookieSecure: false,
      trustProxy: false,
    });
    startHub({
      name: 'hub-https',
      host: '127.0.0.1',
      port: HUB_HTTPS_PORT,
      authToken: HUB_HTTPS_TOKEN,
      cookieSecure: true,
      trustProxy: true,
    });
    const hubHttpsBase = await startLocalTlsProxy(HUB_HTTPS_PORT, HUB_TLS_PROXY_PORT);

    const [alphaReady, betaReady, hubHttpReady, hubHttpsReady] = await Promise.all([
      waitFor(async () => (await fetch(`http://127.0.0.1:${ALPHA_BACKEND_PORT}/health`)).ok),
      waitFor(async () => (await fetch(`http://127.0.0.1:${BETA_BACKEND_PORT}/health`)).ok),
      waitFor(async () => (await fetch(`${hubHttpBase}/health`)).ok),
      waitFor(async () => (await fetch(`http://127.0.0.1:${HUB_HTTPS_PORT}/health`)).ok),
    ]);
    check(alphaReady && betaReady && hubHttpReady && hubHttpsReady, 'Hub backends & both Hubs booted');
    if (!alphaReady || !betaReady || !hubHttpReady || !hubHttpsReady) process.exit(1);

    // Register & bind alpha (first -> default host!) and beta (named host) on both Hubs.
    for (const [hBase, hToken] of [
      [`http://127.0.0.1:${HUB_HTTP_PORT}`, HUB_HTTP_TOKEN],
      [`http://127.0.0.1:${HUB_HTTPS_PORT}`, HUB_HTTPS_TOKEN],
    ]) {
      await registerAndBindHost(hBase, hToken, {
        id: 'alpha',
        label: 'Alpha Default',
        baseUrl: `http://127.0.0.1:${ALPHA_BACKEND_PORT}`,
        token: ALPHA_BACKEND_TOKEN,
      });
      await registerAndBindHost(hBase, hToken, {
        id: 'beta',
        label: 'Beta Named',
        baseUrl: `http://127.0.0.1:${BETA_BACKEND_PORT}`,
        token: BETA_BACKEND_TOKEN,
      });
    }
    ok('Bound alpha (default) and beta (named) to both plain-HTTP and HTTPS Hubs');

    // 4a. Signed-out Hub checks: redirect + WS reject + 0 dials + /codex & /codefoo stay SPA
    heading('PA-238: Hub signed-out /h/<id>/code/ redirects & rejects WS with 0 dials; /codex & /codefoo stay SPA');
    {
      const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await anonCtx.newPage();

      await page.goto(
        `${hubHttpBase}/h/alpha/code/?folder=${encodeURIComponent(alphaBackend.projectDir)}`,
      );
      await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      check(
        new URL(page.url()).pathname === '/',
        'Signed-out Hub navigation to /h/alpha/code/ redirected to Hub login screen',
        page.url(),
      );

      const wsResult = await page.evaluate(async () => {
        return await new Promise((resolve) => {
          const ws = new WebSocket(`ws://${window.location.host}/h/alpha/code/ws`);
          ws.addEventListener('open', () => resolve('opened'));
          ws.addEventListener('error', () => resolve('error'));
          ws.addEventListener('close', (ev) => resolve(`closed:${ev.code}`));
        });
      });
      check(wsResult !== 'opened', 'Signed-out Hub /h/alpha/code/ws WebSocket rejected', wsResult);

      for (const spaPath of ['/codex', '/codefoo']) {
        await page.goto(`${hubHttpBase}${spaPath}`);
        await page.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
        check(new URL(page.url()).pathname === spaPath, `Hub ${spaPath} stays on public SPA shell`);
      }

      check(
        alphaFake.httpRequests.length === 0 &&
          alphaFake.wsConnections.length === 0 &&
          betaFake.httpRequests.length === 0 &&
          betaFake.wsConnections.length === 0,
        'Neither backend code-server was dialed while signed out of Hub',
      );
      await anonCtx.close();
    }

    // 4b. Signed-in Hub Desktop + Phone over plain HTTP (default + named host + live WS teardown)
    heading(`PA-238: Hub plain HTTP (${hubHttpBase}): Desktop & Phone open default (alpha) & named (beta) code-servers, then revoke/remove/logout closes WS`);
    {
      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const desktopPage = await desktopCtx.newPage();
      await desktopPage.goto(hubHttpBase);
      await signInWithToken(desktopPage, HUB_HTTP_TOKEN);
      ok('Desktop signed in to Hub over plain HTTP');

      // Wait for both hosts' projects to appear in the all-hosts sidebar
      await desktopPage.locator('.project-head', { hasText: 'alpha-repo' }).first().hover();
      const alphaBtn = desktopPage.getByRole('link', { name: 'Open alpha-repo in code-server' });
      await alphaBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const alphaHref = await alphaBtn.getAttribute('href');
      check(
        alphaHref === `/h/alpha/code/?folder=${encodeURIComponent(alphaBackend.projectDir)}`,
        'Hub default host (alpha) links to /h/alpha/code/?folder=... (never bare /code/)',
        alphaHref ?? '',
      );

      const [alphaPage] = await Promise.all([desktopCtx.waitForEvent('page'), alphaBtn.click()]);
      await alphaPage.waitForLoadState('domcontentloaded');
      await alphaPage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      check(
        (await alphaPage.locator('#cs-label').innerText()) === 'alpha' &&
          (await alphaPage.locator('#folder').innerText()) === alphaBackend.projectDir &&
          (await alphaPage.locator('#doc-cookie').innerText()) === '(empty)',
        'Desktop opened default host (alpha) code-server via Hub with SSO, live WS echo, and stripped Set-Cookie',
      );
      await alphaPage.screenshot({ path: path.join(shots, '06-hub-desktop-default-alpha.png') });

      await desktopPage.bringToFront();
      await desktopPage.locator('.project-head', { hasText: 'beta-repo' }).first().hover();
      const betaBtn = desktopPage.getByRole('link', { name: 'Open beta-repo in code-server' });
      await betaBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const betaHref = await betaBtn.getAttribute('href');
      check(
        betaHref === `/h/beta/code/?folder=${encodeURIComponent(betaBackend.projectDir)}`,
        'Hub named host (beta) links to /h/beta/code/?folder=...',
        betaHref ?? '',
      );

      const [betaPage] = await Promise.all([desktopCtx.waitForEvent('page'), betaBtn.click()]);
      await betaPage.waitForLoadState('domcontentloaded');
      await betaPage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      check(
        (await betaPage.locator('#cs-label').innerText()) === 'beta' &&
          (await betaPage.locator('#folder').innerText()) === betaBackend.projectDir,
        'Desktop opened named host (beta) code-server via Hub with SSO and live WS echo',
      );
      await betaPage.screenshot({ path: path.join(shots, '07-hub-desktop-named-beta.png') });

      // Assert zero Hub cookies and zero pah_ tokens reached either code-server
      const allCsReqs = [...alphaFake.httpRequests, ...betaFake.httpRequests];
      const allCsWs = [...alphaFake.wsConnections, ...betaFake.wsConnections];
      check(
        allCsReqs.every((r) => r.headers.cookie === undefined && r.headers.authorization === undefined) &&
          allCsWs.every((w) => w.headers.cookie === undefined && w.headers.authorization === undefined),
        'Neither Hub cookies nor pah_ credentials ever reached code-server (HTTP or WS)',
      );

      // Phone viewport over plain HTTP: open default host alpha & named host beta
      const phoneCtx = await browser.newContext({ ...devices['iPhone 13'] });
      const phonePage = await phoneCtx.newPage();
      await phonePage.goto(hubHttpBase);
      await signInWithToken(phonePage, HUB_HTTP_TOKEN);
      ok('Phone signed in to Hub over plain HTTP');

      const phoneAlphaBtn = phonePage.getByRole('link', { name: 'Open alpha-repo in code-server' });
      await phoneAlphaBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const [phoneAlphaPage] = await Promise.all([
        phoneCtx.waitForEvent('page'),
        phoneAlphaBtn.click(),
      ]);
      await phoneAlphaPage.waitForLoadState('domcontentloaded');
      await phoneAlphaPage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      check(
        (await phoneAlphaPage.locator('#cs-label').innerText()) === 'alpha' &&
          (await phoneAlphaPage.locator('#folder').innerText()) === alphaBackend.projectDir,
        'Phone opened Hub default host (alpha) code-server with SSO and live WS echo',
      );
      await phoneAlphaPage.screenshot({ path: path.join(shots, '08-hub-phone-default-alpha.png') });

      await phonePage.bringToFront();
      const phoneBetaBtn = phonePage.getByRole('link', { name: 'Open beta-repo in code-server' });
      await phoneBetaBtn.waitFor({ state: 'visible', timeout: 10_000 });
      const [phoneBetaPage] = await Promise.all([
        phoneCtx.waitForEvent('page'),
        phoneBetaBtn.click(),
      ]);
      await phoneBetaPage.waitForLoadState('domcontentloaded');
      await phoneBetaPage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
        timeout: 10_000,
      });
      check(
        (await phoneBetaPage.locator('#cs-label').innerText()) === 'beta' &&
          (await phoneBetaPage.locator('#folder').innerText()) === betaBackend.projectDir,
        'Phone opened Hub named host (beta) code-server with SSO and live WS echo',
      );

      // Cross-device revocation on Hub: Desktop revokes Phone's Hub session on #/hub
      await desktopPage.bringToFront();
      await desktopPage.goto(`${hubHttpBase}/#/hub`);
      const hubSessionsSection = desktopPage.locator('section.hub-section', {
        has: desktopPage.getByRole('heading', { name: 'Active login sessions' }),
      });
      await hubSessionsSection.getByText('This device').waitFor({ state: 'visible', timeout: 10_000 });
      const phoneRow = hubSessionsSection.locator('.planner-model-row', { hasText: 'iPhone' }).first();
      await phoneRow.getByRole('button', { name: 'Sign out' }).click();
      const confirmDialog = desktopPage.getByRole('alertdialog');
      await confirmDialog.getByRole('button', { name: 'Sign out' }).click();
      await hubSessionsSection.getByText(/Signed out /).waitFor({ state: 'visible', timeout: 10_000 });

      await phoneAlphaPage.locator('#ws-status').getByText(/^closed:/).waitFor({ timeout: 5_000 });
      await phoneBetaPage.locator('#ws-status').getByText(/^closed:/).waitFor({ timeout: 5_000 });
      check(
        (await phoneAlphaPage.locator('#ws-status').innerText()).startsWith('closed:') &&
          (await phoneBetaPage.locator('#ws-status').innerText()).startsWith('closed:'),
        'Revoking Phone Hub session immediately closed both Phone code-server WebSockets',
      );
      check(
        (await alphaPage.locator('#ws-status').innerText()) === 'connected' &&
          (await betaPage.locator('#ws-status').innerText()) === 'connected',
        'Desktop code-server WebSockets stayed connected while Phone session was revoked',
      );

      const alphaReqsBeforeReload = alphaFake.httpRequests.length;
      await phoneAlphaPage.reload();
      await phoneAlphaPage.locator('#token').waitFor({ state: 'visible', timeout: 10_000 });
      check(
        new URL(phoneAlphaPage.url()).pathname === '/' &&
          alphaFake.httpRequests.length === alphaReqsBeforeReload,
        'Reloading revoked Phone Hub /h/alpha/code/ tab redirected to login with 0 backend dials',
      );

      // Host removal teardown: removing beta closes Desktop's beta WS without disturbing alpha WS
      await desktopPage.evaluate(async () => {
        await fetch('/api/hub/hosts/beta', { method: 'DELETE' });
      });
      await betaPage.locator('#ws-status').getByText(/^closed:/).waitFor({ timeout: 5_000 });
      check(
        (await betaPage.locator('#ws-status').innerText()).startsWith('closed:') &&
          (await alphaPage.locator('#ws-status').innerText()) === 'connected',
        'Removing host beta closed beta code-server WS immediately while alpha WS stayed connected',
      );

      // Hub logout teardown: logging out Desktop closes Desktop's remaining alpha WS immediately
      await desktopPage.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST' });
      });
      await alphaPage.locator('#ws-status').getByText(/^closed:/).waitFor({ timeout: 5_000 });
      check(
        (await alphaPage.locator('#ws-status').innerText()).startsWith('closed:'),
        'Logging out of Hub closed Desktop alpha code-server WS immediately',
      );

      await phoneCtx.close();
      await desktopCtx.close();
    }

    // 4c. Hub over HTTPS reverse proxy (Traefik simulation)
    heading(`PA-238: Hub HTTPS reverse proxy (${hubHttpsBase}): Secure cookie + wss:// for default (alpha) & named (beta)`);
    {
      const httpsCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        ignoreHTTPSErrors: true,
      });
      const page = await httpsCtx.newPage();
      await page.goto(hubHttpsBase);
      await signInWithToken(page, HUB_HTTPS_TOKEN);
      ok('Signed in to Hub over HTTPS (Secure cookie)');

      for (const [label, repoName, projDir, fakeCs] of [
        ['alpha', 'alpha-repo', alphaBackend.projectDir, alphaFake],
        ['beta', 'beta-repo', betaBackend.projectDir, betaFake],
      ]) {
        const reqIdx = fakeCs.httpRequests.length;
        const wsIdx = fakeCs.wsConnections.length;
        await page.bringToFront();
        await page.locator('.project-head', { hasText: repoName }).first().hover();
        const btn = page.getByRole('link', { name: `Open ${repoName} in code-server` });
        await btn.waitFor({ state: 'visible', timeout: 10_000 });
        const [csPage] = await Promise.all([httpsCtx.waitForEvent('page'), btn.click()]);
        await csPage.waitForLoadState('domcontentloaded');
        await csPage.locator('#ws-echo').getByText('echo:hello-from-browser').waitFor({
          timeout: 10_000,
        });
        check(
          (await csPage.locator('#folder').innerText()) === projDir &&
            fakeCs.httpRequests[reqIdx]?.headers['x-forwarded-proto'] === 'https' &&
            fakeCs.wsConnections[wsIdx]?.headers['x-forwarded-proto'] === 'https',
          `Hub HTTPS opened ${label} code-server over WSS and propagated X-Forwarded-Proto: https`,
        );
        await csPage.close();
      }

      await httpsCtx.close();
    }
  } finally {
    await browser.close();
  }

  console.log('');
  if (failures > 0) {
    console.error(`Demo finished with ${failures} failure(s).`);
    process.exit(1);
  }
  console.log('All PA-228 & PA-238 code-server SSO demo checks passed.');
  // Exit explicitly so local demo HTTP/TLS servers and spawned child handles
  // trigger the `exit` cleanup hook instead of keeping the event loop open.
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
