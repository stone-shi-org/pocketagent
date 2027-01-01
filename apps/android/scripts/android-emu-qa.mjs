#!/usr/bin/env node
/**
 * Automated android-emu Visual & UI QA Suite for PocketAgent Android (PA-391 + PA-410).
 *
 * Dependency-free Node ESM script (ZERO `package.json` under `apps/android/`).
 *
 * Drives throwaway scratch-server fixtures (fake-claude structured chat, raw PTY
 * shell, and Notes vault) across Android emulators on homesrv:
 *   - `pixel`  (emulator-5554, Phone — compact floating bottom pill dock)
 *   - `fold`   (emulator-5556, Foldable — closed -> open rail -> half tabletop split)
 *   - `tablet` (emulator-5558, Tablet — expanded persistent NavigationRail)
 *
 * Uses `android layout`, `android screen capture`, `android-emu`, and `adb` to verify:
 *   1. Pixel & contrast invariants (`#ffffff` light structured `AgentPage` vs `#0b0e13`
 *      dark `.terminal-page--pty`, zero Notes floating selection bar / bottom dock overlap).
 *   2. Non-empty bounding-box overlap regression assertions across `Return to Native Home` pill,
 *      `NativeBottomDock`, `NavigationRail` / `DesktopWindowHeaderBar`, and `TabletopControlDeck`
 *      vs WebView panes, tab strips, detached sidebars, and Notes selection bars.
 *   3. Adaptive layout transitions (Phone bottom pill -> Tablet/Open-Fold NavigationRail
 *      -> Half-Fold Tabletop Split).
 *   4. Diagnostics secret-leak scanning (zero cookies, bearer tokens, auth tokens, PEM keys,
 *      or user prompts in Diagnostics UI / exported summary).
 *   5. Deterministic JSON + PNG report written under gitignored `apps/android/build/qa-report/`.
 *
 * Usage:
 *   node apps/android/scripts/android-emu-qa.mjs [run] [--devices=pixel,fold,tablet] [--skip-build] [--keep-emulators] [--report-dir=...]
 *   node apps/android/scripts/android-emu-qa.mjs start-server [--port=0] [--report-dir=...]
 *   node apps/android/scripts/android-emu-qa.mjs inspect-png <file.png> --expect=<light-chat|dark-terminal|light-notes|lock-screen>
 *   node apps/android/scripts/android-emu-qa.mjs check-leaks --token=<token> [--prompt=<str>] [--text=<str> | --text-file=<path>]
 *   node apps/android/scripts/android-emu-qa.mjs check-overlaps (--self-test | --layout=<layout.json> [--mode=all] [--device=...] [--posture=...])
 *   node apps/android/scripts/android-emu-qa.mjs check-tablet-wide (--self-test | --layout=<layout.json> | [--devices=tablet,fold,pixel] [--skip-build] [--keep-emulators] [--expect-tablet-default-on])
 *   node apps/android/scripts/android-emu-qa.mjs write-report --input=<results.json> [--output=...]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const ANDROID_ROOT = path.join(REPO_ROOT, 'apps/android');
const DEFAULT_REPORT_DIR = path.join(ANDROID_ROOT, 'build/qa-report');
const DEFAULT_APK_PATH = path.join(ANDROID_ROOT, 'app/build/outputs/apk/debug/app-debug.apk');
const APP_PACKAGE = 'com.shifamily.pocketagent';

const DEVICE_SERIALS = {
  pixel: 'emulator-5554',
  fold: 'emulator-5556',
  tablet: 'emulator-5558',
};

const SEEDED_PROMPT_SENTINEL =
  'PA391_UNIQUE_PROMPT_CANARY: Verify light #ffffff structured chat surface, inline code contrast, and zero secret leaks.';

// ---------------------------------------------------------------------------
// CLI Argument Parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'run';
  const positionals = [];
  const flags = {};
  for (let i = args[0] === command ? 1 : 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, positionals, flags };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logStep(msg) {
  console.log(`[android-emu-qa] ${msg}`);
}

// ---------------------------------------------------------------------------
// Container / Host IP Detection (emulators on homesrv cannot dial localhost)
// ---------------------------------------------------------------------------

function detectReachableIP() {
  try {
    const out = execFileSync('hostname', ['-i'], { encoding: 'utf8', timeout: 2000 }).trim();
    const first = out.split(/\s+/).find((ip) => ip && !ip.startsWith('127.') && !ip.includes(':'));
    if (first) return first;
  } catch {
    // Fall back to os.networkInterfaces().
  }
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address;
      }
    }
  }
  return '127.0.0.1';
}

// ---------------------------------------------------------------------------
// Fake Structured Claude CLI (deterministic, zero external API keys)
// ---------------------------------------------------------------------------

function writeFakeClaudeCLI(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, 'fake-claude.mjs');
  const replyMarkdown = [
    'Verified structured chat rendering in `html.android-native` with `#ffffff` light surface and `PocketWebView` bridge active.',
    '',
    '```kotlin',
    'fun verifySurfaceContrast(bgHex: String): Boolean {',
    '    return bgHex.equals("#ffffff", ignoreCase = true)',
    '}',
    '```',
    '',
    'Paragraph 1: Checking light-mode readability across `.agent-page`, `.topbar`, `.turn-header.pinned`, inline `<code>` spans, and `PromptBox`.',
    '',
    'Paragraph 2: Confirming `#0b0e13` dark console styles remain strictly scoped to `#root > .terminal-page.terminal-page--pty`.',
    '',
    'Paragraph 3: Verifying compact Bottom Pill collapses in Chat/Terminal and adapts to NavigationRail on open foldables and tablets.',
    '',
    'Paragraph 4: End of deterministic PA-391 Android visual QA transcript.',
  ].join('\n');

  const source = `#!/usr/bin/env node
import crypto from 'node:crypto';
import readline from 'node:readline';

const sessionId = crypto.randomUUID();
const REPLY = ${JSON.stringify(replyMarkdown)};
let initEmitted = false;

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
    tools: ['Bash', 'Read'],
  });
}

function emitReply(text) {
  send({ type: 'system', subtype: 'session_state_changed', state: 'running', uuid: crypto.randomUUID(), session_id: sessionId });
  send({ type: 'stream_event', uuid: crypto.randomUUID(), session_id: sessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  send({ type: 'assistant', uuid: crypto.randomUUID(), session_id: sessionId, message: { id: 'msg_' + crypto.randomBytes(4).toString('hex'), role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text }] } });
  send({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 14, total_cost_usd: 0.001, usage: { input_tokens: 16, output_tokens: 52 }, stop_reason: 'end_turn', uuid: crypto.randomUUID(), session_id: sessionId });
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
            commands: [{ name: 'status', description: 'Show status', argumentHint: '' }],
            models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Sonnet' }],
            account: { email: 'qa@example.com' },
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

  if (msg.type === 'user') {
    ensureInit();
    emitReply(REPLY);
  }
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

// ---------------------------------------------------------------------------
// Throwaway Scratch Server Lifecycle + Fixture Seeding (Chat + PTY + Notes)
// ---------------------------------------------------------------------------

function resolveBuiltServerRoot(overrideRoot) {
  let serverRoot = overrideRoot ? path.resolve(overrideRoot) : REPO_ROOT;
  let serverEntry = path.join(serverRoot, 'apps/server/dist/server.js');
  if (!fs.existsSync(serverEntry) && !overrideRoot) {
    try {
      const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 2000,
      }).trim();
      const commonRoot = path.resolve(REPO_ROOT, commonDir, '..');
      const candidate = path.join(commonRoot, 'apps/server/dist/server.js');
      if (fs.existsSync(candidate)) {
        serverRoot = commonRoot;
        serverEntry = candidate;
      }
    } catch {
      // Ignore git worktree lookup errors.
    }
  }
  if (!fs.existsSync(serverEntry)) {
    throw new Error(
      `Built server not found at ${serverEntry}. Run \`pnpm build\` first or pass --server-root=<path>.`
    );
  }
  return { serverRoot, serverEntry };
}

async function waitForHealth(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        const body = await res.json();
        if (body?.status === 'ok') return body;
      }
    } catch {
      // Still starting.
    }
    await sleep(200);
  }
  throw new Error(`Scratch server did not become healthy at ${url}/health within ${timeoutMs}ms`);
}

async function seedScratchFixtures(localBaseUrl, token, workspaceDir, notesParentDir) {
  const loginRes = await fetch(`${localBaseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (!loginRes.ok) {
    throw new Error(`Scratch server login failed: HTTP ${loginRes.status}`);
  }
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookieHeader = setCookie.split(';')[0];
  if (!cookieHeader.includes('pocketagent_sid=')) {
    throw new Error(`Expected pocketagent_sid cookie on login, got: ${setCookie}`);
  }

  const api = async (method, urlPath, body) => {
    const res = await fetch(`${localBaseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw new Error(`${method} ${urlPath} failed (${res.status}): ${text}`);
    }
    return json;
  };

  // 1. Seed raw PTY shell session (`.terminal-page--pty`, dark `#0b0e13`)
  const ptySession = await api('POST', '/api/sessions', {
    agent: 'shell',
    transport: 'terminal',
    cwd: workspaceDir,
  });

  // 2. Seed two structured fake-claude chat sessions (`AgentPage`, light `#ffffff`) so multi-tab
  //    wide-tablet flows (PA-454) can open 2+ concurrent session tabs cleanly.
  const structuredSession = await api('POST', '/api/sessions', {
    agent: 'claude',
    transport: 'structured',
    cwd: workspaceDir,
  });
  const structuredSession2 = await api('POST', '/api/sessions', {
    agent: 'claude',
    transport: 'structured',
    cwd: workspaceDir,
  });

  // 3. Seed Notes vault + Markdown note with selectable body & checklists
  const vault = await api('POST', '/api/notes/vaults', {
    mode: 'new',
    name: 'QA Notes Vault',
    parentDir: notesParentDir,
    folderName: 'qa-notes-vault',
  });
  const notePath = 'QA-Note.md';
  const noteMarkdown = [
    '# Android Visual QA Note',
    '',
    'This seeded Markdown note verifies light Notes readability and zero overlap between the Notes floating selection bar and the native Material 3 bottom dock.',
    '',
    '## Selection & Annotation Target',
    '',
    'Select any sentence in this paragraph to inspect floating selection bar clearance above the bottom dock on compact phones and closed foldables.',
    '',
    '- [ ] Confirm light `#ffffff` structured chat surface',
    '- [ ] Confirm dark `#0b0e13` PTY terminal surface',
    '- [x] Confirm zero secret leaks in Diagnostics',
    '',
    'Additional scrollable body paragraph one for layout verification across Pixel, Fold, and Tablet form factors.',
    '',
    'Additional scrollable body paragraph two ensuring generous vertical reading area.',
  ].join('\n');

  await api('POST', `/api/notes/vaults/${encodeURIComponent(vault.id)}/note`, {
    path: notePath,
    content: noteMarkdown,
  });

  // 4. Send a prompt over a dedicated WebSocket so the structured session has a completed turn.
  const wsUrl = `${localBaseUrl.replace(/^http/, 'ws')}/api/ws?v=21`;
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookieHeader } });
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('Timed out waiting for structured QA fixture reply'));
    }, 15_000);

    let sentPrompt = false;
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'attach', sessionId: structuredSession.id }));
    });
    ws.addEventListener('message', (ev) => {
      let frame;
      try {
        frame = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (!sentPrompt && (frame.type === 'attached' || frame.type === 'session_state')) {
        sentPrompt = true;
        ws.send(
          JSON.stringify({
            type: 'prompt',
            sessionId: structuredSession.id,
            text: SEEDED_PROMPT_SENTINEL,
          })
        );
      }
      if (
        (frame.type === 'agent_event' && frame.event?.kind === 'turn_complete') ||
        (frame.type === 'agent_events' &&
          Array.isArray(frame.events) &&
          frame.events.some((e) => e.kind === 'turn_complete'))
      ) {
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // ignore
        }
        resolve();
      }
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket fixture seeding failed: ${err?.message || 'error'}`));
    });
  });

  // 5. Prime the PTY shell session on its own WebSocket so xterm displays visible bright text.
  await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookieHeader } });
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve();
    }, 2000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'attach', sessionId: ptySession.id }));
      setTimeout(() => {
        try {
          ws.send(JSON.stringify({ type: 'input', sessionId: ptySession.id, data: 'echo PA391_PTY_READY\r' }));
        } catch {
          // ignore
        }
        setTimeout(() => {
          clearTimeout(timer);
          try {
            ws.close();
          } catch {
            // ignore
          }
          resolve();
        }, 400);
      }, 300);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  return {
    structuredSessionId: structuredSession.id,
    structuredSessionId2: structuredSession2.id,
    ptySessionId: ptySession.id,
    notesVaultId: vault.id,
    notesNotePath: notePath,
  };
}

async function startThrowawayServer({ reportDir, port = 0, serverRootOverride }) {
  fs.mkdirSync(reportDir, { recursive: true });
  const { serverRoot, serverEntry } = resolveBuiltServerRoot(serverRootOverride);

  // Strictly outside every workspace root!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-android-emu-qa-'));
  const dataDir = path.join(tmpRoot, 'data');
  const workspaceDir = path.join(tmpRoot, 'workspace', 'qa-demo-repo');
  const notesParentDir = path.join(tmpRoot, 'notes-vaults');
  const binDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(notesParentDir, { recursive: true });

  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# PocketAgent Android QA Fixture\n\nInitial commit.\n');
  execFileSync('git', ['init', '-q'], { cwd: workspaceDir });
  execFileSync('git', ['config', 'user.email', 'qa@example.com'], { cwd: workspaceDir });
  execFileSync('git', ['config', 'user.name', 'QA Bot'], { cwd: workspaceDir });
  execFileSync('git', ['add', 'README.md'], { cwd: workspaceDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspaceDir });

  const fakeClaudeBin = writeFakeClaudeCLI(binDir);
  const token = `paqa_${crypto.randomBytes(18).toString('hex')}`;
  const requestedPort = Number(port) || 18700 + Math.floor(Math.random() * 900);
  const hostIP = detectReachableIP();

  const child = spawn(process.execPath, [serverEntry], {
    cwd: serverRoot,
    env: {
      ...process.env,
      HOST: '0.0.0.0',
      PORT: String(requestedPort),
      POCKETAGENT_AUTH_TOKEN: token,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_WORKSPACE_ROOTS: path.join(tmpRoot, 'workspace'),
      POCKETAGENT_NOTES_VAULTS_DIR: notesParentDir,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_CLAUDE_BIN: fakeClaudeBin,
      POCKETAGENT_MDNS_ADVERTISE: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const serverLogPath = path.join(reportDir, 'scratch-server.log');
  const logStream = fs.createWriteStream(serverLogPath, { flags: 'w' });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);

  let cleaned = false;
  const stop = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (child.pid && !child.killed) {
        process.kill(child.pid, 'SIGTERM');
      }
    } catch {
      // Already exited.
    }
    try {
      logStream.end();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  const localUrl = `http://127.0.0.1:${requestedPort}`;
  const baseUrl = `http://${hostIP}:${requestedPort}`;

  try {
    const health = await waitForHealth(localUrl);
    if (baseUrl !== localUrl) {
      await waitForHealth(baseUrl, 5000);
    }
    const fixtures = await seedScratchFixtures(localUrl, token, workspaceDir, notesParentDir);
    const info = {
      pid: process.pid,
      serverPid: child.pid,
      port: requestedPort,
      hostIP,
      baseUrl,
      localUrl,
      token,
      health,
      dataDir,
      workspaceDir,
      notesParentDir,
      structuredSessionId: fixtures.structuredSessionId,
      structuredSessionId2: fixtures.structuredSessionId2,
      ptySessionId: fixtures.ptySessionId,
      notesVaultId: fixtures.notesVaultId,
      notesNotePath: fixtures.notesNotePath,
      routes: {
        home: '#/',
        agents: '#/agents',
        structuredChat: `#/s/${fixtures.structuredSessionId}`,
        structuredChat2: `#/s/${fixtures.structuredSessionId2}`,
        ptyTerminal: `#/s/${fixtures.ptySessionId}`,
        notesVault: `#/notes/${fixtures.notesVaultId}/${fixtures.notesNotePath}`,
      },
    };
    const stateFile = path.join(reportDir, 'scratch-server.json');
    fs.writeFileSync(stateFile, JSON.stringify(info, null, 2));
    return { info, stateFile, stop };
  } catch (err) {
    stop();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Zero-Dependency 8-bit PNG Decoder & Pixel / Contrast Inspector
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePNG(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) throw new Error(`Not a valid PNG file: ${filePath}`);
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}) in ${filePath}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);

  let inOff = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inOff++];
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[inOff++];
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const b = y > 0 ? pixels[prevOut + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[prevOut + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(a, b, c)) & 0xff;
      pixels[rowOut + x] = recon;
    }
  }

  return { width, height, bpp, pixels };
}

function sampleRegionStats(png, x0Pct, y0Pct, x1Pct, y1Pct) {
  const x0 = Math.max(0, Math.floor(png.width * x0Pct));
  const x1 = Math.min(png.width, Math.floor(png.width * x1Pct));
  const y0 = Math.max(0, Math.floor(png.height * y0Pct));
  const y1 = Math.min(png.height, Math.floor(png.height * y1Pct));
  const stepX = Math.max(1, Math.floor((x1 - x0) / 80));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 80));

  let count = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLum = 0;
  let darkCount = 0;
  let lightCount = 0;
  let pureWhiteCount = 0;
  let consoleDarkCount = 0;
  let brightTextPixels = 0;
  let darkTextPixels = 0;

  for (let y = y0; y < y1; y += stepY) {
    for (let x = x0; x < x1; x += stepX) {
      const idx = (y * png.width + x) * png.bpp;
      const r = png.pixels[idx];
      const g = png.pixels[idx + 1];
      const b = png.pixels[idx + 2];
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      sumR += r;
      sumG += g;
      sumB += b;
      sumLum += lum;
      if (lum <= 0.12) darkCount++;
      if (lum >= 0.85) lightCount++;
      if (r >= 245 && g >= 245 && b >= 245) pureWhiteCount++;
      if (Math.abs(r - 0x0b) <= 20 && Math.abs(g - 0x0e) <= 20 && Math.abs(b - 0x13) <= 22) {
        consoleDarkCount++;
      }
      if (lum >= 0.65) brightTextPixels++;
      if (lum <= 0.40) darkTextPixels++;
      count++;
    }
  }

  if (count === 0) {
    return {
      count: 0,
      meanHex: '#000000',
      meanLuminance: 0,
      darkPct: 0,
      lightPct: 0,
      pureWhitePct: 0,
      consoleDarkPct: 0,
      brightTextPixels: 0,
      darkTextPixels: 0,
    };
  }
  const meanR = Math.round(sumR / count);
  const meanG = Math.round(sumG / count);
  const meanB = Math.round(sumB / count);
  const meanHex = '#' + [meanR, meanG, meanB].map((v) => v.toString(16).padStart(2, '0')).join('');
  return {
    count,
    meanHex,
    meanLuminance: Number((sumLum / count).toFixed(3)),
    darkPct: Number(((darkCount / count) * 100).toFixed(1)),
    lightPct: Number(((lightCount / count) * 100).toFixed(1)),
    pureWhitePct: Number(((pureWhiteCount / count) * 100).toFixed(1)),
    consoleDarkPct: Number(((consoleDarkCount / count) * 100).toFixed(1)),
    brightTextPixels,
    darkTextPixels,
  };
}

function inspectPNG(filePath, expect) {
  const png = decodePNG(filePath);
  const statusBar = sampleRegionStats(png, 0.05, 0.005, 0.95, 0.035);
  const topBar = sampleRegionStats(png, 0.12, 0.055, 0.88, 0.12);
  // Sample the primary content pane (offset slightly right on wide screens where NavigationRail/sidebar sit on the left)
  const contentX0 = png.width > png.height ? 0.28 : 0.10;
  const center = sampleRegionStats(png, contentX0, 0.22, 0.92, 0.78);
  const bottom = sampleRegionStats(png, contentX0, 0.82, 0.92, 0.95);

  let passed = true;
  const assertions = {};

  if (expect === 'light-chat') {
    // Fenced syntax-highlighted code blocks intentionally render dark cards inside #ffffff AgentPage,
    // so verify light page dominance across both center and lower viewport while rejecting any #0b0e13 bleed.
    assertions.centerIsLight = center.meanLuminance >= 0.65 && center.lightPct >= 55;
    assertions.bottomIsLight = bottom.meanLuminance >= 0.80 && bottom.lightPct >= 80 && bottom.consoleDarkPct < 10;
    assertions.hasPureWhiteSurface = center.pureWhitePct >= 25 && bottom.pureWhitePct >= 50;
    assertions.noDarkConsoleBleed = center.consoleDarkPct < 40 && bottom.consoleDarkPct < 10;
    assertions.topIsLight = topBar.meanLuminance >= 0.70;
    assertions.readableDarkInkContrast = center.darkTextPixels > 0;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'dark-terminal') {
    // Wide tablets/desktop shell may render dark xterm canvas inside a split pane while single-column
    // phones/foldables render full-bleed #0b0e13.
    assertions.centerIsDark0b0e13 = center.meanLuminance <= 0.22 && center.darkPct >= 50;
    assertions.matchesConsolePalette = center.consoleDarkPct >= 35 || center.darkPct >= 65;
    assertions.readableBrightTerminalGlyphs = center.brightTextPixels > 0 || statusBar.brightTextPixels > 0;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'light-notes') {
    assertions.centerIsLight = center.meanLuminance >= 0.72 && center.lightPct >= 45;
    assertions.topIsLight = topBar.meanLuminance >= 0.70;
    assertions.noDarkConsoleBleed = center.darkPct < 25;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'lock-screen') {
    assertions.fullViewportCoveredLight =
      topBar.meanLuminance >= 0.78 && center.meanLuminance >= 0.75 && bottom.meanLuminance >= 0.78;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'light-tablet') {
    assertions.topBarIsLight = topBar.meanLuminance >= 0.72;
    assertions.centerIsLight = center.meanLuminance >= 0.65 && center.lightPct >= 50;
    assertions.bottomIsLight = bottom.meanLuminance >= 0.65;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'dark-tablet') {
    assertions.topBarIsDark = topBar.meanLuminance <= 0.30;
    assertions.centerIsDark = center.meanLuminance <= 0.30 && center.darkPct >= 45;
    assertions.bottomIsDark = bottom.meanLuminance <= 0.32;
    passed = Object.values(assertions).every(Boolean);
  }

  return {
    file: filePath,
    width: png.width,
    height: png.height,
    expect: expect || null,
    passed,
    assertions,
    regions: { statusBar, topBar, center, bottom },
  };
}

// ---------------------------------------------------------------------------
// Android Layout Parser & Bounding-Box Overlap Engine
// ---------------------------------------------------------------------------

function parseAndroidBounds(boundsStr) {
  if (!boundsStr || typeof boundsStr !== 'string') return null;
  const m = boundsStr.match(/\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/);
  if (!m) return null;
  const left = Number(m[1]);
  const top = Number(m[2]);
  const right = Number(m[3]);
  const bottom = Number(m[4]);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  if (width <= 0 || height <= 0) return null;
  return {
    left,
    top,
    right,
    bottom,
    width,
    height,
    centerX: Math.round((left + right) / 2),
    centerY: Math.round((top + bottom) / 2),
  };
}

function flattenLayoutNodes(rawLayout) {
  const nodes = [];
  function walk(item, pkg = '') {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      for (const child of item) walk(child, pkg);
      return;
    }
    const nextPkg = String(item.package || pkg || '');
    const bounds =
      parseAndroidBounds(item.bounds) ||
      (item.rect && typeof item.rect === 'object' ? item.rect : null);
    if (item.class || item.className || item.text || item['content-desc'] || item.contentDesc || item['resource-id'] || item.resourceId) {
      nodes.push({
        packageName: nextPkg,
        text: String(item.text || ''),
        contentDesc: String(item['content-desc'] || item.contentDesc || item.contentDescription || ''),
        resourceId: String(item['resource-id'] || item.resourceId || item.id || ''),
        className: String(item.class || item.className || ''),
        interactions: Array.isArray(item.interactions) ? item.interactions : [],
        state: Array.isArray(item.state) ? item.state : [],
        offScreen: Boolean(item['off-screen'] || item.offScreen),
        bounds,
      });
    }
    for (const key of ['content', 'children', 'nodes', 'elements', 'items']) {
      if (Array.isArray(item[key])) {
        for (const child of item[key]) walk(child, nextPkg);
      }
    }
    if (item.root) walk(item.root, nextPkg);
  }
  walk(rawLayout);
  return nodes;
}

function rectIntersection(a, b, tolerancePx = 2) {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  const width = right - left;
  const height = bottom - top;
  if (width <= tolerancePx || height <= tolerancePx) return null;
  return { left, top, right, bottom, width, height, areaPx2: width * height };
}

function unionRects(rects) {
  if (!rects.length) return null;
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.right));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function extractNativeControlGroups(nodes, { screenWidth = null, screenHeight = null } = {}) {
  const nativeHomeReturn = nodes.filter((n) => {
    const rid = n.resourceId;
    const desc = n.contentDesc.trim();
    const txt = n.text.trim();
    return (
      rid.includes('shell.nativeHomeReturnBar') ||
      rid.includes('shell.nativeHomeReturnPill') ||
      desc === 'Return to Native Home' ||
      txt === 'Native Home'
    );
  });

  const bottomDock = nodes.filter((n) => {
    const rid = n.resourceId;
    const desc = n.contentDesc;
    const inBottomBand = !screenHeight || n.bounds.top > screenHeight * 0.82;
    const isFallbackDockIcon =
      (desc === 'Quick capture to Notes' || desc === 'Server switcher') &&
      inBottomBand &&
      n.text.trim() === '' &&
      !rid.includes('rail.') &&
      !rid.includes('desktop.');
    return (
      rid.includes('dock.container') ||
      rid.includes('dock.tab.') ||
      rid.includes('dock.quickCaptureButton') ||
      rid.includes('dock.serverSwitcherButton') ||
      rid.includes('dock.inboxButton') ||
      rid.includes('dock.voiceButton') ||
      isFallbackDockIcon
    );
  });

  const navigationRail = nodes.filter((n) => {
    const rid = n.resourceId;
    const desc = n.contentDesc;
    const inLeftBand = !screenWidth || n.bounds.right < screenWidth * 0.35;
    return (
      rid.includes('rail.container') ||
      rid.includes('rail.tab.') ||
      rid.includes('rail.inboxButton') ||
      rid.includes('rail.voiceButton') ||
      rid.includes('rail.newWindowButton') ||
      rid.includes('rail.serverSwitcherButton') ||
      rid.includes('desktop.sidebar.collapsed') ||
      rid.includes('desktop.sidebar.expanded') ||
      rid.includes('rail.searchButton') ||
      rid.includes('rail.quickCaptureButton') ||
      (desc === 'Command Palette (Ctrl+K)' && inLeftBand) ||
      (desc === 'Quick capture to Notes' && inLeftBand && (!screenHeight || n.bounds.top < screenHeight * 0.45))
    );
  });

  const desktopHeader = nodes.filter((n) => {
    const rid = n.resourceId;
    return rid.includes('desktop.headerBar') || rid.includes('desktop.header.');
  });

  const tabletopDeck = nodes.filter((n) => {
    const rid = n.resourceId;
    const txt = n.text.trim();
    const inLowerHalf = !screenHeight || n.bounds.top >= screenHeight * 0.28;
    return (
      rid.includes('shell.tabletopSplitDeck') ||
      rid.includes('tabletop.postureBadge') ||
      rid.includes('tabletop.expandFullScreenButton') ||
      rid.includes('tabletop.terminalDeck') ||
      rid.includes('tabletop.tab.') ||
      ((txt === 'Tabletop Split' || txt === 'Tabletop Terminal') && inLowerHalf)
    );
  });

  return {
    nativeHomeReturn,
    bottomDock,
    navigationRail,
    desktopHeader,
    tabletopDeck,
  };
}

function extractWebTargetGroups(nodes, nativeNodeSet, { screenWidth = null, screenHeight = null } = {}) {
  const nonNative = nodes.filter((n) => !nativeNodeSet.has(n));

  const notesSelection = nonNative.filter((n) => {
    const rid = n.resourceId.toLowerCase();
    const txt = n.text.trim();
    const desc = n.contentDesc.trim();
    const combined = `${txt} ${desc}`.trim();
    return (
      rid.includes('pa-selection') ||
      rid.includes('selection-bar') ||
      rid.includes('selection-dock') ||
      /^(Highlight|Annotate|Comment|Remark|Callout|\+?\s*Sketch|Ask(\s+AI)?|AI\s+Chat|Explain|Quote|Add note)$/i.test(
        txt
      ) ||
      /^(Highlight|Annotate|Comment|Remark|Callout|\+?\s*Sketch|Ask(\s+AI)?|AI\s+Chat|Explain|Quote)$/i.test(
        combined
      )
    );
  });

  const hasNativeTerminalPane = nonNative.some((n) => {
    const rid = n.resourceId;
    return rid.includes('nativeTerminal.canvas') || rid.includes('nativeTerminal.viewport');
  });
  const hasNativeMissionControl = nonNative.some((n) => {
    const rid = n.resourceId;
    return rid.includes('missionControl.root') || rid.includes('missionControl.backHomeButton');
  });
  const webViewPane = nonNative.filter((n) => {
    const rid = n.resourceId;
    const cls = n.className;
    if (hasNativeMissionControl) {
      // Ignore occluded background pre-warmed WebView while native Mission Control Kanban is shown.
      return rid.includes('missionControl.wideBoard') || rid.includes('missionControl.compactPager');
    }
    if (hasNativeTerminalPane) {
      // When the native PTY terminal is mounted in the foreground, ignore the occluded
      // pre-warmed background android.webkit.WebView kept alive by RootShellScreen.
      return (
        rid.includes('shell.tabletopSplitTopPane') ||
        rid.includes('nativeTerminal.canvas') ||
        rid.includes('nativeTerminal.viewport')
      );
    }
    return (
      rid.includes('shell.webViewContainer') ||
      rid.includes('shell.tabletopSplitTopPane') ||
      cls.includes('WebView')
    );
  });

  const paneBounds = unionRects(webViewPane.map((n) => n.bounds));

  const webChrome = nonNative.filter((n) => {
    if (notesSelection.includes(n) || webViewPane.includes(n)) return false;
    const rid = n.resourceId.toLowerCase();
    const cls = n.className;
    const txt = n.text.trim();
    const desc = n.contentDesc.trim();
    if (
      screenWidth &&
      screenHeight &&
      n.bounds.width >= screenWidth * 0.92 &&
      n.bounds.height >= screenHeight * 0.72
    ) {
      return false;
    }
    if (
      paneBounds &&
      n.bounds.width >= paneBounds.width * 0.92 &&
      n.bounds.height >= paneBounds.height * 0.85
    ) {
      return false;
    }
    const isExplicitWebChrome =
      rid.includes('tab-strip') ||
      rid.includes('topbar') ||
      rid.includes('sidebar') ||
      rid.includes('pa-notes-sidebar') ||
      rid.includes('pa-tab') ||
      cls.includes('TabWidget');
    const isFixedWebChromeControl =
      (cls.includes('Button') || cls.includes('View') || cls.includes('TextView') || cls.includes('EditText')) &&
      (!paneBounds || Boolean(rectIntersection(paneBounds, n.bounds, 0))) &&
      n.bounds.height <= 240 &&
      !rid.includes('shell.serverSwitcherButton') &&
      !rid.includes('terminalMacroBar.') &&
      !rid.includes('terminalQuickKeyBar.') &&
      !rid.includes('terminalTrackpad.') &&
      !rid.includes('nativeTerminal.') &&
      !rid.includes('missionControl.') &&
      !rid.includes('fastpath.home.bottomBar') &&
      !rid.includes('approvalBanner.') &&
      !rid.includes('voiceHud.') &&
      (/^(Search chats|New chat|Shell|Agents|Running|Pinned|Capture|Files|Search|Tags|Edit|Split|Outline|Stickers|LIVE|CX|AG|Backlinks|Remote|Notes|Pocket Agents|Workspaces)$/i.test(
        txt
      ) ||
        /^(Search chats|New chat|Quick capture to Notes|Open sidebar|Close sidebar|Toggle sidebar)$/i.test(desc));
    return isExplicitWebChrome || isFixedWebChromeControl;
  });

  return {
    notesSelection,
    webViewPane,
    webChrome,
  };
}

/**
 * Checks Android layout tree for bounding-box collisions between floating/docked native controls
 * (`Return to Native Home` pill, `NativeBottomDock`, `NavigationRail` / `DesktopWindowHeaderBar`,
 * `TabletopControlDeck`) and WebView panes, tab strips, detached sidebars, or Notes selection bars.
 *
 * Enforces non-empty node assertions (`requireNodes = true` by default) so silent empty-tree
 * false passes are impossible.
 */
function checkLayoutOverlaps(
  rawLayout,
  {
    device = 'unknown',
    posture = 'default',
    mode = 'notes-selection',
    tolerancePx = 2,
    requireNodes = true,
    screenWidth = null,
    screenHeight = null,
  } = {}
) {
  const nodes = flattenLayoutNodes(rawLayout).filter((n) => n.bounds && !n.offScreen);
  const nativeGroups = extractNativeControlGroups(nodes, { screenWidth, screenHeight });
  const nativeNodeSet = new Set([
    ...nativeGroups.nativeHomeReturn,
    ...nativeGroups.bottomDock,
    ...nativeGroups.navigationRail,
    ...nativeGroups.desktopHeader,
    ...nativeGroups.tabletopDeck,
  ]);
  const webGroups = extractWebTargetGroups(nodes, nativeNodeSet, { screenWidth, screenHeight });

  const nativeRects = {
    nativeHomeReturn: unionRects(nativeGroups.nativeHomeReturn.map((n) => n.bounds)),
    bottomDock: unionRects(nativeGroups.bottomDock.map((n) => n.bounds)),
    navigationRail: unionRects(nativeGroups.navigationRail.map((n) => n.bounds)),
    desktopHeader: unionRects(nativeGroups.desktopHeader.map((n) => n.bounds)),
    tabletopDeck: unionRects(nativeGroups.tabletopDeck.map((n) => n.bounds)),
  };

  const collisions = [];
  const checkedPairs = [];

  function checkPair(nativeName, nativeRect, targetName, targetNodes) {
    if (!nativeRect || targetNodes.length === 0) return;
    checkedPairs.push({ native: nativeName, target: targetName, targetCount: targetNodes.length });
    for (const target of targetNodes) {
      const inter = rectIntersection(nativeRect, target.bounds, tolerancePx);
      if (inter) {
        collisions.push({
          nativeControl: nativeName,
          nativeRect,
          targetGroup: targetName,
          dockRect: nativeRect,
          selectionNode: {
            text: target.text,
            contentDesc: target.contentDesc,
            resourceId: target.resourceId,
            bounds: target.bounds,
          },
          overlap: inter,
        });
      }
    }
  }

  let missingNativeControls = false;
  let missingWebTargets = false;

  if (mode === 'notes-selection') {
    const primaryNavNodes = [...nativeGroups.bottomDock, ...nativeGroups.navigationRail];
    missingNativeControls = primaryNavNodes.length === 0;
    missingWebTargets = webGroups.notesSelection.length === 0;
    checkPair('bottomDock', nativeRects.bottomDock, 'notesSelection', webGroups.notesSelection);
    checkPair('navigationRail', nativeRects.navigationRail, 'notesSelection', webGroups.notesSelection);
    checkPair('nativeHomeReturn', nativeRects.nativeHomeReturn, 'notesSelection', webGroups.notesSelection);
    checkPair('tabletopDeck', nativeRects.tabletopDeck, 'notesSelection', webGroups.notesSelection);
  } else if (mode === 'native-home-return') {
    const targets = [...webGroups.webViewPane, ...webGroups.webChrome, ...webGroups.notesSelection];
    missingNativeControls = nativeGroups.nativeHomeReturn.length === 0;
    missingWebTargets = targets.length === 0;
    checkPair('nativeHomeReturn', nativeRects.nativeHomeReturn, 'webViewPane', webGroups.webViewPane);
    checkPair('nativeHomeReturn', nativeRects.nativeHomeReturn, 'webChrome', webGroups.webChrome);
    checkPair('nativeHomeReturn', nativeRects.nativeHomeReturn, 'notesSelection', webGroups.notesSelection);
  } else if (mode === 'navigation-rail') {
    const targets = [...webGroups.webViewPane, ...webGroups.webChrome, ...webGroups.notesSelection];
    missingNativeControls = nativeGroups.navigationRail.length === 0;
    missingWebTargets = targets.length === 0;
    checkPair('navigationRail', nativeRects.navigationRail, 'webViewPane', webGroups.webViewPane);
    checkPair('navigationRail', nativeRects.navigationRail, 'webChrome', webGroups.webChrome);
    checkPair('navigationRail', nativeRects.navigationRail, 'notesSelection', webGroups.notesSelection);
    checkPair('desktopHeader', nativeRects.desktopHeader, 'webViewPane', webGroups.webViewPane);
    checkPair('desktopHeader', nativeRects.desktopHeader, 'webChrome', webGroups.webChrome);
  } else if (mode === 'tabletop-deck') {
    const targets = [...webGroups.webViewPane, ...webGroups.webChrome, ...webGroups.notesSelection];
    missingNativeControls = nativeGroups.tabletopDeck.length === 0;
    missingWebTargets = targets.length === 0;
    checkPair('tabletopDeck', nativeRects.tabletopDeck, 'webViewPane', webGroups.webViewPane);
    checkPair('tabletopDeck', nativeRects.tabletopDeck, 'webChrome', webGroups.webChrome);
    checkPair('tabletopDeck', nativeRects.tabletopDeck, 'notesSelection', webGroups.notesSelection);
  } else if (mode === 'bottom-dock-chrome') {
    const targets = [...webGroups.webChrome, ...webGroups.notesSelection];
    missingNativeControls = nativeGroups.bottomDock.length === 0;
    missingWebTargets = targets.length === 0;
    checkPair('bottomDock', nativeRects.bottomDock, 'webChrome', webGroups.webChrome);
    checkPair('bottomDock', nativeRects.bottomDock, 'notesSelection', webGroups.notesSelection);
  } else {
    const totalNativeCount = nativeNodeSet.size;
    const totalWebCount =
      webGroups.notesSelection.length + webGroups.webViewPane.length + webGroups.webChrome.length;
    missingNativeControls = totalNativeCount === 0;
    missingWebTargets = totalWebCount === 0;

    for (const [name, rect] of [
      ['nativeHomeReturn', nativeRects.nativeHomeReturn],
      ['navigationRail', nativeRects.navigationRail],
      ['desktopHeader', nativeRects.desktopHeader],
      ['tabletopDeck', nativeRects.tabletopDeck],
    ]) {
      checkPair(name, rect, 'webViewPane', webGroups.webViewPane);
      checkPair(name, rect, 'webChrome', webGroups.webChrome);
      checkPair(name, rect, 'notesSelection', webGroups.notesSelection);
    }
    checkPair('bottomDock', nativeRects.bottomDock, 'webChrome', webGroups.webChrome);
    checkPair('bottomDock', nativeRects.bottomDock, 'notesSelection', webGroups.notesSelection);
  }

  const missingRequiredNodes = requireNodes && (missingNativeControls || missingWebTargets);
  const dockRect = nativeRects.bottomDock || nativeRects.navigationRail || null;

  return {
    passed: collisions.length === 0 && !missingRequiredNodes,
    device,
    posture,
    mode,
    dockNodeCount: nativeGroups.bottomDock.length,
    dockRect,
    selectionNodeCount: webGroups.notesSelection.length,
    nativeControlCounts: {
      nativeHomeReturn: nativeGroups.nativeHomeReturn.length,
      bottomDock: nativeGroups.bottomDock.length,
      navigationRail: nativeGroups.navigationRail.length,
      desktopHeader: nativeGroups.desktopHeader.length,
      tabletopDeck: nativeGroups.tabletopDeck.length,
    },
    webTargetCounts: {
      notesSelection: webGroups.notesSelection.length,
      webViewPane: webGroups.webViewPane.length,
      webChrome: webGroups.webChrome.length,
    },
    checkedPairs,
    missingNativeControls,
    missingWebTargets,
    missingRequiredNodes,
    collisionCount: collisions.length,
    collisions,
  };
}

function runOverlapSelfTests() {
  const cleanNotesLayout = [
    { resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' },
    { text: 'Highlight', resourceId: 'pa-selection-dock', bounds: '[80,1980][320,2090]' },
    { text: 'Ask AI', resourceId: 'pa-selection-dock', bounds: '[340,1980][560,2090]' },
  ];
  const collidingNotesLayout = [
    { resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' },
    { text: 'Highlight', resourceId: 'pa-selection-dock', bounds: '[80,2160][320,2260]' },
  ];
  const missingSelectionLayout = [{ resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' }];
  const visibleBottomDockWithoutTestTag = [
    { 'content-desc': 'Quick capture to Notes', bounds: '[840,2209][966,2335]' },
    { 'content-desc': 'Server switcher', bounds: '[698,2209][820,2335]' },
  ];

  const cleanReturnPillLayout = [
    { resourceId: 'shell.nativeHomeReturnBar', bounds: '[0,110][1080,214]' },
    { resourceId: 'shell.nativeHomeReturnPill', text: 'Native Home', bounds: '[28,122][340,200]' },
    { resourceId: 'shell.webViewContainer', className: 'android.webkit.WebView', bounds: '[0,216][1080,2340]' },
    { resourceId: 'pa-tab-strip', className: 'android.view.View', text: 'Agents', bounds: '[0,220][1080,320]' },
  ];
  const collidingReturnPillLayout = [
    { resourceId: 'shell.nativeHomeReturnPill', text: 'Native Home', bounds: '[28,180][340,260]' },
    { resourceId: 'shell.webViewContainer', className: 'android.webkit.WebView', bounds: '[0,216][1080,2340]' },
    { resourceId: 'pa-tab-strip', className: 'android.view.View', text: 'Agents', bounds: '[0,220][1080,320]' },
  ];

  const cleanRailLayout = [
    { resourceId: 'rail.container', bounds: '[0,80][200,1600]' },
    { resourceId: 'desktop.headerBar', bounds: '[200,80][2560,180]' },
    { resourceId: 'shell.webViewContainer', className: 'android.webkit.WebView', bounds: '[202,182][2560,1600]' },
    { resourceId: 'pa-notes-sidebar', className: 'android.view.View', text: 'Files', bounds: '[204,184][620,1580]' },
  ];
  const collidingRailLayout = [
    { resourceId: 'rail.container', bounds: '[0,80][260,1600]' },
    { resourceId: 'shell.webViewContainer', className: 'android.webkit.WebView', bounds: '[202,182][2560,1600]' },
    { resourceId: 'pa-notes-sidebar', className: 'android.view.View', text: 'Files', bounds: '[204,184][620,1580]' },
  ];

  const cleanTabletopLayout = [
    { resourceId: 'shell.tabletopSplitTopPane', className: 'android.webkit.WebView', bounds: '[0,80][2208,900]' },
    { resourceId: 'shell.tabletopSplitDeck', bounds: '[0,920][2208,1840]' },
    { resourceId: 'tabletop.postureBadge', text: 'Tabletop Split', bounds: '[40,940][340,1010]' },
  ];
  const collidingTabletopLayout = [
    { resourceId: 'shell.tabletopSplitTopPane', className: 'android.webkit.WebView', bounds: '[0,80][2208,960]' },
    { resourceId: 'shell.tabletopSplitDeck', bounds: '[0,920][2208,1840]' },
  ];

  const cleanBottomDockChrome = [
    { resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' },
    { resourceId: 'pa-tab-strip', className: 'android.view.View', text: 'Sessions', bounds: '[0,220][1080,320]' },
  ];
  const collidingBottomDockChrome = [
    { resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' },
    { resourceId: 'pa-tab-strip', className: 'android.view.View', text: 'Sessions', bounds: '[40,2150][1040,2250]' },
  ];

  const cleanNativeTerminalTabletop = [
    { resourceId: 'nativeTerminal.toolbar', bounds: '[0,80][2076,220]' },
    { resourceId: 'nativeTerminal.canvas', bounds: '[0,220][2076,1040]' },
    { resourceId: 'shell.tabletopSplitDeck', bounds: '[0,1080][2076,2152]' },
    { resourceId: 'tabletop.terminalDeck', bounds: '[0,1160][2076,2152]' },
  ];
  const collidingNativeTerminalTabletop = [
    { resourceId: 'nativeTerminal.canvas', bounds: '[0,220][2076,1120]' },
    { resourceId: 'shell.tabletopSplitDeck', bounds: '[0,1080][2076,2152]' },
  ];
  const occludedWebViewNativeTerminalTabletop = [
    { className: 'android.webkit.WebView', text: 'PocketAgent', bounds: '[0,136][2076,1998]' },
    { resourceId: 'nativeTerminal.viewport', bounds: '[0,245][2152,1066]' },
    { resourceId: 'tabletop.postureBadge', bounds: '[58,1070][2118,1187]' },
  ];
  const cleanMissionControlWithOccludedWebView = [
    { className: 'android.webkit.WebView', text: 'PocketAgent', bounds: '[0,136][2560,1520]' },
    { resourceId: 'missionControl.root', bounds: '[0,80][2560,1520]' },
    { resourceId: 'missionControl.toolbar', bounds: '[0,80][2560,200]' },
    { resourceId: 'missionControl.wideBoard', bounds: '[0,200][2560,1520]' },
    { resourceId: 'missionControl.column.needsYou', bounds: '[24,224][830,1496]' },
    { resourceId: 'missionControl.column.running', bounds: '[854,224][1706,1496]' },
    { resourceId: 'missionControl.column.idleRecent', bounds: '[1730,224][2536,1496]' },
  ];

  const clean = checkLayoutOverlaps(cleanNotesLayout, {
    device: 'pixel',
    posture: 'phone',
    mode: 'notes-selection',
    requireNodes: true,
  });
  const bad = checkLayoutOverlaps(collidingNotesLayout, {
    device: 'pixel',
    posture: 'phone',
    mode: 'notes-selection',
    requireNodes: true,
  });
  const missing = checkLayoutOverlaps(missingSelectionLayout, {
    device: 'pixel',
    posture: 'phone',
    mode: 'notes-selection',
    requireNodes: true,
  });
  const returnClean = checkLayoutOverlaps(cleanReturnPillLayout, {
    device: 'pixel',
    posture: 'phone',
    mode: 'native-home-return',
    requireNodes: true,
  });
  const returnBad = checkLayoutOverlaps(collidingReturnPillLayout, {
    device: 'pixel',
    posture: 'phone',
    mode: 'native-home-return',
    requireNodes: true,
  });
  const railClean = checkLayoutOverlaps(cleanRailLayout, {
    device: 'tablet',
    posture: 'tablet',
    mode: 'navigation-rail',
    requireNodes: true,
  });
  const railBad = checkLayoutOverlaps(collidingRailLayout, {
    device: 'tablet',
    posture: 'tablet',
    mode: 'navigation-rail',
    requireNodes: true,
  });
  const tabletopClean = checkLayoutOverlaps(cleanTabletopLayout, {
    device: 'fold',
    posture: 'fold-half',
    mode: 'tabletop-deck',
    requireNodes: true,
  });
  const tabletopBad = checkLayoutOverlaps(collidingTabletopLayout, {
    device: 'fold',
    posture: 'fold-half',
    mode: 'tabletop-deck',
    requireNodes: true,
  });
  const dockChromeClean = checkLayoutOverlaps(cleanBottomDockChrome, {
    device: 'pixel',
    posture: 'phone',
    mode: 'bottom-dock-chrome',
    requireNodes: true,
  });
  const dockChromeBad = checkLayoutOverlaps(collidingBottomDockChrome, {
    device: 'pixel',
    posture: 'phone',
    mode: 'bottom-dock-chrome',
    requireNodes: true,
  });
  const emptyRejected = checkLayoutOverlaps([], {
    device: 'pixel',
    posture: 'phone',
    mode: 'all',
    requireNodes: true,
  });
  const dockDetectedWithoutResourceId = Boolean(
    hasVisibleBottomDock(flattenLayoutNodes(visibleBottomDockWithoutTestTag), 2424)
  );
  const webCaptureButtonNotConfusedWithDock = !hasVisibleBottomDock(
    flattenLayoutNodes([
      { text: 'Capture', 'content-desc': 'Quick capture to Notes', bounds: '[822,1180][980,1226]' },
    ]),
    1600
  );
  const dockHiddenWhenAbsent = !hasVisibleBottomDock([], 2424);
  const nativeTerminalTabletopClean = checkLayoutOverlaps(cleanNativeTerminalTabletop, {
    device: 'fold',
    posture: 'fold-half',
    mode: 'tabletop-deck',
    requireNodes: true,
  });
  const nativeTerminalTabletopBad = checkLayoutOverlaps(collidingNativeTerminalTabletop, {
    device: 'fold',
    posture: 'fold-half',
    mode: 'tabletop-deck',
    requireNodes: true,
  });
  const nativeTerminalOccludedWebView = checkLayoutOverlaps(occludedWebViewNativeTerminalTabletop, {
    device: 'fold',
    posture: 'fold-half',
    mode: 'tabletop-deck',
    requireNodes: true,
  });
  const missionControlClean = checkLayoutOverlaps(cleanMissionControlWithOccludedWebView, {
    device: 'tablet',
    posture: 'tablet',
    mode: 'agents-kanban',
    requireNodes: false,
  });

  const passed =
    clean.passed === true &&
    bad.passed === false &&
    bad.collisionCount === 1 &&
    missing.passed === false &&
    missing.missingRequiredNodes === true &&
    returnClean.passed === true &&
    returnBad.passed === false &&
    returnBad.collisionCount >= 1 &&
    railClean.passed === true &&
    railBad.passed === false &&
    railBad.collisionCount >= 1 &&
    tabletopClean.passed === true &&
    tabletopBad.passed === false &&
    tabletopBad.collisionCount === 1 &&
    dockChromeClean.passed === true &&
    dockChromeBad.passed === false &&
    dockChromeBad.collisionCount === 1 &&
    emptyRejected.passed === false &&
    emptyRejected.missingRequiredNodes === true &&
    dockDetectedWithoutResourceId === true &&
    webCaptureButtonNotConfusedWithDock === true &&
    dockHiddenWhenAbsent === true &&
    nativeTerminalTabletopClean.passed === true &&
    nativeTerminalTabletopBad.passed === false &&
    nativeTerminalTabletopBad.collisionCount >= 1 &&
    nativeTerminalOccludedWebView.passed === true &&
    missionControlClean.passed === true;

  return {
    passed,
    cases: {
      cleanNotesSelection: clean.passed,
      collidingNotesSelectionDetected: !bad.passed,
      missingSelectionRejected: !missing.passed,
      cleanReturnPill: returnClean.passed,
      collidingReturnPillDetected: !returnBad.passed,
      cleanNavigationRail: railClean.passed,
      collidingNavigationRailDetected: !railBad.passed,
      cleanTabletopDeck: tabletopClean.passed,
      collidingTabletopDeckDetected: !tabletopBad.passed,
      cleanBottomDockChrome: dockChromeClean.passed,
      collidingBottomDockChromeDetected: !dockChromeBad.passed,
      emptyLayoutRejected: !emptyRejected.passed,
      dockDetectedWithoutResourceId,
      webCaptureButtonNotConfusedWithDock,
      dockHiddenWhenAbsent,
      cleanNativeTerminalTabletop: nativeTerminalTabletopClean.passed,
      collidingNativeTerminalTabletopDetected: !nativeTerminalTabletopBad.passed,
      occludedWebViewIgnoredForNativeTerminalTabletop: nativeTerminalOccludedWebView.passed,
      missionControlOccludedWebViewClean: missionControlClean.passed,
    },
  };
}

// ---------------------------------------------------------------------------
// Diagnostics Secret-Leak Scanner
// ---------------------------------------------------------------------------

function checkDiagnosticsLeaks(text, scratchToken = '', promptCanary = '') {
  const findings = [];
  const raw = String(text || '');
  if (scratchToken && scratchToken.length >= 8 && raw.includes(scratchToken)) {
    findings.push('raw scratch auth token leaked');
  }
  if (promptCanary && promptCanary.length >= 12 && raw.includes(promptCanary)) {
    findings.push('user prompt text leaked');
  }
  if (raw.includes('PA391_UNIQUE_PROMPT_CANARY')) {
    findings.push('seeded prompt canary leaked');
  }

  const patterns = [
    ['pocketagent_sid cookie', /pocketagent_sid\s*=/i],
    ['pocketagent_hub_sid cookie', /pocketagent_hub_sid\s*=/i],
    ['Cookie header', /\bCookie\s*:/i],
    ['Set-Cookie header', /\bSet-Cookie\s*:/i],
    ['Authorization header', /\bAuthorization\s*:/i],
    ['Bearer credential', /\bBearer\s+[A-Za-z0-9._-]{10,}/i],
    ['PocketAgent scoped token', /\b(?:pah|pam|pan|phm|pax|pab|pad|paqa)_[A-Za-z0-9_-]{12,}\b/i],
    ['Full 64-hex push token', /\b[0-9a-f]{64}\b/i],
    ['PEM private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['PKCS12 passphrase', /\bpassphrase\s*[:=]\s*\S+/i],
  ];
  for (const [label, regex] of patterns) {
    if (regex.test(raw)) {
      findings.push(label);
    }
  }
  return {
    passed: findings.length === 0,
    findings,
    scannedLength: raw.length,
  };
}

// ---------------------------------------------------------------------------
// Emulator / ADB / Android CLI Helpers (via homesrv wrappers)
// ---------------------------------------------------------------------------

function runCmd(cmd, args, { cwd = ANDROID_ROOT, timeout = 120_000, allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    if (allowFail) {
      return `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    }
    const detail = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}\n${detail}`);
  }
}

function getEmulatorStatuses() {
  const out = runCmd('android-emu', ['status'], { timeout: 15_000 });
  const statuses = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^(pixel|fold|tablet)\s+(emulator-\d+)\s+(on|off)/i);
    if (m) {
      statuses[m[1].toLowerCase()] = { serial: m[2], state: m[3].toLowerCase() };
    }
  }
  return statuses;
}

async function waitForEmulatorBoot(serial, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const boot = runCmd('adb', ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {
      timeout: 10_000,
      allowFail: true,
    }).trim();
    if (boot === '1') {
      // Unlock screen and stay awake while plugged in.
      runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], { allowFail: true });
      runCmd('adb', ['-s', serial, 'shell', 'wm', 'dismiss-keyguard'], { allowFail: true });
      runCmd('adb', ['-s', serial, 'shell', 'svc', 'power', 'stayon', 'true'], { allowFail: true });
      return;
    }
    await sleep(1500);
  }
  throw new Error(`Emulator ${serial} did not complete boot within ${timeoutMs}ms`);
}

function getDisplayDimensions(serial) {
  const out = runCmd('adb', ['-s', serial, 'shell', 'wm', 'size'], { timeout: 10_000 });
  const matches = [...out.matchAll(/(\d+)x(\d+)/g)];
  const last = matches[matches.length - 1];
  if (!last) return { width: 1080, height: 2400 };
  return { width: Number(last[1]), height: Number(last[2]) };
}

function getCurrentViewportDimensions(serial) {
  const out = runCmd('adb', ['-s', serial, 'shell', 'dumpsys', 'window', 'displays'], {
    timeout: 10_000,
    allowFail: true,
  });
  const curMatch = out.match(/cur=(\d+)x(\d+)/);
  if (curMatch) {
    return { width: Number(curMatch[1]), height: Number(curMatch[2]) };
  }
  const appMatch = out.match(/app=(\d+)x(\d+)/);
  if (appMatch) {
    return { width: Number(appMatch[1]), height: Number(appMatch[2]) };
  }
  return getDisplayDimensions(serial);
}

function getDisplayDensityDpi(serial) {
  const out = runCmd('adb', ['-s', serial, 'shell', 'wm', 'density'], { timeout: 10_000, allowFail: true });
  const matches = [...out.matchAll(/(\d+)/g)];
  const last = matches[matches.length - 1];
  return last ? Number(last[1]) : 320;
}

// ---------------------------------------------------------------------------
// Wide-Tablet Layout, Overlap, Clipping & Touch-Target Engine (PA-454)
// ---------------------------------------------------------------------------

function checkTabletWideLayout(
  rawLayout,
  {
    device = 'tablet',
    posture = 'landscape-light',
    expectWide = true,
    expectSidebar = 'docked', // 'docked' | 'overlay' | 'hidden' | 'none'
    expectTabBar = false,
    expectInspector = 'closed', // 'docked' | 'sheet' | 'closed' | 'none'
    expectTabletop = false,
    screenWidth = null,
    screenHeight = null,
    densityDpi = 320,
    minTouchTargetDp = 48,
    tolerancePx = 2,
  } = {}
) {
  const nodes = flattenLayoutNodes(rawLayout).filter((n) => n.bounds && !n.offScreen);
  const densityScale = Math.max(0.75, Number(densityDpi || 320) / 160);
  const minTargetPx = Math.floor((minTouchTargetDp - 1) * densityScale);

  const byTagExact = (tag) =>
    nodes.find((n) => n.resourceId === tag || n.resourceId.endsWith(`/${tag}`) || n.resourceId.endsWith(`:${tag}`)) ||
    null;
  const allByTagPrefix = (prefix) =>
    nodes.filter(
      (n) =>
        n.resourceId.startsWith(prefix) ||
        n.resourceId.includes(`/${prefix}`) ||
        n.resourceId.includes(`:${prefix}`)
    );

  const shellNode = byTagExact('tabletWide.shell');
  const toolbarNode = byTagExact('tabletWide.toolbar');
  const sidebarNode = byTagExact('tabletWide.sidebar');
  const sidebarListNode = byTagExact('tabletWide.sidebar.list');
  const scrimNode = byTagExact('tabletWide.sidebar.scrim');
  const tabBarNode = byTagExact('tabletWide.sessionTabBar');
  const primaryPaneNode = byTagExact('workspaceSplit.primaryPane');
  const dockedInspectorNode = byTagExact('workspaceSplit.dockedInspector');
  const inspectorSheetNode = byTagExact('workspaceSplit.inspectorSheet');
  const inspectorDividerNode = byTagExact('workspaceSplit.divider');
  const inspectorTabPickerNode = byTagExact('workspaceSplit.tabPicker');

  const missingRequired = [];
  const unexpectedNodes = [];
  const paneCollisions = [];
  const controlCollisions = [];
  const clippedControls = [];
  const undersizedTargets = [];

  if (!expectWide) {
    if (shellNode) {
      unexpectedNodes.push({ reason: 'wide shell must not appear on compact/tabletop layout', resourceId: shellNode.resourceId });
    }
    if (expectTabletop) {
      const tabletopNode =
        byTagExact('shell.tabletopSplitDeck') ||
        byTagExact('tabletop.postureBadge') ||
        byTagExact('tabletop.terminalDeck') ||
        nodes.find((n) => n.text.trim() === 'Tabletop Split' || n.text.trim() === 'Tabletop Terminal');
      if (!tabletopNode) {
        missingRequired.push('tabletop.splitDeck');
      }
    }
    return {
      passed: unexpectedNodes.length === 0 && missingRequired.length === 0,
      device,
      posture,
      expectWide,
      missingRequired,
      unexpectedNodes,
      paneCollisions,
      controlCollisions,
      clippedControls,
      undersizedTargets,
    };
  }

  // 1. Required structural wide chrome nodes
  // Note: ModalBottomSheet (`expectInspector === 'sheet'`) lives in its own dialog window,
  // so Android UIAutomator dumps only the foreground dialog hierarchy while the sheet is open.
  // Similarly, when the portrait overlay sidebar is open (`expectSidebar === 'overlay'`), the
  // occluded detail toolbar behind the scrim intentionally calls `hideFromAccessibility()` for TalkBack.
  if (expectInspector !== 'sheet') {
    if (!shellNode) missingRequired.push('tabletWide.shell');
    if (expectSidebar !== 'overlay' && !toolbarNode) missingRequired.push('tabletWide.toolbar');
  }

  if (expectSidebar === 'docked') {
    if (!sidebarNode) missingRequired.push('tabletWide.sidebar (docked)');
    if (scrimNode) unexpectedNodes.push({ reason: 'docked sidebar must not render overlay scrim', resourceId: scrimNode.resourceId });
  } else if (expectSidebar === 'overlay') {
    if (!sidebarNode) missingRequired.push('tabletWide.sidebar (overlay)');
    if (!scrimNode) missingRequired.push('tabletWide.sidebar.scrim');
  } else if (expectSidebar === 'hidden') {
    if (sidebarNode) unexpectedNodes.push({ reason: 'hidden sidebar still mounted', resourceId: sidebarNode.resourceId });
    if (scrimNode) unexpectedNodes.push({ reason: 'hidden sidebar scrim still mounted', resourceId: scrimNode.resourceId });
  }

  const tabNodes = allByTagPrefix('tabletWide.sessionTabBar.tab.');
  if (expectTabBar) {
    if (!tabBarNode) missingRequired.push('tabletWide.sessionTabBar');
    if (tabNodes.length < 2) missingRequired.push(`tabletWide.sessionTabBar.tab.* (found ${tabNodes.length}, need >= 2)`);
  }

  if (expectInspector === 'docked') {
    if (!dockedInspectorNode) missingRequired.push('workspaceSplit.dockedInspector');
    if (!inspectorTabPickerNode) missingRequired.push('workspaceSplit.tabPicker');
    if (!inspectorDividerNode) missingRequired.push('workspaceSplit.divider');
    if (inspectorSheetNode) unexpectedNodes.push({ reason: 'docked inspector must not render sheet', resourceId: inspectorSheetNode.resourceId });
  } else if (expectInspector === 'sheet') {
    if (!inspectorSheetNode) missingRequired.push('workspaceSplit.inspectorSheet');
    if (!inspectorTabPickerNode) missingRequired.push('workspaceSplit.tabPicker');
    if (dockedInspectorNode) unexpectedNodes.push({ reason: 'sheet inspector must not render docked pane', resourceId: dockedInspectorNode.resourceId });
  } else if (expectInspector === 'closed') {
    if (dockedInspectorNode) unexpectedNodes.push({ reason: 'closed inspector still docked', resourceId: dockedInspectorNode.resourceId });
    if (inspectorSheetNode) unexpectedNodes.push({ reason: 'closed inspector sheet still open', resourceId: inspectorSheetNode.resourceId });
  }

  // 2. Structural pane non-overlap assertions
  const checkPanePair = (nameA, nodeA, nameB, nodeB) => {
    if (!nodeA?.bounds || !nodeB?.bounds) return;
    const inter = rectIntersection(nodeA.bounds, nodeB.bounds, tolerancePx);
    if (inter) {
      paneCollisions.push({ a: nameA, b: nameB, aBounds: nodeA.bounds, bBounds: nodeB.bounds, overlap: inter });
    }
  };
  if (expectSidebar === 'docked') {
    checkPanePair('sidebar', sidebarNode, 'toolbar', toolbarNode);
    checkPanePair('sidebar', sidebarNode, 'sessionTabBar', tabBarNode);
    checkPanePair('sidebar', sidebarNode, 'primaryPane', primaryPaneNode);
    checkPanePair('sidebar', sidebarNode, 'dockedInspector', dockedInspectorNode);
  }
  checkPanePair('toolbar', toolbarNode, 'sessionTabBar', tabBarNode);
  if (expectInspector === 'docked') {
    checkPanePair('primaryPane', primaryPaneNode, 'dockedInspector', dockedInspectorNode);
  }

  // 3. Pairwise sibling overlap checks within toolbar, tab bar, and inspector tab strip
  const checkSiblingGroup = (groupName, groupNodes) => {
    for (let i = 0; i < groupNodes.length; i++) {
      for (let j = i + 1; j < groupNodes.length; j++) {
        const a = groupNodes[i];
        const b = groupNodes[j];
        const inter = rectIntersection(a.bounds, b.bounds, tolerancePx);
        if (inter) {
          controlCollisions.push({
            group: groupName,
            a: a.resourceId || a.contentDesc || a.text,
            b: b.resourceId || b.contentDesc || b.text,
            overlap: inter,
          });
        }
      }
    }
  };

  const toolbarControls = [
    'tabletWide.toolbar.sidebarButton',
    'tabletWide.toolbar.returnNativeButton',
    'tabletWide.toolbar.title',
    'tabletWide.toolbar.newMenu',
    'tabletWide.toolbar.diffButton',
    'tabletWide.toolbar.moreButton',
    'tabletWide.toolbar.inspectorButton',
  ]
    .map(byTagExact)
    .filter(Boolean)
    .concat(allByTagPrefix('tabletWide.toolbar.attention.'));
  checkSiblingGroup('toolbar', toolbarControls);
  checkSiblingGroup('sessionTabBar', tabNodes);

  const inspectorTabNodes = allByTagPrefix('workspaceSplit.tab.');
  checkSiblingGroup('inspectorTabs', inspectorTabNodes);

  // 4. Clipping & >= 48 dp touch-target verification across pinned wide chrome controls
  const pinnedInteractiveControls = [
    'tabletWide.toolbar.sidebarButton',
    'tabletWide.toolbar.returnNativeButton',
    'tabletWide.toolbar.newMenu',
    'tabletWide.toolbar.diffButton',
    'tabletWide.toolbar.moreButton',
    'tabletWide.toolbar.inspectorButton',
    'tabletWide.sidebar.toggleButton',
    'tabletWide.sidebar.hostPicker',
    'workspaceSplit.closeButton',
    'workspaceSplit.worktreesButton',
  ]
    .map(byTagExact)
    .filter(Boolean)
    .concat(
      allByTagPrefix('tabletWide.toolbar.attention.'),
      tabNodes,
      allByTagPrefix('tabletWide.sessionTabBar.close.'),
      inspectorTabNodes
    );

  // Also check visible unclipped sidebar rows (skip rows clipped at scroll edges of sidebar list)
  const scrollableSidebarRows = [
    byTagExact('tabletWide.sidebar.inboxRow'),
    byTagExact('tabletWide.sidebar.activityRow'),
    ...allByTagPrefix('tabletWide.sidebar.section.'),
    ...allByTagPrefix('tabletWide.sidebar.session.'),
    ...allByTagPrefix('tabletWide.sidebar.planner.'),
    ...allByTagPrefix('tabletWide.sidebar.terminal.'),
    ...allByTagPrefix('tabletWide.sidebar.vault.'),
  ].filter(Boolean);

  for (const node of pinnedInteractiveControls) {
    const b = node.bounds;
    const isScrollableTabBarChild =
      node.resourceId.includes('tabletWide.sessionTabBar.') || node.resourceId.includes('workspaceSplit.tab.');
    if (screenWidth && screenHeight && !isScrollableTabBarChild) {
      if (b.left < -tolerancePx || b.top < -tolerancePx || b.right > screenWidth + tolerancePx || b.bottom > screenHeight + tolerancePx) {
        clippedControls.push({
          resourceId: node.resourceId,
          bounds: b,
          screen: { width: screenWidth, height: screenHeight },
        });
      }
    }
    if (toolbarNode && node.resourceId.includes('tabletWide.toolbar.')) {
      const tb = toolbarNode.bounds;
      if (b.left < tb.left - 4 || b.right > tb.right + 4 || b.top < tb.top - 4 || b.bottom > tb.bottom + 4) {
        clippedControls.push({
          resourceId: node.resourceId,
          bounds: b,
          container: 'tabletWide.toolbar',
          containerBounds: tb,
        });
      }
    }
    if (b.width < minTargetPx || b.height < minTargetPx) {
      undersizedTargets.push({
        resourceId: node.resourceId,
        widthPx: b.width,
        heightPx: b.height,
        widthDp: Number((b.width / densityScale).toFixed(1)),
        heightDp: Number((b.height / densityScale).toFixed(1)),
        minRequiredDp: minTouchTargetDp,
      });
    }
  }

  for (const row of scrollableSidebarRows) {
    const b = row.bounds;
    // Skip rows partially clipped at top/bottom edge of LazyColumn viewport
    if (sidebarListNode?.bounds) {
      const lb = sidebarListNode.bounds;
      if (b.top <= lb.top + 4 || b.bottom >= lb.bottom - 4) continue;
    }
    if (b.height < minTargetPx) {
      undersizedTargets.push({
        resourceId: row.resourceId,
        widthPx: b.width,
        heightPx: b.height,
        widthDp: Number((b.width / densityScale).toFixed(1)),
        heightDp: Number((b.height / densityScale).toFixed(1)),
        minRequiredDp: minTouchTargetDp,
      });
    }
  }

  const passed =
    missingRequired.length === 0 &&
    unexpectedNodes.length === 0 &&
    paneCollisions.length === 0 &&
    controlCollisions.length === 0 &&
    clippedControls.length === 0 &&
    undersizedTargets.length === 0;

  return {
    passed,
    device,
    posture,
    expectWide,
    expectSidebar,
    expectTabBar,
    expectInspector,
    densityDpi,
    checkedControlCount: pinnedInteractiveControls.length + scrollableSidebarRows.length,
    missingRequired,
    unexpectedNodes,
    paneCollisions,
    controlCollisions,
    clippedControls,
    undersizedTargets,
  };
}

function runTabletWideSelfTests() {
  // densityDpi = 320 -> 1 dp = 2 px -> 48 dp = 96 px
  const cleanLandscape = [
    { resourceId: 'tabletWide.shell', bounds: '[0,0][2560,1600]' },
    { resourceId: 'tabletWide.sidebar', bounds: '[20,12][596,1580]' },
    { resourceId: 'tabletWide.sidebar.toggleButton', bounds: '[490,20][586,116]' },
    { resourceId: 'tabletWide.sidebar.hostPicker', bounds: '[36,124][580,220]' },
    { resourceId: 'tabletWide.sidebar.list', bounds: '[20,340][596,1500]' },
    { resourceId: 'tabletWide.sidebar.inboxRow', bounds: '[36,380][580,476]' },
    { resourceId: 'workspaceSplit.primaryPane', bounds: '[608,0][1800,1600]' },
    { resourceId: 'tabletWide.toolbar', bounds: '[608,0][1800,112]' },
    { resourceId: 'tabletWide.toolbar.title', bounds: '[624,20][1200,92]' },
    { resourceId: 'tabletWide.toolbar.newMenu', bounds: '[1480,8][1576,104]' },
    { resourceId: 'tabletWide.toolbar.diffButton', bounds: '[1584,8][1680,104]' },
    { resourceId: 'tabletWide.toolbar.moreButton', bounds: '[1688,8][1784,104]' },
    { resourceId: 'tabletWide.sessionTabBar', bounds: '[608,112][1800,208]' },
    { resourceId: 'tabletWide.sessionTabBar.tab.s1', bounds: '[616,112][980,208]' },
    { resourceId: 'tabletWide.sessionTabBar.close.s1', bounds: '[884,112][980,208]' },
    { resourceId: 'tabletWide.sessionTabBar.tab.s2', bounds: '[988,112][1352,208]' },
    { resourceId: 'tabletWide.sessionTabBar.close.s2', bounds: '[1256,112][1352,208]' },
    { resourceId: 'workspaceSplit.divider', bounds: '[1752,0][1848,1600]' },
    { resourceId: 'workspaceSplit.dockedInspector', bounds: '[1802,0][2560,1600]' },
    { resourceId: 'workspaceSplit.closeButton', bounds: '[2450,8][2546,104]' },
    { resourceId: 'workspaceSplit.tabPicker', bounds: '[1824,112][2536,214]' },
    { resourceId: 'workspaceSplit.tab.info', bounds: '[1830,115][1960,211]' },
    { resourceId: 'workspaceSplit.tab.diff', bounds: '[1966,115][2116,211]' },
    { resourceId: 'workspaceSplit.tab.code', bounds: '[2122,115][2252,211]' },
    { resourceId: 'workspaceSplit.tab.artifacts', bounds: '[2258,115][2408,211]' },
    { resourceId: 'workspaceSplit.tab.terminal', bounds: '[2414,115][2530,211]' },
  ];

  const cleanPortraitOverlay = [
    { resourceId: 'tabletWide.shell', bounds: '[0,0][1600,2560]' },
    { resourceId: 'tabletWide.toolbar', bounds: '[0,0][1600,112]' },
    { resourceId: 'tabletWide.toolbar.sidebarButton', bounds: '[12,8][108,104]' },
    { resourceId: 'tabletWide.toolbar.moreButton', bounds: '[1390,8][1486,104]' },
    { resourceId: 'tabletWide.toolbar.inspectorButton', bounds: '[1492,8][1588,104]' },
    { resourceId: 'tabletWide.sidebar.scrim', bounds: '[0,0][1600,2560]' },
    { resourceId: 'tabletWide.sidebar', bounds: '[20,12][596,2540]' },
    { resourceId: 'tabletWide.sidebar.toggleButton', bounds: '[490,20][586,116]' },
  ];

  const cleanPortraitInspectorSheet = [
    { resourceId: 'tabletWide.shell', bounds: '[0,0][1600,2560]' },
    { resourceId: 'tabletWide.toolbar', bounds: '[0,0][1600,112]' },
    { resourceId: 'tabletWide.toolbar.sidebarButton', bounds: '[12,8][108,104]' },
    { resourceId: 'workspaceSplit.inspectorSheet', bounds: '[0,300][1600,2560]' },
    { resourceId: 'workspaceSplit.closeButton', bounds: '[1440,312][1580,408]' },
    { resourceId: 'workspaceSplit.tabPicker', bounds: '[24,420][1576,522]' },
    { resourceId: 'workspaceSplit.tab.info', bounds: '[30,423][210,519]' },
  ];

  const overlappingToolbar = [
    ...cleanLandscape.filter((n) => n.resourceId !== 'tabletWide.toolbar.diffButton'),
    { resourceId: 'tabletWide.toolbar.diffButton', bounds: '[1540,8][1636,104]' },
  ];
  const clippedToolbarButton = [
    ...cleanLandscape.filter((n) => n.resourceId !== 'tabletWide.toolbar.moreButton'),
    { resourceId: 'tabletWide.toolbar.moreButton', bounds: '[1740,8][1836,104]' },
  ];
  const undersizedButton = [
    ...cleanLandscape.filter((n) => n.resourceId !== 'tabletWide.toolbar.newMenu'),
    { resourceId: 'tabletWide.toolbar.newMenu', bounds: '[1480,20][1552,92]' }, // 36dp
  ];
  const dockedSidebarCollision = [
    ...cleanLandscape.filter((n) => n.resourceId !== 'tabletWide.sidebar'),
    { resourceId: 'tabletWide.sidebar', bounds: '[20,12][700,1580]' },
  ];
  const compactPhoneClean = [{ resourceId: 'fastpath.home.singlePane', bounds: '[0,0][1080,2400]' }];
  const compactPhoneLeakedWide = [{ resourceId: 'tabletWide.shell', bounds: '[0,0][1080,2400]' }];

  const rCleanLandscape = checkTabletWideLayout(cleanLandscape, {
    device: 'tablet',
    posture: 'landscape-light',
    expectWide: true,
    expectSidebar: 'docked',
    expectTabBar: true,
    expectInspector: 'docked',
    screenWidth: 2560,
    screenHeight: 1600,
    densityDpi: 320,
  });
  const rCleanOverlay = checkTabletWideLayout(cleanPortraitOverlay, {
    device: 'tablet',
    posture: 'portrait-overlay',
    expectWide: true,
    expectSidebar: 'overlay',
    expectTabBar: false,
    expectInspector: 'closed',
    screenWidth: 1600,
    screenHeight: 2560,
    densityDpi: 320,
  });
  const rCleanSheet = checkTabletWideLayout(cleanPortraitInspectorSheet, {
    device: 'tablet',
    posture: 'portrait-sheet',
    expectWide: true,
    expectSidebar: 'hidden',
    expectTabBar: false,
    expectInspector: 'sheet',
    screenWidth: 1600,
    screenHeight: 2560,
    densityDpi: 320,
  });
  const rOverlap = checkTabletWideLayout(overlappingToolbar, {
    expectWide: true,
    expectSidebar: 'docked',
    expectTabBar: true,
    expectInspector: 'docked',
    screenWidth: 2560,
    screenHeight: 1600,
    densityDpi: 320,
  });
  const rClipped = checkTabletWideLayout(clippedToolbarButton, {
    expectWide: true,
    expectSidebar: 'docked',
    expectTabBar: true,
    expectInspector: 'docked',
    screenWidth: 2560,
    screenHeight: 1600,
    densityDpi: 320,
  });
  const rUndersized = checkTabletWideLayout(undersizedButton, {
    expectWide: true,
    expectSidebar: 'docked',
    expectTabBar: true,
    expectInspector: 'docked',
    screenWidth: 2560,
    screenHeight: 1600,
    densityDpi: 320,
  });
  const rSidebarCollision = checkTabletWideLayout(dockedSidebarCollision, {
    expectWide: true,
    expectSidebar: 'docked',
    expectTabBar: true,
    expectInspector: 'docked',
    screenWidth: 2560,
    screenHeight: 1600,
    densityDpi: 320,
  });
  const rPhoneClean = checkTabletWideLayout(compactPhoneClean, {
    device: 'pixel',
    posture: 'compact',
    expectWide: false,
  });
  const rPhoneLeak = checkTabletWideLayout(compactPhoneLeakedWide, {
    device: 'pixel',
    posture: 'compact',
    expectWide: false,
  });

  const passed =
    rCleanLandscape.passed === true &&
    rCleanOverlay.passed === true &&
    rCleanSheet.passed === true &&
    rOverlap.passed === false &&
    rOverlap.controlCollisions.length >= 1 &&
    rClipped.passed === false &&
    rClipped.clippedControls.length >= 1 &&
    rUndersized.passed === false &&
    rUndersized.undersizedTargets.length >= 1 &&
    rSidebarCollision.passed === false &&
    rSidebarCollision.paneCollisions.length >= 1 &&
    rPhoneClean.passed === true &&
    rPhoneLeak.passed === false;

  return {
    passed,
    cases: {
      cleanLandscape: rCleanLandscape.passed,
      cleanPortraitOverlay: rCleanOverlay.passed,
      cleanPortraitInspectorSheet: rCleanSheet.passed,
      toolbarOverlapDetected: !rOverlap.passed,
      clippedToolbarButtonDetected: !rClipped.passed,
      undersizedTargetDetected: !rUndersized.passed,
      dockedSidebarCollisionDetected: !rSidebarCollision.passed,
      compactPhoneClean: rPhoneClean.passed,
      compactPhoneWideLeakDetected: !rPhoneLeak.passed,
    },
  };
}

function dumpAndroidLayout(serial) {
  const raw = runCmd('android', ['layout', `--device=${serial}`, '--full', '--flat', '--no-idle'], {
    timeout: 30_000,
    allowFail: true,
  });
  const jsonStart = raw.indexOf('[');
  const objStart = raw.indexOf('{');
  const start =
    jsonStart !== -1 && (objStart === -1 || jsonStart < objStart) ? jsonStart : objStart;
  if (start === -1) {
    return { raw, nodes: [] };
  }
  try {
    const parsed = JSON.parse(raw.slice(start));
    return { raw: parsed, nodes: flattenLayoutNodes(parsed) };
  } catch {
    return { raw, nodes: [] };
  }
}

function captureScreenPng(serial, outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  runCmd('android', ['screen', 'capture', `--device=${serial}`, '-o', outputPath], {
    timeout: 30_000,
  });
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
    throw new Error(`Screen capture missing or empty: ${outputPath}`);
  }
  return outputPath;
}

function findNode(nodes, predicate) {
  return nodes.find((n) => n.bounds && !n.offScreen && predicate(n)) || null;
}

function tapNode(serial, node) {
  if (!node?.bounds) throw new Error('Cannot tap node without bounds');
  runCmd('adb', ['-s', serial, 'shell', 'input', 'tap', String(node.bounds.centerX), String(node.bounds.centerY)]);
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

function openDeepLink(serial, uri) {
  runCmd('adb', [
    '-s',
    serial,
    'shell',
    `am start -W -a android.intent.action.VIEW -d ${shellQuote(uri)} ${APP_PACKAGE}`,
  ]);
}

async function waitForLayoutPredicate(serial, predicate, timeoutMs = 20_000, pollMs = 900) {
  const deadline = Date.now() + timeoutMs;
  let lastLayout = { raw: [], nodes: [] };
  while (Date.now() < deadline) {
    lastLayout = dumpAndroidLayout(serial);
    if (predicate(lastLayout.nodes)) {
      return lastLayout;
    }
    await sleep(pollMs);
  }
  return lastLayout;
}

function hasVisibleBottomDock(nodes, screenH) {
  return (
    findNode(nodes, (n) => n.resourceId.includes('dock.container')) ||
    findNode(nodes, (n) => n.resourceId.includes('dock.quickCaptureButton')) ||
    findNode(nodes, (n) => n.resourceId.includes('dock.serverSwitcherButton')) ||
    findNode(
      nodes,
      (n) =>
        (n.contentDesc === 'Quick capture to Notes' || n.contentDesc === 'Server switcher') &&
        n.text.trim() === '' &&
        !n.resourceId.includes('rail.') &&
        !n.resourceId.includes('desktop.') &&
        n.bounds.top > screenH * 0.82
    )
  );
}

function hasCompactBottomPill(nodes, screenH) {
  const dockAnchor = hasVisibleBottomDock(nodes, screenH);
  const railSearch = findNode(
    nodes,
    (n) =>
      n.resourceId.includes('rail.container') ||
      n.resourceId.includes('rail.searchButton') ||
      n.contentDesc === 'Command Palette (Ctrl+K)'
  );
  return { present: Boolean(dockAnchor && !railSearch), dockAnchor, railSearch };
}

function hasNavigationRail(nodes, screenW) {
  const railAnchor =
    findNode(nodes, (n) => n.resourceId.includes('rail.container')) ||
    findNode(nodes, (n) => n.resourceId.includes('rail.searchButton')) ||
    findNode(nodes, (n) => n.contentDesc === 'Command Palette (Ctrl+K)' && n.bounds.right < screenW * 0.35) ||
    findNode(nodes, (n) => n.contentDesc === 'Quick capture to Notes' && n.bounds.top < 400 && n.bounds.right < screenW * 0.35);
  const bottomDock = findNode(nodes, (n) => n.resourceId.includes('dock.container'));
  return { present: Boolean(railAnchor && !bottomDock), railAnchor, bottomDock };
}

function hasTabletopSplitDeck(nodes, screenH) {
  const badge =
    findNode(nodes, (n) => n.resourceId.includes('shell.tabletopSplitDeck')) ||
    findNode(nodes, (n) => n.resourceId.includes('tabletop.postureBadge')) ||
    findNode(nodes, (n) => n.text.trim() === 'Tabletop Split');
  const fullViewBtn =
    findNode(nodes, (n) => n.resourceId.includes('tabletop.expandFullScreenButton')) ||
    findNode(nodes, (n) => n.text.trim() === 'Full View');
  const inLowerHalf = Boolean(badge && badge.bounds.top >= screenH * 0.28);
  return { present: Boolean(badge && fullViewBtn && inLowerHalf), badge, fullViewBtn };
}

// ---------------------------------------------------------------------------
// Onboarding + Login Flow on an Android Emulator
// ---------------------------------------------------------------------------

async function onboardAndSignIn(serial, serverInfo) {
  runCmd('adb', ['-s', serial, 'shell', 'pm', 'clear', APP_PACKAGE]);
  // Grant notification and API 37 local-network permissions upfront so system dialogs never block automated UI checks.
  runCmd('adb', ['-s', serial, 'shell', 'pm', 'grant', APP_PACKAGE, 'android.permission.POST_NOTIFICATIONS'], {
    allowFail: true,
  });
  runCmd('adb', ['-s', serial, 'shell', 'pm', 'grant', APP_PACKAGE, 'android.permission.ACCESS_LOCAL_NETWORK'], {
    allowFail: true,
  });

  const addUri = `pocketagent://add?url=${encodeURIComponent(serverInfo.baseUrl)}&name=${encodeURIComponent('QA Server')}`;
  openDeepLink(serial, addUri);

  // Dismiss any runtime permission dialog (e.g. ACCESS_LOCAL_NETWORK on API 37) if it appears before onboarding settles.
  await sleep(1200);
  const initialDialogLayout = dumpAndroidLayout(serial);
  const allowPermBtn = findNode(
    initialDialogLayout.nodes,
    (n) =>
      n.resourceId.includes('permission_allow_button') ||
      n.resourceId.includes('permission_allow_foreground_only_button')
  );
  if (allowPermBtn) {
    tapNode(serial, allowPermBtn);
    await sleep(800);
  }

  // Wait for onboarding probe completion ("reachable"), then let layout settle before reading Save bounds.
  await waitForLayoutPredicate(
    serial,
    (nodes) => Boolean(findNode(nodes, (n) => n.text.includes('reachable'))),
    25_000
  );
  await sleep(500);

  const findOnboardingSaveButton = (nodes) =>
    findNode(nodes, (n) => n.resourceId.includes('onboarding.saveButton')) ||
    findNode(nodes, (n) => n.text === 'Add & Connect' || n.text === 'Connect');

  let onboardLayout = dumpAndroidLayout(serial);
  let saveBtn = findOnboardingSaveButton(onboardLayout.nodes);

  // On compact/portrait or shorter landscape layouts with the optional mTLS card visible, scroll down if needed.
  if (!saveBtn) {
    const dims = getDisplayDimensions(serial);
    const cx = Math.round(dims.width / 2);
    runCmd('adb', [
      '-s',
      serial,
      'shell',
      'input',
      'swipe',
      String(cx),
      String(Math.round(dims.height * 0.78)),
      String(cx),
      String(Math.round(dims.height * 0.25)),
      '400',
    ]);
    await sleep(600);
    onboardLayout = dumpAndroidLayout(serial);
    saveBtn = findOnboardingSaveButton(onboardLayout.nodes);
  }
  if (!saveBtn) {
    throw new Error(`Could not find onboarding Connect button on ${serial}`);
  }
  tapNode(serial, saveBtn);
  await sleep(1200);

  // If onboarding is still visible (e.g. first tap dismissed focus or hit mid-layout), tap Save once more.
  const checkAfterSave = dumpAndroidLayout(serial);
  const stillSaveBtn = findOnboardingSaveButton(checkAfterSave.nodes);
  if (stillSaveBtn) {
    tapNode(serial, stillSaveBtn);
  }

  const isAuthenticatedChrome = (nodes) =>
    Boolean(
      findNode(nodes, (n) => n.contentDesc === 'Quick capture to Notes') ||
        findNode(nodes, (n) => n.resourceId.includes('tabletWide.shell')) ||
        findNode(nodes, (n) => n.resourceId.includes('tabletWide.toolbar')) ||
        findNode(nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton'))
    );

  // Wait for Onboarding screen to dismiss and WebView token EditText (or authenticated Home chrome) to appear.
  const loginLayout = await waitForLayoutPredicate(
    serial,
    (nodes) => {
      const stillOnboarding = Boolean(findOnboardingSaveButton(nodes));
      if (stillOnboarding) return false;
      return Boolean(findNode(nodes, (n) => n.className.includes('EditText')) || isAuthenticatedChrome(nodes));
    },
    35_000
  );

  const alreadyAuthed = isAuthenticatedChrome(loginLayout.nodes);
  if (!alreadyAuthed) {
    const tokenInput =
      findNode(loginLayout.nodes, (n) => n.className.includes('EditText')) ||
      findNode(loginLayout.nodes, (n) => /access token/i.test(n.text) || /access token/i.test(n.contentDesc));
    if (!tokenInput) {
      throw new Error(`Could not find WebView token input on ${serial}`);
    }
    tapNode(serial, tokenInput);
    await sleep(500);
    runCmd('adb', ['-s', serial, 'shell', 'input', 'text', serverInfo.token]);
    await sleep(500);

    // Try Enter submit first (works even if IME covers the Sign in button on foldables).
    runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_ENTER']);
    await sleep(1000);

    // If still on login screen, dismiss IME and tap the exact "Sign in" submit button
    // (never substring-match "Sign in with another device").
    let postSubmit = dumpAndroidLayout(serial);
    if (!isAuthenticatedChrome(postSubmit.nodes)) {
      runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], { allowFail: true });
      await sleep(500);
      postSubmit = dumpAndroidLayout(serial);
      const exactSignInBtn =
        findNode(postSubmit.nodes, (n) => /^sign in$/i.test(n.text.trim())) ||
        findNode(postSubmit.nodes, (n) => /^sign in$/i.test(n.contentDesc.trim()));
      if (exactSignInBtn) {
        tapNode(serial, exactSignInBtn);
      }
    }
  }

  // Wait until authenticated top-level chrome (WebView dock/rail OR Native/Wide Tablet Home) appears.
  let homeLayout = await waitForLayoutPredicate(
    serial,
    (nodes) => Boolean(isAuthenticatedChrome(nodes) || findNode(nodes, (n) => n.text === 'Agents' && n.bounds)),
    20_000
  );
  // One explicit retry tap if the exact Sign in button is still visible (e.g. IME dismissal absorbed first tap).
  if (!isAuthenticatedChrome(homeLayout.nodes)) {
    const retrySignInBtn =
      findNode(homeLayout.nodes, (n) => /^sign in$/i.test(n.text.trim())) ||
      findNode(homeLayout.nodes, (n) => /^sign in$/i.test(n.contentDesc.trim()));
    if (retrySignInBtn) {
      tapNode(serial, retrySignInBtn);
      homeLayout = await waitForLayoutPredicate(serial, (nodes) => isAuthenticatedChrome(nodes), 15_000);
    }
  }
  if (!isAuthenticatedChrome(homeLayout.nodes)) {
    throw new Error(`PocketAgent did not reach authenticated Home chrome on ${serial}`);
  }
  // Hide IME cleanly if still open.
  runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_ESCAPE'], { allowFail: true });
  await sleep(600);
  return {
    landedInWideTabletNative: Boolean(findNode(homeLayout.nodes, (n) => n.resourceId.includes('tabletWide.shell'))),
    landedInCompactNative: Boolean(findNode(homeLayout.nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton'))),
  };
}

// ---------------------------------------------------------------------------
// Per-Screen Checks Shared Across Form Factors
// ---------------------------------------------------------------------------

async function verifyStructuredChat(serial, deviceTag, serverInfo, reportDir, checks, screenshots) {
  const route = encodeURIComponent(serverInfo.routes.structuredChat);
  openDeepLink(serial, `pocketagent://open?route=${route}`);
  await waitForLayoutPredicate(
    serial,
    (nodes) =>
      Boolean(
        findNode(nodes, (n) => n.text.includes('Verified structured chat') || n.text.includes('Paragraph 1'))
      ),
    18_000
  );
  await sleep(1000);

  const pngPath = path.join(reportDir, `${deviceTag}-structured-chat.png`);
  captureScreenPng(serial, pngPath);
  screenshots.push(path.relative(REPO_ROOT, pngPath));

  const pixelRes = inspectPNG(pngPath, 'light-chat');
  const dims = getDisplayDimensions(serial);
  const layout = dumpAndroidLayout(serial);
  const dockHidden = !hasVisibleBottomDock(layout.nodes, dims.height);

  const passed = pixelRes.passed && dockHidden;
  checks.push({
    id: `${deviceTag}.structured_chat_light_surface`,
    device: deviceTag,
    status: passed ? 'passed' : 'failed',
    details: {
      pixel: pixelRes,
      dockHiddenInChat: dockHidden,
    },
  });
}

async function verifyPtyTerminal(serial, deviceTag, serverInfo, reportDir, checks, screenshots) {
  const route = encodeURIComponent(serverInfo.routes.ptyTerminal);
  openDeepLink(serial, `pocketagent://open?route=${route}`);
  await sleep(1400);
  await waitForLayoutPredicate(
    serial,
    (nodes) => !findNode(nodes, (n) => /opening session/i.test(n.text)),
    15_000,
    800
  );
  await sleep(1600);

  const pngPath = path.join(reportDir, `${deviceTag}-pty-terminal.png`);
  captureScreenPng(serial, pngPath);
  let pixelRes = inspectPNG(pngPath, 'dark-terminal');
  if (!pixelRes.passed && pixelRes.regions.center.meanLuminance > 0.5) {
    // Allow extra xterm canvas mount settle on slower wide/tablet emulators before failing.
    await sleep(3000);
    captureScreenPng(serial, pngPath);
    pixelRes = inspectPNG(pngPath, 'dark-terminal');
  }
  screenshots.push(path.relative(REPO_ROOT, pngPath));

  const dims = getDisplayDimensions(serial);
  const layout = dumpAndroidLayout(serial);
  const dockHidden = !hasVisibleBottomDock(layout.nodes, dims.height);

  const passed = pixelRes.passed && dockHidden;
  checks.push({
    id: `${deviceTag}.pty_terminal_dark_surface`,
    device: deviceTag,
    status: passed ? 'passed' : 'failed',
    details: {
      pixel: pixelRes,
      dockHiddenInTerminal: dockHidden,
    },
  });
}

async function verifyNotesAndSelectionOverlap(serial, deviceTag, serverInfo, reportDir, checks, screenshots) {
  openDeepLink(serial, `pocketagent://notes/${serverInfo.notesVaultId}/${serverInfo.notesNotePath}`);
  await waitForLayoutPredicate(
    serial,
    (nodes) =>
      Boolean(
        findNode(
          nodes,
          (n) =>
            n.text.includes('Select any sentence') ||
            n.text.includes('This seeded Markdown note') ||
            n.text.includes('Selection & Annotation Target')
        )
      ),
    18_000
  );
  await sleep(1100);

  // Re-dump after layout/toolbar animations settle so paragraph bounds are exact.
  const settledNotesLayout = dumpAndroidLayout(serial);
  const dims = getDisplayDimensions(serial);
  const primaryTarget = findNode(
    settledNotesLayout.nodes,
    (n) =>
      n.text.includes('This seeded Markdown note') ||
      n.text.includes('Select any sentence') ||
      n.text.includes('Additional scrollable body')
  );
  const fallbackTarget = findNode(
    settledNotesLayout.nodes,
    (n) => n !== primaryTarget && (n.text.includes('Select any sentence') || n.text.includes('Additional scrollable body'))
  );

  const longPressNode = async (target, xFraction, holdMs) => {
    if (!target?.bounds) return;
    const cx = Math.round(target.bounds.left + Math.min(180, Math.max(48, target.bounds.width * xFraction)));
    const cy = target.bounds.centerY;
    runCmd('adb', ['-s', serial, 'shell', 'input', 'swipe', String(cx), String(cy), String(cx), String(cy), String(holdMs)], {
      allowFail: true,
    });
    await sleep(950);
  };

  await longPressNode(primaryTarget, 0.22, 850);
  let postSelectLayout = dumpAndroidLayout(serial);
  let overlapRes = checkLayoutOverlaps(postSelectLayout.raw, {
    device: deviceTag,
    posture: deviceTag,
    mode: 'notes-selection',
    requireNodes: true,
    screenWidth: dims.width,
    screenHeight: dims.height,
  });

  if (overlapRes.selectionNodeCount === 0) {
    await longPressNode(fallbackTarget || primaryTarget, 0.35, 950);
    postSelectLayout = dumpAndroidLayout(serial);
    overlapRes = checkLayoutOverlaps(postSelectLayout.raw, {
      device: deviceTag,
      posture: deviceTag,
      mode: 'notes-selection',
      requireNodes: true,
      screenWidth: dims.width,
      screenHeight: dims.height,
    });
  }

  const pngPath = path.join(reportDir, `${deviceTag}-notes.png`);
  captureScreenPng(serial, pngPath);
  screenshots.push(path.relative(REPO_ROOT, pngPath));

  const pixelRes = inspectPNG(pngPath, 'light-notes');
  const isWide = deviceTag === 'fold-open' || deviceTag === 'tablet';
  const railOverlapRes = isWide
    ? checkLayoutOverlaps(postSelectLayout.raw, {
        device: deviceTag,
        posture: deviceTag,
        mode: 'navigation-rail',
        requireNodes: true,
        screenWidth: dims.width,
        screenHeight: dims.height,
      })
    : null;

  // Dismiss any active WebView text-selection handles & floating ActionMode cleanly by tapping
  // empty left margin (never near the floating Copy/Share/Select all popup).
  runCmd('adb', ['-s', serial, 'shell', 'input', 'tap', '24', String(Math.round(dims.height * 0.65))], {
    allowFail: true,
  });
  await sleep(400);
  const afterClear = dumpAndroidLayout(serial);
  if (findNode(afterClear.nodes, (n) => /^select all$/i.test(n.text.trim()))) {
    runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], { allowFail: true });
    await sleep(400);
  }

  const passed = pixelRes.passed && overlapRes.passed && (railOverlapRes ? railOverlapRes.passed : true);
  checks.push({
    id: `${deviceTag}.notes_surface_and_zero_selection_dock_overlap`,
    device: deviceTag,
    status: passed ? 'passed' : 'failed',
    details: {
      pixel: pixelRes,
      overlaps: overlapRes,
      railOverlaps: railOverlapRes,
    },
  });
}

async function setFastPathToggleViaSwitcher(serial, desiredChecked) {
  openDeepLink(serial, 'pocketagent://switch');
  await waitForLayoutPredicate(
    serial,
    (nodes) => Boolean(findNode(nodes, (n) => n.text === 'Servers & Security')),
    12_000
  );
  const dims = getDisplayDimensions(serial);
  const cx = Math.round(dims.width / 2);

  const findToggleIn = (nodes) =>
    findNode(nodes, (n) => n.resourceId.includes('switcher.fastPathToggle')) ||
    findNode(nodes, (n) => /^Native Fast-Path Home & Chat/i.test(n.contentDesc));

  const readCheckedState = (nodes, node) => {
    const descNode = findNode(nodes, (n) => /^Native Fast-Path Home & Chat\s*\((On|Off)\)/i.test(n.contentDesc));
    const desc = (descNode && descNode.contentDesc) || (node && node.contentDesc) || '';
    if (/\(On\)$/i.test(desc)) return true;
    if (/\(Off\)$/i.test(desc)) return false;
    return Boolean(node && node.state.some((s) => /^(checked|on)$/i.test(String(s))));
  };

  const isComfortablyVisible = (node) =>
    Boolean(
      node &&
        node.bounds &&
        node.bounds.height >= 40 &&
        node.bounds.top >= Math.round(dims.height * 0.14) &&
        node.bounds.bottom <= Math.round(dims.height * 0.84)
    );

  let lastLayout = dumpAndroidLayout(serial);
  let toggleNode = null;
  let lastBottom = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    lastLayout = dumpAndroidLayout(serial);
    const found = findToggleIn(lastLayout.nodes);
    if (found) {
      toggleNode = found;
      if (isComfortablyVisible(found)) break;
      // Stop if the sheet reached the end of scroll and stopped moving.
      if (lastBottom !== null && Math.abs(found.bounds.bottom - lastBottom) < 8) break;
      lastBottom = found.bounds.bottom;
      // Toggle is clipped near the bottom (e.g. behind the navigation bar on fold-closed) or top;
      // nudge it into the middle without overshooting.
      const fromY = found.bounds.bottom > Math.round(dims.height * 0.84) ? 0.72 : 0.32;
      const toY = found.bounds.bottom > Math.round(dims.height * 0.84) ? 0.40 : 0.64;
      runCmd('adb', [
        '-s',
        serial,
        'shell',
        'input',
        'swipe',
        String(cx),
        String(Math.round(dims.height * fromY)),
        String(cx),
        String(Math.round(dims.height * toY)),
        '350',
      ]);
      await sleep(600);
      continue;
    }
    runCmd('adb', [
      '-s',
      serial,
      'shell',
      'input',
      'swipe',
      String(cx),
      String(Math.round(dims.height * 0.78)),
      String(cx),
      String(Math.round(dims.height * 0.25)),
      '400',
    ]);
    await sleep(600);
  }
  if (!toggleNode) {
    runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], { allowFail: true });
    return false;
  }

  for (let tapAttempt = 0; tapAttempt < 2; tapAttempt++) {
    const currentlyChecked = readCheckedState(lastLayout.nodes, toggleNode);
    if (currentlyChecked === desiredChecked) break;
    tapNode(serial, toggleNode);
    await sleep(900);
    lastLayout = dumpAndroidLayout(serial);
    const updatedToggle = findToggleIn(lastLayout.nodes);
    if (!updatedToggle) {
      // Enabling Fast-Path auto-dismisses ServerSwitcherSheet.
      break;
    }
    toggleNode = updatedToggle;
  }
  // Turning Fast-Path OFF keeps ServerSwitcherSheet open (and scrolling down may have moved
  // the top "Servers & Security" header off-screen). Dismiss until no switcher nodes remain.
  const isSwitcherVisible = (nodes) =>
    Boolean(
      findNode(
        nodes,
        (n) =>
          n.resourceId.includes('switcher.') ||
          n.text === 'Servers & Security' ||
          /^Native Fast-Path Home & Chat/i.test(n.text) ||
          /^Native Fast-Path Home & Chat/i.test(n.contentDesc)
      )
    );
  for (let dismissAttempt = 0; dismissAttempt < 3; dismissAttempt++) {
    const afterToggle = dumpAndroidLayout(serial);
    if (!isSwitcherVisible(afterToggle.nodes)) break;
    runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], { allowFail: true });
    await sleep(700);
  }
  if (!desiredChecked) {
    await waitForLayoutPredicate(
      serial,
      (nodes) => !findNode(nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton')),
      6_000,
      500
    );
  }
  return true;
}

async function verifyFastPathReturnPillOverlap(serial, deviceTag, serverInfo, reportDir, checks, screenshots) {
  const toggledOn = await setFastPathToggleViaSwitcher(serial, true);
  if (!toggledOn) {
    checks.push({
      id: `${deviceTag}.native_home_return_pill_zero_overlap`,
      device: deviceTag,
      status: 'failed',
      details: { error: 'Could not locate Native Fast-Path toggle in ServerSwitcherSheet' },
    });
    return;
  }

  try {
    const nativeHomeLayout = await waitForLayoutPredicate(
      serial,
      (nodes) =>
        Boolean(
          findNode(nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton')) ||
            findNode(nodes, (n) => n.text.trim() === 'Web')
        ),
      15_000
    );
    const fullWebBtn =
      findNode(nativeHomeLayout.nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton')) ||
      findNode(nativeHomeLayout.nodes, (n) => n.text.trim() === 'Web');
    if (!fullWebBtn) {
      checks.push({
        id: `${deviceTag}.native_home_return_pill_zero_overlap`,
        device: deviceTag,
        status: 'failed',
        details: { error: 'Could not locate Web handoff button on NativeHomeScreen' },
      });
      return;
    }

    tapNode(serial, fullWebBtn);
    const handedOffLayout = await waitForLayoutPredicate(
      serial,
      (nodes) =>
        Boolean(
          findNode(nodes, (n) => n.resourceId.includes('shell.nativeHomeReturnPill')) ||
            findNode(nodes, (n) => n.contentDesc === 'Return to Native Home')
        ),
      15_000
    );
    await sleep(900);

    const dims = getDisplayDimensions(serial);
    const finalLayout = dumpAndroidLayout(serial);
    const pngPath = path.join(reportDir, `${deviceTag}-fastpath-return-pill.png`);
    captureScreenPng(serial, pngPath);
    screenshots.push(path.relative(REPO_ROOT, pngPath));

    const returnOverlap = checkLayoutOverlaps(finalLayout.raw, {
      device: deviceTag,
      posture: deviceTag,
      mode: 'native-home-return',
      requireNodes: true,
      screenWidth: dims.width,
      screenHeight: dims.height,
    });
    const isWide = deviceTag === 'fold-open' || deviceTag === 'tablet';
    const railOverlap = isWide
      ? checkLayoutOverlaps(finalLayout.raw, {
          device: deviceTag,
          posture: deviceTag,
          mode: 'navigation-rail',
          requireNodes: true,
          screenWidth: dims.width,
          screenHeight: dims.height,
        })
      : null;

    const pillNode =
      findNode(finalLayout.nodes, (n) => n.resourceId.includes('shell.nativeHomeReturnPill')) ||
      findNode(finalLayout.nodes, (n) => n.contentDesc === 'Return to Native Home') ||
      findNode(handedOffLayout.nodes, (n) => n.contentDesc === 'Return to Native Home');
    let returnedToNativeHome = false;
    if (pillNode) {
      tapNode(serial, pillNode);
      const returnedLayout = await waitForLayoutPredicate(
        serial,
        (nodes) =>
          Boolean(
            findNode(nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton')) ||
              findNode(nodes, (n) => n.text.trim() === 'Web')
          ),
        8_000
      );
      returnedToNativeHome = Boolean(
        findNode(returnedLayout.nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton')) ||
          findNode(returnedLayout.nodes, (n) => n.text.trim() === 'Web')
      );
    }

    const passed =
      returnOverlap.passed &&
      (railOverlap ? railOverlap.passed : true) &&
      returnedToNativeHome;
    checks.push({
      id: `${deviceTag}.native_home_return_pill_zero_overlap`,
      device: deviceTag,
      status: passed ? 'passed' : 'failed',
      details: {
        returnPillOverlap: returnOverlap,
        railOverlap,
        returnedToNativeHome,
      },
    });
  } finally {
    await setFastPathToggleViaSwitcher(serial, false);
    openDeepLink(serial, 'pocketagent://open?route=%23%2F');
    await sleep(900);
  }
}

async function verifyDiagnosticsZeroLeaks(serial, deviceTag, serverInfo, reportDir, checks, screenshots) {
  openDeepLink(serial, 'pocketagent://switch');
  const switcherLayout = await waitForLayoutPredicate(
    serial,
    (nodes) => Boolean(findNode(nodes, (n) => n.text === 'Diagnostics' || n.resourceId.includes('switcher.diagnosticsButton'))),
    12_000
  );

  const diagBtn =
    findNode(switcherLayout.nodes, (n) => n.resourceId.includes('switcher.diagnosticsButton')) ||
    findNode(switcherLayout.nodes, (n) => n.text === 'Diagnostics');
  if (!diagBtn) {
    checks.push({
      id: `${deviceTag}.diagnostics_zero_secret_leaks`,
      device: deviceTag,
      status: 'failed',
      details: { error: 'Could not locate Diagnostics button in ServerSwitcherSheet' },
    });
    return;
  }

  tapNode(serial, diagBtn);
  const diagLayout = await waitForLayoutPredicate(
    serial,
    (nodes) =>
      Boolean(
        findNode(nodes, (n) => n.text.includes('Zero-secret health & network inspector') || n.text === 'Connectivity & Server')
      ),
    15_000
  );
  await sleep(1200);

  const pngPath = path.join(reportDir, `${deviceTag}-diagnostics.png`);
  captureScreenPng(serial, pngPath);
  screenshots.push(path.relative(REPO_ROOT, pngPath));

  // Scroll down to also capture bottom metrics + Copy Redacted Summary button.
  const dims = getDisplayDimensions(serial);
  const cx = Math.round(dims.width / 2);
  runCmd('adb', [
    '-s',
    serial,
    'shell',
    'input',
    'swipe',
    String(cx),
    String(Math.round(dims.height * 0.78)),
    String(cx),
    String(Math.round(dims.height * 0.22)),
    '450',
  ]);
  await sleep(700);
  const diagBottomLayout = dumpAndroidLayout(serial);

  const copyBtn =
    findNode(diagBottomLayout.nodes, (n) => n.resourceId.includes('diagnostics.copySummaryButton')) ||
    findNode(diagBottomLayout.nodes, (n) => /copy redacted summary/i.test(n.text));
  if (copyBtn) {
    tapNode(serial, copyBtn);
    await sleep(400);
  }

  const allText = [...diagLayout.nodes, ...diagBottomLayout.nodes]
    .map((n) => `${n.text} ${n.contentDesc}`.trim())
    .filter(Boolean)
    .join('\n');

  const leakResult = checkDiagnosticsLeaks(allText, serverInfo.token, SEEDED_PROMPT_SENTINEL);
  const originVisible = allText.includes(serverInfo.baseUrl) || allText.includes(serverInfo.hostIP);

  // Close diagnostics cleanly
  const doneBtn =
    findNode(diagBottomLayout.nodes, (n) => n.contentDesc === 'Close diagnostics') ||
    findNode(diagLayout.nodes, (n) => n.contentDesc === 'Close diagnostics');
  if (doneBtn) {
    tapNode(serial, doneBtn);
  } else {
    runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], { allowFail: true });
  }
  await sleep(500);

  checks.push({
    id: `${deviceTag}.diagnostics_zero_secret_leaks`,
    device: deviceTag,
    status: leakResult.passed && originVisible ? 'passed' : 'failed',
    details: {
      originVisible,
      leakScan: leakResult,
    },
  });
}

// ---------------------------------------------------------------------------
// Per-Device Suites (Pixel, Fold Closed/Open/Half-Tabletop, Tablet)
// ---------------------------------------------------------------------------

async function runPixelSuite(serial, serverInfo, reportDir, checks, screenshots) {
  logStep(`Running pixel suite on ${serial}...`);
  runCmd('adb', ['-s', serial, 'install', '-r', DEFAULT_APK_PATH], { timeout: 120_000 });
  await onboardAndSignIn(serial, serverInfo);

  // 1. Compact Phone Bottom Pill check on Home
  openDeepLink(serial, 'pocketagent://open?route=%23%2F');
  await sleep(1200);
  const dims = getDisplayDimensions(serial);
  const homeLayout = dumpAndroidLayout(serial);
  const homePng = path.join(reportDir, 'pixel-home.png');
  captureScreenPng(serial, homePng);
  screenshots.push(path.relative(REPO_ROOT, homePng));

  const pillCheck = hasCompactBottomPill(homeLayout.nodes, dims.height);
  const homeDockOverlap = checkLayoutOverlaps(homeLayout.raw, {
    device: 'pixel',
    posture: 'phone',
    mode: 'bottom-dock-chrome',
    requireNodes: true,
    screenWidth: dims.width,
    screenHeight: dims.height,
  });
  checks.push({
    id: 'pixel.adaptive_compact_bottom_pill',
    device: 'pixel',
    status: pillCheck.present && homeDockOverlap.passed ? 'passed' : 'failed',
    details: {
      display: dims,
      hasBottomPill: Boolean(pillCheck.dockAnchor),
      hasNavigationRail: Boolean(pillCheck.railSearch),
      dockBounds: pillCheck.dockAnchor?.bounds || null,
      overlaps: homeDockOverlap,
    },
  });

  // 2. Structured Chat (#ffffff light)
  await verifyStructuredChat(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 3. PTY Terminal (#0b0e13 dark)
  await verifyPtyTerminal(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 4. Notes Vault + Zero Selection Bar / Bottom Dock Overlap
  await verifyNotesAndSelectionOverlap(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 5. Fast-Path Return to Native Home pill zero overlap vs WebView
  await verifyFastPathReturnPillOverlap(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 6. Diagnostics Zero-Secret Leak Scan
  await verifyDiagnosticsZeroLeaks(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
}

async function runFoldSuite(serial, serverInfo, reportDir, checks, screenshots) {
  logStep(`Running fold (closed/open/half tabletop) suite on ${serial}...`);
  // Reset posture to open & portrait before install/onboarding.
  runCmd('android-emu', ['posture', 'open'], { timeout: 30_000 });
  runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'], { allowFail: true });
  runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '0'], { allowFail: true });
  await sleep(1200);

  runCmd('adb', ['-s', serial, 'install', '-r', DEFAULT_APK_PATH], { timeout: 120_000 });
  await onboardAndSignIn(serial, serverInfo);

  try {
    // 1. Fold CLOSED -> Compact Bottom Pill
    logStep('Transitioning fold -> closed...');
    runCmd('android-emu', ['posture', 'closed'], { timeout: 30_000 });
    await sleep(2200);
    openDeepLink(serial, 'pocketagent://open?route=%23%2F');
    await sleep(1500);

    const closedDims = getDisplayDimensions(serial);
    const closedLayout = dumpAndroidLayout(serial);
    const closedPng = path.join(reportDir, 'fold-closed-home.png');
    captureScreenPng(serial, closedPng);
    screenshots.push(path.relative(REPO_ROOT, closedPng));

    const closedPill = hasCompactBottomPill(closedLayout.nodes, closedDims.height);
    const closedDockOverlap = checkLayoutOverlaps(closedLayout.raw, {
      device: 'fold-closed',
      posture: 'fold-closed',
      mode: 'bottom-dock-chrome',
      requireNodes: true,
      screenWidth: closedDims.width,
      screenHeight: closedDims.height,
    });
    checks.push({
      id: 'fold-closed.adaptive_compact_bottom_pill',
      device: 'fold-closed',
      status: closedPill.present && closedDockOverlap.passed ? 'passed' : 'failed',
      details: {
        display: closedDims,
        hasBottomPill: Boolean(closedPill.dockAnchor),
        hasNavigationRail: Boolean(closedPill.railSearch),
        dockBounds: closedPill.dockAnchor?.bounds || null,
        overlaps: closedDockOverlap,
      },
    });

    // Verify Notes floating selection bar / compact Bottom Dock zero overlap on closed foldable
    await verifyNotesAndSelectionOverlap(serial, 'fold-closed', serverInfo, reportDir, checks, screenshots);
    // Verify Return to Native Home pill zero overlap on closed foldable
    await verifyFastPathReturnPillOverlap(serial, 'fold-closed', serverInfo, reportDir, checks, screenshots);

    // 2. Fold OPEN -> Persistent NavigationRail
    logStep('Transitioning fold -> open...');
    runCmd('android-emu', ['posture', 'open'], { timeout: 30_000 });
    await sleep(2400);
    openDeepLink(serial, 'pocketagent://open?route=%23%2F');
    await sleep(1400);

    const openDims = getDisplayDimensions(serial);
    const openLayout = dumpAndroidLayout(serial);
    const openPng = path.join(reportDir, 'fold-open-home.png');
    captureScreenPng(serial, openPng);
    screenshots.push(path.relative(REPO_ROOT, openPng));

    const openRail = hasNavigationRail(openLayout.nodes, openDims.width);
    const openRailOverlap = checkLayoutOverlaps(openLayout.raw, {
      device: 'fold-open',
      posture: 'fold-open',
      mode: 'navigation-rail',
      requireNodes: true,
      screenWidth: openDims.width,
      screenHeight: openDims.height,
    });
    checks.push({
      id: 'fold-open.adaptive_navigation_rail',
      device: 'fold-open',
      status: openRail.present && openRailOverlap.passed ? 'passed' : 'failed',
      details: {
        display: openDims,
        hasNavigationRail: Boolean(openRail.railAnchor),
        hasBottomDock: Boolean(openRail.bottomDock),
        railBounds: openRail.railAnchor?.bounds || null,
        overlaps: openRailOverlap,
      },
    });

    // Verify Structured Chat, PTY Terminal & Notes Rail zero overlap on fold-open
    await verifyStructuredChat(serial, 'fold-open', serverInfo, reportDir, checks, screenshots);
    await verifyPtyTerminal(serial, 'fold-open', serverInfo, reportDir, checks, screenshots);
    await verifyNotesAndSelectionOverlap(serial, 'fold-open', serverInfo, reportDir, checks, screenshots);

    // 3. Fold HALF (Tabletop Split) -> Horizontal hinge splits top WebView + bottom TabletopControlDeck
    logStep('Transitioning fold -> half (tabletop split)...');
    openDeepLink(serial, 'pocketagent://open?route=%23%2F');
    await sleep(800);
    runCmd('android-emu', ['posture', 'half'], { timeout: 30_000 });
    await sleep(1800);

    // Check portrait first; on vertical-hinge foldables (Pixel Fold / Z Fold), rotating 90deg to
    // landscape orients the hinge horizontally so Jetpack WindowManager emits HORIZONTAL tabletop!
    let halfLayout = dumpAndroidLayout(serial);
    let halfDims = getDisplayDimensions(serial);
    let tabletopCheck = hasTabletopSplitDeck(halfLayout.nodes, halfDims.height);
    if (!tabletopCheck.present) {
      runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '1'], { allowFail: true });
      await sleep(2200);
      halfLayout = await waitForLayoutPredicate(
        serial,
        (nodes) => hasTabletopSplitDeck(nodes, getDisplayDimensions(serial).height).present,
        10_000
      );
      halfDims = getDisplayDimensions(serial);
      tabletopCheck = hasTabletopSplitDeck(halfLayout.nodes, halfDims.height);
    }

    const halfPng = path.join(reportDir, 'fold-half-tabletop.png');
    captureScreenPng(serial, halfPng);
    screenshots.push(path.relative(REPO_ROOT, halfPng));

    const tabletopOverlap = checkLayoutOverlaps(halfLayout.raw, {
      device: 'fold-half',
      posture: 'fold-half',
      mode: 'tabletop-deck',
      requireNodes: true,
      screenWidth: halfDims.width,
      screenHeight: halfDims.height,
    });

    checks.push({
      id: 'fold-half.adaptive_tabletop_split',
      device: 'fold-half',
      status: tabletopCheck.present && tabletopOverlap.passed ? 'passed' : 'failed',
      details: {
        display: halfDims,
        hasTabletopBadge: Boolean(tabletopCheck.badge),
        hasFullViewButton: Boolean(tabletopCheck.fullViewBtn),
        deckTopPx: tabletopCheck.badge?.bounds?.top || null,
        overlaps: tabletopOverlap,
      },
    });
  } finally {
    // Always restore fold to portrait + open posture cleanly.
    runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '0'], { allowFail: true });
    runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '1'], {
      allowFail: true,
    });
    runCmd('android-emu', ['posture', 'open'], { timeout: 30_000, allowFail: true });
  }
}

async function runTabletSuite(serial, serverInfo, reportDir, checks, screenshots) {
  logStep(`Running tablet suite on ${serial}...`);
  runCmd('adb', ['-s', serial, 'install', '-r', DEFAULT_APK_PATH], { timeout: 120_000 });
  await onboardAndSignIn(serial, serverInfo);

  // 1. Expanded Tablet NavigationRail check on Home
  openDeepLink(serial, 'pocketagent://open?route=%23%2F');
  await sleep(1400);
  const dims = getDisplayDimensions(serial);
  const homeLayout = dumpAndroidLayout(serial);
  const homePng = path.join(reportDir, 'tablet-home.png');
  captureScreenPng(serial, homePng);
  screenshots.push(path.relative(REPO_ROOT, homePng));

  const railCheck = hasNavigationRail(homeLayout.nodes, dims.width);
  const railOverlap = checkLayoutOverlaps(homeLayout.raw, {
    device: 'tablet',
    posture: 'tablet',
    mode: 'navigation-rail',
    requireNodes: true,
    screenWidth: dims.width,
    screenHeight: dims.height,
  });
  checks.push({
    id: 'tablet.adaptive_navigation_rail',
    device: 'tablet',
    status: railCheck.present && railOverlap.passed ? 'passed' : 'failed',
    details: {
      display: dims,
      hasNavigationRail: Boolean(railCheck.railAnchor),
      hasBottomDock: Boolean(railCheck.bottomDock),
      railBounds: railCheck.railAnchor?.bounds || null,
      overlaps: railOverlap,
    },
  });

  // 2. Structured Chat (#ffffff light)
  await verifyStructuredChat(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 3. PTY Terminal (#0b0e13 dark)
  await verifyPtyTerminal(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 4. Notes Vault + Zero Overlap
  await verifyNotesAndSelectionOverlap(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 5. Fast-Path Return to Native Home pill + NavigationRail zero overlap vs WebView
  await verifyFastPathReturnPillOverlap(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 6. Diagnostics Zero-Secret Leak Scan
  await verifyDiagnosticsZeroLeaks(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
}

// ---------------------------------------------------------------------------
// Wide-Tablet Redesign QA Runner (`check-tablet-wide`, PA-454)
// ---------------------------------------------------------------------------

async function setDeviceOrientation(serial, wantLandscape) {
  runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'], {
    allowFail: true,
  });
  for (const rot of wantLandscape ? [0, 1, 3, 2] : [1, 3, 0, 2]) {
    const dims = getCurrentViewportDimensions(serial);
    if (wantLandscape ? dims.width > dims.height : dims.height > dims.width) {
      return dims;
    }
    runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', String(rot)], {
      allowFail: true,
    });
    await sleep(1800);
    const updated = getCurrentViewportDimensions(serial);
    if (wantLandscape ? updated.width > updated.height : updated.height > updated.width) {
      return updated;
    }
  }
  return getCurrentViewportDimensions(serial);
}

function setNightMode(serial, enabled) {
  runCmd('adb', ['-s', serial, 'shell', 'cmd', 'uimode', 'night', enabled ? 'yes' : 'no'], {
    allowFail: true,
  });
}

async function runTabletWideTabletChecks(serial, serverInfo, reportDir, checks, screenshots, { expectDefaultOn = false } = {}) {
  logStep(`Running wide-tablet checks on ${serial}...`);
  runCmd('adb', ['-s', serial, 'install', '-r', DEFAULT_APK_PATH], { timeout: 120_000 });
  setNightMode(serial, false);
  await setDeviceOrientation(serial, true);
  await sleep(800);

  try {
    const authRes = await onboardAndSignIn(serial, serverInfo);
    if (expectDefaultOn) {
      checks.push({
        id: 'tablet.default_on_wide_native_shell',
        device: 'tablet',
        status: authRes.landedInWideTabletNative ? 'passed' : 'failed',
        details: authRes,
      });
    }
    if (!authRes.landedInWideTabletNative) {
      await setFastPathToggleViaSwitcher(serial, true);
    }

    await waitForLayoutPredicate(
      serial,
      (nodes) => Boolean(findNode(nodes, (n) => n.resourceId.includes('tabletWide.shell'))),
      15_000
    );
    await sleep(1000);

    const densityDpi = getDisplayDensityDpi(serial);

    // Open session 1 (preview tab) then open session 2 in a new tab via long-press context menu
    // so the 2-tab bar (`tabletWide.sessionTabBar`) is active and verified.
    const findSessionRow = (nodes, sid) =>
      findNode(nodes, (n) => n.resourceId.includes(`tabletWide.sidebar.session.${sid}`));
    let sidebarLayout = await waitForLayoutPredicate(
      serial,
      (nodes) => Boolean(findSessionRow(nodes, serverInfo.structuredSessionId)),
      15_000
    );
    const row1 = findSessionRow(sidebarLayout.nodes, serverInfo.structuredSessionId);
    if (row1) {
      tapNode(serial, row1);
      await sleep(1000);
    }
    sidebarLayout = dumpAndroidLayout(serial);
    const row2 = findSessionRow(sidebarLayout.nodes, serverInfo.structuredSessionId2);
    if (row2) {
      // Long-press session 2 to open context menu and tap "Open in New Tab"
      runCmd('adb', [
        '-s',
        serial,
        'shell',
        'input',
        'swipe',
        String(row2.bounds.centerX),
        String(row2.bounds.centerY),
        String(row2.bounds.centerX),
        String(row2.bounds.centerY),
        '700',
      ]);
      const menuLayout = await waitForLayoutPredicate(
        serial,
        (nodes) => Boolean(findNode(nodes, (n) => n.text.trim() === 'Open in New Tab')),
        6_000,
        400
      );
      const openNewTabItem = findNode(menuLayout.nodes, (n) => n.text.trim() === 'Open in New Tab');
      if (openNewTabItem) {
        tapNode(serial, openNewTabItem);
        await waitForLayoutPredicate(
          serial,
          (nodes) => nodes.filter((n) => n.resourceId.includes('tabletWide.sessionTabBar.tab.')).length >= 2,
          8_000,
          400
        );
        await sleep(600);
      }
    }

    // Open the 5-tab Inspector in landscape (docked side-by-side)
    let landLayout = dumpAndroidLayout(serial);
    const inspectorBtn = findNode(landLayout.nodes, (n) => n.resourceId.includes('tabletWide.toolbar.inspectorButton'));
    if (inspectorBtn) {
      tapNode(serial, inspectorBtn);
      await waitForLayoutPredicate(
        serial,
        (nodes) => Boolean(findNode(nodes, (n) => n.resourceId.includes('workspaceSplit.dockedInspector'))),
        10_000
      );
      await sleep(800);
    }

    // 1. Landscape Light: docked sidebar + 2-tab bar + docked 5-tab inspector
    const landDims = getCurrentViewportDimensions(serial);
    landLayout = dumpAndroidLayout(serial);
    const landLightPng = path.join(reportDir, 'tablet-wide-landscape-light.png');
    captureScreenPng(serial, landLightPng);
    screenshots.push(path.relative(REPO_ROOT, landLightPng));
    const landLightCheck = checkTabletWideLayout(landLayout.raw, {
      device: 'tablet',
      posture: 'landscape-light',
      expectWide: true,
      expectSidebar: 'docked',
      expectTabBar: true,
      expectInspector: 'docked',
      screenWidth: landDims.width,
      screenHeight: landDims.height,
      densityDpi,
    });
    const landLightPixel = inspectPNG(landLightPng, 'light-tablet');
    checks.push({
      id: 'tablet.wide_landscape_light',
      device: 'tablet',
      status: landLightCheck.passed && landLightPixel.passed ? 'passed' : 'failed',
      details: { layout: landLightCheck, pixel: landLightPixel },
    });

    // 2. Landscape Dark: adaptive dark mode across docked sidebar, tab bar & docked inspector
    setNightMode(serial, true);
    await sleep(1800);
    const landDarkLayout = dumpAndroidLayout(serial);
    const landDarkPng = path.join(reportDir, 'tablet-wide-landscape-dark.png');
    captureScreenPng(serial, landDarkPng);
    screenshots.push(path.relative(REPO_ROOT, landDarkPng));
    const landDarkCheck = checkTabletWideLayout(landDarkLayout.raw, {
      device: 'tablet',
      posture: 'landscape-dark',
      expectWide: true,
      expectSidebar: 'docked',
      expectTabBar: true,
      expectInspector: 'docked',
      screenWidth: landDims.width,
      screenHeight: landDims.height,
      densityDpi,
    });
    const landDarkPixel = inspectPNG(landDarkPng, 'dark-tablet');
    checks.push({
      id: 'tablet.wide_landscape_dark',
      device: 'tablet',
      status: landDarkCheck.passed && landDarkPixel.passed ? 'passed' : 'failed',
      details: { layout: landDarkCheck, pixel: landDarkPixel },
    });

    // 3. Portrait Light: inspector transitions cleanly to sheet; Back dismisses sheet;
    //    sidebar hides -> overlay sidebar + scrim on toggle -> Back dismisses scrim
    setNightMode(serial, false);
    const portDims = await setDeviceOrientation(serial, false);
    await sleep(1800);

    const portSheetLayout = await waitForLayoutPredicate(
      serial,
      (nodes) => Boolean(findNode(nodes, (n) => n.resourceId.includes('workspaceSplit.inspectorSheet'))),
      10_000
    );
    const portSheetPng = path.join(reportDir, 'tablet-wide-portrait-inspector-sheet.png');
    captureScreenPng(serial, portSheetPng);
    screenshots.push(path.relative(REPO_ROOT, portSheetPng));
    const portSheetCheck = checkTabletWideLayout(portSheetLayout.raw, {
      device: 'tablet',
      posture: 'portrait-light-inspector-sheet',
      expectWide: true,
      expectSidebar: 'hidden',
      expectTabBar: false,
      expectInspector: 'sheet',
      screenWidth: portDims.width,
      screenHeight: portDims.height,
      densityDpi,
    });
    checks.push({
      id: 'tablet.wide_portrait_inspector_sheet',
      device: 'tablet',
      status: portSheetCheck.passed ? 'passed' : 'failed',
      details: { layout: portSheetCheck },
    });

    // Press Back -> dismiss inspector sheet cleanly
    runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK']);
    const portLightLayout = await waitForLayoutPredicate(
      serial,
      (nodes) => !findNode(nodes, (n) => n.resourceId.includes('workspaceSplit.inspectorSheet')),
      8_000
    );
    await sleep(700);
    const portLightPng = path.join(reportDir, 'tablet-wide-portrait-light.png');
    captureScreenPng(serial, portLightPng);
    screenshots.push(path.relative(REPO_ROOT, portLightPng));
    const portLightCheck = checkTabletWideLayout(portLightLayout.raw, {
      device: 'tablet',
      posture: 'portrait-light',
      expectWide: true,
      expectSidebar: 'hidden',
      expectTabBar: true,
      expectInspector: 'closed',
      screenWidth: portDims.width,
      screenHeight: portDims.height,
      densityDpi,
    });
    const portLightPixel = inspectPNG(portLightPng, 'light-tablet');
    checks.push({
      id: 'tablet.wide_portrait_light',
      device: 'tablet',
      status: portLightCheck.passed && portLightPixel.passed ? 'passed' : 'failed',
      details: { layout: portLightCheck, pixel: portLightPixel },
    });

    // Open overlay sidebar in portrait -> verify scrim & Back dismissal
    const sidebarToggleBtn = findNode(portLightLayout.nodes, (n) =>
      n.resourceId.includes('tabletWide.toolbar.sidebarButton')
    );
    if (sidebarToggleBtn) {
      tapNode(serial, sidebarToggleBtn);
      const overlayLayout = await waitForLayoutPredicate(
        serial,
        (nodes) =>
          Boolean(
            findNode(nodes, (n) => n.resourceId.includes('tabletWide.sidebar')) &&
              findNode(nodes, (n) => n.resourceId.includes('tabletWide.sidebar.scrim'))
          ),
        8_000
      );
      await sleep(600);
      const overlayPng = path.join(reportDir, 'tablet-wide-portrait-overlay-sidebar.png');
      captureScreenPng(serial, overlayPng);
      screenshots.push(path.relative(REPO_ROOT, overlayPng));
      const overlayCheck = checkTabletWideLayout(overlayLayout.raw, {
        device: 'tablet',
        posture: 'portrait-overlay-sidebar',
        expectWide: true,
        expectSidebar: 'overlay',
        expectTabBar: false,
        expectInspector: 'closed',
        screenWidth: portDims.width,
        screenHeight: portDims.height,
        densityDpi,
      });
      // Predictive Back dismisses overlay sidebar scrim FIRST
      runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK']);
      const afterOverlayBack = await waitForLayoutPredicate(
        serial,
        (nodes) => !findNode(nodes, (n) => n.resourceId.includes('tabletWide.sidebar.scrim')),
        8_000
      );
      const scrimDismissed = !findNode(afterOverlayBack.nodes, (n) => n.resourceId.includes('tabletWide.sidebar.scrim'));
      checks.push({
        id: 'tablet.wide_portrait_overlay_sidebar_and_back',
        device: 'tablet',
        status: overlayCheck.passed && scrimDismissed ? 'passed' : 'failed',
        details: { layout: overlayCheck, scrimDismissedByBack: scrimDismissed },
      });
    }

    // 4. Portrait Dark
    setNightMode(serial, true);
    await sleep(1800);
    const portDarkLayout = dumpAndroidLayout(serial);
    const portDarkPng = path.join(reportDir, 'tablet-wide-portrait-dark.png');
    captureScreenPng(serial, portDarkPng);
    screenshots.push(path.relative(REPO_ROOT, portDarkPng));
    const portDarkCheck = checkTabletWideLayout(portDarkLayout.raw, {
      device: 'tablet',
      posture: 'portrait-dark',
      expectWide: true,
      expectSidebar: 'hidden',
      expectTabBar: true,
      expectInspector: 'closed',
      screenWidth: portDims.width,
      screenHeight: portDims.height,
      densityDpi,
    });
    const portDarkPixel = inspectPNG(portDarkPng, 'dark-tablet');
    checks.push({
      id: 'tablet.wide_portrait_dark',
      device: 'tablet',
      status: portDarkCheck.passed && portDarkPixel.passed ? 'passed' : 'failed',
      details: { layout: portDarkCheck, pixel: portDarkPixel },
    });
  } finally {
    setNightMode(serial, false);
    await setDeviceOrientation(serial, true);
    runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '1'], {
      allowFail: true,
    });
  }
}

async function runTabletWideFoldChecks(serial, serverInfo, reportDir, checks, screenshots, { expectDefaultOff = false } = {}) {
  logStep(`Running wide-tablet fold posture checks on ${serial}...`);
  runCmd('android-emu', ['posture', 'open'], { timeout: 30_000 });
  runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'], { allowFail: true });
  runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '0'], { allowFail: true });
  setNightMode(serial, false);
  await sleep(1200);
  runCmd('adb', ['-s', serial, 'install', '-r', DEFAULT_APK_PATH], { timeout: 120_000 });

  try {
    const authRes = await onboardAndSignIn(serial, serverInfo);
    if (expectDefaultOff) {
      checks.push({
        id: 'fold.default_off_fast_path',
        device: 'fold',
        status: !authRes.landedInWideTabletNative && !authRes.landedInCompactNative ? 'passed' : 'failed',
        details: authRes,
      });
    }
    if (!authRes.landedInWideTabletNative) {
      await setFastPathToggleViaSwitcher(serial, true);
    }

    // 1. Fold OPEN -> Wide shell active
    const openLayout = await waitForLayoutPredicate(
      serial,
      (nodes) => Boolean(findNode(nodes, (n) => n.resourceId.includes('tabletWide.shell'))),
      15_000
    );
    await sleep(900);
    const openDims = getCurrentViewportDimensions(serial);
    const densityDpi = getDisplayDensityDpi(serial);
    const openPng = path.join(reportDir, 'fold-wide-open.png');
    captureScreenPng(serial, openPng);
    screenshots.push(path.relative(REPO_ROOT, openPng));
    const openShellNode = findNode(openLayout.nodes, (n) => n.resourceId.includes('tabletWide.shell'));
    const openShellW = openShellNode ? openShellNode.bounds.width : openDims.width;
    const openShellH = openShellNode ? openShellNode.bounds.height : openDims.height;
    const openCanDock = openShellW / (densityDpi / 160) >= 760 && openShellW > openShellH;
    const openCheck = checkTabletWideLayout(openLayout.raw, {
      device: 'fold',
      posture: 'open',
      expectWide: true,
      expectSidebar: openCanDock ? 'docked' : 'hidden',
      expectTabBar: false,
      expectInspector: 'closed',
      screenWidth: openDims.width,
      screenHeight: openDims.height,
      densityDpi,
    });
    checks.push({
      id: 'fold.wide_open',
      device: 'fold',
      status: openCheck.passed ? 'passed' : 'failed',
      details: { layout: openCheck },
    });

    // 2. Fold CLOSED -> Compact native home (zero wide shell, pooled stores intact)
    runCmd('android-emu', ['posture', 'closed'], { timeout: 30_000 });
    await sleep(2200);
    const closedLayout = dumpAndroidLayout(serial);
    const closedPng = path.join(reportDir, 'fold-wide-closed.png');
    captureScreenPng(serial, closedPng);
    screenshots.push(path.relative(REPO_ROOT, closedPng));
    const closedCheck = checkTabletWideLayout(closedLayout.raw, {
      device: 'fold',
      posture: 'closed',
      expectWide: false,
    });
    checks.push({
      id: 'fold.wide_closed_compact',
      device: 'fold',
      status: closedCheck.passed ? 'passed' : 'failed',
      details: { layout: closedCheck },
    });

    // 3. Fold HALF (Tabletop) -> Wide shell yields to Tabletop posture
    runCmd('android-emu', ['posture', 'half'], { timeout: 30_000 });
    await sleep(1800);
    let halfLayout = dumpAndroidLayout(serial);
    if (findNode(halfLayout.nodes, (n) => n.resourceId.includes('tabletWide.shell'))) {
      // Rotate 90deg so vertical-hinge foldable enters horizontal tabletop posture
      runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '1'], { allowFail: true });
      await sleep(2200);
      halfLayout = dumpAndroidLayout(serial);
    }
    const halfPng = path.join(reportDir, 'fold-wide-half.png');
    captureScreenPng(serial, halfPng);
    screenshots.push(path.relative(REPO_ROOT, halfPng));
    const halfCheck = checkTabletWideLayout(halfLayout.raw, {
      device: 'fold',
      posture: 'half-tabletop',
      expectWide: false,
    });
    checks.push({
      id: 'fold.wide_half_tabletop',
      device: 'fold',
      status: halfCheck.passed ? 'passed' : 'failed',
      details: { layout: halfCheck },
    });
  } finally {
    runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '0'], { allowFail: true });
    runCmd('adb', ['-s', serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '1'], {
      allowFail: true,
    });
    runCmd('android-emu', ['posture', 'open'], { timeout: 30_000, allowFail: true });
  }
}

async function runTabletWidePixelChecks(serial, serverInfo, reportDir, checks, screenshots, { expectDefaultOff = false } = {}) {
  logStep(`Running wide-tablet compact phone checks on ${serial}...`);
  runCmd('adb', ['-s', serial, 'install', '-r', DEFAULT_APK_PATH], { timeout: 120_000 });
  const authRes = await onboardAndSignIn(serial, serverInfo);
  if (expectDefaultOff) {
    checks.push({
      id: 'pixel.default_off_fast_path',
      device: 'pixel',
      status: !authRes.landedInWideTabletNative && !authRes.landedInCompactNative ? 'passed' : 'failed',
      details: authRes,
    });
  }
  await setFastPathToggleViaSwitcher(serial, true);
  await waitForLayoutPredicate(
    serial,
    (nodes) => Boolean(findNode(nodes, (n) => n.resourceId.includes('fastpath.home.fullWebButton'))),
    12_000
  );
  await sleep(800);
  const compactLayout = dumpAndroidLayout(serial);
  const pngPath = path.join(reportDir, 'pixel-compact-native.png');
  captureScreenPng(serial, pngPath);
  screenshots.push(path.relative(REPO_ROOT, pngPath));
  const check = checkTabletWideLayout(compactLayout.raw, {
    device: 'pixel',
    posture: 'compact-phone',
    expectWide: false,
  });
  checks.push({
    id: 'pixel.compact_never_uses_wide_shell',
    device: 'pixel',
    status: check.passed ? 'passed' : 'failed',
    details: { layout: check },
  });
}

async function runTabletWideSuite(flags) {
  const reportDir = path.resolve(flags['report-dir'] || DEFAULT_REPORT_DIR);
  fs.mkdirSync(reportDir, { recursive: true });

  const requestedDevices = String(flags.devices || 'tablet,fold,pixel')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d in DEVICE_SERIALS);
  if (requestedDevices.length === 0) {
    throw new Error('No valid devices selected. Use --devices=tablet,fold,pixel');
  }

  const initialStatuses = getEmulatorStatuses();
  if (!flags['skip-build'] || !fs.existsSync(DEFAULT_APK_PATH)) {
    logStep('Assembling :app:assembleDebug via android-gradle...');
    runCmd('android-gradle', [':app:assembleDebug'], { cwd: ANDROID_ROOT, timeout: 300_000 });
  }

  const startedByUs = [];
  const checks = [];
  const screenshots = [];
  const expectTabletDefaultOn = Boolean(flags['expect-tablet-default-on']);

  const selfTest = runTabletWideSelfTests();
  checks.push({
    id: 'harness.tablet_wide_self_test',
    device: 'host',
    status: selfTest.passed ? 'passed' : 'failed',
    details: selfTest,
  });

  logStep('Starting throwaway scratch server for check-tablet-wide...');
  const server = await startThrowawayServer({
    reportDir,
    port: flags.port || 0,
    serverRootOverride: flags['server-root'],
  });
  logStep(`Scratch server ready at ${server.info.baseUrl} (PID ${server.info.serverPid})`);

  const cleanupAll = () => {
    server.stop();
    if (!flags['keep-emulators']) {
      for (const dev of startedByUs) {
        logStep(`Stopping emulator started by check-tablet-wide: ${dev}`);
        runCmd('android-emu', ['stop', dev], { timeout: 30_000, allowFail: true });
      }
    }
  };
  process.on('SIGINT', () => {
    cleanupAll();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanupAll();
    process.exit(143);
  });

  try {
    for (const dev of requestedDevices) {
      const serial = DEVICE_SERIALS[dev];
      const currentStatuses = getEmulatorStatuses();
      if (currentStatuses[dev]?.state !== 'on') {
        logStep(`Starting emulator ${dev} (${serial})...`);
        runCmd('android-emu', ['start', dev], { timeout: 180_000 });
        if (initialStatuses[dev]?.state !== 'on') {
          startedByUs.push(dev);
        }
      }
      await waitForEmulatorBoot(serial);

      try {
        if (dev === 'tablet') {
          await runTabletWideTabletChecks(serial, server.info, reportDir, checks, screenshots, {
            expectDefaultOn: expectTabletDefaultOn,
          });
        } else if (dev === 'fold') {
          await runTabletWideFoldChecks(serial, server.info, reportDir, checks, screenshots, {
            expectDefaultOff: expectTabletDefaultOn,
          });
        } else if (dev === 'pixel') {
          await runTabletWidePixelChecks(serial, server.info, reportDir, checks, screenshots, {
            expectDefaultOff: expectTabletDefaultOn,
          });
        }
      } catch (err) {
        checks.push({
          id: `${dev}.tablet_wide_execution`,
          device: dev,
          status: 'failed',
          details: { error: err?.message || String(err) },
        });
      }

      if (!flags['keep-emulators'] && startedByUs.includes(dev)) {
        logStep(`Stopping ${dev} after check-tablet-wide...`);
        runCmd('android-emu', ['stop', dev], { timeout: 30_000, allowFail: true });
        const idx = startedByUs.indexOf(dev);
        if (idx >= 0) startedByUs.splice(idx, 1);
      }
    }
  } finally {
    cleanupAll();
  }

  const { target, report } = buildAndWriteReport({
    reportDir,
    outputPath: flags.output || path.join(reportDir, 'tablet-wide-report.json'),
    devices: requestedDevices,
    checks,
    screenshots,
    notes: ['PA-454 check-tablet-wide automated emulator QA run.'],
  });

  console.log(
    JSON.stringify(
      {
        written: target,
        overall: report.overall,
        counts: report.counts,
        screenshots: report.screenshots,
      },
      null,
      2
    )
  );
  if (report.overall !== 'passed') {
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Report Writer
// ---------------------------------------------------------------------------

function buildAndWriteReport({ reportDir, outputPath, devices, checks, screenshots, notes = [] }) {
  const passedCount = checks.filter((c) => c.status === 'passed').length;
  const failedCount = checks.filter((c) => c.status === 'failed').length;
  const skippedCount = checks.filter((c) => c.status === 'skipped').length;

  const report = {
    schema: 1,
    suite: 'pocketagent-android-emu-qa',
    ticket: 'PA-410',
    generatedAt: new Date().toISOString(),
    overall: failedCount === 0 && passedCount > 0 ? 'passed' : 'failed',
    counts: {
      total: checks.length,
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
    },
    devices,
    screenshots,
    checks,
    notes,
  };

  const target = path.resolve(outputPath || path.join(reportDir, 'report.json'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  return { target, report };
}

// ---------------------------------------------------------------------------
// End-to-End Automated Driver (`run`)
// ---------------------------------------------------------------------------

async function runFullSuite(flags) {
  const reportDir = path.resolve(flags['report-dir'] || DEFAULT_REPORT_DIR);
  fs.mkdirSync(reportDir, { recursive: true });

  const requestedDevices = String(flags.devices || 'pixel,fold,tablet')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d in DEVICE_SERIALS);
  if (requestedDevices.length === 0) {
    throw new Error('No valid devices selected. Use --devices=pixel,fold,tablet');
  }

  // Verify homesrv Android CLI / emulator wrappers are reachable
  let initialStatuses;
  try {
    initialStatuses = getEmulatorStatuses();
  } catch (err) {
    const { target, report } = buildAndWriteReport({
      reportDir,
      devices: requestedDevices,
      checks: [
        {
          id: 'environment.android_emu_available',
          device: 'host',
          status: 'failed',
          details: { error: err.message },
        },
      ],
      screenshots: [],
      notes: ['android-emu environment unavailable; aborting without faking results.'],
    });
    console.error(JSON.stringify({ written: target, overall: report.overall, error: err.message }, null, 2));
    process.exitCode = 1;
    return;
  }

  // Ensure debug APK is built
  if (!flags['skip-build'] || !fs.existsSync(DEFAULT_APK_PATH)) {
    logStep('Assembling :app:assembleDebug via android-gradle...');
    runCmd('android-gradle', [':app:assembleDebug'], { cwd: ANDROID_ROOT, timeout: 300_000 });
  }
  if (!fs.existsSync(DEFAULT_APK_PATH)) {
    throw new Error(`Debug APK not found at ${DEFAULT_APK_PATH}`);
  }

  const startedByUs = [];
  const checks = [];
  const screenshots = [];
  const notes = [];

  logStep('Starting throwaway scratch server with fake-claude, PTY shell, and Notes vault fixtures...');
  const server = await startThrowawayServer({
    reportDir,
    port: flags.port || 0,
    serverRootOverride: flags['server-root'],
  });
  logStep(`Scratch server ready at ${server.info.baseUrl} (PID ${server.info.serverPid})`);

  const cleanupAll = () => {
    server.stop();
    if (!flags['keep-emulators']) {
      for (const dev of startedByUs) {
        logStep(`Stopping emulator started by QA run: ${dev}`);
        runCmd('android-emu', ['stop', dev], { timeout: 30_000, allowFail: true });
      }
    }
  };
  process.on('SIGINT', () => {
    cleanupAll();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanupAll();
    process.exit(143);
  });

  try {
    // Run overlap & leak engine self-checks as part of the suite
    const overlapSelf = runOverlapSelfTests();
    checks.push({
      id: 'harness.overlap_engine_self_test',
      device: 'host',
      status: overlapSelf.passed ? 'passed' : 'failed',
      details: overlapSelf,
    });

    for (const dev of requestedDevices) {
      const serial = DEVICE_SERIALS[dev];
      const currentStatuses = getEmulatorStatuses();
      if (currentStatuses[dev]?.state !== 'on') {
        logStep(`Starting emulator ${dev} (${serial})...`);
        runCmd('android-emu', ['start', dev], { timeout: 180_000 });
        if (initialStatuses[dev]?.state !== 'on') {
          startedByUs.push(dev);
        }
      }
      await waitForEmulatorBoot(serial);

      try {
        if (dev === 'pixel') {
          await runPixelSuite(serial, server.info, reportDir, checks, screenshots);
        } else if (dev === 'fold') {
          await runFoldSuite(serial, server.info, reportDir, checks, screenshots);
        } else if (dev === 'tablet') {
          await runTabletSuite(serial, server.info, reportDir, checks, screenshots);
        }
      } catch (err) {
        checks.push({
          id: `${dev}.suite_execution`,
          device: dev,
          status: 'failed',
          details: { error: err?.message || String(err) },
        });
      }

      // Stop each emulator we started right after its suite finishes to keep homesrv RAM low
      if (!flags['keep-emulators'] && startedByUs.includes(dev)) {
        logStep(`Stopping ${dev} to free RAM before next emulator...`);
        runCmd('android-emu', ['stop', dev], { timeout: 30_000, allowFail: true });
        const idx = startedByUs.indexOf(dev);
        if (idx >= 0) startedByUs.splice(idx, 1);
      }
    }
  } finally {
    cleanupAll();
  }

  const { target, report } = buildAndWriteReport({
    reportDir,
    outputPath: flags.output,
    devices: requestedDevices,
    checks,
    screenshots,
    notes,
  });

  console.log(
    JSON.stringify(
      {
        written: target,
        overall: report.overall,
        counts: report.counts,
        screenshots: report.screenshots,
      },
      null,
      2
    )
  );
  if (report.overall !== 'passed') {
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv);

  switch (command) {
    case 'start-server': {
      const reportDir = path.resolve(flags['report-dir'] || DEFAULT_REPORT_DIR);
      const srv = await startThrowawayServer({
        reportDir,
        port: flags.port || 0,
        serverRootOverride: flags['server-root'],
      });
      process.on('SIGINT', () => {
        srv.stop();
        process.exit(0);
      });
      process.on('SIGTERM', () => {
        srv.stop();
        process.exit(0);
      });
      console.log(JSON.stringify({ status: 'ready', stateFile: srv.stateFile, ...srv.info }, null, 2));
      await new Promise(() => {});
      break;
    }

    case 'inspect-png': {
      const pngPath = positionals[0];
      if (!pngPath) {
        throw new Error(
          'Usage: android-emu-qa.mjs inspect-png <file.png> --expect=<light-chat|dark-terminal|light-notes|lock-screen>'
        );
      }
      const result = inspectPNG(path.resolve(pngPath), flags.expect);
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 1;
      break;
    }

    case 'check-leaks': {
      const text = flags['text-file']
        ? fs.readFileSync(path.resolve(flags['text-file']), 'utf8')
        : String(flags.text || '');
      const result = checkDiagnosticsLeaks(text, flags.token || '', flags.prompt || '');
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 1;
      break;
    }

    case 'check-overlaps': {
      if (flags['self-test']) {
        const result = runOverlapSelfTests();
        console.log(JSON.stringify(result, null, 2));
        if (!result.passed) process.exitCode = 1;
        break;
      }
      if (!flags.layout) {
        throw new Error('Usage: android-emu-qa.mjs check-overlaps (--self-test | --layout=<layout.json> [--mode=all])');
      }
      const raw = JSON.parse(fs.readFileSync(path.resolve(flags.layout), 'utf8'));
      const result = checkLayoutOverlaps(raw, {
        device: flags.device || 'unknown',
        posture: flags.posture || 'default',
        mode: flags.mode || 'all',
        requireNodes: flags['require-nodes'] !== 'false',
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 1;
      break;
    }

    case 'check-tablet-wide': {
      if (flags['self-test']) {
        const result = runTabletWideSelfTests();
        console.log(JSON.stringify(result, null, 2));
        if (!result.passed) process.exitCode = 1;
        break;
      }
      if (flags.layout) {
        const raw = JSON.parse(fs.readFileSync(path.resolve(flags.layout), 'utf8'));
        const result = checkTabletWideLayout(raw, {
          device: flags.device || 'tablet',
          posture: flags.posture || 'landscape-light',
          expectWide: flags['expect-wide'] !== 'false',
          expectSidebar: flags['expect-sidebar'] || 'docked',
          expectTabBar: flags['expect-tab-bar'] === 'true' || flags['expect-tab-bar'] === true,
          expectInspector: flags['expect-inspector'] || 'closed',
          screenWidth: flags['screen-width'] ? Number(flags['screen-width']) : null,
          screenHeight: flags['screen-height'] ? Number(flags['screen-height']) : null,
          densityDpi: flags['density-dpi'] ? Number(flags['density-dpi']) : 320,
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.passed) process.exitCode = 1;
        break;
      }
      await runTabletWideSuite(flags);
      break;
    }

    case 'write-report': {
      if (!flags.input) {
        throw new Error('write-report requires --input=<path-to-json>');
      }
      const raw = JSON.parse(fs.readFileSync(path.resolve(flags.input), 'utf8'));
      const { target, report } = buildAndWriteReport({
        reportDir: path.resolve(flags['report-dir'] || DEFAULT_REPORT_DIR),
        outputPath: flags.output,
        devices: raw.devices || ['pixel', 'fold', 'tablet'],
        checks: Array.isArray(raw.checks) ? raw.checks : [],
        screenshots: raw.screenshots || [],
        notes: raw.notes || [],
      });
      console.log(JSON.stringify({ written: target, overall: report.overall, counts: report.counts }, null, 2));
      if (report.overall !== 'passed') process.exitCode = 1;
      break;
    }

    case 'run':
      await runFullSuite(flags);
      break;

    default:
      throw new Error(
        `Unknown command "${command}". Expected: run, start-server, inspect-png, check-leaks, check-overlaps, check-tablet-wide, write-report`
      );
  }
}

main().catch((err) => {
  console.error(`[android-emu-qa] ERROR: ${err?.message || err}`);
  process.exit(1);
});
