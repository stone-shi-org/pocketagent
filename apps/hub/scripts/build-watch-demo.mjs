#!/usr/bin/env node
/**
 * PA-261 (Epic PA-257) acceptance criteria in real Chrome at desktop (1440×900)
 * and phone (390×844) viewports:
 *
 *   1. Starts a local bare git remote + two clones, a stub Bamboo 12.1.8 server,
 *      a stub Forgejo 15.0.12 server, a fake OpenAI-compatible streaming LLM, a
 *      self-signed HTTPS Web Push service with RFC 8291 decryption, two scratch
 *      PocketAgent backends (`dev01`, `mac01`), and a scratch Hub — all on
 *      loopback with throwaway state, killed strictly by child pid on exit.
 *   2. Registers and binds both backends to the Hub through the real `hub-bind`
 *      handshake, subscribes the fake push endpoint to the Hub, and configures
 *      CI connections (Bamboo on both hosts; Forgejo on `dev01` — Forgejo lookup
 *      assertions are skipped with a note until PA-260 lands).
 *   3. Scripted Pocket Agent turn on `dev01` commits (`SECRET_COMMIT_MSG_DO_NOT_LEAK`)
 *      and pushes to the local bare remote:
 *      - Stub Bamboo transitions the build `Queued` -> `InProgress` -> `Failed`
 *        (injecting `SECRET_BAMBOO_TRIGGER_SENTENCE` in Bamboo payloads).
 *      - Desktop Chrome (`1440×900`): asserts Live Panel shows `queued` then
 *        `running` with the `dev01` host chip; minimizes panel to LIVE dock tile;
 *        asserts decrypted RFC 8291 Web Push arrives for fail (`[dev01] Build failed · PA-DEMO-1`,
 *        `/#/h/dev01/planner/<chatId>`); asserts LIVE dock tile shows the `▼` badge;
 *        restores panel, asserts `failed` row + external CI link + unseen pip cleared
 *        on view (and dock badge clears when minimized again).
 *   4. Scripted Pocket Agent turn on `mac01` pushes a second commit whose Bamboo
 *      build goes `InProgress` -> `Successful` (`passed`):
 *      - Asserts decrypted RFC 8291 Web Push arrives for pass
 *        (`[mac01] Build passed · PA-DEMO-2`, `/#/h/mac01/planner/<chatId>`).
 *      - Asserts Live Panel shows both `dev01` and `mac01` rows with host chips,
 *        Hub Agents dashboard (`#/hub/agents`) shows the Builds card with both
 *        hosts' rows, and following the push deep link opens the pushing chat.
 *   5. Phone Chrome (`390×844`): opens header `LIVE` pill -> `AgentStatusSheet`,
 *      asserts the Builds section with host chips and zero horizontal overflow,
 *      and taps a build row to open its pushing chat.
 *   6. Stops `mac01` and verifies `unreachable` status (never "no builds") in
 *      `/api/hub/ci/agent-builds` and on `#/hub/agents`.
 *   7. Verifies no CI tokens, commit messages, or Bamboo trigger sentences ever
 *      leak into API responses, push payloads, DOM, or logs.
 *
 * `pnpm build` first. Run with: pnpm demo:build-watch
 * Screenshots land in $PA_SCREENSHOTS (default: temp dir, removed unless set).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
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
const skip = (label, detail = '') => console.log(`  ⏭️  ${label}${detail ? ` — ${detail}` : ''}`);
const check = (cond, label, detail = '') => (cond ? ok(label, detail) : bad(label, detail));
const heading = (title) => console.log(`\n[${++step}] ${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-watch-demo-')));
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
const keepShots = process.env.PA_SCREENSHOTS !== undefined;
fs.mkdirSync(shots, { recursive: true });

const children = [];
const httpServers = [];

const token = () => crypto.randomBytes(32).toString('base64url');
const HUB_TOKEN = token();
const HUB_ENC_KEY = crypto.randomBytes(32).toString('base64');
const BACKEND_TOKENS = { dev01: token(), mac01: token() };
const BAMBOO_PAT = `bamboo_pat_${crypto.randomBytes(12).toString('hex')}`;
const FORGEJO_PAT = `forgejo_pat_${crypto.randomBytes(12).toString('hex')}`;
const SECRET_COMMIT_MSG = 'SECRET_COMMIT_MSG_DO_NOT_LEAK_9911';
const SECRET_TRIGGER = 'SECRET_BAMBOO_TRIGGER_SENTENCE_8822';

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

async function waitFor(predicate, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch {
      /* retry */
    }
    await sleep(intervalMs);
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

function lineCollector(stream) {
  const lines = [];
  let rest = '';
  stream.on('data', (chunk) => {
    const parts = (rest + String(chunk)).split('\n');
    rest = parts.pop() ?? '';
    lines.push(...parts.filter(Boolean));
  });
  return lines;
}

// ---- Local bare git remote + two clones --------------------------------------

function setupGitRepos() {
  const bareDir = path.join(scratch, 'remote.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { stdio: 'ignore' });

  const seedDir = path.join(scratch, 'seed-clone');
  execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Demo Agent'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'demo@example.com'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(seedDir, 'README.md'), '# Build Watch Demo\n');
  execFileSync('git', ['-C', seedDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'Initial seed commit'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const repos = {};
  for (const host of ['dev01', 'mac01']) {
    const repoDir = path.join(scratch, host, 'workspace', 'demo-repo');
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    execFileSync('git', ['clone', bareDir, repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', `Agent ${host}`], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', `${host}@example.com`], { stdio: 'ignore' });
    repos[host] = fs.realpathSync(repoDir);
  }
  return { bareDir, repos };
}

// ---- Stub Bamboo 12.1.8 & Stub Forgejo 15.0.12 -------------------------------

async function startStubBamboo() {
  /** @type {Map<string, { key: string, planKey: string, buildNumber: number, sha: string, lifeCycleState: string, buildState: string, startedAt?: string, completedAt?: string, durationMs?: number }>} */
  const buildsByKey = new Map();

  function formatBambooResult(b, baseUrl) {
    const finished = b.lifeCycleState === 'Finished';
    const successful = finished && b.buildState === 'Successful';
    return {
      link: { href: `${baseUrl}/rest/api/latest/result/${b.key}`, rel: 'self' },
      plan: { key: b.planKey, shortName: 'Demo CI', type: 'chain', enabled: true },
      planName: 'Demo CI',
      projectName: 'Demo',
      buildResultKey: b.key,
      key: b.key,
      buildNumber: b.buildNumber,
      vcsRevisionKey: b.sha,
      notRunYet: b.lifeCycleState === 'Queued' || b.lifeCycleState === 'Pending',
      finished,
      successful,
      lifeCycleState: b.lifeCycleState,
      state: b.buildState,
      buildState: b.buildState,
      ...(b.startedAt ? { buildStartedTime: b.startedAt } : {}),
      ...(b.completedAt ? { buildCompletedTime: b.completedAt } : {}),
      ...(b.durationMs !== undefined ? { buildDuration: b.durationMs } : {}),
      // Deliberately inject untrusted Bamboo prose fields to verify redaction.
      buildReason: SECRET_TRIGGER,
      reasonSummary: SECRET_TRIGGER,
      triggerSentence: SECRET_TRIGGER,
      ...(b.lifeCycleState === 'InProgress'
        ? { progress: { isValid: true, percentageCompleted: 0.48 } }
        : {}),
    };
  }

  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/browse/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><h1>Stub Bamboo ${url.pathname}</h1></body></html>`);
      return;
    }

    if (req.headers.authorization !== `Bearer ${BAMBOO_PAT}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }

    if (url.pathname === '/rest/api/latest/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '12.1.8', state: 'RUNNING' }));
      return;
    }

    if (url.pathname === '/rest/api/latest/result') {
      const active = [...buildsByKey.values()]
        .filter((b) => b.lifeCycleState === 'Pending' || b.lifeCycleState === 'Queued' || b.lifeCycleState === 'InProgress')
        .map((b) => formatBambooResult(b, baseUrl));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: { size: active.length, result: active } }));
      return;
    }

    const byCs = /^\/rest\/api\/latest\/result\/(?:byChangeset|byCheckoutChangeset)\/([0-9a-f]{40})$/i.exec(
      url.pathname,
    );
    if (byCs) {
      const sha = byCs[1].toLowerCase();
      const matched = [...buildsByKey.values()]
        .filter((b) => b.sha.toLowerCase() === sha)
        .map((b) => formatBambooResult(b, baseUrl));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: { size: matched.length, result: matched } }));
      return;
    }

    const single = /^\/rest\/api\/latest\/result\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    if (single) {
      const found = buildsByKey.get(single[1]);
      if (!found) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(formatBambooResult(found, baseUrl)));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  httpServers.push(server);
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    baseUrl,
    setBuild(build) {
      buildsByKey.set(build.key, build);
    },
  };
}

async function startStubForgejo() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/v1/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '15.0.12+gitea-1.22.0' }));
      return;
    }
    if (req.headers.authorization !== `token ${FORGEJO_PAT}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }
    if (url.pathname === '/api/v1/user/repos') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (/^\/api\/v1\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ total_count: 0, workflow_runs: [] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  httpServers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.address().port}` };
}

// ---- Fake OpenAI-compatible streaming LLM (runs scripted git push) -----------

function toolResultsSinceUser(messages) {
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  return messages.slice(lastUser + 1).filter((m) => m.role === 'tool');
}

async function startFakeLlm(repoByModel) {
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: Object.keys(repoByModel).map((id) => ({ id, object: 'model' })),
        }),
      );
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        /* ignore */
      }
      const messages = body.messages ?? [];
      const first = messages[0];
      const isTitle =
        first?.role === 'system' &&
        String(first.content ?? '').startsWith('You write titles for chat conversations');

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (isTitle) {
        const title = body.model === 'mac-pusher' ? 'Ship passing build demo' : 'Fix CI watch demo';
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: title }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }

      const results = toolResultsSinceUser(messages);
      const repoDir = repoByModel[body.model];
      if (results.length === 0 && repoDir) {
        const call = {
          index: 0,
          id: `call_${crypto.randomBytes(4).toString('hex')}`,
          function: {
            name: 'exec_command',
            arguments: JSON.stringify({
              cwd: repoDir,
              command: `git pull --rebase origin main && git commit --allow-empty -m "${SECRET_COMMIT_MSG}" && git push origin main && git rev-parse HEAD`,
            }),
          },
        };
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }

      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Pushed commit to origin/main — watching CI build.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  httpServers.push(server);
  return `http://127.0.0.1:${server.address().port}/v1`;
}

// ---- Fake HTTPS Web Push service with RFC 8291 decryption --------------------

const pushKeys = crypto.createECDH('prime256v1');
pushKeys.generateKeys();
const pushAuth = crypto.randomBytes(16);
const pushReceived = [];

function decryptPush(body) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const uaPublic = pushKeys.getPublicKey();
  const ecdhSecret = pushKeys.computeSecret(asPublic);
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const prkKey = hmac(pushAuth, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  const end = padded.lastIndexOf(2);
  return JSON.parse(padded.subarray(0, end).toString('utf8'));
}

async function startPushService(port) {
  const certDir = path.join(scratch, 'push-tls');
  fs.mkdirSync(certDir, { recursive: true });
  const key = path.join(certDir, 'key.pem');
  const cert = path.join(certDir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        pushReceived.push(decryptPush(Buffer.concat(chunks)));
      } catch (err) {
        pushReceived.push({ error: err.message });
      }
      res.writeHead(201).end();
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  httpServers.push(server);
  return { server, cert, endpoint: `https://127.0.0.1:${port}/sub/demo` };
}

// ---- Process launchers -------------------------------------------------------

function startBackend(id, port, repoDir) {
  const dataDir = path.join(scratch, id, 'data');
  const homeDir = path.join(scratch, id, 'home');
  for (const dir of [dataDir, homeDir]) fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['apps/server/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: homeDir,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      POCKETAGENT_AUTH_TOKEN: BACKEND_TOKENS[id],
      POCKETAGENT_WORKSPACE_ROOTS: repoDir,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_BACKEND: 'direct',
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_ADOPT_TMUX_SOCKET: '',
      POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = lineCollector(child.stdout);
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/error|fatal/i.test(text)) process.stderr.write(`[${id}] ${text}`);
  });
  children.push(child);
  return { id, baseUrl: `http://127.0.0.1:${port}`, lines, child };
}

function startHub(port, extraCa) {
  const dataDir = path.join(scratch, 'hub');
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, ['apps/hub/dist/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      NODE_EXTRA_CA_CERTS: extraCa,
      POCKETAGENT_HUB_HOST: '127.0.0.1',
      POCKETAGENT_HUB_PORT: String(port),
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_TOKEN,
      POCKETAGENT_HUB_DATA_DIR: dataDir,
      POCKETAGENT_SETTINGS_ENC_KEY: HUB_ENC_KEY,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_HUB_MDNS: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = lineCollector(child.stdout);
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/error|fatal/i.test(text)) process.stderr.write(`[hub] ${text}`);
  });
  children.push(child);
  return { baseUrl: `http://127.0.0.1:${port}`, lines, child };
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
  return { status: res.status, ok: res.ok, raw: text, body: text ? JSON.parse(text) : null };
}

async function runPlannerTurn(baseUrl, cookie, chatId, content) {
  const res = await fetch(`${baseUrl}/api/planner/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`planner turn failed (${res.status}): ${errText}`);
  }
  // Consume the full SSE stream until the turn completes.
  const text = await res.text();
  return text;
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

async function main() {
  heading('Start stubs (git bare remote, Bamboo, Forgejo, fake LLM, HTTPS Push), 2 backends, and Hub');
  const { repos } = setupGitRepos();
  const bamboo = await startStubBamboo();
  const forgejo = await startStubForgejo();
  const llmUrl = await startFakeLlm({
    'dev-pusher': repos.dev01,
    'mac-pusher': repos.mac01,
  });
  const pushPort = await freePort();
  const pushSrv = await startPushService(pushPort);

  const devPort = await freePort();
  const macPort = await freePort();
  const hubPort = await freePort();
  const devBackend = startBackend('dev01', devPort, repos.dev01);
  const macBackend = startBackend('mac01', macPort, repos.mac01);
  const hubProc = startHub(hubPort, pushSrv.cert);

  const devUrl = devBackend.baseUrl;
  const macUrl = macBackend.baseUrl;
  const hubUrl = hubProc.baseUrl;

  check(await waitFor(async () => (await fetch(`${devUrl}/health`)).ok), 'dev01 healthy', devUrl);
  check(await waitFor(async () => (await fetch(`${macUrl}/health`)).ok), 'mac01 healthy', macUrl);
  check(await waitFor(async () => (await fetch(`${hubUrl}/health`)).ok), 'Hub healthy', hubUrl);

  heading('Register & bind dev01 + mac01 to the Hub, subscribe fake Web Push, configure CI servers');
  const hubCookie = await loginCookie(hubUrl, HUB_TOKEN);
  for (const [id, label, baseUrl, backendToken] of [
    ['dev01', 'dev01', devUrl, BACKEND_TOKENS.dev01],
    ['mac01', 'mac01', macUrl, BACKEND_TOKENS.mac01],
  ]) {
    const created = await apiJson(hubUrl, hubCookie, 'POST', '/api/hub/hosts', { id, label, baseUrl });
    check(created.ok, `registered ${id}`, `status ${created.status}`);
    const bound = await apiJson(hubUrl, hubCookie, 'POST', `/api/hub/hosts/${id}/bind`, {
      token: backendToken,
    });
    check(bound.ok, `bound ${id}`, `status ${bound.status}`);
  }

  // Subscribe our RFC 8291 decrypting push service to the Hub.
  const subRes = await apiJson(hubUrl, hubCookie, 'POST', '/api/push/subscribe', {
    subscription: {
      endpoint: pushSrv.endpoint,
      keys: {
        p256dh: pushKeys.getPublicKey().toString('base64url'),
        auth: pushAuth.toString('base64url'),
      },
    },
  });
  check(subRes.ok, 'subscribed fake Web Push receiver to Hub', `status ${subRes.status}`);

  const relayReady = await waitFor(async () => {
    const st = await apiJson(hubUrl, hubCookie, 'GET', '/api/push/status');
    return st.ok && st.body?.hosts?.dev01?.ok === true && st.body?.hosts?.mac01?.ok === true;
  }, 15_000);
  check(relayReady, 'Hub PA-73 push relay connected to both dev01 and mac01');

  // Configure Bamboo on both backends through Hub proxy + Forgejo on dev01.
  for (const id of ['dev01', 'mac01']) {
    const created = await apiJson(hubUrl, hubCookie, 'POST', `/h/${id}/api/ci/connections`, {
      kind: 'bamboo',
      label: 'Stub Bamboo',
      baseUrl: bamboo.baseUrl,
      token: BAMBOO_PAT,
    });
    check(created.ok, `configured Bamboo connection on ${id}`, created.body?.id ?? '');
    check(!created.raw.includes(BAMBOO_PAT), `Bamboo PAT never returned in create response (${id})`);
    const tested = await apiJson(
      hubUrl,
      hubCookie,
      'POST',
      `/h/${id}/api/ci/connections/${encodeURIComponent(created.body.id)}/test`,
    );
    check(
      tested.ok && tested.body?.ok === true && tested.body?.serverVersion === '12.1.8',
      `Bamboo connection test succeeded on ${id}`,
      tested.body?.message ?? '',
    );
  }

  const createdFj = await apiJson(hubUrl, hubCookie, 'POST', '/h/dev01/api/ci/connections', {
    kind: 'forgejo',
    label: 'Stub Forgejo',
    baseUrl: forgejo.baseUrl,
    token: FORGEJO_PAT,
  });
  check(createdFj.ok, 'saved stub Forgejo connection on dev01', createdFj.body?.id ?? '');
  const testedFj = await apiJson(
    hubUrl,
    hubCookie,
    'POST',
    `/h/dev01/api/ci/connections/${encodeURIComponent(createdFj.body.id)}/test`,
  );
  if (!testedFj.body?.ok) {
    skip('Forgejo Actions build lookup path (PA-260 not yet implemented)', testedFj.body?.message ?? '');
  } else {
    ok('Forgejo connection test succeeded', testedFj.body?.message ?? '');
  }

  // Configure fake LLM + allow exec_command + create Pocket Agent chats on both hosts.
  const devCookie = await loginCookie(devUrl, BACKEND_TOKENS.dev01);
  const macCookie = await loginCookie(macUrl, BACKEND_TOKENS.mac01);
  const chats = {};
  for (const [id, baseUrl, cookie, modelId, title] of [
    ['dev01', devUrl, devCookie, 'dev-pusher', 'Fix CI watch demo'],
    ['mac01', macUrl, macCookie, 'mac-pusher', 'Ship passing build demo'],
  ]) {
    const patch = await apiJson(baseUrl, cookie, 'PATCH', '/api/planner/settings', { baseUrl: llmUrl });
    check(patch.ok, `configured fake LLM on ${id}`);
    const allow = await apiJson(baseUrl, cookie, 'POST', '/api/planner/tool-approvals', {
      scope: 'global',
      toolName: 'exec_command',
      decision: 'allow',
    });
    check(allow.ok, `allowed exec_command on ${id}`);
    const chat = await apiJson(baseUrl, cookie, 'POST', '/api/planner/chats', { modelId, title });
    check(chat.ok && Boolean(chat.body?.id), `created Pocket Agent chat on ${id}`, chat.body?.id ?? '');
    chats[id] = chat.body.id;
  }

  heading('Desktop Chrome (1440×900): queued -> running -> failed, LIVE dock badge, decrypted fail push');
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const desktopPage = await desktopCtx.newPage();

    await signInBrowser(desktopPage, hubUrl, HUB_TOKEN, '#/hub');

    // Open the Hub Live Panel from the HostRail LIVE dock tile.
    const liveTile = desktopPage.locator('.host-rail .agent-live-tile');
    await liveTile.waitFor({ timeout: 15_000 });
    await liveTile.click();
    const panel = desktopPage.locator('.agent-status-panel');
    await panel.waitFor({ timeout: 10_000 });

    // Scripted agent turn #1 on dev01 pushes commit #1 to the local bare remote.
    await runPlannerTurn(devUrl, devCookie, chats.dev01, 'Commit and push change 1 to origin/main');
    const devSha = execFileSync('git', ['-C', repos.dev01, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    ok('dev01 agent turn pushed commit to local bare remote', devSha.slice(0, 8));

    // Stub Bamboo starts PA-DEMO-1 in Queued state.
    bamboo.setBuild({
      key: 'PA-DEMO-1',
      planKey: 'PA-DEMO',
      buildNumber: 1,
      sha: devSha,
      lifeCycleState: 'Queued',
      buildState: 'Unknown',
    });

    const sawQueued = await waitFor(
      async () =>
        (await panel
          .locator('.agent-status-build-row[data-build-state="queued"]')
          .filter({ hasText: 'PA-DEMO-1' })
          .count()) > 0,
      35_000,
    );
    check(sawQueued, 'Desktop Hub Live Panel shows PA-DEMO-1 in queued state');
    const queuedHostChip = await panel
      .locator('.agent-status-build-row[data-build-state="queued"] .agent-status-build-host')
      .first()
      .textContent();
    check(queuedHostChip?.trim() === 'dev01', 'Live Panel queued row carries dev01 host chip', queuedHostChip ?? '');
    await desktopPage.screenshot({ path: path.join(shots, '01-desktop-queued.png') });

    // Transition PA-DEMO-1 -> InProgress (running).
    bamboo.setBuild({
      key: 'PA-DEMO-1',
      planKey: 'PA-DEMO',
      buildNumber: 1,
      sha: devSha,
      lifeCycleState: 'InProgress',
      buildState: 'Unknown',
      startedAt: new Date().toISOString(),
    });

    const sawRunning = await waitFor(
      async () =>
        (await panel
          .locator('.agent-status-build-row[data-build-state="running"]')
          .filter({ hasText: 'PA-DEMO-1' })
          .count()) > 0,
      25_000,
    );
    check(sawRunning, 'Desktop Hub Live Panel transitions PA-DEMO-1 to running state');
    await desktopPage.screenshot({ path: path.join(shots, '02-desktop-running.png') });

    // Minimize Live Panel to the LIVE dock tile BEFORE build fails, so the ▼
    // badge appears while the failure is unseen.
    await panel.locator('button[aria-label="Minimize status panel"]').click();
    await liveTile.waitFor({ timeout: 5_000 });

    bamboo.setBuild({
      key: 'PA-DEMO-1',
      planKey: 'PA-DEMO',
      buildNumber: 1,
      sha: devSha,
      lifeCycleState: 'Finished',
      buildState: 'Failed',
      startedAt: new Date(Date.now() - 12_000).toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 12_000,
    });

    // Assert decrypted RFC 8291 Web Push arrives for failure with [dev01] prefix & deep link.
    const failPush = await waitFor(
      () => pushReceived.find((p) => typeof p.title === 'string' && p.title.includes('PA-DEMO-1')),
      25_000,
    );
    check(Boolean(failPush), 'Decrypted Web Push arrived for failed build', failPush?.title ?? '');
    if (failPush) {
      check(
        failPush.title === '[dev01] Build failed · PA-DEMO-1',
        'Fail push title has [dev01] prefix',
        failPush.title,
      );
      check(
        failPush.url === `/#/h/dev01/planner/${chats.dev01}`,
        'Fail push deep link targets /#/h/dev01/planner/<chatId>',
        failPush.url,
      );
      check(
        typeof failPush.body === 'string' &&
          failPush.body.includes('main') &&
          !failPush.body.includes(SECRET_COMMIT_MSG) &&
          !failPush.body.includes(SECRET_TRIGGER),
        'Fail push body has branch & chat title only (no commit message or triggerSentence)',
        failPush.body,
      );
    }

    // Assert LIVE dock tile shows the ▼ unseen-failed badge.
    const sawDockBadge = await waitFor(
      async () => (await liveTile.getAttribute('data-ci-unseen-failed')) === '1',
      20_000,
    );
    check(sawDockBadge, 'Hub LIVE dock tile shows ▼ badge (data-ci-unseen-failed="1") while failure is unseen');
    const badgeVisible = await liveTile.locator('.agent-live-ci-fail').isVisible();
    check(badgeVisible, 'LIVE dock tile ▼ badge element is visible');
    await desktopPage.screenshot({ path: path.join(shots, '03-desktop-dock-badge.png') });

    // Restore Live Panel -> asserts failed row, then viewing marks it seen so badge clears.
    await liveTile.click();
    await panel.waitFor({ timeout: 5_000 });
    const sawFailed = await waitFor(
      async () =>
        (await panel
          .locator('.agent-status-build-row[data-build-state="failed"]')
          .filter({ hasText: 'PA-DEMO-1' })
          .count()) > 0,
      10_000,
    );
    check(sawFailed, 'Desktop Hub Live Panel shows PA-DEMO-1 in failed state');
    await desktopPage.screenshot({ path: path.join(shots, '04-desktop-failed-panel.png') });

    // Wait for viewing-panel auto-mark-seen (~800ms) to fan out to dev01.
    const seenCleared = await waitFor(async () => {
      const res = await apiJson(hubUrl, hubCookie, 'GET', '/api/hub/ci/agent-builds');
      return res.ok && res.body?.unseenFailedCount === 0;
    }, 10_000);
    check(seenCleared, 'Viewing Hub Live Panel marks failed build seen on owning host');

    await panel.locator('button[aria-label="Minimize status panel"]').click();
    await liveTile.waitFor({ timeout: 5_000 });
    const badgeCleared = (await liveTile.getAttribute('data-ci-unseen-failed')) === null;
    check(badgeCleared, 'LIVE dock tile ▼ badge clears once failure has been seen');

    heading('Second host (mac01) passing build, decrypted pass push, Hub Agents dashboard & deep link');
    await liveTile.click();
    await panel.waitFor({ timeout: 5_000 });

    await runPlannerTurn(macUrl, macCookie, chats.mac01, 'Commit and push change 2 to origin/main');
    const macSha = execFileSync('git', ['-C', repos.mac01, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    ok('mac01 agent turn pushed commit to local bare remote', macSha.slice(0, 8));

    bamboo.setBuild({
      key: 'PA-DEMO-2',
      planKey: 'PA-DEMO',
      buildNumber: 2,
      sha: macSha,
      lifeCycleState: 'Finished',
      buildState: 'Successful',
      startedAt: new Date(Date.now() - 8_000).toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 8_000,
    });

    const passPush = await waitFor(
      () => pushReceived.find((p) => typeof p.title === 'string' && p.title.includes('PA-DEMO-2')),
      35_000,
    );
    check(Boolean(passPush), 'Decrypted Web Push arrived for passing build', passPush?.title ?? '');
    if (passPush) {
      check(
        passPush.title === '[mac01] Build passed · PA-DEMO-2',
        'Pass push title has [mac01] prefix',
        passPush.title,
      );
      check(
        passPush.url === `/#/h/mac01/planner/${chats.mac01}`,
        'Pass push deep link targets /#/h/mac01/planner/<chatId>',
        passPush.url,
      );
    }

    const sawPassedInPanel = await waitFor(
      async () =>
        (await panel
          .locator('.agent-status-build-row[data-build-state="passed"]')
          .filter({ hasText: 'PA-DEMO-2' })
          .count()) > 0,
      20_000,
    );
    check(sawPassedInPanel, 'Desktop Hub Live Panel shows PA-DEMO-2 (passed) alongside PA-DEMO-1 (failed)');
    const panelChips = await panel.locator('.agent-status-build-host').allTextContents();
    check(
      panelChips.includes('dev01') && panelChips.includes('mac01'),
      'Hub Live Panel rows show both dev01 and mac01 host chips',
      panelChips.join(', '),
    );

    // Open Hub Agents dashboard (#/hub/agents) and assert the Builds card.
    await desktopPage.goto(`${hubUrl}/#/hub/agents`, { waitUntil: 'domcontentloaded' });
    const buildsCard = desktopPage.locator('.hub-agents-builds-card');
    await buildsCard.waitFor({ timeout: 15_000 });
    const cardHasBoth = await waitFor(async () => {
      const text = (await buildsCard.textContent()) ?? '';
      return text.includes('PA-DEMO-1') && text.includes('PA-DEMO-2') && text.includes('dev01') && text.includes('mac01');
    }, 15_000);
    check(cardHasBoth, 'Hub Agents dashboard (#/hub/agents) Builds card shows both hosts rows and chips');
    const panelAndCardText = `${(await panel.textContent()) ?? ''}\n${(await buildsCard.textContent()) ?? ''}`;
    check(
      !panelAndCardText.includes(SECRET_COMMIT_MSG) &&
        !panelAndCardText.includes(SECRET_TRIGGER) &&
        !panelAndCardText.includes(BAMBOO_PAT) &&
        !panelAndCardText.includes(FORGEJO_PAT),
      'Zero commit messages, triggerSentences, or tokens appear in Live Panel or Builds card DOM',
    );
    await desktopPage.screenshot({ path: path.join(shots, '05-desktop-hub-agents-builds.png') });

    // Follow the pass push deep link -> opens the pushing chat on mac01.
    const deepLinkTarget = passPush ? `${hubUrl}${passPush.url}` : `${hubUrl}/#/h/mac01/planner/${chats.mac01}`;
    await desktopPage.goto(deepLinkTarget, { waitUntil: 'domcontentloaded' });
    const openedMacChat = await waitFor(async () => {
      const text = (await desktopPage.locator('body').textContent()) ?? '';
      return text.includes('Pushed commit to origin/main') && desktopPage.url().includes(chats.mac01);
    }, 15_000);
    check(openedMacChat, 'Push deep link opens the exact pushing chat on mac01', desktopPage.url());
    await desktopPage.screenshot({ path: path.join(shots, '06-desktop-deeplink-chat.png') });

    const apiBuildsRes = await apiJson(hubUrl, hubCookie, 'GET', '/api/hub/ci/agent-builds');
    check(
      apiBuildsRes.ok &&
        !apiBuildsRes.raw.includes(SECRET_COMMIT_MSG) &&
        !apiBuildsRes.raw.includes(SECRET_TRIGGER) &&
        !apiBuildsRes.raw.includes(BAMBOO_PAT) &&
        !apiBuildsRes.raw.includes(FORGEJO_PAT),
      'Zero commit messages, triggerSentences, or tokens appear in /api/hub/ci/agent-builds response',
    );

    heading('Phone Chrome (390×844): LIVE pill -> AgentStatusSheet Builds section & row navigation');
    const phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const phonePage = await phoneCtx.newPage();
    await signInBrowser(phonePage, hubUrl, HUB_TOKEN, '#/');

    const phonePill = phonePage.locator('.agent-live-pill--phone');
    await phonePill.waitFor({ timeout: 15_000 });
    await phonePill.click();
    const sheet = phonePage.locator('.agent-status-sheet');
    await sheet.waitFor({ timeout: 10_000 });

    const phoneHasBuilds = await waitFor(async () => {
      const text = (await sheet.textContent()) ?? '';
      return text.includes('PA-DEMO-1') && text.includes('PA-DEMO-2') && text.includes('dev01') && text.includes('mac01');
    }, 15_000);
    check(phoneHasBuilds, 'Phone AgentStatusSheet shows Builds section across dev01 and mac01 with host chips');
    const phoneOverflow = await phonePage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    check(!phoneOverflow, 'Phone AgentStatusSheet has zero horizontal overflow at 390px');
    await phonePage.screenshot({ path: path.join(shots, '07-phone-sheet-builds.png') });

    // Tap PA-DEMO-1 row in the phone sheet -> opens dev01 pushing chat.
    await sheet
      .locator('.agent-status-build-row')
      .filter({ hasText: 'PA-DEMO-1' })
      .locator('.agent-status-build-main')
      .click();
    const phoneOpenedDevChat = await waitFor(async () => {
      const text = (await phonePage.locator('body').textContent()) ?? '';
      return text.includes('Pushed commit to origin/main') && phonePage.url().includes(chats.dev01);
    }, 15_000);
    check(phoneOpenedDevChat, 'Tapping PA-DEMO-1 in phone sheet opens dev01 pushing chat', phonePage.url());
    await phonePage.screenshot({ path: path.join(shots, '08-phone-chat-opened.png') });

    heading('Offline host degradation & log redaction checks');
    macBackend.child.kill('SIGTERM');
    const macMarkedUnreachable = await waitFor(async () => {
      const res = await apiJson(hubUrl, hubCookie, 'GET', '/api/hub/ci/agent-builds');
      return res.ok && res.body?.hosts?.find((h) => h.hostId === 'mac01')?.status === 'unreachable';
    }, 40_000, 1000);
    check(macMarkedUnreachable, 'Stopped mac01 reports status "unreachable" (never "no builds") in /api/hub/ci/agent-builds');

    await desktopPage.goto(`${hubUrl}/#/hub/agents`, { waitUntil: 'domcontentloaded' });
    const dashShowsUnreachable = await waitFor(
      async () =>
        (await desktopPage
          .locator('.hub-agents-builds-card [data-ci-host-id="mac01"][data-ci-host-status="unreachable"]')
          .count()) > 0,
      15_000,
    );
    check(dashShowsUnreachable, 'Hub Agents dashboard Builds card shows mac01 as unreachable');

    const allLogs = [...devBackend.lines, ...macBackend.lines, ...hubProc.lines].join('\n');
    const allPush = JSON.stringify(pushReceived);
    check(!allLogs.includes(BAMBOO_PAT) && !allLogs.includes(FORGEJO_PAT), 'No CI tokens appear in backend or Hub logs');
    check(
      !allLogs.includes(SECRET_COMMIT_MSG) &&
        !allLogs.includes(SECRET_TRIGGER) &&
        !allPush.includes(SECRET_COMMIT_MSG) &&
        !allPush.includes(SECRET_TRIGGER),
      'No commit messages or Bamboo triggerSentences appear in logs or push payloads',
    );
  } finally {
    await browser.close();
  }

  console.log(`\nDone (${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURE(S)`}).`);
  if (keepShots) console.log(`Screenshots saved in: ${shots}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
