import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, parseHolderSocketPath } from '../src/config/index.js';
import { readSessionRow } from '../src/db/index.js';
import {
  checkHolderProtocol,
  HolderClient,
  HolderService,
  SUPPORTED_HOLDER_ENGINES,
} from '../src/holder/index.js';
import { findPlannerTool } from '../src/planner/tools.js';
import { SETTINGS_FIELDS } from '../src/settings/index.js';
import { authHeaders, createTestApp, makeWorkspace } from './helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function resolveRealHolderBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.POCKETAGENT_HOLDER_BIN?.trim()) {
    candidates.push(process.env.POCKETAGENT_HOLDER_BIN.trim());
  }
  const archMap: Record<string, string> = { x64: 'x86_64', arm64: 'aarch64' };
  const mappedArch =
    process.platform === 'darwin' && process.arch === 'arm64'
      ? 'arm64'
      : (archMap[process.arch] ?? process.arch);
  const platformTag = `${process.platform}-${mappedArch}`;
  candidates.push(path.join(REPO_ROOT, 'holder-artifacts', `pa-holder-${platformTag}`));
  candidates.push(path.join(REPO_ROOT, 'holder', 'target', 'release', 'pa-holder'));
  candidates.push(path.join(os.homedir(), '.local', 'bin', 'pa-holder'));

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not present or not executable
    }
  }
  return null;
}

const REAL_HOLDER_BIN = resolveRealHolderBinary();

async function waitForSocket(socketPath: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const client = await HolderClient.connect(socketPath, { timeoutMs: 250 });
      try {
        await client.hello();
        return;
      } finally {
        client.close();
      }
    } catch {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  throw new Error(`Timed out waiting for holder socket ${socketPath}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

interface RunningHolder {
  dir: string;
  socketPath: string;
  child: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
}

async function startRealHolder(extraArgs: string[] = []): Promise<RunningHolder> {
  if (!REAL_HOLDER_BIN) throw new Error('REAL_HOLDER_BIN not available');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-h-'));
  const socketPath = path.join(dir, 'h.sock');
  let stderrBuf = '';

  const child = spawn(
    REAL_HOLDER_BIN,
    ['--socket', socketPath, '--log-level', 'debug', ...extraArgs],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stderr?.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });
  child.stdout?.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });

  await waitForSocket(socketPath);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) {
      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      child.kill('SIGTERM');
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 4_000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, socketPath, child, logs: () => stderrBuf, stop };
}

describe('Session holder config, settings, and protocol checks (PA-289)', () => {
  it('validates POCKETAGENT_HOLDER_SOCKET strictly as an absolute Unix socket path (never TCP)', () => {
    expect(parseHolderSocketPath(undefined)).toBeNull();
    expect(parseHolderSocketPath('   ')).toBeNull();
    expect(parseHolderSocketPath('/run/user/1000/pocketagent/holder.sock')).toBe(
      '/run/user/1000/pocketagent/holder.sock',
    );
    expect(parseHolderSocketPath('unix:///run/user/1000/pocketagent/holder.sock')).toBe(
      '/run/user/1000/pocketagent/holder.sock',
    );

    expect(() => parseHolderSocketPath('tcp://127.0.0.1:9000')).toThrow(ConfigError);
    expect(() => parseHolderSocketPath('http://127.0.0.1:9000')).toThrow(ConfigError);
    expect(() => parseHolderSocketPath('relative/holder.sock')).toThrow(ConfigError);
    expect(() => parseHolderSocketPath('unix://relative.sock')).toThrow(ConfigError);

    // Boot-time only: never exposed as a mutable database setting.
    expect(SETTINGS_FIELDS.some((f) => String(f.key) === 'holderSocket')).toBe(false);
  });

  it('checks holder wire protocol ranges (current and two previous additive versions)', () => {
    expect(checkHolderProtocol({ min: 1, max: 1 })).toMatchObject({
      compatible: true,
      negotiatedVersion: 1,
    });
    expect(checkHolderProtocol({ min: 1, max: 2 })).toMatchObject({
      compatible: true,
      negotiatedVersion: 2,
    });
    expect(checkHolderProtocol({ min: 1, max: 3 })).toMatchObject({
      compatible: true,
      negotiatedVersion: 3,
    });
    expect(checkHolderProtocol({ min: 1, max: 4 })).toMatchObject({
      compatible: true,
      negotiatedVersion: 3,
    });

    const below = checkHolderProtocol({ min: 4, max: 5 });
    expect(below.compatible).toBe(false);
    if (!below.compatible) expect(below.reason).toBe('below_min');

    // Verify 3-version compatibility window (current + two previous) with a hypothetical v5 server.
    expect(checkHolderProtocol({ min: 1, max: 2 }, { min: 3, max: 5 })).toMatchObject({
      compatible: false,
      reason: 'above_max',
    });
    expect(checkHolderProtocol({ min: 1, max: 3 }, { min: 3, max: 5 })).toMatchObject({
      compatible: true,
      negotiatedVersion: 3,
    });

    const unreachable = checkHolderProtocol(null);
    expect(unreachable.compatible).toBe(false);
    if (!unreachable.compatible) expect(unreachable.reason).toBe('unreachable');
  });

  it('falls back to direct spawn when holder socket is unset or unreachable, logs once, and never exposes holder on /health', async () => {
    const missingSocket = path.join(os.tmpdir(), `pa-missing-${Date.now()}.sock`);
    let logOutput = '';
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => {
      logOutput += chunk.toString('utf8');
    });

    const t = await createTestApp(
      { POCKETAGENT_HOLDER_SOCKET: missingSocket },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logStream,
      undefined,
      undefined,
      undefined,
      { holderOptions: { probeTimeoutMs: 250 } },
    );

    try {
      // Unauthenticated /health must NEVER expose holder info.
      const healthRes = await t.app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);
      const healthBody = healthRes.json() as Record<string, unknown>;
      expect('holder' in healthBody).toBe(false);

      // Authenticated /api/hosts reports configured=true, reachable=false.
      const hostsRes = await t.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t.cookie),
      });
      expect(hostsRes.statusCode).toBe(200);
      const host = hostsRes.json().hosts[0];
      expect(host.holder).toMatchObject({
        configured: true,
        reachable: false,
        compatible: false,
        version: null,
        protocol: null,
        processCount: 0,
        heldSessions: 0,
        directSessions: 0,
      });

      // Second probe must NOT spam the fallback warning log again.
      await t.context.holder.probe();
      const warnMatches = logOutput.match(/session holder unavailable; falling back to direct spawn/g) ?? [];
      expect(warnMatches.length).toBe(1);

      expect(t.context.holder.resolveSessionMode('claude', 'structured')).toEqual({
        mode: 'direct',
        reason: 'holder_unreachable',
      });
    } finally {
      await t.cleanup();
    }
  });

  it('detects protocol incompatibility against a mock holder socket and falls back to direct mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-hmock-'));
    const socketPath = path.join(dir, 'mock.sock');
    const mockServer = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as { reqId?: string; op?: string };
            if (req.op === 'hello') {
              sock.write(
                `${JSON.stringify({
                  type: 'res',
                  reqId: req.reqId,
                  ok: true,
                  holderVersion: '9.9.9',
                  protocol: { min: 99, max: 100 },
                  pid: process.pid,
                  processCount: 0,
                  maxProcesses: 64,
                  bufferBytes: 8388608,
                  exitRetentionSecs: 86400,
                })}\n`,
              );
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(socketPath, resolve));
    try {
      const svc = new HolderService({
        socketPath,
        isEnabled: () => true,
        supportedEngines: new Set(['claude']),
        probeTimeoutMs: 500,
      });
      const status = await svc.probe();
      expect(status.configured).toBe(true);
      expect(status.reachable).toBe(true);
      expect(status.compatible).toBe(false);
      expect(status.protocol).toEqual({ min: 99, max: 100 });
      expect(svc.resolveSessionMode('claude', 'structured')).toEqual({
        mode: 'direct',
        reason: 'holder_incompatible',
      });
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces Keep agents running across restarts setting, audit logging, MCP/planner refusal, engine gate, and per-session row persistence', async () => {
    let logOutput = '';
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => {
      logOutput += chunk.toString('utf8');
    });

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logStream,
    );

    try {
      // PA-290 / PA-291: all structured engines (`claude`, `opencode`, `codex`,
      // `pi`, `agy`) are in the engine support gate; unknown engines stay gated out.
      expect(SUPPORTED_HOLDER_ENGINES.has('claude')).toBe(true);
      expect(SUPPORTED_HOLDER_ENGINES.has('opencode')).toBe(true);
      expect(SUPPORTED_HOLDER_ENGINES.has('codex')).toBe(true);
      expect(SUPPORTED_HOLDER_ENGINES.has('pi')).toBe(true);
      expect(SUPPORTED_HOLDER_ENGINES.has('agy')).toBe(true);
      expect(SUPPORTED_HOLDER_ENGINES.has('unknown-engine')).toBe(false);

      // Default setting is ON (`true`).
      const initialSettings = await t.app.inject({
        method: 'GET',
        url: '/api/settings',
        headers: authHeaders(t.cookie),
      });
      expect(initialSettings.statusCode).toBe(200);
      expect(initialSettings.json().settings.keepAgentsRunningAcrossRestarts).toBe(true);
      expect(initialSettings.json().restartRequiredKeys).not.toContain(
        'keepAgentsRunningAcrossRestarts',
      );

      // Flipping the setting OFF via PATCH /api/settings persists, takes effect live, and is audited.
      const patchRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t.cookie),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().settings.keepAgentsRunningAcrossRestarts).toBe(false);
      expect(t.context.config.keepAgentsRunningAcrossRestarts).toBe(false);
      expect(logOutput).toContain('keepAgentsRunningAcrossRestarts');
      expect(logOutput).toContain('settings updated');

      // MCP principal MUST be refused (403) when attempting to flip keepAgentsRunningAcrossRestarts.
      const mcpPrincipal = t.context.mcpTokens.mint('mcp-holder-test', ['read', 'sessions', 'admin']);
      const internalApi = (
        t.context.mcpServer as unknown as {
          opts: {
            deps: {
              api: {
                request: (
                  principal: Record<string, unknown>,
                  method: string,
                  url: string,
                  body?: unknown,
                ) => Promise<{ status: number; body: { error?: { code?: string; message?: string } } }>;
              };
            };
          };
        }
      ).opts.deps.api;

      const mcpPatch = await internalApi.request(
        { id: mcpPrincipal.id, label: 'mcp-holder-test', scopes: ['read', 'sessions', 'admin'], mintedByHubId: null },
        'PATCH',
        '/api/settings',
        { keepAgentsRunningAcrossRestarts: true },
      );
      expect(mcpPatch.status).toBe(403);
      expect(t.context.config.keepAgentsRunningAcrossRestarts).toBe(false);

      // Planner `update_settings` tool MUST refuse keepAgentsRunningAcrossRestarts.
      const updateTool = findPlannerTool('update_settings')!;
      expect(updateTool).toBeDefined();
      const plannerResult = await updateTool.execute(
        {
          config: t.context.config,
          db: t.db,
          sessions: t.context.sessions,
        } as never,
        { settings: { keepAgentsRunningAcrossRestarts: true } },
      );
      expect(plannerResult).toContain('Refusing: keepAgentsRunningAcrossRestarts');
      expect(t.context.config.keepAgentsRunningAcrossRestarts).toBe(false);

      // Create a direct shell session and verify holder_process_id = null on session row & counts on /api/hosts.
      const createRes = await t.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(t.cookie),
        payload: {
          agent: 'shell',
          cwd: t.projectDir,
          cols: 80,
          rows: 24,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const createdSession = createRes.json() as { id: string; holderProcessId: string | null };
      const sessionId = createdSession.id;
      expect(createdSession.holderProcessId).toBeNull();
      expect(readSessionRow(t.db, sessionId)?.holder_process_id).toBeNull();

      // Setting change does NOT mutate an already-running session's recorded mode.
      t.context.sessions.setHolderProcessId(sessionId, 'hproc-recorded-1');
      expect(readSessionRow(t.db, sessionId)?.holder_process_id).toBe('hproc-recorded-1');
      await t.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t.cookie),
        payload: { keepAgentsRunningAcrossRestarts: true },
      });
      expect(readSessionRow(t.db, sessionId)?.holder_process_id).toBe('hproc-recorded-1');

      const hostsRes = await t.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t.cookie),
      });
      expect(hostsRes.json().hosts[0].holder.heldSessions).toBe(1);
      expect(hostsRes.json().hosts[0].holder.directSessions).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it('renders valid systemd user unit and macOS LaunchAgent plist for pa-holder', async () => {
    const installer = await import('../../../scripts/holder-install.mjs');
    expect(installer.detectHolderPlatform('linux', 'x64')).toBe('linux-x86_64');
    expect(installer.detectHolderPlatform('linux', 'arm64')).toBe('linux-aarch64');
    expect(installer.detectHolderPlatform('darwin', 'arm64')).toBe('darwin-arm64');
    expect(installer.detectHolderPlatform('darwin', 'x64')).toBe('darwin-x86_64');
    expect(installer.detectHolderPlatform('win32', 'x64')).toBeNull();

    const digest = 'a'.repeat(64);
    expect(installer.parseChecksumFile(`${digest}  pa-holder-linux-x86_64\n`, 'pa-holder-linux-x86_64')).toBe(digest);
    expect(installer.parseChecksumFile(`${digest}  other-file\n`, 'pa-holder-linux-x86_64')).toBeNull();

    const unit = installer.renderSystemdUnit({ binPath: '/home/u/.local/bin/pa-holder' });
    expect(unit).toContain('ExecStart=/home/u/.local/bin/pa-holder --socket %t/pocketagent/holder.sock');
    expect(unit).not.toContain('PartOf=pocketagent.service');

    const macScript = path.join(REPO_ROOT, 'scripts/macos/pocketagent-launchagent.sh');
    const plist = execFileSync('bash', [macScript, 'holder', 'render'], {
      env: {
        ...process.env,
        PA_HOLDER_BIN: '/Users/demo/.local/bin/pa-holder',
        PA_HOLDER_SOCKET: '/Users/demo/Library/Application Support/PocketAgent/holder.sock',
      },
      encoding: 'utf8',
    });
    expect(plist).toContain('<string>com.pocketagent.holder</string>');
    expect(plist).toContain('<string>/Users/demo/.local/bin/pa-holder</string>');
    expect(plist).toContain('<string>--socket</string>');
    expect(plist).toContain('holder.sock');
  });
});

describe.skipIf(!REAL_HOLDER_BIN)('Real pa-holder integration tests (PA-289)', () => {
  it('spawns, detaches, simulates PA restart, and reattaches with replay (plus setting off -> direct)', async () => {
    const holder = await startRealHolder();
    const ws = makeWorkspace();
    let paLogs1 = '';
    const logStream1 = new PassThrough();
    logStream1.on('data', (d: Buffer) => {
      paLogs1 += d.toString('utf8');
    });

    const t1 = await createTestApp(
      { POCKETAGENT_HOLDER_SOCKET: holder.socketPath },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logStream1,
      undefined,
      undefined,
      undefined,
      {
        workspace: ws,
        holderOptions: { supportedEngines: new Set(['claude']) },
      },
    );

    let childPid = 0;
    let holderProcId = '';
    let seqBeforeDetach = 0;

    try {
      // GET /api/hosts reports live holder version, protocol, reachable=true.
      const hostsRes = await t1.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t1.cookie),
      });
      expect(hostsRes.statusCode).toBe(200);
      expect(hostsRes.json().hosts[0].holder).toMatchObject({
        configured: true,
        reachable: true,
        compatible: true,
        version: '0.3.0',
        protocol: { min: 1, max: 3 },
        processCount: 0,
      });

      // Engine gate + setting check: this test overrides `supportedEngines` to
      // `['claude']` only, so `claude` is held while `codex` is `engine_unsupported`.
      expect(t1.context.holder.resolveSessionMode('claude', 'structured')).toEqual({ mode: 'held' });
      expect(t1.context.holder.resolveSessionMode('codex', 'structured')).toEqual({
        mode: 'direct',
        reason: 'engine_unsupported',
      });
      await t1.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t1.cookie),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      expect(t1.context.holder.resolveSessionMode('claude', 'structured')).toEqual({
        mode: 'direct',
        reason: 'setting_disabled',
      });
      await t1.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t1.cookie),
        payload: { keepAgentsRunningAcrossRestarts: true },
      });

      // Spawn interactive child via HolderSpawnedProcess (SpawnedProcess-compatible wrapper).
      const canaryStdout = 'CANARY_STDOUT_A1B2C3';
      const canaryStderr = 'CANARY_STDERR_D4E5F6';
      const canaryStdin = 'CANARY_STDIN_G7H8I9';
      const canaryEnv = 'CANARY_ENV_J0K1L2';
      const triggerFile = path.join(ws.root, 'emit-while-detached');

      const script = [
        `echo "${canaryStdout}"`,
        `echo "${canaryStderr}" >&2`,
        `while [ ! -f "${triggerFile}" ]; do sleep 0.05; done`,
        `echo "WHILE_DETACHED_LINE"`,
        `read line`,
        `echo "AFTER_REATTACH:$line"`,
      ].join('; ');

      const proc1 = await t1.context.holder.spawnProcess({
        argv: ['/bin/sh', '-c', script],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', SECRET_CANARY: canaryEnv },
        cwd: ws.project,
        mode: 'pipe',
        label: 'smoke-reattach',
      });
      holderProcId = proc1.holderProcessId;
      childPid = proc1.pid;

      let out1 = '';
      let err1 = '';
      proc1.stdout.on('data', (d: Buffer) => {
        out1 += d.toString('utf8');
      });
      proc1.stderr.on('data', (d: Buffer) => {
        err1 += d.toString('utf8');
      });

      // Wait for initial stdout + stderr
      const waitInit = Date.now() + 3_000;
      while ((!out1.includes(canaryStdout) || !err1.includes(canaryStderr)) && Date.now() < waitInit) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(out1).toContain(canaryStdout);
      expect(err1).toContain(canaryStderr);
      seqBeforeDetach = proc1.lastSeq;
      expect(seqBeforeDetach).toBeGreaterThanOrEqual(2);

      // Simulate graceful PA shutdown: detachOnClose turns stdin.end() and kill() into detach!
      proc1.setDetachOnClose(true);
      proc1.stdin.end();
      proc1.kill('SIGTERM');
      expect(proc1.detached).toBe(true);

      // Shut down PA server 1 completely.
      await t1.cleanup();

      // Trigger output while NO PA server is running!
      fs.writeFileSync(triggerFile, 'go\n');
      await new Promise((r) => setTimeout(r, 200));

      // Child process MUST still be alive!
      expect(isPidAlive(childPid)).toBe(true);

      // Boot brand-new PA server 2 pointed at the same holder socket.
      let paLogs2 = '';
      const logStream2 = new PassThrough();
      logStream2.on('data', (d: Buffer) => {
        paLogs2 += d.toString('utf8');
      });
      const t2 = await createTestApp(
        { POCKETAGENT_HOLDER_SOCKET: holder.socketPath },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        logStream2,
        undefined,
        undefined,
        undefined,
        { workspace: ws },
      );

      try {
        const listed = await t2.context.holder.listProcesses('smoke-');
        expect(listed.length).toBe(1);
        expect(listed[0]!.id).toBe(holderProcId);
        expect(listed[0]!.pid).toBe(childPid);
        expect(listed[0]!.exited).toBe(false);

        const proc2 = await t2.context.holder.attachProcess(holderProcId, seqBeforeDetach);
        expect(proc2.pid).toBe(childPid);
        expect(proc2.truncated).toBe(false);

        let out2 = '';
        proc2.stdout.on('data', (d: Buffer) => {
          out2 += d.toString('utf8');
        });
        await proc2.replayComplete;
        // Let PassThrough flush buffered replay bytes to the newly attached 'data' listener.
        const waitReplay = Date.now() + 2_000;
        while (!out2.includes('WHILE_DETACHED_LINE') && Date.now() < waitReplay) {
          await new Promise((r) => setTimeout(r, 20));
        }

        // Replayed output contains ONLY the line emitted while detached (not pre-detach canaryStdout).
        expect(out2).toContain('WHILE_DETACHED_LINE');
        expect(out2).not.toContain(canaryStdout);

        // Continue interactive turn on the exact same process!
        const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            proc2.once('exit', (code, signal) => resolve({ code, signal }));
          },
        );
        proc2.stdin.write(`${canaryStdin}\n`);
        const exitInfo = await exitPromise;
        expect(exitInfo.code).toBe(0);
        expect(exitInfo.signal).toBeNull();
        expect(out2).toContain(`AFTER_REATTACH:${canaryStdin}`);

        // Assert ZERO stdio, argv[1..], or env bytes in holder logs OR PA logs!
        const allLogs = `${holder.logs()}\n${paLogs1}\n${paLogs2}`;
        for (const forbidden of [
          canaryStdout,
          canaryStderr,
          canaryStdin,
          canaryEnv,
          'WHILE_DETACHED_LINE',
          'AFTER_REATTACH',
        ]) {
          expect(allLogs).not.toContain(forbidden);
        }
      } finally {
        await t2.cleanup();
      }
    } finally {
      await holder.stop();
      ws.cleanup();
    }
  });

  it('leaves holder child alive when client process is SIGKILLed, and kills holder children when holder stops', async () => {
    const holder = await startRealHolder();
    try {
      // Spawn a separate Node process that connects to pa-holder, spawns a sleeper, and stays attached.
      const driverCode = `
        import net from 'node:net';
        const sock = net.createConnection({ path: process.argv[1] });
        let buf = '';
        sock.on('connect', () => {
          sock.write(JSON.stringify({ reqId: 's1', op: 'spawn', argv: ['/bin/sh', '-c', 'sleep 30'], cwd: '/tmp', label: 'sigkill-test' }) + '\\n');
        });
        sock.on('data', (d) => {
          buf += d.toString('utf8');
          const idx = buf.indexOf('\\n');
          if (idx !== -1) {
            const msg = JSON.parse(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            if (msg.reqId === 's1') {
              sock.write(JSON.stringify({ reqId: 'a1', op: 'attach', id: msg.id, fromSeq: 0 }) + '\\n');
              process.stdout.write(JSON.stringify({ id: msg.id, pid: msg.pid }) + '\\n');
            }
          }
        });
      `;
      const driver = spawn(process.execPath, ['--input-type=module', '-e', driverCode, holder.socketPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const spawned = await new Promise<{ id: string; pid: number }>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('driver timeout')), 4_000);
        driver.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
          const nl = out.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(JSON.parse(out.slice(0, nl)));
          }
        });
        driver.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`driver exited early with ${code}`));
        });
      });

      expect(isPidAlive(spawned.pid)).toBe(true);

      // Hard-kill the PA-like client process with SIGKILL.
      const driverExited = new Promise<void>((resolve) => driver.once('exit', () => resolve()));
      driver.kill('SIGKILL');
      await driverExited;
      await new Promise((r) => setTimeout(r, 150));

      // Holder child MUST STILL BE ALIVE!
      expect(isPidAlive(spawned.pid)).toBe(true);

      // Now stop/restart the holder itself -> holder kills its children cleanly.
      await holder.stop();
      expect(await waitForPidDead(spawned.pid, 4_000)).toBe(true);
    } finally {
      await holder.stop();
    }
  });

  it('POST /api/admin/holder/stop-all kills only holder children, refuses MCP principals, and is audited', async () => {
    const holder = await startRealHolder();
    let logOutput = '';
    const logStream = new PassThrough();
    logStream.on('data', (d: Buffer) => {
      logOutput += d.toString('utf8');
    });

    const t = await createTestApp(
      { POCKETAGENT_HOLDER_SOCKET: holder.socketPath },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logStream,
    );

    try {
      // 1. Start a held child process in pa-holder.
      const heldProc = await t.context.holder.spawnProcess({
        argv: ['/bin/sh', '-c', 'sleep 30'],
        cwd: t.projectDir,
        label: 'stop-all-held',
      });
      heldProc.detach();
      expect(isPidAlive(heldProc.pid)).toBe(true);

      // 2. Start a direct PocketAgent shell session alongside it.
      const directRes = await t.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(t.cookie),
        payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24 },
      });
      expect(directRes.statusCode).toBe(201);
      const directSession = directRes.json() as { id: string; pid: number };
      const directSessionId = directSession.id;
      const directPid = directSession.pid;
      expect(isPidAlive(directPid)).toBe(true);

      // 3. MCP principal is refused 403.
      const mcpPrincipal = t.context.mcpTokens.mint('mcp-stop-all', ['read', 'sessions', 'admin']);
      const internalApi = (
        t.context.mcpServer as unknown as {
          opts: {
            deps: {
              api: {
                request: (
                  principal: Record<string, unknown>,
                  method: string,
                  url: string,
                  body?: unknown,
                ) => Promise<{ status: number; body: Record<string, unknown> }>;
              };
            };
          };
        }
      ).opts.deps.api;
      const mcpStopRes = await internalApi.request(
        { id: mcpPrincipal.id, label: 'mcp-stop-all', scopes: ['read', 'sessions', 'admin'], mintedByHubId: null },
        'POST',
        '/api/admin/holder/stop-all',
        {},
      );
      expect(mcpStopRes.status).toBe(403);
      expect(isPidAlive(heldProc.pid)).toBe(true);

      // 4. Operator calls POST /api/admin/holder/stop-all -> kills ONLY holder children, audited.
      const stopRes = await t.app.inject({
        method: 'POST',
        url: '/api/admin/holder/stop-all',
        headers: authHeaders(t.cookie),
        payload: {},
      });
      expect(stopRes.statusCode).toBe(200);
      const body = stopRes.json() as { ok: true; stoppedCount: number; processIds: string[] };
      expect(body.ok).toBe(true);
      expect(body.stoppedCount).toBe(1);
      expect(body.processIds).toEqual([heldProc.holderProcessId]);

      // Held child is dead; direct session is STILL ALIVE!
      expect(await waitForPidDead(heldProc.pid, 4_000)).toBe(true);
      expect(isPidAlive(directPid)).toBe(true);
      expect(t.context.sessions.find(directSessionId)?.status).toBe('running');

      // Audit log recorded the action.
      expect(logOutput).toContain('stopped all held agents');
    } finally {
      await t.cleanup();
      await holder.stop();
    }
  });
});
