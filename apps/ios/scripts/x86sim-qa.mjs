#!/usr/bin/env node
/**
 * Automated x86sim visual & UI regression QA harness for PocketAgent iOS/iPadOS (PA-365).
 *
 * Dependency-free Node ESM script (no `package.json` under `apps/ios/`).
 *
 * Subcommands:
 *   start-server [--port=0] [--report-dir=apps/ios/build/qa-report]
 *     Starts an isolated throwaway PocketAgent scratch server (outside every
 *     workspace root, bound to 0.0.0.0 with POCKETAGENT_COOKIE_SECURE=false),
 *     seeds a structured `claude` session (via an isolated fake-claude CLI emitting
 *     inline `<code>` and multi-paragraph replies for pinned turn-header checks)
 *     plus a raw PTY `shell` session, writes connection metadata to
 *     `<report-dir>/scratch-server.json`, and cleans up by exact PID on exit.
 *
 *   probes
 *     Outputs deterministic JavaScript DOM/color/contrast/dock probe expressions
 *     intended for `x86sim web_eval` inside the live `WKWebView`.
 *
 *   inspect-png <file.png> --expect=<light-chat|dark-terminal|lock-screen>
 *     Decodes an 8-bit RGB/RGBA PNG using built-in `node:zlib` and verifies pixel
 *     luminance/color invariants directly on captured simulator screenshots.
 *
 *   check-leaks --token=<token> [--text=<str> | --text-file=<path>]
 *     Asserts zero leaked auth tokens, session cookies, or bearer credentials in
 *     Diagnostics sheet text / copied summaries.
 *
 *   check-overlaps --native=<snapshot.json> --web=<web-bounds.json> [--device=...] [--orientation=...]
 *     Computes exact 2D bounding-box intersections between native floating pills/docks
 *     (`shell.returnToNativeHomePill`, `dock.container`, `shell.menuButton`, etc.) and
 *     web chrome elements (`.topbar`, `.tab-bar`, `.floating-sidebar-panel`,
 *     `.pa-selection-bar`, `.pa-selection-dock`) mapped via the `WKWebView` screen frame,
 *     exiting non-zero on any collision (PA-397). Pass `--self-test` to verify the engine.
 *
 *   check-ipad-wide --native=<snapshot.json> --orientation=<portrait|landscape> [--viewport=WxH] [--expect-sidebar=docked|hidden|overlay|any] [--expect-inspector=docked|hidden|any] [--expect-tabs=true|false]
 *     Validates the redesigned wide iPad layout (PA-442..PA-446) in portrait and landscape:
 *     zero overlapping toolbar/tab/pane controls, zero clipped or status-bar-colliding
 *     controls, >= 44x44 pt touch targets on interactive chrome buttons, and clean
 *     sidebar/inspector docking invariants. Pass `--self-test` to verify the engine.
 *
 *   write-report --input=<results.json> [--output=apps/ios/build/qa-report/report.json]
 *     Writes the deterministic JSON pass/fail QA report and exits non-zero on failure.
 *
 *   runbook
 *     Prints the repeatable agent/homesrv MCP execution runbook.
 *
 *   run [--report-dir=apps/ios/build/qa-report]
 *     End-to-end driver: checks if the `x86sim` CLI is directly reachable on this
 *     host; when running in an agent container where `x86sim` is exposed over MCP,
 *     prints instructions to drive the suite using `start-server`, `probes`,
 *     `inspect-png`, and `write-report` alongside the `x86sim` MCP tools.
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
const DEFAULT_REPORT_DIR = path.join(REPO_ROOT, 'apps/ios/build/qa-report');

// ---------------------------------------------------------------------------
// CLI flag parsing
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

// ---------------------------------------------------------------------------
// Container / Host IP detection (simulators on homesrv cannot dial localhost)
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
// Fake structured Claude CLI (zero external API keys, deterministic transcript)
// ---------------------------------------------------------------------------

function writeFakeClaudeCLI(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, 'fake-claude.mjs');
  const replyMarkdown = [
    'Verified structured chat surface rendering in `html.ios-native` with inline `const surface = "#ffffff"` and `WKWebView` bridge active.',
    '',
    '```ts',
    'export function checkContrast(fg: string, bg: string): boolean {',
    '  return fg !== bg && bg === "#ffffff";',
    '}',
    '```',
    '',
    'Paragraph 1: Checking light-mode readability across `.agent-page`, `.topbar`, `.turn-header.pinned`, inline `<code>` tags, and `PromptBox` inputs.',
    '',
    'Paragraph 2: Ensuring `b08795e0` dark `--console` background styles stay scoped exclusively to `#root > .terminal-page.terminal-page--pty`.',
    '',
    'Paragraph 3: Verifying `NativeBottomDockView` collapses inside Chat and Terminal views while reserving `--ios-native-dock-inset` on Home and Agents.',
    '',
    'Paragraph 4: Confirming scrollable transcript height so scrolling pins the user turn header cleanly at the top of the viewport.',
    '',
    'Paragraph 5: Inline code sample `pnpm exec vitest run` and `xctest_run(spm="apps/ios")` should maintain WCAG AA contrast >= 4.5:1.',
    '',
    'Paragraph 6: End of deterministic PA-365 visual QA fixture transcript.',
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
  send({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 12, total_cost_usd: 0.001, usage: { input_tokens: 12, output_tokens: 48 }, stop_reason: 'end_turn', uuid: crypto.randomUUID(), session_id: sessionId });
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
// Throwaway scratch server lifecycle + deterministic fixture seeding
// ---------------------------------------------------------------------------

async function waitForHealth(localBaseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${localBaseUrl}/health`);
      if (res.ok) {
        const body = await res.json();
        if (body?.status === 'ok') return body;
      }
    } catch {
      // Server still starting.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Scratch server did not become healthy at ${localBaseUrl}/health within ${timeoutMs}ms`);
}

async function seedScratchFixtures(localBaseUrl, token, workspaceDir) {
  // 1. Sign in via cookie auth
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
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    if (!res.ok) {
      throw new Error(`${method} ${urlPath} failed (${res.status}): ${text}`);
    }
    return json;
  };

  // 2. Create a raw PTY terminal session (`TerminalPage`, `.terminal-page--pty`)
  const ptySession = await api('POST', '/api/sessions', {
    agent: 'shell',
    transport: 'terminal',
    cwd: workspaceDir,
  });

  // 3. Create a structured Claude session (`AgentPage`, `.terminal-page.agent-page`)
  const structuredSession = await api('POST', '/api/sessions', {
    agent: 'claude',
    transport: 'structured',
    cwd: workspaceDir,
  });

  // 4. Send a prompt over WebSocket so the structured session has a real completed
  //    turn with inline `<code>` and multi-paragraph content for pinned header checks.
  const wsUrl = `${localBaseUrl.replace(/^http/, 'ws')}/api/ws?v=21`;
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookieHeader } });
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('Timed out waiting for structured QA fixture reply'));
    }, 15_000);

    let sentPrompt = false;
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'attach', sessionId: structuredSession.id }));
    });
    ws.addEventListener('message', (ev) => {
      let frame;
      try { frame = JSON.parse(String(ev.data)); } catch { return; }
      if (!sentPrompt && (frame.type === 'attached' || frame.type === 'session_state')) {
        sentPrompt = true;
        ws.send(JSON.stringify({
          type: 'prompt',
          sessionId: structuredSession.id,
          text: 'Verify light #ffffff surface, inline `code` contrast, pinned turn header, and PromptBox on iOS.',
        }));
      }
      if (
        (frame.type === 'agent_event' && frame.event?.kind === 'turn_complete') ||
        (frame.type === 'agent_events' && Array.isArray(frame.events) && frame.events.some((e) => e.kind === 'turn_complete'))
      ) {
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve();
      }
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket fixture seeding failed: ${err?.message || 'error'}`));
    });
  });

  return {
    structuredSessionId: structuredSession.id,
    ptySessionId: ptySession.id,
  };
}

async function runStartServer(flags) {
  const reportDir = path.resolve(flags['report-dir'] || DEFAULT_REPORT_DIR);
  fs.mkdirSync(reportDir, { recursive: true });

  let serverRoot = flags['server-root'] ? path.resolve(flags['server-root']) : REPO_ROOT;
  let serverEntry = path.join(serverRoot, 'apps/server/dist/server.js');
  if (!fs.existsSync(serverEntry) && !flags['server-root']) {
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
    throw new Error(`Built server not found at ${serverEntry}. Run \`pnpm build\` first or pass --server-root=<path>.`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-x86sim-qa-'));
  const dataDir = path.join(tmpRoot, 'data');
  const workspaceDir = path.join(tmpRoot, 'workspace', 'qa-demo-repo');
  const binDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Initialize tiny git repo inside throwaway workspace so project listing & diff work cleanly.
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# PocketAgent iOS QA Fixture\n\nInitial commit.\n');
  execFileSync('git', ['init', '-q'], { cwd: workspaceDir });
  execFileSync('git', ['config', 'user.email', 'qa@example.com'], { cwd: workspaceDir });
  execFileSync('git', ['config', 'user.name', 'QA Bot'], { cwd: workspaceDir });
  execFileSync('git', ['add', 'README.md'], { cwd: workspaceDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspaceDir });
  fs.appendFileSync(path.join(workspaceDir, 'README.md'), '\nUnstaged QA diff line.\n');

  const fakeClaudeBin = writeFakeClaudeCLI(binDir);
  const token = `paqa_${crypto.randomBytes(18).toString('hex')}`;
  const requestedPort = Number(flags.port || 0) || (18700 + Math.floor(Math.random() * 1000));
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
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (child.pid && !child.killed) {
        process.kill(child.pid, 'SIGTERM');
      }
    } catch {
      // Already exited.
    }
    try { logStream.end(); } catch { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('exit', cleanup);

  const localUrl = `http://127.0.0.1:${requestedPort}`;
  const baseUrl = `http://${hostIP}:${requestedPort}`;

  try {
    const health = await waitForHealth(localUrl);
    if (baseUrl !== localUrl) {
      // Confirm the server is actually listening on the non-loopback interface
      // reachable from x86sim simulators (not bound only to 127.0.0.1).
      await waitForHealth(baseUrl, 5000);
    }
    const fixtures = await seedScratchFixtures(localUrl, token, workspaceDir);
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
      structuredSessionId: fixtures.structuredSessionId,
      ptySessionId: fixtures.ptySessionId,
      routes: {
        home: '#/',
        agents: '#/agents',
        structuredChat: `#/s/${fixtures.structuredSessionId}`,
        ptyTerminal: `#/s/${fixtures.ptySessionId}`,
      },
    };
    const stateFile = path.join(reportDir, 'scratch-server.json');
    fs.writeFileSync(stateFile, JSON.stringify(info, null, 2));
    console.log(JSON.stringify({ status: 'ready', stateFile, ...info }, null, 2));
  } catch (err) {
    cleanup();
    throw err;
  }

  // Stay alive until terminated by SIGTERM/SIGINT.
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// Deterministic DOM / Visual / Contrast JS Probes (for x86sim web_eval)
// ---------------------------------------------------------------------------

function buildProbes() {
  const colorHelpers = `
    function parseRGBA(str) {
      if (!str || str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
      const m = String(str).match(/rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*[,/]\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    }
    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: Math.round(fg.r * a + bg.r * (1 - a)),
        g: Math.round(fg.g * a + bg.g * (1 - a)),
        b: Math.round(fg.b * a + bg.b * (1 - a)),
        a: 1,
      };
    }
    function effectiveBackground(el) {
      const stack = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const bg = parseRGBA(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0) stack.push(bg);
        cur = cur.parentElement;
      }
      let out = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = stack.length - 1; i >= 0; i--) {
        out = compositeOver(stack[i], out);
      }
      return out;
    }
    function relLuminance(rgb) {
      const chan = [rgb.r, rgb.g, rgb.b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
    }
    function contrastRatio(c1, c2) {
      const l1 = relLuminance(c1);
      const l2 = relLuminance(c2);
      const hi = Math.max(l1, l2);
      const lo = Math.min(l1, l2);
      return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
    }
    function toHex(rgb) {
      if (!rgb) return null;
      return '#' + [rgb.r, rgb.g, rgb.b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
    }
  `;

  return {
    structuredChatSurface: `(() => {
      ${colorHelpers}
      const html = document.documentElement;
      const isIosNative = html.classList.contains('ios-native');
      const dockAttr = html.getAttribute('data-native-dock');
      const page = document.querySelector('.agent-page') || document.querySelector('.planner-chat-page');
      if (!page) {
        return { passed: false, error: 'AgentPage (.agent-page) not mounted', hash: location.hash, isIosNative };
      }
      const hasPtyClass = page.classList.contains('terminal-page--pty');
      const pageBg = effectiveBackground(page);
      const pageLum = Number(relLuminance(pageBg).toFixed(3));
      const pageHex = toHex(pageBg);
      const topbar = page.querySelector(':scope > .topbar');
      const topbarBg = topbar ? effectiveBackground(topbar) : null;
      const topbarFg = topbar ? parseRGBA(getComputedStyle(topbar).color) : null;
      const topbarContrast = topbarBg && topbarFg ? contrastRatio(topbarFg, topbarBg) : null;

      // Inline <code> contrast inside transcript (excluding fenced <pre><code> blocks)
      const inlineCodes = Array.from(page.querySelectorAll('.transcript code'))
        .filter((el) => !el.closest('pre') && el.getBoundingClientRect().width > 0);
      const codeChecks = inlineCodes.slice(0, 6).map((el) => {
        const bg = effectiveBackground(el);
        const fg = parseRGBA(getComputedStyle(el).color) || { r: 0, g: 0, b: 0, a: 1 };
        const cr = contrastRatio(fg, bg);
        return { text: (el.textContent || '').slice(0, 32), bgHex: toHex(bg), fgHex: toHex(fg), contrast: cr };
      });
      const minCodeContrast = codeChecks.length ? Math.min(...codeChecks.map((c) => c.contrast)) : null;

      // PromptBox (.promptbar) surface & textarea contrast
      const promptbar = page.querySelector('.promptbar');
      const promptBg = promptbar ? effectiveBackground(promptbar) : null;
      const textarea = promptbar ? promptbar.querySelector('textarea') : null;
      const promptFg = textarea ? parseRGBA(getComputedStyle(textarea).color) : (promptbar ? parseRGBA(getComputedStyle(promptbar).color) : null);
      const promptContrast = promptBg && promptFg ? contrastRatio(promptFg, promptBg) : null;
      const promptLum = promptBg ? Number(relLuminance(promptBg).toFixed(3)) : null;

      // Scroll transcript slightly to verify pinned turn header if present
      const transcript = page.querySelector('.transcript');
      if (transcript && transcript.scrollHeight > transcript.clientHeight + 40) {
        transcript.scrollTop = Math.min(260, transcript.scrollHeight - transcript.clientHeight);
      }
      const pinned = page.querySelector('.turn-header.pinned, .turn-header');
      const pinnedBg = pinned ? effectiveBackground(pinned) : null;
      const pinnedFg = pinned ? parseRGBA(getComputedStyle(pinned).color) : null;
      const pinnedContrast = pinnedBg && pinnedFg ? contrastRatio(pinnedFg, pinnedBg) : null;
      const pinnedLum = pinnedBg ? Number(relLuminance(pinnedBg).toFixed(3)) : null;

      const checks = {
        isIosNative,
        noPtyClassOnAgentPage: !hasPtyClass,
        lightSurfaceHexFFFFFF: pageHex === '#ffffff' && pageLum >= 0.95,
        topbarLightAndReadable: !topbar || (relLuminance(topbarBg) >= 0.85 && (topbarContrast ?? 0) >= 4.5),
        inlineCodeReadable: codeChecks.length > 0 && (minCodeContrast ?? 0) >= 4.5,
        promptBoxLightAndReadable: !!promptbar && (promptLum ?? 0) >= 0.80 && (promptContrast ?? 0) >= 4.5,
        pinnedPromptBarReadable: !pinned || ((pinnedLum ?? 0) >= 0.75 && (pinnedContrast ?? 0) >= 4.5),
        dockHiddenInChat: dockAttr !== 'visible',
      };
      return {
        passed: Object.values(checks).every(Boolean),
        checks,
        metrics: {
          hash: location.hash,
          pageHex,
          pageLum,
          topbarHex: toHex(topbarBg),
          topbarContrast,
          inlineCodeCount: inlineCodes.length,
          minCodeContrast,
          codeChecks,
          promptHex: toHex(promptBg),
          promptLum,
          promptContrast,
          pinnedHex: toHex(pinnedBg),
          pinnedLum,
          pinnedContrast,
          dockAttr,
        },
      };
    })()`,

    ptyTerminalSurface: `(() => {
      ${colorHelpers}
      const html = document.documentElement;
      const isIosNative = html.classList.contains('ios-native');
      const dockAttr = html.getAttribute('data-native-dock');
      const term = document.querySelector('#root > .terminal-page.terminal-page--pty')
        || document.querySelector('.terminal-page.terminal-page--pty');
      if (!term) {
        return { passed: false, error: 'PTY TerminalPage (.terminal-page--pty) not mounted', hash: location.hash, isIosNative };
      }
      const isDirectUnderRoot = term.parentElement && term.parentElement.id === 'root';
      const termBg = effectiveBackground(term);
      const termHex = toHex(termBg);
      const termLum = Number(relLuminance(termBg).toFixed(4));
      const topbar = term.querySelector(':scope > .topbar');
      const topbarBg = topbar ? effectiveBackground(topbar) : null;
      const topbarFg = topbar ? parseRGBA(getComputedStyle(topbar).color) : null;
      const topbarContrast = topbarBg && topbarFg ? contrastRatio(topbarFg, topbarBg) : null;
      const keybar = term.querySelector(':scope > .keybar');
      const keybarBg = keybar ? effectiveBackground(keybar) : null;
      const keybarFg = keybar ? parseRGBA(getComputedStyle(keybar).color) : null;
      const keybarContrast = keybarBg && keybarFg ? contrastRatio(keybarFg, keybarBg) : null;

      // Single-column full-screen PTY terminal asserts exact #0b0e13 dark chrome.
      // Wide landscape iPad desktop-shell embeds TerminalPage inside a split pane (not direct under #root).
      const expectedDarkHex = isDirectUnderRoot ? (termHex === '#0b0e13' && termLum <= 0.02) : true;
      const checks = {
        isIosNative,
        ptyClassPresent: term.classList.contains('terminal-page--pty'),
        darkSurface0b0e13: expectedDarkHex,
        topbarDarkAndHighContrast: !isDirectUnderRoot || !topbar || (toHex(topbarBg) === '#0b0e13' && (topbarContrast ?? 0) >= 7.0),
        keybarDarkAndReadable: !isDirectUnderRoot || !keybar || (toHex(keybarBg) === '#0b0e13' && (keybarContrast ?? 0) >= 4.5),
        dockHiddenInTerminal: dockAttr !== 'visible',
      };
      return {
        passed: Object.values(checks).every(Boolean),
        checks,
        metrics: {
          hash: location.hash,
          isDirectUnderRoot,
          termHex,
          termLum,
          topbarHex: toHex(topbarBg),
          topbarContrast,
          keybarHex: toHex(keybarBg),
          keybarContrast,
          dockAttr,
        },
      };
    })()`,

    dockClearanceOnTopLevel: `(() => {
      const html = document.documentElement;
      const isIosNative = html.classList.contains('ios-native');
      const dockAttr = html.getAttribute('data-native-dock');
      const dockInsetRaw = getComputedStyle(html).getPropertyValue('--ios-native-dock-inset').trim();
      const dockInsetPx = parseFloat(dockInsetRaw) || 0;
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;
      // Reserve band matching NativeBottomDockView floating capsule (~88px above bottom safe area).
      const dockTopApprox = viewportH - Math.max(dockInsetPx, 72);

      // Find any fixed/sticky interactive controls anchored at the bottom that could collide with the dock.
      const controls = Array.from(document.querySelectorAll('button, a, input, [role="button"]'));
      const fixedBottomCollisions = [];
      for (const el of controls) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        if (rect.bottom <= dockTopApprox || rect.top >= viewportH) continue;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.opacity === '0') continue;
        // Check if element or ancestor is position: fixed/sticky at the bottom edge (scroll content
        // can pass behind a floating dock as long as scroll bottom padding clears it).
        let isFixedBottom = false;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const pos = getComputedStyle(cur).position;
          if (pos === 'fixed' || pos === 'sticky') {
            const cRect = cur.getBoundingClientRect();
            if (cRect.bottom > dockTopApprox) {
              isFixedBottom = true;
              break;
            }
          }
          cur = cur.parentElement;
        }
        if (isFixedBottom) {
          fixedBottomCollisions.push({
            tag: el.tagName.toLowerCase(),
            text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40),
            rect: { top: Math.round(rect.top), bottom: Math.round(rect.bottom), left: Math.round(rect.left), right: Math.round(rect.right) },
          });
        }
      }

      // Check scroll container bottom padding clearance
      const scrollHost = document.querySelector('.home-page, .agents-page, main, #root > div');
      const padBottom = scrollHost ? parseFloat(getComputedStyle(scrollHost).paddingBottom) || 0 : 0;

      const checks = {
        isIosNative,
        dockAttrVisible: dockAttr === 'visible',
        dockInsetPositive: dockInsetPx >= 64,
        noFixedBottomControlOverlap: fixedBottomCollisions.length === 0,
      };
      return {
        passed: Object.values(checks).every(Boolean),
        checks,
        metrics: {
          hash: location.hash,
          viewportW,
          viewportH,
          dockAttr,
          dockInsetRaw,
          dockInsetPx,
          scrollHostPaddingBottom: padBottom,
          fixedBottomCollisions,
        },
      };
    })()`,

    authStatus: `(() => {
      const loginInput = document.querySelector('#token');
      const html = document.documentElement;
      return {
        hash: location.hash,
        title: document.title,
        isIosNative: html.classList.contains('ios-native'),
        isIosNativeIpad: html.classList.contains('ios-native-ipad'),
        dockAttr: html.getAttribute('data-native-dock'),
        showingLogin: !!loginInput,
        hasBridge: !!window.__pocketAgentNative,
        capabilities: window.__pocketAgentNative?.capabilities || null,
      };
    })()`,

    webChromeBounds: `(() => {
      const html = document.documentElement;
      const dockInsetRaw = getComputedStyle(html).getPropertyValue('--ios-native-dock-inset').trim();
      const selectors = [
        ['web-topbar', '.topbar'],
        ['web-ink-tabbar', '.ink-breakout-tabbar'],
        ['web-tab-strip', '.tab-bar'],
        ['web-nested-tab-strip', '.tab-bar--nested'],
        ['web-detached-sidebar', '.floating-sidebar-panel'],
        ['web-sidebar-drawer', '.sidebar--drawer'],
        ['web-sidebar-head', '.sidebar .sidebar-head'],
        ['notes-selection-bar', '.pa-selection-bar'],
        ['notes-selection-dock', '.pa-selection-dock-inner'],
        ['notes-floating-chat-launcher', '.notes-floating-chat-launcher'],
        ['notes-floating-chat-window', '.notes-floating-chat-window'],
        ['notes-question-chips', '.detected-question-chips--floating'],
      ];
      const elements = [];
      for (const [kind, selector] of selectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        nodes.forEach((el, idx) => {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0.01) {
            return;
          }
          const rect = el.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) return;
          if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
            return;
          }
          elements.push({
            id: nodes.length > 1 ? kind + '#' + idx : kind,
            kind,
            selector,
            rect: {
              left: Number(rect.left.toFixed(2)),
              top: Number(rect.top.toFixed(2)),
              right: Number(rect.right.toFixed(2)),
              bottom: Number(rect.bottom.toFixed(2)),
              width: Number(rect.width.toFixed(2)),
              height: Number(rect.height.toFixed(2)),
            },
          });
        });
      }
      return {
        hash: location.hash,
        isIosNative: html.classList.contains('ios-native'),
        isIosNativeIpad: html.classList.contains('ios-native-ipad'),
        dockAttr: html.getAttribute('data-native-dock'),
        macroBarAttr: html.getAttribute('data-native-macro-bar'),
        dockInsetPx: parseFloat(dockInsetRaw) || 0,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
        },
        elements,
      };
    })()`,
  };
}

// ---------------------------------------------------------------------------
// Bounding-Box Overlap Regression Engine (PA-397)
// ---------------------------------------------------------------------------

const NATIVE_CHROME_IDS = new Set([
  'shell.returnToNativeHomePill',
  'shell.returnToNativeHomeBar',
  'shell.returnBarColorBadge',
  'shell.returnBarShareQRButton',
  'dock.container',
  'dock.quickCaptureButton',
  'dock.serverSwitcherButton',
  'shell.menuButton',
  'shell.activeMeetingPill',
  'approvalBanner.container',
  'voiceHUD.container',
  'liveStatusPill.container',
  'terminalMacroBar.strip',
]);

/**
 * Parses one or more `x86sim ax_inspect` text records (separated by `Ref ` headers
 * or blank lines) into structured element nodes `{ role, label, identifier, frame }`.
 */
function parseAxInspectText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const blocks = text.split(/(?=^Ref\s+)/m).map((b) => b.trim()).filter(Boolean);
  const nodes = [];
  for (const block of blocks) {
    const node = {};
    for (const line of block.split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z][A-Za-z0-9 ]*?)\s{2,}(.+)$/);
      if (!m) continue;
      const key = m[1].trim().toLowerCase();
      const val = m[2].trim();
      if (key === 'role') node.role = val;
      else if (key === 'label') node.label = val;
      else if (key === 'identifier') node.identifier = val;
      else if (key === 'value') node.value = val;
      else if (key === 'frame') {
        const fm = val.match(/x\s+(-?\d+(?:\.\d+)?)\s+y\s+(-?\d+(?:\.\d+)?)\s+w\s+(-?\d+(?:\.\d+)?)\s+h\s+(-?\d+(?:\.\d+)?)/i);
        if (fm) {
          node.frame = {
            x: Number(fm[1]),
            y: Number(fm[2]),
            width: Number(fm[3]),
            height: Number(fm[4]),
          };
        }
      }
    }
    if (node.frame) nodes.push(node);
  }
  return nodes;
}

function loadNativeSnapshotFile(filePath) {
  const raw = fs.readFileSync(path.resolve(filePath), 'utf8').trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    return JSON.parse(raw);
  }
  return { children: parseAxInspectText(raw) };
}

function normalizeRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.left === 'number' && typeof raw.top === 'number' && typeof raw.right === 'number' && typeof raw.bottom === 'number') {
    const width = Math.max(0, raw.right - raw.left);
    const height = Math.max(0, raw.bottom - raw.top);
    if (width <= 0 || height <= 0) return null;
    return { left: raw.left, top: raw.top, right: raw.right, bottom: raw.bottom, width, height };
  }
  const x = typeof raw.x === 'number' ? raw.x : (typeof raw.left === 'number' ? raw.left : null);
  const y = typeof raw.y === 'number' ? raw.y : (typeof raw.top === 'number' ? raw.top : null);
  const w = typeof raw.width === 'number' ? raw.width : (typeof raw.w === 'number' ? raw.w : null);
  const h = typeof raw.height === 'number' ? raw.height : (typeof raw.h === 'number' ? raw.h : null);
  if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) return null;
  return { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h };
}

function rectIntersection(a, b, tolerancePx = 1.0) {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  const width = right - left;
  const height = bottom - top;
  if (width <= tolerancePx || height <= tolerancePx) return null;
  return {
    left: Number(left.toFixed(2)),
    top: Number(top.toFixed(2)),
    right: Number(right.toFixed(2)),
    bottom: Number(bottom.toFixed(2)),
    width: Number(width.toFixed(2)),
    height: Number(height.toFixed(2)),
    areaPx2: Number((width * height).toFixed(1)),
  };
}

function extractNodeRect(node) {
  if (!node || typeof node !== 'object') return null;
  return (
    normalizeRect(node.frame) ||
    normalizeRect(node.rect) ||
    normalizeRect(node.bounds) ||
    (Array.isArray(node.frame) && node.frame.length === 4
      ? normalizeRect({ x: node.frame[0], y: node.frame[1], width: node.frame[2], height: node.frame[3] })
      : null) ||
    normalizeRect(node)
  );
}

function extractNativeChromeFromSnapshot(snapshot) {
  const nativeElements = [];
  let webAreaRect = null;
  const seenNativeIDs = new Set();

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const id = String(node.identifier || node.accessibilityIdentifier || node.id || '').trim();
    const role = String(node.role || node.type || node.elementType || '').toLowerCase();
    const label = String(node.label || node.name || node.title || '').trim();
    const rect = extractNodeRect(node);

    // Detect the WKWebView / AXWebArea container rect so web CSS coordinates align
    // with native SwiftUI screen coordinates.
    if (rect && (role.includes('webarea') || role.includes('webview') || id === 'wkWebView')) {
      if (!webAreaRect || (rect.width * rect.height) > (webAreaRect.width * webAreaRect.height)) {
        webAreaRect = rect;
      }
    }

    const isTrackedNative =
      (id && (NATIVE_CHROME_IDS.has(id) || id.startsWith('dock.tab.'))) ||
      label === 'Native Home';

    if (rect && isTrackedNative) {
      const canonicalID = id || 'shell.returnToNativeHomePill';
      if (!seenNativeIDs.has(canonicalID)) {
        seenNativeIDs.add(canonicalID);
        nativeElements.push({
          id: canonicalID,
          label: label || canonicalID,
          rect,
        });
      }
    }

    const childKeys = ['children', 'elements', 'nodes', 'items', 'subviews'];
    for (const key of childKeys) {
      if (Array.isArray(node[key])) {
        for (const child of node[key]) walk(child);
      }
    }
    if (node.tree) walk(node.tree);
    if (node.root) walk(node.root);
  }

  walk(snapshot);

  // If `dock.container` is present, omit nested `dock.tab.*` / `dock.quickCaptureButton`
  // / `dock.serverSwitcherButton` duplicates to keep collision reports crisp.
  const hasDockContainer = nativeElements.some((el) => el.id === 'dock.container');
  const filteredNative = hasDockContainer
    ? nativeElements.filter((el) => el.id === 'dock.container' || !el.id.startsWith('dock.'))
    : nativeElements;

  // Similarly, if `shell.returnToNativeHomePill` is inside `shell.returnToNativeHomeBar`,
  // keep both or check the outer bar + pill (never self-colliding).
  return { webAreaRect, nativeElements: filteredNative };
}

function checkBoundingBoxOverlaps({
  nativeSnapshot,
  webBounds,
  device = 'unknown',
  orientation = 'portrait',
  route = '',
  tolerancePx = 1.0,
  allowEmptyNative = false,
  allowEmptyWeb = false,
}) {
  const parsedNative = typeof nativeSnapshot === 'string'
    ? { children: parseAxInspectText(nativeSnapshot) }
    : (nativeSnapshot || {});
  const unwrappedWebBounds = (webBounds && typeof webBounds === 'object' && webBounds.value && typeof webBounds.value === 'object')
    ? webBounds.value
    : (webBounds || {});
  const { webAreaRect, nativeElements } = extractNativeChromeFromSnapshot(parsedNative);
  const originX = webAreaRect ? webAreaRect.left : 0;
  const originY = webAreaRect ? webAreaRect.top : 0;

  const rawWebElements = Array.isArray(unwrappedWebBounds?.elements) ? unwrappedWebBounds.elements : [];
  const webElements = rawWebElements
    .map((el) => {
      const r = normalizeRect(el.rect || el);
      if (!r) return null;
      return {
        id: el.id || el.kind || 'web-element',
        kind: el.kind || 'web-chrome',
        viewportRect: r,
        screenRect: {
          left: Number((originX + r.left).toFixed(2)),
          top: Number((originY + r.top).toFixed(2)),
          right: Number((originX + r.right).toFixed(2)),
          bottom: Number((originY + r.bottom).toFixed(2)),
          width: r.width,
          height: r.height,
        },
      };
    })
    .filter(Boolean);

  const collisions = [];

  // 1. Native floating chrome / return bar vs every visible web chrome bar/strip.
  for (const nativeEl of nativeElements) {
    for (const webEl of webElements) {
      const inter = rectIntersection(nativeEl.rect, webEl.screenRect, tolerancePx);
      if (inter) {
        collisions.push({
          category: 'native-vs-web',
          nativeId: nativeEl.id,
          nativeRect: nativeEl.rect,
          webId: webEl.id,
          webKind: webEl.kind,
          webScreenRect: webEl.screenRect,
          overlap: inter,
        });
      }
    }
  }

  // 2. Native chrome vs unrelated native chrome (ignoring parent/child container pairs).
  const isReturnBarChild = (id) =>
    id === 'shell.returnToNativeHomePill' ||
    id === 'shell.returnBarColorBadge' ||
    id === 'shell.returnBarShareQRButton';
  const isParentChildPair = (a, b) =>
    (a === 'shell.returnToNativeHomeBar' && isReturnBarChild(b)) ||
    (b === 'shell.returnToNativeHomeBar' && isReturnBarChild(a)) ||
    (a === 'dock.container' && b.startsWith('dock.')) ||
    (b === 'dock.container' && a.startsWith('dock.'));

  for (let i = 0; i < nativeElements.length; i++) {
    for (let j = i + 1; j < nativeElements.length; j++) {
      const a = nativeElements[i];
      const b = nativeElements[j];
      if (isParentChildPair(a.id, b.id)) continue;
      const inter = rectIntersection(a.rect, b.rect, tolerancePx);
      if (inter) {
        collisions.push({
          category: 'native-vs-native',
          nativeId: a.id,
          nativeRect: a.rect,
          otherNativeId: b.id,
          otherNativeRect: b.rect,
          overlap: inter,
        });
      }
    }
  }

  const errors = [];
  if (!allowEmptyNative && nativeElements.length === 0) {
    errors.push('No native chrome elements found in snapshot (probe may have failed). Pass --allow-empty-native only when intentionally checking a chromeless view.');
  }
  if (!allowEmptyWeb && webElements.length === 0) {
    errors.push('No web chrome elements found in web bounds (probe may have failed). Pass --allow-empty-web only when intentionally checking a view with no web chrome.');
  }

  return {
    passed: collisions.length === 0 && errors.length === 0,
    device,
    orientation,
    route: route || unwrappedWebBounds?.hash || '',
    webAreaRect,
    nativeElementsChecked: nativeElements.map((e) => ({ id: e.id, rect: e.rect })),
    webElementsChecked: webElements.map((e) => ({ id: e.id, kind: e.kind, screenRect: e.screenRect })),
    collisionCount: collisions.length,
    collisions,
    errors,
  };
}

function runOverlapSelfTests() {
  // 1. iPad landscape with dedicated native return bar above WKWebView -> ZERO collisions.
  const ipadLandscapeClean = checkBoundingBoxOverlaps({
    device: 'ipad',
    orientation: 'landscape',
    route: '#/s/demo',
    nativeSnapshot: {
      children: [
        { identifier: 'shell.returnToNativeHomeBar', frame: { x: 0, y: 24, width: 1180, height: 38 } },
        { identifier: 'shell.returnToNativeHomePill', frame: { x: 12, y: 30, width: 112, height: 26 } },
        { role: 'AXWebArea', frame: { x: 0, y: 62, width: 1180, height: 758 } },
        { identifier: 'dock.container', frame: { x: 350, y: 744, width: 480, height: 60 } },
      ],
    },
    webBounds: {
      hash: '#/s/demo',
      elements: [
        { id: 'web-tab-strip', kind: 'web-tab-strip', rect: { left: 0, top: 0, right: 1180, bottom: 36, width: 1180, height: 36 } },
        { id: 'web-detached-sidebar', kind: 'web-detached-sidebar', rect: { left: 12, top: 44, right: 272, bottom: 380, width: 260, height: 336 } },
        { id: 'notes-selection-dock', kind: 'notes-selection-dock', rect: { left: 320, top: 610, right: 860, bottom: 656, width: 540, height: 46 } },
      ],
    },
  });

  // 2. Regression fixture: old floating `< Native Home` pill colliding with iPad tab strip -> MUST FAIL.
  const ipadLandscapeCollision = checkBoundingBoxOverlaps({
    device: 'ipad',
    orientation: 'landscape',
    route: '#/s/demo',
    nativeSnapshot: {
      children: [
        { identifier: 'shell.returnToNativeHomePill', frame: { x: 12, y: 30, width: 112, height: 28 } },
        { role: 'AXWebArea', frame: { x: 0, y: 24, width: 1180, height: 796 } },
      ],
    },
    webBounds: {
      hash: '#/s/demo',
      elements: [
        { id: 'web-tab-strip', kind: 'web-tab-strip', rect: { left: 0, top: 0, right: 1180, bottom: 36, width: 1180, height: 36 } },
      ],
    },
  });

  // 3. iPhone portrait Notes selection dock clearing NativeBottomDockView -> ZERO collisions.
  const iphonePortraitNotesClean = checkBoundingBoxOverlaps({
    device: 'iphone',
    orientation: 'portrait',
    route: '#/notes/vault-1',
    nativeSnapshot: {
      children: [
        { role: 'AXWebArea', frame: { x: 0, y: 59, width: 402, height: 781 } },
        { identifier: 'dock.container', frame: { x: 14, y: 780, width: 374, height: 60 } },
      ],
    },
    webBounds: {
      hash: '#/notes/vault-1',
      elements: [
        { id: 'web-topbar', kind: 'web-topbar', rect: { left: 0, top: 0, right: 402, bottom: 48, width: 402, height: 48 } },
        { id: 'notes-selection-dock', kind: 'notes-selection-dock', rect: { left: 12, top: 640, right: 390, bottom: 688, width: 378, height: 48 } },
      ],
    },
  });

  // 4. Raw `x86sim ax_inspect` text records + `web_eval` envelope format -> ZERO collisions.
  const axInspectTextSample = [
    'Ref  @e1545',
    'Role  button',
    'Label  Native Home',
    'Identifier  shell.returnToNativeHomePill',
    'Frame  x 12.0  y 39.0  w 113.0  h 24.5',
    '',
    'Ref  @e1791',
    'Role  text',
    'Label  PA397 QA, Red host badge',
    'Identifier  shell.returnBarColorBadge',
    'Frame  x 132.6  y 41.6  w 79.8  h 19.3',
    '',
    'Ref  @e1793',
    'Role  webview',
    'Label  PocketAgent',
    'Frame  x 0.0  y 70.0  w 1180.0  h 730.0',
  ].join('\n');
  const axInspectClean = checkBoundingBoxOverlaps({
    device: 'ipad',
    orientation: 'landscape',
    nativeSnapshot: axInspectTextSample,
    webBounds: {
      value: {
        hash: '#/s/demo',
        elements: [
          { id: 'web-tab-strip', kind: 'web-tab-strip', rect: { left: 312, top: 0, right: 1180, bottom: 44.5, width: 868, height: 44.5 } },
          { id: 'web-topbar', kind: 'web-topbar', rect: { left: 312, top: 44.5, right: 1180, bottom: 110.75, width: 868, height: 66.25 } },
        ],
      },
    },
  });

  // 5. Empty probe inputs MUST fail by default so a broken probe never looks clean.
  const emptyNativeFails = checkBoundingBoxOverlaps({
    device: 'ipad',
    orientation: 'portrait',
    nativeSnapshot: { children: [] },
    webBounds: {
      hash: '#/s/demo',
      elements: [
        { id: 'web-topbar', kind: 'web-topbar', rect: { left: 0, top: 0, right: 820, bottom: 56, width: 820, height: 56 } },
      ],
    },
  });
  const emptyWebFails = checkBoundingBoxOverlaps({
    device: 'iphone',
    orientation: 'portrait',
    nativeSnapshot: {
      children: [
        { identifier: 'dock.container', frame: { x: 14, y: 780, width: 374, height: 60 } },
      ],
    },
    webBounds: { hash: '#/', elements: [] },
  });
  const emptyWebAllowedWithOptOut = checkBoundingBoxOverlaps({
    device: 'iphone',
    orientation: 'portrait',
    nativeSnapshot: {
      children: [
        { identifier: 'dock.container', frame: { x: 14, y: 780, width: 374, height: 60 } },
      ],
    },
    webBounds: { hash: '#/', elements: [] },
    allowEmptyWeb: true,
  });

  const ok =
    ipadLandscapeClean.passed === true &&
    ipadLandscapeCollision.passed === false &&
    ipadLandscapeCollision.collisions.some(
      (c) => c.nativeId === 'shell.returnToNativeHomePill' && c.webId === 'web-tab-strip'
    ) &&
    iphonePortraitNotesClean.passed === true &&
    axInspectClean.passed === true &&
    axInspectClean.nativeElementsChecked.length === 2 &&
    axInspectClean.webAreaRect?.top === 70 &&
    emptyNativeFails.passed === false &&
    emptyNativeFails.errors.length === 1 &&
    emptyWebFails.passed === false &&
    emptyWebFails.errors.length === 1 &&
    emptyWebAllowedWithOptOut.passed === true;

  return {
    passed: ok,
    cases: {
      ipadLandscapeClean,
      ipadLandscapeCollisionDetected: !ipadLandscapeCollision.passed,
      iphonePortraitNotesClean,
      axInspectClean,
      emptyNativeRejected: !emptyNativeFails.passed,
      emptyWebRejected: !emptyWebFails.passed,
      emptyWebAllowedWithOptOut: emptyWebAllowedWithOptOut.passed,
    },
  };
}

// ---------------------------------------------------------------------------
// Redesigned Wide iPad Layout QA Engine (PA-446)
// ---------------------------------------------------------------------------

const IPAD_WIDE_TOOLBAR_BUTTON_IDS = new Set([
  'ipadWide.toolbar.sidebarButton',
  'ipadWide.toolbar.returnNativeButton',
  'ipadWide.toolbar.newMenu',
  'ipadWide.toolbar.diffButton',
  'ipadWide.toolbar.moreMenu',
  'ipadWide.toolbar.inspectorButton',
]);

const IPAD_WIDE_MIN_TAP_PT = 43.5; // 44 pt minus 0.5 pt rounding tolerance
const IPAD_STATUS_BAR_MIN_Y = 16.0;

function extractIPadWideElements(snapshot) {
  const byID = new Map();
  let rootViewport = null;

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const id = String(node.identifier || node.accessibilityIdentifier || node.id || '').trim();
    const role = String(node.role || node.type || node.elementType || '').toLowerCase();
    const label = String(node.label || node.name || node.title || '').trim();
    const rect = extractNodeRect(node);

    if (rect && (role.includes('application') || role.includes('window') || id === 'ipadWide.shell')) {
      if (!rootViewport || (rect.width * rect.height) > (rootViewport.width * rootViewport.height)) {
        rootViewport = { width: rect.right, height: rect.bottom };
      }
    }

    if (rect && id && (id.startsWith('ipadWide.') || id.startsWith('workspaceSplit.') || id.startsWith('macNativeChat.'))) {
      const existing = byID.get(id);
      if (!existing || (rect.width * rect.height) > (existing.rect.width * existing.rect.height)) {
        byID.set(id, { id, role, label, rect });
      }
    }

    const childKeys = ['children', 'elements', 'nodes', 'items', 'subviews'];
    for (const key of childKeys) {
      if (Array.isArray(node[key])) {
        for (const child of node[key]) walk(child);
      }
    }
    if (node.tree) walk(node.tree);
    if (node.root) walk(node.root);
  }

  walk(snapshot);
  return { byID, rootViewport };
}

function parseViewportFlag(raw, orientation) {
  if (raw && typeof raw === 'string') {
    const m = raw.match(/^\s*(\d+(?:\.\d+)?)\s*[xX,]\s*(\d+(?:\.\d+)?)\s*$/);
    if (m) {
      return { width: Number(m[1]), height: Number(m[2]) };
    }
  }
  return orientation === 'landscape'
    ? { width: 1180, height: 820 }
    : { width: 820, height: 1180 };
}

function checkIPadWideLayout({
  nativeSnapshot,
  orientation = 'portrait',
  viewport = null,
  expectSidebar = 'auto',
  expectInspector = 'any',
  expectTabs = false,
  tolerancePx = 1.0,
}) {
  const parsedNative = typeof nativeSnapshot === 'string'
    ? { children: parseAxInspectText(nativeSnapshot) }
    : (nativeSnapshot || {});
  const { byID, rootViewport } = extractIPadWideElements(parsedNative);
  const resolvedViewport = viewport || rootViewport || parseViewportFlag(null, orientation);

  const resolvedExpectSidebar = expectSidebar === 'auto'
    ? (orientation === 'landscape' ? 'docked' : 'hidden')
    : expectSidebar;

  const errors = [];
  const collisions = [];
  const clipped = [];
  const undersizedTargets = [];

  // 1. Required toolbar controls
  const requiredToolbar = [
    'ipadWide.toolbar.title',
    'ipadWide.toolbar.newMenu',
    'ipadWide.toolbar.diffButton',
    'ipadWide.toolbar.moreMenu',
  ];
  for (const id of requiredToolbar) {
    if (!byID.has(id)) {
      errors.push(`Missing required wide iPad toolbar element: ${id}`);
    }
  }
  const hasInspectorToggle = byID.has('ipadWide.toolbar.inspectorButton') || byID.has('workspaceSplit.closeButton');
  if (!hasInspectorToggle) {
    errors.push('Missing inspector toggle/close control (ipadWide.toolbar.inspectorButton or workspaceSplit.closeButton)');
  }

  // 2. Orientation-specific sidebar & inspector expectations
  const sidebarEl = byID.get('ipadWide.sidebar') || null;
  const sidebarBtn = byID.get('ipadWide.toolbar.sidebarButton') || null;
  const toolbarEl = byID.get('ipadWide.toolbar') || null;
  const tabBarEl = byID.get('ipadWide.sessionTabBar') || null;
  const dockedInspectorEl = byID.get('workspaceSplit.dockedInspector') || null;

  if (resolvedExpectSidebar === 'docked') {
    if (!sidebarEl) {
      errors.push('Expected docked sidebar (ipadWide.sidebar) in landscape, but it was not found');
    }
  } else if (resolvedExpectSidebar === 'hidden') {
    if (sidebarEl) {
      errors.push('Expected sidebar hidden in portrait, but ipadWide.sidebar is visible');
    }
    if (!sidebarBtn) {
      errors.push('Expected sidebar toggle button (ipadWide.toolbar.sidebarButton) when sidebar is hidden');
    }
  }

  if (expectInspector === 'docked' && !dockedInspectorEl) {
    errors.push('Expected docked inspector (workspaceSplit.dockedInspector), but it was not found');
  } else if (expectInspector === 'hidden' && dockedInspectorEl) {
    errors.push('Expected inspector hidden, but workspaceSplit.dockedInspector is visible');
  }

  if (expectTabs && !tabBarEl) {
    errors.push('Expected session tab bar (ipadWide.sessionTabBar) when 2+ tabs are open');
  }

  // 3. Collect toolbar sibling controls and check pairwise overlaps
  const toolbarSiblings = [];
  for (const [id, entry] of byID.entries()) {
    if (
      id.startsWith('ipadWide.toolbar.') &&
      id !== 'ipadWide.toolbar' &&
      id !== 'ipadWide.toolbar.subtitle'
    ) {
      toolbarSiblings.push(entry);
    }
  }

  for (let i = 0; i < toolbarSiblings.length; i++) {
    for (let j = i + 1; j < toolbarSiblings.length; j++) {
      const a = toolbarSiblings[i];
      const b = toolbarSiblings[j];
      const inter = rectIntersection(a.rect, b.rect, tolerancePx);
      if (inter) {
        collisions.push({
          category: 'toolbar-overlap',
          firstId: a.id,
          firstRect: a.rect,
          secondId: b.id,
          secondRect: b.rect,
          overlap: inter,
        });
      }
    }
  }

  // 4. Docked sidebar vs toolbar controls & docked inspector
  if (resolvedExpectSidebar === 'docked' && sidebarEl) {
    for (const ctrl of toolbarSiblings) {
      const inter = rectIntersection(sidebarEl.rect, ctrl.rect, tolerancePx);
      if (inter) {
        collisions.push({
          category: 'sidebar-vs-toolbar',
          firstId: sidebarEl.id,
          firstRect: sidebarEl.rect,
          secondId: ctrl.id,
          secondRect: ctrl.rect,
          overlap: inter,
        });
      }
    }
    if (dockedInspectorEl) {
      const inter = rectIntersection(sidebarEl.rect, dockedInspectorEl.rect, tolerancePx);
      if (inter) {
        collisions.push({
          category: 'sidebar-vs-inspector',
          firstId: sidebarEl.id,
          firstRect: sidebarEl.rect,
          secondId: dockedInspectorEl.id,
          secondRect: dockedInspectorEl.rect,
          overlap: inter,
        });
      }
    }
  }

  // 5. Tab bar positioning & tab pill pairwise overlap checks
  const tabPills = [];
  for (const [id, entry] of byID.entries()) {
    if (id.startsWith('ipadWide.sessionTabBar.tab.')) {
      tabPills.push(entry);
    }
  }
  if (tabBarEl && toolbarEl) {
    const inter = rectIntersection(toolbarEl.rect, tabBarEl.rect, tolerancePx);
    if (inter) {
      collisions.push({
        category: 'toolbar-vs-tabbar',
        firstId: toolbarEl.id,
        firstRect: toolbarEl.rect,
        secondId: tabBarEl.id,
        secondRect: tabBarEl.rect,
        overlap: inter,
      });
    }
  }
  for (let i = 0; i < tabPills.length; i++) {
    for (let j = i + 1; j < tabPills.length; j++) {
      const a = tabPills[i];
      const b = tabPills[j];
      const inter = rectIntersection(a.rect, b.rect, tolerancePx);
      if (inter) {
        collisions.push({
          category: 'tab-overlap',
          firstId: a.id,
          firstRect: a.rect,
          secondId: b.id,
          secondRect: b.rect,
          overlap: inter,
        });
      }
    }
  }

  // 6. Viewport clipping & status bar clearance & >= 44x44 pt touch target checks
  const boundsChecked = [];
  for (const [id, entry] of byID.entries()) {
    const r = entry.rect;
    boundsChecked.push({ id, rect: r });

    const outLeft = r.left < -1.0;
    const outRight = r.right > resolvedViewport.width + 1.0;
    const outTop = r.top < -1.0;
    const outBottom = r.bottom > resolvedViewport.height + 1.0;
    const hitsStatusBar =
      (id.startsWith('ipadWide.toolbar.') || id === 'ipadWide.sidebar') &&
      r.top < IPAD_STATUS_BAR_MIN_Y;

    if (outLeft || outRight || outTop || outBottom || hitsStatusBar) {
      clipped.push({
        id,
        rect: r,
        viewport: resolvedViewport,
        reasons: [
          outLeft ? 'clipped-left' : null,
          outRight ? 'clipped-right' : null,
          outTop ? 'clipped-top' : null,
          outBottom ? 'clipped-bottom' : null,
          hitsStatusBar ? 'status-bar-overlap' : null,
        ].filter(Boolean),
      });
    }

    const isTapTargetChecked =
      IPAD_WIDE_TOOLBAR_BUTTON_IDS.has(id) ||
      id === 'workspaceSplit.closeButton' ||
      id.startsWith('ipadWide.sessionTabBar.close.');

    if (isTapTargetChecked && (r.width < IPAD_WIDE_MIN_TAP_PT || r.height < IPAD_WIDE_MIN_TAP_PT)) {
      undersizedTargets.push({
        id,
        width: r.width,
        height: r.height,
        minRequired: 44,
      });
    }
  }

  return {
    passed: errors.length === 0 && collisions.length === 0 && clipped.length === 0 && undersizedTargets.length === 0,
    orientation,
    viewport: resolvedViewport,
    expectSidebar: resolvedExpectSidebar,
    expectInspector,
    expectTabs,
    checkedCount: boundsChecked.length,
    errors,
    collisions,
    clipped,
    undersizedTargets,
  };
}

function runIPadWideSelfTests() {
  // 1. Clean landscape 11-inch iPad (1180x820): docked sidebar + toolbar + tab bar + docked inspector
  const landscapeClean = checkIPadWideLayout({
    orientation: 'landscape',
    viewport: { width: 1180, height: 820 },
    expectSidebar: 'docked',
    expectInspector: 'docked',
    expectTabs: true,
    nativeSnapshot: {
      children: [
        { identifier: 'ipadWide.sidebar', frame: { x: 10, y: 30, width: 288, height: 780 } },
        { identifier: 'ipadWide.toolbar', frame: { x: 304, y: 24, width: 540, height: 56 } },
        { identifier: 'ipadWide.toolbar.title', frame: { x: 318, y: 34, width: 220, height: 22 } },
        { identifier: 'ipadWide.toolbar.newMenu', frame: { x: 640, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.diffButton', frame: { x: 694, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.moreMenu', frame: { x: 740, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.sessionTabBar', frame: { x: 304, y: 80, width: 540, height: 52 } },
        { identifier: 'ipadWide.sessionTabBar.tab.s1', frame: { x: 320, y: 84, width: 248, height: 44 } },
        { identifier: 'ipadWide.sessionTabBar.close.s1', frame: { x: 524, y: 84, width: 44, height: 44 } },
        { identifier: 'ipadWide.sessionTabBar.tab.s2', frame: { x: 572, y: 84, width: 248, height: 44 } },
        { identifier: 'workspaceSplit.divider', frame: { x: 822, y: 24, width: 44, height: 796 } },
        { identifier: 'workspaceSplit.dockedInspector', frame: { x: 845, y: 24, width: 335, height: 796 } },
        { identifier: 'workspaceSplit.closeButton', frame: { x: 1122, y: 30, width: 44, height: 44 } },
      ],
    },
  });

  // 2. Clean portrait 11-inch iPad (820x1180): hidden sidebar + sidebar button + toolbar
  const portraitClean = checkIPadWideLayout({
    orientation: 'portrait',
    viewport: { width: 820, height: 1180 },
    expectSidebar: 'hidden',
    expectInspector: 'hidden',
    nativeSnapshot: {
      children: [
        { identifier: 'ipadWide.toolbar', frame: { x: 0, y: 24, width: 820, height: 56 } },
        { identifier: 'ipadWide.toolbar.sidebarButton', frame: { x: 14, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.title', frame: { x: 68, y: 34, width: 280, height: 22 } },
        { identifier: 'ipadWide.toolbar.newMenu', frame: { x: 604, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.diffButton', frame: { x: 658, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.moreMenu', frame: { x: 704, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.inspectorButton', frame: { x: 762, y: 30, width: 44, height: 44 } },
      ],
    },
  });

  // 3. Regression: clipped inspector button past right viewport edge -> MUST FAIL
  const clippedToolbar = checkIPadWideLayout({
    orientation: 'portrait',
    viewport: { width: 820, height: 1180 },
    nativeSnapshot: {
      children: [
        { identifier: 'ipadWide.toolbar.sidebarButton', frame: { x: 14, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.title', frame: { x: 68, y: 34, width: 280, height: 22 } },
        { identifier: 'ipadWide.toolbar.newMenu', frame: { x: 660, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.diffButton', frame: { x: 710, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.moreMenu', frame: { x: 756, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.inspectorButton', frame: { x: 790, y: 30, width: 44, height: 44 } },
      ],
    },
  });

  // 4. Regression: overlapping toolbar controls -> MUST FAIL
  const overlappingToolbar = checkIPadWideLayout({
    orientation: 'portrait',
    viewport: { width: 820, height: 1180 },
    nativeSnapshot: {
      children: [
        { identifier: 'ipadWide.toolbar.sidebarButton', frame: { x: 14, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.title', frame: { x: 68, y: 34, width: 560, height: 22 } },
        { identifier: 'ipadWide.toolbar.newMenu', frame: { x: 604, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.diffButton', frame: { x: 658, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.moreMenu', frame: { x: 704, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.inspectorButton', frame: { x: 762, y: 30, width: 44, height: 44 } },
      ],
    },
  });

  // 5. Regression: undersized (< 44 pt) tap target -> MUST FAIL
  const undersizedTap = checkIPadWideLayout({
    orientation: 'portrait',
    viewport: { width: 820, height: 1180 },
    nativeSnapshot: {
      children: [
        { identifier: 'ipadWide.toolbar.sidebarButton', frame: { x: 14, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.title', frame: { x: 68, y: 34, width: 240, height: 22 } },
        { identifier: 'ipadWide.toolbar.newMenu', frame: { x: 604, y: 34, width: 32, height: 32 } },
        { identifier: 'ipadWide.toolbar.diffButton', frame: { x: 658, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.moreMenu', frame: { x: 704, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.inspectorButton', frame: { x: 762, y: 30, width: 44, height: 44 } },
      ],
    },
  });

  // 6. Regression: docked sidebar colliding with toolbar title -> MUST FAIL
  const sidebarCollision = checkIPadWideLayout({
    orientation: 'landscape',
    viewport: { width: 1180, height: 820 },
    expectSidebar: 'docked',
    nativeSnapshot: {
      children: [
        { identifier: 'ipadWide.sidebar', frame: { x: 10, y: 30, width: 288, height: 780 } },
        { identifier: 'ipadWide.toolbar.title', frame: { x: 260, y: 34, width: 220, height: 22 } },
        { identifier: 'ipadWide.toolbar.newMenu', frame: { x: 960, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.diffButton', frame: { x: 1014, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.moreMenu', frame: { x: 1060, y: 30, width: 44, height: 44 } },
        { identifier: 'ipadWide.toolbar.inspectorButton', frame: { x: 1120, y: 30, width: 44, height: 44 } },
      ],
    },
  });

  const ok =
    landscapeClean.passed === true &&
    portraitClean.passed === true &&
    clippedToolbar.passed === false &&
    clippedToolbar.clipped.some((c) => c.id === 'ipadWide.toolbar.inspectorButton' && c.reasons.includes('clipped-right')) &&
    overlappingToolbar.passed === false &&
    overlappingToolbar.collisions.some((c) => c.category === 'toolbar-overlap') &&
    undersizedTap.passed === false &&
    undersizedTap.undersizedTargets.some((u) => u.id === 'ipadWide.toolbar.newMenu') &&
    sidebarCollision.passed === false &&
    sidebarCollision.collisions.some((c) => c.category === 'sidebar-vs-toolbar');

  return {
    passed: ok,
    cases: {
      landscapeClean: landscapeClean.passed,
      portraitClean: portraitClean.passed,
      clippedToolbarDetected: !clippedToolbar.passed,
      overlappingToolbarDetected: !overlappingToolbar.passed,
      undersizedTapDetected: !undersizedTap.passed,
      sidebarCollisionDetected: !sidebarCollision.passed,
    },
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency 8-bit PNG Decoder & Pixel Region Inspector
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
    offset = dataEnd + 4; // skip CRC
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
  let brightTextPixels = 0;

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
      if (lum >= 0.70) brightTextPixels++;
      count++;
    }
  }

  if (count === 0) {
    return { count: 0, meanHex: '#000000', meanLuminance: 0, darkPct: 0, lightPct: 0, brightTextPixels: 0 };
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
    brightTextPixels,
  };
}

function inspectPNG(filePath, expect) {
  const png = decodePNG(filePath);
  const statusBar = sampleRegionStats(png, 0.05, 0.008, 0.95, 0.045);
  const topBar = sampleRegionStats(png, 0.10, 0.06, 0.90, 0.12);
  const center = sampleRegionStats(png, 0.10, 0.25, 0.90, 0.70);
  const bottom = sampleRegionStats(png, 0.10, 0.82, 0.90, 0.96);

  let passed = true;
  const assertions = {};

  if (expect === 'light-chat') {
    assertions.centerIsLight = center.meanLuminance >= 0.70 && center.lightPct >= 45;
    assertions.notDarkConsoleBleed = center.darkPct < 35;
    assertions.topIsLight = topBar.meanLuminance >= 0.70;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'dark-terminal') {
    assertions.centerIsDark = center.meanLuminance <= 0.18 && center.darkPct >= 60;
    assertions.statusBarHasDarkBackdrop = statusBar.darkPct >= 50;
    assertions.statusBarHasLightGlyphs = statusBar.brightTextPixels > 0;
    passed = Object.values(assertions).every(Boolean);
  } else if (expect === 'lock-screen') {
    assertions.fullViewportCoveredLight =
      topBar.meanLuminance >= 0.80 && center.meanLuminance >= 0.75 && bottom.meanLuminance >= 0.80;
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
// Diagnostics Secret Leak Scanner
// ---------------------------------------------------------------------------

function checkDiagnosticsLeaks(text, scratchToken) {
  const findings = [];
  const raw = String(text || '');
  if (scratchToken && scratchToken.length >= 8 && raw.includes(scratchToken)) {
    findings.push('raw scratch auth token leaked');
  }
  const patterns = [
    ['pocketagent_sid cookie', /pocketagent_sid\s*=/i],
    ['pocketagent_hub_sid cookie', /pocketagent_hub_sid\s*=/i],
    ['Cookie header', /\bCookie\s*:/i],
    ['Set-Cookie header', /\bSet-Cookie\s*:/i],
    ['Authorization header', /\bAuthorization\s*:/i],
    ['Bearer credential', /\bBearer\s+[A-Za-z0-9._-]{10,}/i],
    ['PocketAgent scoped token', /\b(?:pah|pam|pan|phm|pax|pab|pad)_[A-Za-z0-9_-]{12,}\b/i],
    ['Full 64-hex APNs token', /\b[0-9a-f]{64}\b/i],
    ['PEM private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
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
// Agent / Homesrv Runbook
// ---------------------------------------------------------------------------

function printRunbook() {
  const runbook = `
PocketAgent x86sim Automated Visual & UI Regression Runbook (PA-365)
====================================================================

1. Start throwaway scratch server (isolated POCKETAGENT_DATA_DIR outside workspace):
     node apps/ios/scripts/x86sim-qa.mjs start-server &
     QA_SRV=$!
     # Reads apps/ios/build/qa-report/scratch-server.json for baseUrl, token, and seeded routes.
     # Always stop with: kill "$QA_SRV" (NEVER pkill -f dist/server.js).

2. Build & install PocketAgent (FreeDev) on iphone and ipad via x86sim MCP:
     dev_build(project="<repo>/apps/ios", platform="ios")
     dev_test(project="<repo>/apps/ios", phone="iphone")
     dev_test(project="<repo>/apps/ios", phone="ipad")

3. For each device (iphone; ipad portrait; ipad landscapeLeft -> return to portrait):
   a) Onboarding & /health probe:
      - Open onboarding / Add Server, enter scratch baseUrl, tap "Test Connection"
        (onboarding.testButton), assert onboarding.probeSuccess, tap Connect (onboarding.saveButton).
   b) Login & cookie persistence across force-quit:
      - Sign in with scratch token in WKWebView, verify Home loads.
      - app_terminate(bundle_id="com.shifamily.pocketagent") + app_launch(bundle_id="com.shifamily.pocketagent").
      - Assert web_eval(probes.authStatus).showingLogin === false (HttpOnly cookie persisted).
   c) Top-level Home/Agents NativeBottomDockView clearance & hiding:
      - On #/ and #/agents: web_eval(probes.dockClearanceOnTopLevel), snapshot(json=true) verifying
        dock buttons present and non-overlapping interactive controls.
      - Capture screenshot into apps/ios/build/qa-report/<device>-home.png.
   d) Structured chat (AgentPage, #/s/<structuredSessionId>):
      - Navigate to seeded structured session; web_eval(probes.structuredChatSurface) asserting:
        * html.ios-native present, .agent-page light #ffffff surface (NO dark --console bleed!)
        * readable contrast (>= 4.5:1) on inline <code>, pinned turn header, and PromptBox
        * NativeBottomDockView hidden inside Chat
      - Tap PromptBox textarea to open soft keyboard, confirm NativeBottomDockView stays hidden.
      - Capture screenshot -> inspect-png --expect=light-chat.
   e) Raw PTY terminal (TerminalPage, #/s/<ptySessionId>):
      - Navigate to seeded PTY shell session; web_eval(probes.ptyTerminalSurface) asserting:
        * .terminal-page.terminal-page--pty dark #0b0e13 surface + high-contrast topbar/keybar
        * NativeBottomDockView hidden inside Terminal
      - Capture screenshot -> inspect-png --expect=dark-terminal (verifies dark surface + light status bar glyphs).
   f) Attention Inbox, Command Palette (Cmd+K), Diagnostics (zero secret leaks), Fast-Path Home/Chat & Overlap Checks (PA-397):
      - open_url("pocketagent://inbox") -> assert Attention Inbox opens cleanly, screenshot, dismiss.
      - key("cmd+k") or switcher.commandPaletteButton -> assert Command Palette opens, dismiss.
      - Server Switcher -> switcher.diagnosticsButton -> snapshot + check-leaks (zero tokens/cookies), dismiss.
      - Toggle switcher.fastPathToggle ON -> verify NativeHomeView renders seeded sessions/projects,
        open NativeChatView for structured session, screenshot, tap "Full View" to return to WebView
        with '< Native Home' bar active, then capture snapshot(json=true) + web_eval(probes.webChromeBounds)
        and run:
          node apps/ios/scripts/x86sim-qa.mjs check-overlaps --native=<snap.json> --web=<bounds.json> --device=<dev> --orientation=<orient>
        asserting ZERO bounding-box collisions between shell.returnToNativeHomePill / dock.container,
        web .topbar, .tab-bar, detached .floating-sidebar-panel, and Notes .pa-selection-bar/.pa-selection-dock
        across iphone and ipad (portrait & landscape). Then toggle Fast-Path back OFF.
   g) Redesigned Wide iPad Layout Checks in Both Orientations (PA-446):
      - On ipad (portrait 820x1180 and landscapeLeft 1180x820 -> return to portrait):
        * Verify fresh iPad install lands in the native wide layout (Fast-Path on by default on iPad only).
        * Capture snapshot(json=true) in portrait (sidebar hidden) and landscape (sidebar docked,
          and with docked inspector + 2+ open session tabs) and run:
            node apps/ios/scripts/x86sim-qa.mjs check-ipad-wide --native=<snap.json> --orientation=<portrait|landscape> [--expect-inspector=docked] [--expect-tabs=true]
          asserting ZERO overlapping controls, ZERO clipped or status-bar-colliding controls,
          and >= 44x44 pt touch targets on every toolbar & tab close control.
   h) App Lock ON (with sim_biometric enroll/match):
      - sim_biometric(action="enroll"), enable switcher.appLockToggle, confirm with sim_biometric(action="match").
      - Background/relaunch app -> assert lock.screen covers full viewport (inspect-png --expect=lock-screen),
        chrome overlays hidden, window title redacted to "PocketAgent".
      - open_url("pocketagent://inbox") while locked -> assert lock.screen remains covering (deferred!).
      - Tap lock.unlockButton + sim_biometric(action="match") -> assert deferred Attention Inbox executes after unlock.
      - Disable App Lock via switcher.appLockToggle + sim_biometric(action="match") to leave simulator clean.

4. Write deterministic JSON report:
     node apps/ios/scripts/x86sim-qa.mjs write-report --input=<raw.json> --output=apps/ios/build/qa-report/report.json
`;
  console.log(runbook.trim());
}

// ---------------------------------------------------------------------------
// Report Writer
// ---------------------------------------------------------------------------

function writeReport(flags) {
  const inputPath = flags.input;
  if (!inputPath) {
    throw new Error('write-report requires --input=<path-to-json>');
  }
  const outputPath = path.resolve(flags.output || path.join(DEFAULT_REPORT_DIR, 'report.json'));
  const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  const passedCount = checks.filter((c) => c.status === 'passed').length;
  const failedCount = checks.filter((c) => c.status === 'failed').length;
  const skippedCount = checks.filter((c) => c.status === 'skipped').length;

  const report = {
    schema: 1,
    suite: 'pocketagent-ios-x86sim-qa',
    ticket: 'PA-365',
    generatedAt: new Date().toISOString(),
    overall: failedCount === 0 ? 'passed' : 'failed',
    counts: {
      total: checks.length,
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
    },
    devices: raw.devices || ['iphone', 'ipad'],
    screenshots: raw.screenshots || [],
    checks,
    notes: raw.notes || [],
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ written: outputPath, overall: report.overall, counts: report.counts }, null, 2));
  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv);

  switch (command) {
    case 'start-server':
      await runStartServer(flags);
      break;

    case 'probes':
      console.log(JSON.stringify(buildProbes(), null, 2));
      break;

    case 'inspect-png': {
      const pngPath = positionals[0];
      if (!pngPath) {
        throw new Error('Usage: x86sim-qa.mjs inspect-png <file.png> --expect=<light-chat|dark-terminal|lock-screen>');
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
      const result = checkDiagnosticsLeaks(text, flags.token || '');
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
      let nativeSnapshot = {};
      let webBounds = {};
      if (flags.input) {
        const combined = JSON.parse(fs.readFileSync(path.resolve(flags.input), 'utf8'));
        nativeSnapshot = combined.nativeSnapshot || combined.native || {};
        webBounds = combined.webBounds || combined.web || {};
      } else {
        if (!flags.native || !flags.web) {
          throw new Error(
            'Usage: x86sim-qa.mjs check-overlaps --native=<snapshot.json> --web=<web-bounds.json> [--device=...] [--orientation=...] OR --self-test'
          );
        }
        nativeSnapshot = loadNativeSnapshotFile(flags.native);
        webBounds = JSON.parse(fs.readFileSync(path.resolve(flags.web), 'utf8'));
      }
      const result = checkBoundingBoxOverlaps({
        nativeSnapshot,
        webBounds,
        device: flags.device || 'unknown',
        orientation: flags.orientation || 'portrait',
        route: flags.route || '',
        tolerancePx: flags.tolerance ? Number(flags.tolerance) : 1.0,
        allowEmptyNative: Boolean(flags['allow-empty-native']),
        allowEmptyWeb: Boolean(flags['allow-empty-web']),
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 1;
      break;
    }

    case 'check-ipad-wide': {
      if (flags['self-test']) {
        const result = runIPadWideSelfTests();
        console.log(JSON.stringify(result, null, 2));
        if (!result.passed) process.exitCode = 1;
        break;
      }
      if (!flags.native) {
        throw new Error(
          'Usage: x86sim-qa.mjs check-ipad-wide --native=<snapshot.json> --orientation=<portrait|landscape> [--viewport=WxH] [--expect-sidebar=docked|hidden|overlay|any] [--expect-inspector=docked|hidden|any] [--expect-tabs=true|false] OR --self-test'
        );
      }
      const orientation = flags.orientation || 'portrait';
      const result = checkIPadWideLayout({
        nativeSnapshot: loadNativeSnapshotFile(flags.native),
        orientation,
        viewport: flags.viewport ? parseViewportFlag(flags.viewport, orientation) : null,
        expectSidebar: flags['expect-sidebar'] || 'auto',
        expectInspector: flags['expect-inspector'] || 'any',
        expectTabs: flags['expect-tabs'] === 'true' || flags['expect-tabs'] === true,
        tolerancePx: flags.tolerance ? Number(flags.tolerance) : 1.0,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 1;
      break;
    }

    case 'write-report':
      writeReport(flags);
      break;

    case 'runbook':
      printRunbook();
      break;

    case 'run': {
      let hasLocalX86Sim = false;
      try {
        execFileSync('which', ['x86sim'], { stdio: 'ignore' });
        hasLocalX86Sim = true;
      } catch {
        hasLocalX86Sim = false;
      }
      if (!hasLocalX86Sim) {
        console.log('x86sim CLI is not installed inside this container (x86sim runs on homesrv via MCP).');
        console.log('Drive the suite via the x86sim MCP tools using these helper subcommands:\n');
        printRunbook();
        break;
      }
      console.log('x86sim CLI detected on host. Follow the automated runbook or drive via MCP:');
      printRunbook();
      break;
    }

    default:
      throw new Error(`Unknown subcommand "${command}". Use: start-server | probes | inspect-png | check-leaks | check-overlaps | check-ipad-wide | write-report | runbook | run`);
  }
}

main().catch((err) => {
  console.error(`[x86sim-qa] ERROR: ${err?.stack || err}`);
  process.exit(1);
});
