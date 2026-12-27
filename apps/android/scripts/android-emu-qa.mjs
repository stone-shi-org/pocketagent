#!/usr/bin/env node
/**
 * Automated android-emu Visual & UI QA Suite for PocketAgent Android (PA-391).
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
 *   2. Adaptive layout transitions (Phone bottom pill -> Tablet/Open-Fold NavigationRail
 *      -> Half-Fold Tabletop Split).
 *   3. Diagnostics secret-leak scanning (zero cookies, bearer tokens, auth tokens, PEM keys,
 *      or user prompts in Diagnostics UI / exported summary).
 *   4. Deterministic JSON + PNG report written under gitignored `apps/android/build/qa-report/`.
 *
 * Usage:
 *   node apps/android/scripts/android-emu-qa.mjs [run] [--devices=pixel,fold,tablet] [--skip-build] [--keep-emulators] [--report-dir=...]
 *   node apps/android/scripts/android-emu-qa.mjs start-server [--port=0] [--report-dir=...]
 *   node apps/android/scripts/android-emu-qa.mjs inspect-png <file.png> --expect=<light-chat|dark-terminal|light-notes|lock-screen>
 *   node apps/android/scripts/android-emu-qa.mjs check-leaks --token=<token> [--prompt=<str>] [--text=<str> | --text-file=<path>]
 *   node apps/android/scripts/android-emu-qa.mjs check-overlaps (--self-test | --layout=<layout.json> [--device=...] [--posture=...])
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

  // 2. Seed structured fake-claude chat session (`AgentPage`, light `#ffffff`)
  const structuredSession = await api('POST', '/api/sessions', {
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
      ptySessionId: fixtures.ptySessionId,
      notesVaultId: fixtures.notesVaultId,
      notesNotePath: fixtures.notesNotePath,
      routes: {
        home: '#/',
        agents: '#/agents',
        structuredChat: `#/s/${fixtures.structuredSessionId}`,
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

/**
 * Checks Android layout tree for collisions between the native Bottom Dock / NavigationRail
 * and Notes floating selection bar / floating action bars.
 */
function checkLayoutOverlaps(
  rawLayout,
  {
    device = 'unknown',
    posture = 'default',
    tolerancePx = 2,
    requireNodes = false,
    screenWidth = null,
    screenHeight = null,
  } = {}
) {
  const nodes = flattenLayoutNodes(rawLayout).filter((n) => n.bounds && !n.offScreen);

  const dockNodes = nodes.filter((n) => {
    const rid = n.resourceId;
    const desc = n.contentDesc;
    const inNativeRailOrBottomDock =
      (!screenWidth && !screenHeight) ||
      (screenWidth && n.bounds.right < screenWidth * 0.22) ||
      (screenHeight && n.bounds.top > screenHeight * 0.65);
    return (
      rid.includes('dock.container') ||
      rid.includes('dock.tab.') ||
      rid.includes('dock.quickCaptureButton') ||
      rid.includes('dock.serverSwitcherButton') ||
      rid.includes('dock.inboxButton') ||
      rid.includes('dock.voiceButton') ||
      ((desc === 'Quick capture to Notes' || desc === 'Server switcher') && inNativeRailOrBottomDock)
    );
  });

  const selectionNodes = nodes.filter((n) => {
    const rid = n.resourceId.toLowerCase();
    const txt = n.text.trim();
    const desc = n.contentDesc.trim();
    const combined = `${txt} ${desc}`.trim();
    if (dockNodes.includes(n)) return false;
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

  const dockRect = unionRects(dockNodes.map((n) => n.bounds));
  const collisions = [];

  if (dockRect) {
    for (const sel of selectionNodes) {
      const inter = rectIntersection(dockRect, sel.bounds, tolerancePx);
      if (inter) {
        collisions.push({
          dockRect,
          selectionNode: {
            text: sel.text,
            contentDesc: sel.contentDesc,
            resourceId: sel.resourceId,
            bounds: sel.bounds,
          },
          overlap: inter,
        });
      }
    }
  }

  const missingRequiredNodes = requireNodes && (dockNodes.length === 0 || selectionNodes.length === 0);

  return {
    passed: collisions.length === 0 && !missingRequiredNodes,
    device,
    posture,
    dockNodeCount: dockNodes.length,
    dockRect,
    selectionNodeCount: selectionNodes.length,
    missingRequiredNodes,
    collisionCount: collisions.length,
    collisions,
  };
}

function runOverlapSelfTests() {
  const cleanLayout = [
    { resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' },
    { text: 'Highlight', resourceId: 'pa-selection-dock', bounds: '[80,1980][320,2090]' },
    { text: 'Ask AI', resourceId: 'pa-selection-dock', bounds: '[340,1980][560,2090]' },
  ];
  const collidingLayout = [
    { resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' },
    { text: 'Highlight', resourceId: 'pa-selection-dock', bounds: '[80,2160][320,2260]' },
  ];
  const missingSelectionLayout = [{ resourceId: 'dock.container', bounds: '[40,2180][1040,2340]' }];
  const visibleBottomDockWithoutTestTag = [
    { 'content-desc': 'Quick capture to Notes', bounds: '[840,2209][966,2335]' },
    { 'content-desc': 'Server switcher', bounds: '[698,2209][820,2335]' },
  ];

  const clean = checkLayoutOverlaps(cleanLayout, { device: 'pixel', posture: 'phone', requireNodes: true });
  const bad = checkLayoutOverlaps(collidingLayout, { device: 'pixel', posture: 'phone', requireNodes: true });
  const missing = checkLayoutOverlaps(missingSelectionLayout, {
    device: 'pixel',
    posture: 'phone',
    requireNodes: true,
  });
  const dockDetectedWithoutResourceId = Boolean(
    hasVisibleBottomDock(flattenLayoutNodes(visibleBottomDockWithoutTestTag), 2424)
  );
  const dockHiddenWhenAbsent = !hasVisibleBottomDock([], 2424);
  const passed =
    clean.passed === true &&
    bad.passed === false &&
    bad.collisionCount === 1 &&
    missing.passed === false &&
    missing.missingRequiredNodes === true &&
    dockDetectedWithoutResourceId === true &&
    dockHiddenWhenAbsent === true;
  return {
    passed,
    cases: {
      clean,
      collisionDetected: !bad.passed,
      missingNodesRejected: !missing.passed,
      dockDetectedWithoutResourceId,
      dockHiddenWhenAbsent,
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
    findNode(nodes, (n) => n.contentDesc === 'Quick capture to Notes' && n.bounds.top > screenH * 0.65) ||
    findNode(nodes, (n) => n.contentDesc === 'Server switcher' && n.bounds.top > screenH * 0.65)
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
  // Grant notification permission upfront so system dialogs never block automated UI checks.
  runCmd('adb', ['-s', serial, 'shell', 'pm', 'grant', APP_PACKAGE, 'android.permission.POST_NOTIFICATIONS'], {
    allowFail: true,
  });

  const addUri = `pocketagent://add?url=${encodeURIComponent(serverInfo.baseUrl)}&name=${encodeURIComponent('QA Server')}`;
  openDeepLink(serial, addUri);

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

  // Wait for Onboarding screen to dismiss and WebView token EditText (or authenticated Home chrome) to appear.
  const loginLayout = await waitForLayoutPredicate(
    serial,
    (nodes) => {
      const stillOnboarding = Boolean(findOnboardingSaveButton(nodes));
      if (stillOnboarding) return false;
      return Boolean(
        findNode(nodes, (n) => n.className.includes('EditText')) ||
          findNode(nodes, (n) => n.contentDesc === 'Quick capture to Notes')
      );
    },
    35_000
  );

  const alreadyAuthed = findNode(loginLayout.nodes, (n) => n.contentDesc === 'Quick capture to Notes');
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
    if (!findNode(postSubmit.nodes, (n) => n.contentDesc === 'Quick capture to Notes')) {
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

  // Wait until authenticated top-level chrome (Bottom Pill or NavigationRail) appears.
  let homeLayout = await waitForLayoutPredicate(
    serial,
    (nodes) =>
      Boolean(
        findNode(nodes, (n) => n.contentDesc === 'Quick capture to Notes') ||
          findNode(nodes, (n) => n.text === 'Agents' && n.bounds)
      ),
    20_000
  );
  // One explicit retry tap if the exact Sign in button is still visible (e.g. IME dismissal absorbed first tap).
  if (!findNode(homeLayout.nodes, (n) => n.contentDesc === 'Quick capture to Notes')) {
    const retrySignInBtn =
      findNode(homeLayout.nodes, (n) => /^sign in$/i.test(n.text.trim())) ||
      findNode(homeLayout.nodes, (n) => /^sign in$/i.test(n.contentDesc.trim()));
    if (retrySignInBtn) {
      tapNode(serial, retrySignInBtn);
      homeLayout = await waitForLayoutPredicate(
        serial,
        (nodes) => Boolean(findNode(nodes, (n) => n.contentDesc === 'Quick capture to Notes')),
        15_000
      );
    }
  }
  if (!findNode(homeLayout.nodes, (n) => n.contentDesc === 'Quick capture to Notes')) {
    throw new Error(`PocketAgent did not reach authenticated Home chrome on ${serial}`);
  }
  // Hide IME cleanly if still open.
  runCmd('adb', ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_ESCAPE'], { allowFail: true });
  await sleep(600);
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
  await sleep(2600);

  const pngPath = path.join(reportDir, `${deviceTag}-pty-terminal.png`);
  captureScreenPng(serial, pngPath);
  screenshots.push(path.relative(REPO_ROOT, pngPath));

  const pixelRes = inspectPNG(pngPath, 'dark-terminal');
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
  const notesLayout = await waitForLayoutPredicate(
    serial,
    (nodes) =>
      Boolean(
        findNode(
          nodes,
          (n) =>
            n.text.includes('Android Visual QA Note') ||
            n.text.includes('Selection & Annotation Target') ||
            n.text.includes('QA Notes Vault')
        )
      ),
    18_000
  );
  await sleep(1000);

  // Trigger a long-press text selection inside the note body if a paragraph node is visible
  const selectableNode = findNode(
    notesLayout.nodes,
    (n) =>
      n.text.includes('Select any sentence') ||
      n.text.includes('This seeded Markdown note') ||
      n.text.includes('Additional scrollable body')
  );
  if (selectableNode?.bounds) {
    // Target text near the left-quarter of the paragraph so wide tablet lines still hit words.
    const cx = Math.round(selectableNode.bounds.left + Math.min(140, selectableNode.bounds.width * 0.25));
    const cy = selectableNode.bounds.centerY;
    runCmd('adb', ['-s', serial, 'shell', 'input', 'swipe', String(cx), String(cy), String(cx), String(cy), '850'], {
      allowFail: true,
    });
    await sleep(900);
  }

  const pngPath = path.join(reportDir, `${deviceTag}-notes.png`);
  captureScreenPng(serial, pngPath);
  screenshots.push(path.relative(REPO_ROOT, pngPath));

  const dims = getDisplayDimensions(serial);
  const postSelectLayout = dumpAndroidLayout(serial);
  const pixelRes = inspectPNG(pngPath, 'light-notes');
  const overlapRes = checkLayoutOverlaps(postSelectLayout.raw, {
    device: deviceTag,
    posture: deviceTag,
    requireNodes: true,
    screenWidth: dims.width,
    screenHeight: dims.height,
  });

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

  const passed = pixelRes.passed && overlapRes.passed;
  checks.push({
    id: `${deviceTag}.notes_surface_and_zero_selection_dock_overlap`,
    device: deviceTag,
    status: passed ? 'passed' : 'failed',
    details: {
      pixel: pixelRes,
      overlaps: overlapRes,
    },
  });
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
  checks.push({
    id: 'pixel.adaptive_compact_bottom_pill',
    device: 'pixel',
    status: pillCheck.present ? 'passed' : 'failed',
    details: {
      display: dims,
      hasBottomPill: Boolean(pillCheck.dockAnchor),
      hasNavigationRail: Boolean(pillCheck.railSearch),
      dockBounds: pillCheck.dockAnchor?.bounds || null,
    },
  });

  // 2. Structured Chat (#ffffff light)
  await verifyStructuredChat(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 3. PTY Terminal (#0b0e13 dark)
  await verifyPtyTerminal(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 4. Notes Vault + Zero Selection Bar / Bottom Dock Overlap
  await verifyNotesAndSelectionOverlap(serial, 'pixel', serverInfo, reportDir, checks, screenshots);
  // 5. Diagnostics Zero-Secret Leak Scan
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
    checks.push({
      id: 'fold-closed.adaptive_compact_bottom_pill',
      device: 'fold-closed',
      status: closedPill.present ? 'passed' : 'failed',
      details: {
        display: closedDims,
        hasBottomPill: Boolean(closedPill.dockAnchor),
        hasNavigationRail: Boolean(closedPill.railSearch),
        dockBounds: closedPill.dockAnchor?.bounds || null,
      },
    });

    // Verify Notes floating selection bar / compact Bottom Dock zero overlap on closed foldable
    await verifyNotesAndSelectionOverlap(serial, 'fold-closed', serverInfo, reportDir, checks, screenshots);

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
    checks.push({
      id: 'fold-open.adaptive_navigation_rail',
      device: 'fold-open',
      status: openRail.present ? 'passed' : 'failed',
      details: {
        display: openDims,
        hasNavigationRail: Boolean(openRail.railAnchor),
        hasBottomDock: Boolean(openRail.bottomDock),
        railBounds: openRail.railAnchor?.bounds || null,
      },
    });

    // Verify Structured Chat & PTY Terminal on fold-open
    await verifyStructuredChat(serial, 'fold-open', serverInfo, reportDir, checks, screenshots);
    await verifyPtyTerminal(serial, 'fold-open', serverInfo, reportDir, checks, screenshots);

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

    checks.push({
      id: 'fold-half.adaptive_tabletop_split',
      device: 'fold-half',
      status: tabletopCheck.present ? 'passed' : 'failed',
      details: {
        display: halfDims,
        hasTabletopBadge: Boolean(tabletopCheck.badge),
        hasFullViewButton: Boolean(tabletopCheck.fullViewBtn),
        deckTopPx: tabletopCheck.badge?.bounds?.top || null,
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
  checks.push({
    id: 'tablet.adaptive_navigation_rail',
    device: 'tablet',
    status: railCheck.present ? 'passed' : 'failed',
    details: {
      display: dims,
      hasNavigationRail: Boolean(railCheck.railAnchor),
      hasBottomDock: Boolean(railCheck.bottomDock),
      railBounds: railCheck.railAnchor?.bounds || null,
    },
  });

  // 2. Structured Chat (#ffffff light)
  await verifyStructuredChat(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 3. PTY Terminal (#0b0e13 dark)
  await verifyPtyTerminal(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 4. Notes Vault + Zero Overlap
  await verifyNotesAndSelectionOverlap(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
  // 5. Diagnostics Zero-Secret Leak Scan
  await verifyDiagnosticsZeroLeaks(serial, 'tablet', serverInfo, reportDir, checks, screenshots);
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
    ticket: 'PA-391',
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
        throw new Error('Usage: android-emu-qa.mjs check-overlaps (--self-test | --layout=<layout.json>)');
      }
      const raw = JSON.parse(fs.readFileSync(path.resolve(flags.layout), 'utf8'));
      const result = checkLayoutOverlaps(raw, {
        device: flags.device || 'unknown',
        posture: flags.posture || 'default',
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 1;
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
      throw new Error(`Unknown command "${command}". Expected: run, start-server, inspect-png, check-leaks, check-overlaps, write-report`);
  }
}

main().catch((err) => {
  console.error(`[android-emu-qa] ERROR: ${err?.message || err}`);
  process.exit(1);
});
