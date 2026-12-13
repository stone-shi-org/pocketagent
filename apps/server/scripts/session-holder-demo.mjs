#!/usr/bin/env node
/**
 * PA-290 acceptance demo in real Chrome against a real `pa-holder` daemon and
 * a scratch PocketAgent backend (`dist/server.js`).
 *
 * Verifies:
 *   1. Starts real `pa-holder` + scratch PocketAgent server (isolated dataDir).
 *   2. Signs in via real Chrome, creates a held Claude session, verifies the
 *      "Held" indicator chip + tooltip in the session header, and records its PID.
 *   3. Starts a mid-turn tool call (`slow-tool`), restarts the scratch PA server
 *      mid-turn, and verifies the browser reconnects and shows the turn completing
 *      on the exact same PID (no PA-199 interruption).
 *   4. Triggers a Write approval (`need-approval`), SIGKILLs and restarts the
 *      scratch PA server while the approval is parked, and verifies the approval
 *      card reappears in real Chrome, clicking Allow completes the write on disk
 *      on the exact same PID.
 *   5. Turns "Keep agents running across restarts" OFF, creates a direct session,
 *      and verifies the "Direct" indicator chip + tooltip explaining why.
 *
 * `pnpm build` first. Run with: pnpm demo:session-holder
 * Screenshots land in $PA_SCREENSHOTS (default: a temp directory, cleaned up).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail));
const heading = (title) => console.log(`\n[${++step}] ${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-holder-demo-')));
const wsDir = path.join(scratch, 'workspace');
const projectDir = path.join(wsDir, 'demo-project');
const dataDir = path.join(scratch, 'data');
const binDir = path.join(scratch, 'bin');
const holderSocket = path.join(scratch, 'holder.sock');
const shots = process.env.PA_SCREENSHOTS ?? path.join(scratch, 'screenshots');
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(shots, { recursive: true });
const keepShots = process.env.PA_SCREENSHOTS !== undefined;

const TOKEN = crypto.randomBytes(32).toString('base64url');
const PORT = 19200 + Math.floor(Math.random() * 600);
const BASE = `http://127.0.0.1:${PORT}`;

const children = new Set();

function resolveHolderBin() {
  const archMap = { x64: 'x86_64', arm64: 'aarch64' };
  const mappedArch =
    process.platform === 'darwin' && process.arch === 'arm64'
      ? 'arm64'
      : (archMap[process.arch] ?? process.arch);
  const candidates = [
    process.env.POCKETAGENT_HOLDER_BIN?.trim(),
    path.join(REPO_ROOT, 'holder-artifacts', `pa-holder-${process.platform}-${mappedArch}`),
    path.join(REPO_ROOT, 'holder', 'target', 'release', 'pa-holder'),
    path.join(os.homedir(), '.local', 'bin', 'pa-holder'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* try next */
    }
  }
  throw new Error('pa-holder binary not found. Run `pnpm holder:build` first.');
}

function writeFakeClaude(dir) {
  const scriptPath = path.join(dir, 'fake-claude.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

const sessionId = crypto.randomUUID();
let initEmitted = false;
let pendingApproval = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function ensureInit() {
  if (initEmitted) return;
  initEmitted = true;
  send({
    type: 'system',
    subtype: 'init',
    uuid: crypto.randomUUID(),
    session_id: sessionId,
    cwd: process.cwd(),
    model: 'claude-sonnet-4-6',
    permissionMode: 'default',
    tools: ['Bash', 'Read', 'Write'],
  });
}

function emitReply(text) {
  send({ type: 'system', subtype: 'session_state_changed', state: 'running', uuid: crypto.randomUUID(), session_id: sessionId });
  send({ type: 'stream_event', uuid: crypto.randomUUID(), session_id: sessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  send({ type: 'assistant', uuid: crypto.randomUUID(), session_id: sessionId, message: { id: 'msg_' + crypto.randomBytes(4).toString('hex'), role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text }] } });
  send({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 10, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 10 }, stop_reason: 'end_turn', uuid: crypto.randomUUID(), session_id: sessionId });
  send({ type: 'system', subtype: 'session_state_changed', state: 'idle', uuid: crypto.randomUUID(), session_id: sessionId });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.type === 'control_request') {
    const reqId = msg.request_id;
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            commands: [{ name: 'status', description: 'Show session status', argumentHint: '' }],
            models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Sonnet' }],
            account: { email: 'demo@example.com' },
            output_style: 'default',
            available_output_styles: ['default'],
          },
        },
      });
      return;
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: {} } });
    return;
  }

  if (msg.type === 'control_response' && pendingApproval) {
    const resp = msg.response || {};
    if (resp.request_id === pendingApproval.requestId) {
      const a = pendingApproval;
      pendingApproval = null;
      if (resp.response?.behavior === 'allow') {
        fs.writeFileSync(a.filePath, 'DEMO_APPROVED_CONTENT', 'utf8');
        send({ type: 'user', uuid: crypto.randomUUID(), session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: a.toolUseId, content: 'Wrote ' + a.filePath }] } });
        emitReply('WRITE_APPROVED:' + path.basename(a.filePath) + ':PID=' + process.pid);
      } else {
        emitReply('WRITE_DENIED:PID=' + process.pid);
      }
    }
    return;
  }

  if (msg.type === 'user') {
    ensureInit();
    const content = msg.message?.content;
    const text = (typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => b.text || '').join('\\n') : '').trim();
    if (text.startsWith('slow-tool:')) {
      const [, msStr, marker] = text.split(':');
      const delayMs = Number(msStr || '2000');
      const toolUseId = 'tu_' + crypto.randomBytes(4).toString('hex');
      send({ type: 'system', subtype: 'session_state_changed', state: 'running', uuid: crypto.randomUUID(), session_id: sessionId });
      send({ type: 'assistant', uuid: crypto.randomUUID(), session_id: sessionId, message: { id: 'msg_' + crypto.randomBytes(4).toString('hex'), role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'sleep ' + (delayMs / 1000) } }] } });
      setTimeout(() => {
        send({ type: 'user', uuid: crypto.randomUUID(), session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'TOOL_OUTPUT:' + marker }] } });
        emitReply('TOOL_DONE:' + marker + ':PID=' + process.pid);
      }, delayMs);
      return;
    }
    if (text.startsWith('need-approval:')) {
      const rel = text.slice('need-approval:'.length).trim() || 'demo-approved.txt';
      const filePath = path.isAbsolute(rel) ? rel : path.join(process.cwd(), rel);
      const toolUseId = 'tu_' + crypto.randomBytes(4).toString('hex');
      const requestId = 'demo_perm_' + crypto.randomBytes(4).toString('hex');
      send({ type: 'system', subtype: 'session_state_changed', state: 'requires_action', uuid: crypto.randomUUID(), session_id: sessionId });
      send({ type: 'assistant', uuid: crypto.randomUUID(), session_id: sessionId, message: { id: 'msg_' + crypto.randomBytes(4).toString('hex'), role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: toolUseId, name: 'Write', input: { file_path: filePath, content: 'DEMO_APPROVED_CONTENT' } }] } });
      pendingApproval = { requestId, toolUseId, filePath };
      send({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: filePath, content: 'DEMO_APPROVED_CONTENT' }, tool_use_id: toolUseId, decision_reason: 'Write demo file inside workspace' } });
      return;
    }
    emitReply('DEMO_REPLY:' + text + ':PID=' + process.pid);
  }
});
rl.on('close', () => process.exit(0));
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch {
      /* keep polling */
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function startServer(claudeBin) {
  const serverEntry = path.join(REPO_ROOT, 'apps/server/dist/server.js');
  const child = spawn(process.execPath, [serverEntry], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(PORT),
      POCKETAGENT_AUTH_TOKEN: TOKEN,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_WORKSPACE_ROOTS: wsDir,
      POCKETAGENT_HOLDER_SOCKET: holderSocket,
      POCKETAGENT_CLAUDE_BIN: claudeBin,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_BACKEND: 'direct',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

async function stopChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise((resolve) => child.once('exit', () => resolve()));
  child.kill(signal);
  await Promise.race([done, sleep(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([done, sleep(2_000)]);
  }
}

async function apiJson(cookie, method, urlPath, body) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      cookie,
      origin: BASE,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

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
    { headless: true },
    { headless: true, args: ['--no-sandbox'] },
    ...(discovered ? [{ headless: true, executablePath: discovered, args: ['--no-sandbox'] }] : []),
    { headless: true, channel: 'chrome' },
    { headless: true, executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] },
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

async function main() {
  const holderBin = resolveHolderBin();
  const fakeClaude = writeFakeClaude(binDir);

  heading('Start real pa-holder daemon + scratch PocketAgent server');
  const holderProc = spawn(holderBin, ['--socket', holderSocket, '--log-level', 'warn'], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  children.add(holderProc);
  await waitFor(() => fs.existsSync(holderSocket), 5_000, 'holder socket');
  ok('pa-holder listening', holderSocket);

  let serverProc = startServer(fakeClaude);
  await waitFor(async () => (await fetch(`${BASE}/health`)).ok, 15_000, 'server /health');
  ok('scratch PocketAgent server ready', BASE);

  const loginRes = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  });
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0];
  check(loginRes.ok && cookie.startsWith('pocketagent_sid='), 'authenticated API cookie acquired');

  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();

    heading('Sign in via Chrome and open a held Claude session');
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const tokenInput = page.locator('input[type="password"], input[placeholder*="token" i]').first();
    await tokenInput.waitFor({ state: 'visible', timeout: 10_000 });
    await tokenInput.fill(TOKEN);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForTimeout(500);

    const created = await apiJson(cookie, 'POST', '/api/sessions', {
      agent: 'claude',
      cwd: projectDir,
      transport: 'structured',
    });
    check(created.status === 201, 'created held Claude session', created.status === 201 ? created.json.id : JSON.stringify(created.json));
    const sessionId = created.json.id;
    await waitFor(async () => {
      const info = await apiJson(cookie, 'GET', `/api/sessions/${sessionId}`);
      return info.status === 200 && typeof info.json.pid === 'number' && info.json.pid > 0;
    }, 10_000, 'held session pid');
    const infoRes = await apiJson(cookie, 'GET', `/api/sessions/${sessionId}`);
    const origPid = infoRes.json.pid;
    check(infoRes.json.holderMode === 'held' && origPid > 0, 'session reported held mode + real PID', `pid=${origPid}`);

    await page.goto(`${BASE}/#/s/${sessionId}`, { waitUntil: 'domcontentloaded' });
    const heldChip = page.locator('[data-testid="session-holder-mode"]');
    await heldChip.waitFor({ state: 'visible', timeout: 10_000 });
    const heldModeAttr = await heldChip.getAttribute('data-holder-mode');
    const heldTooltip = (await heldChip.getAttribute('title')) ?? '';
    check(heldModeAttr === 'held' && heldTooltip.includes('keeps running across PocketAgent restarts'), 'UI header displays Held indicator & tooltip', heldTooltip);
    await page.screenshot({ path: path.join(shots, '01-held-session.png') });

    heading('Restart PocketAgent mid-turn and verify turn continues in Chrome on same PID');
    const composer = page.locator('textarea').first();
    await composer.fill('slow-tool:2200:DEMO_TURN_SURVIVED');
    await composer.press('Enter');
    await page.waitForTimeout(400);

    // Graceful restart of scratch server mid-turn
    await stopChild(serverProc, 'SIGTERM');
    check(isPidAlive(origPid), 'held Claude PID survived PA shutdown', `pid=${origPid}`);

    serverProc = startServer(fakeClaude);
    await waitFor(async () => (await fetch(`${BASE}/health`)).ok, 15_000, 'restarted server /health');
    ok('scratch server restarted mid-turn');

    // Wait for browser to reconnect and show the replayed turn completion
    await page.locator(`text=TOOL_DONE:DEMO_TURN_SURVIVED:PID=${origPid}`).waitFor({ state: 'visible', timeout: 15_000 });
    ok('browser shows mid-turn completion continuing on same PID', `pid=${origPid}`);
    await page.screenshot({ path: path.join(shots, '02-mid-turn-reattached.png') });

    heading('SIGKILL PocketAgent mid-approval and verify approval card reappears & succeeds in Chrome');
    await composer.fill('need-approval:demo-approved.txt');
    await composer.press('Enter');
    const allowBtn = page.getByRole('button', { name: /^allow once$/i }).first();
    await allowBtn.waitFor({ state: 'visible', timeout: 10_000 });
    ok('approval card appeared before crash');
    await page.screenshot({ path: path.join(shots, '03-approval-before-crash.png') });

    // Simulate hard crash (SIGKILL) while approval is parked!
    await stopChild(serverProc, 'SIGKILL');
    check(isPidAlive(origPid), 'held Claude PID survived PA SIGKILL', `pid=${origPid}`);

    serverProc = startServer(fakeClaude);
    await waitFor(async () => (await fetch(`${BASE}/health`)).ok, 15_000, 'restarted server after SIGKILL');
    ok('scratch server booted after SIGKILL');

    // Browser reconnects and re-raises the approval card!
    await allowBtn.waitFor({ state: 'visible', timeout: 15_000 });
    ok('approval card reappeared automatically in Chrome after SIGKILL');
    await page.screenshot({ path: path.join(shots, '04-approval-reraised.png') });

    await allowBtn.click();
    await page.locator(`text=WRITE_APPROVED:demo-approved.txt:PID=${origPid}`).waitFor({ state: 'visible', timeout: 15_000 });
    const fileOk = fs.existsSync(path.join(projectDir, 'demo-approved.txt'));
    check(fileOk, 'approved write landed on disk from same PID', `pid=${origPid}`);
    await page.screenshot({ path: path.join(shots, '05-approval-completed.png') });

    heading('Toggle setting OFF and verify Direct indicator & tooltip');
    const patchRes = await apiJson(cookie, 'PATCH', '/api/settings', { keepAgentsRunningAcrossRestarts: false });
    const settingOff =
      patchRes.json.settings?.keepAgentsRunningAcrossRestarts === false ||
      patchRes.json.keepAgentsRunningAcrossRestarts === false;
    check(patchRes.status === 200 && settingOff, 'Keep agents running across restarts toggled OFF');

    const directCreated = await apiJson(cookie, 'POST', '/api/sessions', {
      agent: 'claude',
      cwd: projectDir,
      transport: 'structured',
    });
    check(
      directCreated.status === 201 &&
        directCreated.json.holderMode === 'direct' &&
        directCreated.json.holderDirectReason === 'setting_disabled',
      'created direct session with setting_disabled reason',
    );
    await page.goto(`${BASE}/#/s/${directCreated.json.id}`, { waitUntil: 'domcontentloaded' });
    const directChip = page.locator('[data-testid="session-holder-mode"][data-holder-mode="direct"]');
    await directChip.waitFor({ state: 'visible', timeout: 10_000 });
    const directAttr = await directChip.getAttribute('data-holder-mode');
    const directTooltip = (await directChip.getAttribute('title')) ?? '';
    check(directAttr === 'direct' && directTooltip.includes('Keep agents running across restarts'), 'UI header displays Direct indicator & reason tooltip', directTooltip);
    await page.screenshot({ path: path.join(shots, '06-direct-session.png') });

    heading('Explicit Stop kills held process via holder');
    const delHeld = await apiJson(cookie, 'DELETE', `/api/sessions/${sessionId}`);
    check(delHeld.status === 200 || delHeld.status === 204, 'DELETE /api/sessions/:id succeeded', `status=${delHeld.status}`);
    await waitFor(() => !isPidAlive(origPid), 5_000, 'held PID terminated on Stop');
    ok('held Claude PID terminated on explicit Stop', `pid=${origPid}`);
  } finally {
    await browser.close();
    await stopChild(serverProc, 'SIGTERM');
    await stopChild(holderProc, 'SIGTERM');
  }

  if (keepShots) console.log(`\nScreenshots saved to: ${shots}`);
  if (failures > 0) {
    console.error(`\n❌ Demo finished with ${failures} failure(s).`);
    process.exit(1);
  }
  console.log('\n✅ All PA-290 session holder demo checks passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
