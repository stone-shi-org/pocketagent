#!/usr/bin/env node
/**
 * PA-293 end-to-end two-container Docker demo (`runner` + `server` from one image).
 *
 * Verifies every acceptance criterion against real Docker containers:
 *   1. Starts `runner` (pa-holder-runner on older tag) and `server`
 *      (`--network container:<runner>`, same $HOME / workspaces / socket volume / PUID+PGID).
 *   2. Starts a Claude structured session mid-turn AND a terminal (`shell`) session.
 *   3. Recreates ONLY the `server` container with a newer image tag:
 *      - server stages its image's `pa-holder` into `/run/pocketagent/bin/pa-holder-<version>`
 *        and upgrades the running holder in place via `execve`, keeping all children alive.
 *      - Claude session continues mid-turn on the EXACT SAME PID and finishes its turn.
 *      - Terminal session survives on the EXACT SAME PID and answers new commands.
 *      - Settings / `/api/hosts` reports `runnerImageVersion` and `runnerImageReleasesBehind`.
 *
 *   pnpm demo:docker-holder
 *
 * Environment:
 *   PA_HOLDER_DEMO_PORT=18788   host port published by `runner`
 *   PA_HOLDER_DEMO_KEEP=1       leave containers and temp dir behind on exit
 *   PA_SMOKE_SKIP_BUILD=1       reuse existing :latest tag (re-tagged for demo)
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@pocketagent/protocol';

const REPO = path.resolve(new URL('../../..', import.meta.url).pathname);
const IMAGE = process.env.PA_IMAGE ?? 'registry.shifamily.com/homestack/pocketagent-server';
const RUNNER = 'pocketagent-holder-demo-runner';
const SERVER = 'pocketagent-holder-demo-server';
const PORT = Number(process.env.PA_HOLDER_DEMO_PORT ?? 18788);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = randomBytes(32).toString('base64url');
const HOST_UID = process.getuid();
const HOST_GID = process.getgid();

const V1 = '9.9.1-demo';
const V3 = '9.9.3-demo';

let step = 0;
let failures = 0;
const ok = (label, detail = '') => console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
const bad = (label, detail = '') => {
  failures++;
  console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail));
const heading = (title) => console.log(`\n[${++step}] ${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} exited ${res.status}\n${res.stdout ?? ''}\n${res.stderr ?? ''}`,
    );
  }
  return (res.stdout ?? '').trim();
}

function tryRun(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return {
    status: res.status,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  };
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-docker-holder-')));
const dataDir = path.join(tmp, 'data');
const homeDir = path.join(tmp, 'home');
const runDir = path.join(tmp, 'run');
const workspace = path.join(tmp, 'workspace');

function cleanup() {
  if (process.env.PA_HOLDER_DEMO_KEEP === '1') {
    console.log(`\n(PA_HOLDER_DEMO_KEEP=1 — left ${RUNNER}, ${SERVER} and ${tmp} in place)`);
    return;
  }
  tryRun('docker', ['rm', '-f', SERVER, RUNNER]);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    tryRun('docker', [
      'run', '--rm',
      '--volume', `${path.dirname(tmp)}:/scratch`,
      '--entrypoint', 'rm',
      `${IMAGE}:${V1}`,
      '-rf', `/scratch/${path.basename(tmp)}`,
    ]);
  }
}
process.on('exit', cleanup);

console.log('PocketAgent two-container holder demo (PA-293)\n' + '='.repeat(60));
console.log(`  image      ${IMAGE} (${V1} -> ${V3})`);
console.log(`  host uid   ${HOST_UID}:${HOST_GID}`);
console.log(`  scratch    ${tmp}`);

heading('Build two tags of the same server image (older runner tag + newer server tag)');
if (process.env.PA_SMOKE_SKIP_BUILD === '1') {
  run('docker', ['tag', `${IMAGE}:latest`, `${IMAGE}:${V1}`]);
  run('docker', ['tag', `${IMAGE}:latest`, `${IMAGE}:${V3}`]);
  ok('reused :latest (PA_SMOKE_SKIP_BUILD=1)');
} else {
  run('docker/build.sh', [], {
    cwd: REPO,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, PA_VERSION: V1, PA_TAGS: V1 },
  });
  run('docker/build.sh', [], {
    cwd: REPO,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, PA_VERSION: V3, PA_TAGS: V3 },
  });
  ok('built two tags from the same Dockerfile', `${V1} and ${V3}`);
}

heading('Prepare shared volumes and deterministic Claude CLI fixture in $HOME/.local/bin/claude');
const turnTriggerFile = path.join(workspace, '.finish-claude-turn');
{
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.local', 'bin'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  fs.mkdirSync(workspace, { recursive: true });

  run('git', ['init', '--quiet', '--initial-branch=main'], { cwd: workspace });
  run('git', ['config', 'user.email', 'demo@example.invalid'], { cwd: workspace });
  run('git', ['config', 'user.name', 'Holder Demo'], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, 'README.md'), '# holder demo\n');
  run('git', ['add', '-A'], { cwd: workspace });
  run('git', ['commit', '--quiet', '-m', 'initial'], { cwd: workspace });

  // Deterministic fake Claude CLI speaking the Agent SDK NDJSON stream-json protocol.
  // Holds mid-turn until `turnTriggerFile` is created so we can recreate `server` mid-turn.
  const fakeClaude = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const crypto = require('node:crypto');

if (process.argv.includes('--version')) {
  console.log('2.9.0 (Claude Code)');
  process.exit(0);
}
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}

const sessionId = crypto.randomUUID();
const triggerPath = ${JSON.stringify(turnTriggerFile)};
const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [{ value: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', description: 'Demo' }],
          account: {},
        },
      },
    });
    send({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      cwd: process.cwd(),
      tools: [],
      mcp_servers: [],
      model: 'claude-sonnet-4-5',
      permissionMode: 'default',
    });
    return;
  }

  if (msg.type === 'user') {
    const startUuid = crypto.randomUUID();
    send({
      type: 'assistant',
      uuid: startUuid,
      session_id: sessionId,
      message: {
        id: 'msg_' + startUuid.slice(0, 8),
        role: 'assistant',
        type: 'message',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'MID_TURN_STARTED_PID=' + process.pid }],
      },
    });

    // Hold mid-turn until the demo script creates triggerPath after server recreate!
    const poll = setInterval(() => {
      if (!fs.existsSync(triggerPath)) return;
      clearInterval(poll);
      const doneUuid = crypto.randomUUID();
      send({
        type: 'assistant',
        uuid: doneUuid,
        session_id: sessionId,
        message: {
          id: 'msg_' + doneUuid.slice(0, 8),
          role: 'assistant',
          type: 'message',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'MID_TURN_COMPLETED_PID=' + process.pid }],
        },
      });
      send({
        type: 'result',
        subtype: 'success',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
        is_error: false,
        duration_ms: 100,
        num_turns: 1,
        result: 'MID_TURN_COMPLETED_PID=' + process.pid,
      });
    }, 100);
  }
});
`;
  const fakeClaudePath = path.join(homeDir, '.local', 'bin', 'claude');
  fs.writeFileSync(fakeClaudePath, fakeClaude, { mode: 0o755 });
  ok('volumes and fake Claude CLI prepared', fakeClaudePath);
}

heading('Start runner container (older tag, compat holder v0.1.0)');
{
  tryRun('docker', ['rm', '-f', SERVER, RUNNER]);
  run('docker', [
    'run', '--detach', '--name', RUNNER,
    '--publish', `127.0.0.1:${PORT}:8787`,
    '--env', `PUID=${HOST_UID}`,
    '--env', `PGID=${HOST_GID}`,
    '--env', 'POCKETAGENT_HOLDER_SOCKET=/run/pocketagent/holder.sock',
    '--volume', `${homeDir}:/home/pocketagent`,
    '--volume', `${workspace}:${workspace}`,
    '--volume', `${runDir}:/run/pocketagent`,
    `${IMAGE}:${V1}`,
    '/usr/local/bin/pa-holder-runner',
    '--socket', '/run/pocketagent/holder.sock',
    '--compat-version', '0.1.0',
  ]);
  const sockPath = path.join(runDir, 'holder.sock');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !fs.existsSync(sockPath)) await sleep(100);
  check(fs.existsSync(sockPath), 'runner bound /run/pocketagent/holder.sock');
}

function startServerContainer(tag, extraEnv = []) {
  tryRun('docker', ['rm', '-f', SERVER]);
  run('docker', [
    'run', '--detach', '--name', SERVER,
    '--network', `container:${RUNNER}`,
    '--env', `POCKETAGENT_AUTH_TOKEN=${TOKEN}`,
    '--env', `POCKETAGENT_WORKSPACE_ROOTS=${workspace}`,
    '--env', 'POCKETAGENT_COOKIE_SECURE=false',
    '--env', 'POCKETAGENT_BACKEND=direct',
    '--env', 'POCKETAGENT_HOLDER_SOCKET=/run/pocketagent/holder.sock',
    '--env', 'POCKETAGENT_HOLDER_TERMINALS=true',
    '--env', `PUID=${HOST_UID}`,
    '--env', `PGID=${HOST_GID}`,
    ...extraEnv.flatMap((e) => ['--env', e]),
    '--volume', `${dataDir}:/data`,
    '--volume', `${homeDir}:/home/pocketagent`,
    '--volume', `${workspace}:${workspace}`,
    '--volume', `${runDir}:/run/pocketagent`,
    `${IMAGE}:${tag}`,
  ]);
}

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return await res.json();
    } catch {
      // booting
    }
    if (tryRun('docker', ['inspect', '-f', '{{.State.Running}}', SERVER]).stdout !== 'true') {
      const logs = tryRun('docker', ['logs', SERVER]);
      throw new Error(`server container exited\n${logs.stdout}\n${logs.stderr}`);
    }
    await sleep(300);
  }
  return null;
}

let cookie = '';
async function call(pathname, init = {}) {
  const res = await fetch(BASE + pathname, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...init.headers,
    },
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

function openWs() {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/api/ws?v=${PROTOCOL_VERSION}`, {
    headers: { cookie },
  });
  const state = { output: '', events: [], messages: [] };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    state.messages.push(m);
    if (m.type === 'attached') {
      if (m.replay?.data) state.output += m.replay.data;
      if (Array.isArray(m.agentReplay?.events)) state.events.push(...m.agentReplay.events);
    } else if (m.type === 'output') {
      state.output += m.data;
    } else if (m.type === 'agent_event' && m.event) {
      state.events.push(m.event);
    }
  });
  return {
    ready: new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }),
    state,
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor: async (pred, timeout = 20_000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (pred(state)) return true;
        await sleep(50);
      }
      return false;
    },
    close: () => new Promise((r) => (ws.once('close', r), ws.close(), setTimeout(r, 400))),
  };
}

heading('Start server container #1 (same V1 tag, deferring holder upgrade until recreate)');
{
  // Point shipped bin to /nonexistent on server #1 so runner stays on compat 0.1.0
  // until server #2 (V3) boots and performs the live volume upgrade with children running!
  startServerContainer(V1, ['POCKETAGENT_HOLDER_SHIPPED_BIN=/nonexistent-skip-v1']);
  const h = await waitForHealth();
  check(h?.status === 'ok', 'server #1 healthy via runner network namespace', `v${h?.version}`);
  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ token: TOKEN }) });
  check(login.status === 200, 'logged in to server #1');
  const hosts = (await call('/api/hosts')).body?.hosts?.[0];
  check(hosts?.holder?.reachable === true && hosts?.holder?.version === '0.1.0', 'holder connected on compat 0.1.0');
  check(hosts?.holder?.supportsPty === true, 'holder advertises protocol v3 PTY support');
}

let claudeSessionId;
let claudePidBefore;
let termSessionId;
let termPidBefore;

heading('Start a Claude structured session mid-turn + a held terminal session');
{
  // 1. Claude session mid-turn
  const cRes = await call('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ agent: 'claude', transport: 'structured', cwd: workspace }),
  });
  claudeSessionId = cRes.body?.id;
  claudePidBefore = cRes.body?.pid;
  check(
    cRes.status === 201 && cRes.body?.holderMode === 'held' && typeof claudePidBefore === 'number',
    'Claude structured session spawned in runner (held)',
    `id=${claudeSessionId} pid=${claudePidBefore}`,
  );

  const cSock = openWs();
  await cSock.ready;
  cSock.send({ type: 'attach', sessionId: claudeSessionId, afterSeq: 0 });
  await cSock.waitFor((s) => s.messages.some((m) => m.type === 'attached'));
  cSock.send({ type: 'prompt', sessionId: claudeSessionId, text: 'hold mid-turn across server recreate' });
  const sawMid = await cSock.waitFor((s) =>
    s.events.some((e) => JSON.stringify(e).includes(`MID_TURN_STARTED_PID=${claudePidBefore}`)),
  );
  check(sawMid, 'Claude session is mid-turn and emitting output before recreate');
  await cSock.close();

  // 2. Terminal session via holder PTY mode
  const tRes = await call('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ agent: 'shell', cwd: workspace, cols: 90, rows: 26 }),
  });
  termSessionId = tRes.body?.id;
  termPidBefore = tRes.body?.pid;
  check(
    tRes.status === 201 && tRes.body?.backend === 'holder' && tRes.body?.holderMode === 'held',
    'terminal session spawned in runner via holder PTY mode',
    `id=${termSessionId} pid=${termPidBefore}`,
  );

  const tSock = openWs();
  await tSock.ready;
  tSock.send({ type: 'attach', sessionId: termSessionId, afterSeq: 0 });
  await tSock.waitFor((s) => s.messages.some((m) => m.type === 'attached'));
  tSock.send({ type: 'input', sessionId: termSessionId, data: 'echo TERM-BEFORE-RECREATE\n' });
  const gotTerm = await tSock.waitFor((s) => (s.output.match(/TERM-BEFORE-RECREATE/g) ?? []).length >= 2);
  check(gotTerm, 'terminal session interactive before recreate');
  await tSock.close();
}

heading('Recreate ONLY the server container with newer tag (V3) — triggers volume holder upgrade & reattach');
{
  run('docker', ['stop', '--time', '20', SERVER]);
  run('docker', ['rm', '-f', SERVER]);
  startServerContainer(V3);
  cookie = '';
  const h2 = await waitForHealth();
  check(h2?.status === 'ok', 'server #2 healthy', `v${h2?.version}`);
  if (process.env.PA_SMOKE_SKIP_BUILD !== '1') {
    check(h2?.version === V3, 'server #2 is running the new image tag', h2?.version);
  }

  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ token: TOKEN }) });
  check(login.status === 200, 'logged in to server #2');

  // Verify holder upgraded in place via socket volume keeping both live children!
  const stagedFiles = fs.existsSync(path.join(runDir, 'bin'))
    ? fs.readdirSync(path.join(runDir, 'bin')).filter((f) => f.startsWith('pa-holder-'))
    : [];
  check(stagedFiles.length > 0, 'server staged holder binary in socket volume', stagedFiles.join(', '));
  if (stagedFiles.length > 0) {
    const st = fs.lstatSync(path.join(runDir, 'bin', stagedFiles[0]));
    check(st.isFile() && !st.isSymbolicLink() && (st.mode & 0o022) === 0, 'staged holder is regular file, non-group/world-writable');
  }

  const host = (await call('/api/hosts')).body?.hosts?.[0];
  check(
    host?.holder?.version !== '0.1.0' && host?.holder?.upgrade?.lastUpgrade?.method === 'in_place',
    'pa-holder upgraded in place via socket volume',
    `${host?.holder?.upgrade?.lastUpgrade?.fromVersion} -> ${host?.holder?.version}, kept=${host?.holder?.upgrade?.lastUpgrade?.processesKept}`,
  );
  check(
    (host?.holder?.upgrade?.lastUpgrade?.processesKept ?? 0) >= 2,
    'in-place holder upgrade kept both Claude and terminal children alive',
    `processesKept=${host?.holder?.upgrade?.lastUpgrade?.processesKept}`,
  );
  if (process.env.PA_SMOKE_SKIP_BUILD !== '1') {
    check(
      host?.holder?.runnerImageVersion === V1 && host?.holder?.runnerImageReleasesBehind === 2,
      'Settings/HostInfo reports runner image 2 releases behind',
      `runner=${host?.holder?.runnerImageVersion} behind=${host?.holder?.runnerImageReleasesBehind}`,
    );
  }
}

heading('Verify mid-turn Claude session & terminal session survived on the EXACT SAME PIDs');
{
  const sessions = (await call('/api/sessions')).body?.sessions ?? [];
  const claudeRow = sessions.find((s) => s.id === claudeSessionId);
  const termRow = sessions.find((s) => s.id === termSessionId);

  check(
    claudeRow?.status === 'running' && claudeRow?.pid === claudePidBefore,
    'Claude session survived server recreate on the EXACT SAME PID',
    `pid=${claudeRow?.pid} (was ${claudePidBefore})`,
  );
  check(
    termRow?.status === 'running' && termRow?.pid === termPidBefore,
    'terminal session survived server recreate on the EXACT SAME PID',
    `pid=${termRow?.pid} (was ${termPidBefore})`,
  );

  // Let the mid-turn Claude session finish and verify the completion arrives on the same PID!
  const cSock = openWs();
  await cSock.ready;
  cSock.send({ type: 'attach', sessionId: claudeSessionId, afterSeq: 0 });
  await cSock.waitFor((s) => s.messages.some((m) => m.type === 'attached'));
  fs.writeFileSync(turnTriggerFile, 'finish\n');
  const finished = await cSock.waitFor((s) =>
    s.events.some((e) => JSON.stringify(e).includes(`MID_TURN_COMPLETED_PID=${claudePidBefore}`)),
  );
  check(finished, 'mid-turn Claude session completed cleanly after server recreate on same PID');
  await cSock.close();

  // Send a new command to the surviving terminal session!
  const tSock = openWs();
  await tSock.ready;
  tSock.send({ type: 'attach', sessionId: termSessionId, afterSeq: 0 });
  await tSock.waitFor((s) => s.messages.some((m) => m.type === 'attached'));
  check(tSock.state.output.includes('TERM-BEFORE-RECREATE'), 'terminal replay preserved pre-recreate scrollback');
  tSock.send({ type: 'input', sessionId: termSessionId, data: 'echo TERM-AFTER-RECREATE\n' });
  const gotAfter = await tSock.waitFor((s) => (s.output.match(/TERM-AFTER-RECREATE/g) ?? []).length >= 2);
  check(gotAfter, 'surviving terminal session executes new commands after recreate');
  await tSock.close();
}

console.log('\n' + '='.repeat(60));
if (failures > 0) {
  console.log(`${failures} check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log('All PA-293 two-container holder checks passed.');
}
