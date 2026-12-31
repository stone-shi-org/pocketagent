import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  openDatabase,
  readHolderSharedServer,
  readSessionRow,
} from '../src/db/index.js';
import { HolderClient } from '../src/holder/index.js';
import { buildApp } from '../src/app.js';
import { resolveExecutable } from '../src/agents/registry.js';
import type { AgySession } from '../src/sessions/agy-session.js';
import type { CodexSession } from '../src/sessions/codex-session.js';
import type { OpencodeSession } from '../src/sessions/opencode-session.js';
import type { PiSession } from '../src/sessions/pi-session.js';
import { authHeaders, makeConfig } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const FAKE_OPENCODE_BIN = path.resolve(THIS_DIR, 'fixtures/fake-opencode-server.mjs');
const FAKE_CODEX_BIN = path.resolve(THIS_DIR, 'fixtures/fake-codex-app-server.mjs');
const FAKE_PI_BIN = path.resolve(THIS_DIR, 'fixtures/fake-pi-rpc.mjs');
const FAKE_AGY_BIN = path.resolve(THIS_DIR, 'fixtures/fake-agy.mjs');

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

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
      // not present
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

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

interface RunningHolder {
  dir: string;
  socketPath: string;
  child: ChildProcess;
  stop: () => Promise<void>;
}

async function startRealHolder(): Promise<RunningHolder> {
  if (!REAL_HOLDER_BIN) throw new Error('REAL_HOLDER_BIN not available');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-h291-'));
  const socketPath = path.join(dir, 'h.sock');

  const child = spawn(REAL_HOLDER_BIN, ['--socket', socketPath, '--log-level', 'warn'], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  await waitForSocket(socketPath);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) {
      const done = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      await Promise.race([done, new Promise((r) => setTimeout(r, 2_000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, socketPath, child, stop };
}

/**
 * Write a tiny executable wrapper script that injects extra env vars before
 * exec'ing a fake fixture binary (since `SessionManager` builds child env from
 * `process.env` + adapter env).
 */
function writeEnvWrapper(dir: string, name: string, targetBin: string, extraEnv: Record<string, string>): string {
  const wrapper = path.join(dir, name);
  const exports = Object.entries(extraEnv)
    .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
    .join('\n');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\n${exports}\nexec ${JSON.stringify(targetBin)} "$@"\n`, {
    mode: 0o755,
  });
  return wrapper;
}

async function loginCookie(app: Awaited<ReturnType<typeof buildApp>>['app'], token: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { token },
  });
  expect(res.statusCode).toBe(200);
  const c = res.cookies.find((x) => x.name === 'pocketagent_sid');
  expect(c).toBeDefined();
  return `pocketagent_sid=${c!.value}`;
}

function makeTestAppBuilder(opts: {
  ws: string;
  dataDir: string;
  dbPath: string;
  holderSocketPath: string | null;
  opencodeBin?: string;
  codexBin?: string;
  piBin?: string;
  agyBin?: string;
}) {
  return async () => {
    const db = openDatabase(opts.dbPath);
    const cfg = makeConfig({
      POCKETAGENT_WORKSPACE_ROOTS: opts.ws,
      POCKETAGENT_DATA_DIR: opts.dataDir,
      ...(opts.holderSocketPath ? { POCKETAGENT_HOLDER_SOCKET: opts.holderSocketPath } : {}),
      ...(opts.opencodeBin ? { POCKETAGENT_OPENCODE_BIN: opts.opencodeBin } : {}),
      ...(opts.codexBin ? { POCKETAGENT_CODEX_BIN: opts.codexBin } : {}),
      ...(opts.piBin ? { POCKETAGENT_PI_BIN: opts.piBin } : {}),
      ...(opts.agyBin ? { POCKETAGENT_AGY_BIN: opts.agyBin } : {}),
    });
    const built = await buildApp({
      config: cfg,
      db,
      durableTurnSpacingMs: 0,
      enableDocWorkspaceWatchers: false,
      enableNotesSync: false,
      enableCiWatch: false,
      disableAttachmentRetention: true,
      sessionExpirySweepIntervalMs: 0,
      legacyProviderEnv: {},
      plannerWorkspacesRoot: path.join(opts.dataDir, 'planner-workspaces'),
      plannerSkillsRoot: path.join(opts.dataDir, 'planner-skills'),
      attachmentStagingDir: path.join(opts.dataDir, 'attachment-staging'),
    });
    const cookie = await loginCookie(built.app, cfg.authToken);
    return { ...built, db, cfg, cookie };
  };
}

/**
 * Simulate an abrupt PA crash (`kill -9` equivalent in-process): detaches all
 * holder sockets and closes DB WITHOUT running `SessionManager.shutdown()`'s
 * graceful persistence/cleanup, leaving `sessions.status = 'running'` and
 * `active_turns` intact exactly as a SIGKILL would.
 */
async function simulateAbruptCrash(built: Awaited<ReturnType<ReturnType<typeof makeTestAppBuilder>>>): Promise<void> {
  // Stop background timers (e.g. Telegram poller) that live on the Fastify app
  // without touching held processes, then abruptly drop holder sockets and DB.
  const mgr = built.context.sessions as unknown as {
    live: Map<string, { survivesServerRestart: boolean; detachProcess(): void; dispose(): void; terminate(ms?: number): void }>;
    opencodeServer: { isHeld: boolean; detach(): void; dispose(): void } | null;
    codexServerHeld: { detach(): void } | null;
    codexServerDirect: { dispose(): void } | null;
    sweepTimer: NodeJS.Timeout | null;
    orphanReapTimer: NodeJS.Timeout | null;
  };
  if (mgr.sweepTimer) clearInterval(mgr.sweepTimer);
  if (mgr.orphanReapTimer) clearTimeout(mgr.orphanReapTimer);
  for (const s of mgr.live.values()) {
    if (s.survivesServerRestart) {
      s.detachProcess();
      s.dispose();
    } else {
      s.terminate(100);
      s.dispose();
    }
  }
  if (mgr.opencodeServer) {
    if (mgr.opencodeServer.isHeld) mgr.opencodeServer.detach();
    else mgr.opencodeServer.dispose();
  }
  mgr.codexServerHeld?.detach();
  mgr.codexServerDirect?.dispose();
  mgr.live.clear();
  // Close Fastify hooks cleanly (stops Telegram poller & cron timers) before closing DB
  // — note `mgr.live` and shared servers are already detached & cleared so `shutdown()`
  // cannot touch any held agent process or overwrite `sessions` rows!
  await built.app.close().catch(() => undefined);
  if (built.db.open) built.db.close();
}

describe.skipIf(!REAL_HOLDER_BIN)('Session holder phase 3: opencode, codex, pi, agy (PA-291)', () => {
  // =========================================================================
  // 1. OPENCODE (v1 & v2)
  // =========================================================================

  for (const apiVersion of ['v1', 'v2'] as const) {
    it(`opencode (${apiVersion}): survives restart between turns, mid-tool, and with approval parked on the same PID`, async () => {
      const holder = await startRealHolder();
      const ws = makeTempDir(`pa291-oc-${apiVersion}-ws-`);
      const dataDir = makeTempDir(`pa291-oc-${apiVersion}-data-`);
      const dbPath = path.join(dataDir, 'pocketagent.db');
      const ocBin =
        apiVersion === 'v2'
          ? writeEnvWrapper(ws, 'fake-oc-v2.sh', FAKE_OPENCODE_BIN, { OPENCODE_FIXTURE_VERSION: 'v2' })
          : FAKE_OPENCODE_BIN;
      const boot = makeTestAppBuilder({
        ws,
        dataDir,
        dbPath,
        holderSocketPath: holder.socketPath,
        opencodeBin: ocBin,
      });

      let b1: Awaited<ReturnType<typeof boot>> | null = null;
      let b2: Awaited<ReturnType<typeof boot>> | null = null;
      let b3: Awaited<ReturnType<typeof boot>> | null = null;
      let b4: Awaited<ReturnType<typeof boot>> | null = null;

      try {
        b1 = await boot();
        const createRes = await b1.app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers: authHeaders(b1.cookie),
          payload: { agent: 'opencode', transport: 'structured', cwd: ws },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const created = createRes.json() as { id: string; holderMode: string; holderProcessId: string; pid: number };
        expect(created.holderMode).toBe('held');
        expect(created.holderProcessId).toBeTruthy();
        expect(created.pid).toBeGreaterThan(0);
        const origPid = created.pid;

        const s1 = b1.context.sessions.get(created.id) as OpencodeSession;
        expect(s1).toBeDefined();
        expect(s1.isV2).toBe(apiVersion === 'v2');

        // Verify shared server state persisted in holder_shared_servers
        const sharedRow = readHolderSharedServer(b1.db, 'opencode');
        expect(sharedRow).not.toBeNull();
        expect(sharedRow!.pid).toBe(origPid);
        expect(JSON.parse(sharedRow!.state_json)).toMatchObject({ apiVersion });

        // Turn 1: between-turns completion
        s1.prompt('hello turn 1');
        await waitFor(() => !s1.busy && s1.buffer.findByKind('text').some((e) => e.text.includes('echo: hello turn 1')));

        // Crash 1 (between turns) -> boot b2 -> verify same PID + follow-up turn
        await simulateAbruptCrash(b1);
        b1 = null;
        expect(isPidAlive(origPid)).toBe(true);

        b2 = await boot();
        const s2 = b2.context.sessions.get(created.id) as OpencodeSession;
        expect(s2).toBeDefined();
        expect(s2.pid).toBe(origPid);
        expect(s2.isV2).toBe(apiVersion === 'v2');
        expect(b2.context.sessions.isReattachedHeldSession(created.id)).toBe(true);

        // Turn 2: mid-tool crash (`DELAYED_TOOL` runs 350ms)
        s2.prompt('DELAYED_TOOL');
        await waitFor(() => s2.busy);
        await new Promise((r) => setTimeout(r, 80));

        // Crash 2 mid-tool -> wait for tool to finish while PA is down -> boot b3
        await simulateAbruptCrash(b2);
        b2 = null;
        await new Promise((r) => setTimeout(r, 450));
        expect(isPidAlive(origPid)).toBe(true);

        b3 = await boot();
        const s3 = b3.context.sessions.get(created.id) as OpencodeSession;
        expect(s3).toBeDefined();
        expect(s3.pid).toBe(origPid);
        expect(s3.busy).toBe(false);
        // Missed assistant message fetched via HTTP history backfill
        expect(s3.buffer.findByKind('text').some((e) => e.text.includes('echo: DELAYED_TOOL'))).toBe(true);

        // Turn 3: approval parked (`NEEDS_PERMISSION`) -> crash PA -> reattach -> allow -> finishes on same PID
        s3.prompt('NEEDS_PERMISSION');
        await waitFor(() => s3.pendingPermissions().length === 1, 5_000, 'opencode approval parked');
        const parkedPermId = s3.pendingPermissions()[0]!.id;

        await simulateAbruptCrash(b3);
        b3 = null;
        expect(isPidAlive(origPid)).toBe(true);

        b4 = await boot();
        const s4 = b4.context.sessions.get(created.id) as OpencodeSession;
        expect(s4).toBeDefined();
        expect(s4.pid).toBe(origPid);
        expect(s4.busy).toBe(true);
        expect(s4.pendingPermissions().length).toBe(1);
        expect(s4.pendingPermissions()[0]!.id).toBe(parkedPermId);

        // Answer parked approval on the reattached session -> unblocks the SAME opencode serve
        expect(s4.resolvePermission(parkedPermId, 'allow')).toBe(true);
        await waitFor(
          () => !s4.busy && s4.buffer.findByKind('text').some((e) => e.text.includes('echo: NEEDS_PERMISSION')),
          5_000,
          'opencode turn completes after re-raised approval',
        );
        expect(s4.pid).toBe(origPid);
      } finally {
        await b1?.app.close().catch(() => undefined);
        await b2?.app.close().catch(() => undefined);
        await b3?.app.close().catch(() => undefined);
        await b4?.app.close().catch(() => undefined);
        await holder.stop();
        fs.rmSync(ws, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }

  it('opencode mixed mode: mode is per server instance (never both held & direct live), setting switch takes effect on next server start', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-oc-mixed-ws-');
    const dataDir = makeTempDir('pa291-oc-mixed-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      opencodeBin: FAKE_OPENCODE_BIN,
      piBin: FAKE_PI_BIN,
    });

    let b: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      b = await boot();

      // 1. Start opencode with setting ON -> held server
      const r1 = await b.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b.cookie),
        payload: { agent: 'opencode', transport: 'structured', cwd: ws },
      });
      expect(r1.statusCode).toBe(201);
      const oc1 = r1.json() as { id: string; holderMode: string; pid: number };
      expect(oc1.holderMode).toBe('held');

      // 2. Toggle setting OFF while held opencode serve is live
      const patchOff = await b.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(b.cookie),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      expect(patchOff.statusCode).toBe(200);

      // 3. Another opencode session reuses the live held server (never both held + direct opencode servers live)
      const r2 = await b.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b.cookie),
        payload: { agent: 'opencode', transport: 'structured', cwd: ws },
      });
      expect(r2.statusCode).toBe(201);
      const oc2 = r2.json() as { id: string; holderMode: string; pid: number };
      expect(oc2.holderMode).toBe('held');
      expect(oc2.pid).toBe(oc1.pid);

      // Meanwhile a direct pi session can live side-by-side with held opencode
      const rPi = await b.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b.cookie),
        payload: { agent: 'pi', transport: 'structured', cwd: ws },
      });
      expect(rPi.statusCode).toBe(201);
      const piDirect = rPi.json() as { id: string; holderMode: string; holderDirectReason: string };
      expect(piDirect.holderMode).toBe('direct');
      expect(piDirect.holderDirectReason).toBe('setting_disabled');

      // 4. Stop all held processes -> held opencode serve exits (direct pi untouched!)
      const stopAll = await b.app.inject({
        method: 'POST',
        url: '/api/admin/holder/stop-all',
        headers: authHeaders(b.cookie),
      });
      expect(stopAll.statusCode).toBe(200);
      await waitFor(() => !isPidAlive(oc1.pid), 4_000, 'held opencode serve stopped');
      expect(b.context.sessions.get(piDirect.id)?.isAlive()).toBe(true);

      // 5. Now start a new opencode session with setting still OFF -> spawns a DIRECT server!
      const r3 = await b.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b.cookie),
        payload: { agent: 'opencode', transport: 'structured', cwd: ws },
      });
      expect(r3.statusCode).toBe(201);
      const oc3 = r3.json() as { id: string; holderMode: string; holderDirectReason: string; pid: number };
      expect(oc3.holderMode).toBe('direct');
      expect(oc3.holderDirectReason).toBe('setting_disabled');
      expect(oc3.pid).not.toBe(oc1.pid);
    } finally {
      await b?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 2. CODEX APP-SERVER
  // =========================================================================

  it('codex: survives crash between turns, mid-tool, parked approval (before & during crash), no duplicate initialize/thread-start, and mixed mode', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-codex-ws-');
    const dataDir = makeTempDir('pa291-codex-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const rpcLog = path.join(ws, 'codex-rpc.jsonl');
    const codexBin = writeEnvWrapper(ws, 'fake-codex.sh', FAKE_CODEX_BIN, {
      FAKE_CODEX_RPC_LOG: rpcLog,
    });
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      codexBin,
    });

    const readRpcMethods = () =>
      fs
        .readFileSync(rpcLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id: string; method: string; threadId: string | null });

    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    let b3: Awaited<ReturnType<typeof boot>> | null = null;
    let b4: Awaited<ReturnType<typeof boot>> | null = null;
    let b5: Awaited<ReturnType<typeof boot>> | null = null;

    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'codex', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;
      expect(origPid).toBeGreaterThan(0);

      const s1 = b1.context.sessions.get(created.id) as CodexSession;
      const origThreadId = s1.agentSessionId!;
      expect(origThreadId).toMatch(/^thread_test/);

      // Wait for initial capabilities so we can switch mode/model and verify restoration
      await waitFor(() => s1.supportsPlanMode);
      await s1.setMode('plan');
      await s1.setModel('gpt-5.6-fast');
      b1.context.sessions.persist(s1);

      // Turn 1: between turns
      s1.prompt('hello codex 1');
      await waitFor(() => !s1.busy && s1.buffer.findByKind('text').some((e) => e.text.includes('echo: hello codex 1')));

      const initCountBefore = readRpcMethods().filter((r) => r.method === 'initialize').length;
      const threadStartBefore = readRpcMethods().filter((r) => r.method === 'thread/start').length;
      expect(initCountBefore).toBe(1);
      expect(threadStartBefore).toBe(1);

      // Crash 1 (between turns) -> boot b2 -> verify same PID, same threadId, model/mode restored, NO new initialize/thread-start
      await simulateAbruptCrash(b1);
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id) as CodexSession;
      expect(s2).toBeDefined();
      expect(s2.pid).toBe(origPid);
      expect(s2.agentSessionId).toBe(origThreadId);
      expect(s2.currentMode).toBe('plan');
      expect(readRpcMethods().filter((r) => r.method === 'initialize').length).toBe(1);
      expect(readRpcMethods().filter((r) => r.method === 'thread/start').length).toBe(1);
      expect(readRpcMethods().filter((r) => r.method === 'thread/resume').length).toBe(0);

      // Turn 2: mid-tool crash (`DELAYED_TOOL`) -> replayed stdout delivers tool output & turn_complete
      s2.prompt('DELAYED_TOOL');
      await waitFor(() => s2.busy);
      await new Promise((r) => setTimeout(r, 80));

      await simulateAbruptCrash(b2);
      b2 = null;
      await new Promise((r) => setTimeout(r, 400));
      expect(isPidAlive(origPid)).toBe(true);

      b3 = await boot();
      const s3 = b3.context.sessions.get(created.id) as CodexSession;
      expect(s3.pid).toBe(origPid);
      await waitFor(
        () => !s3.busy && s3.buffer.findByKind('text').some((e) => e.text.includes('echo: DELAYED_TOOL')),
        5_000,
        'codex replayed mid-tool turn completion',
      );
      // Confirm turn/start was NOT re-sent on reattach
      expect(readRpcMethods().filter((r) => r.method === 'turn/start').length).toBe(2);

      // Turn 3: approval parked BEFORE crash -> re-raised on reattach -> answered with SAME requestId -> completes on same PID
      s3.prompt('NEEDS_PERMISSION');
      await waitFor(() => s3.pendingPermissions().length === 1, 5_000, 'codex approval parked');
      await simulateAbruptCrash(b3);
      b3 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b4 = await boot();
      const s4 = b4.context.sessions.get(created.id) as CodexSession;
      expect(s4.pid).toBe(origPid);
      await waitFor(() => s4.pendingPermissions().length === 1, 5_000, 'codex approval re-raised');
      const permId4 = s4.pendingPermissions()[0]!.id;
      expect(s4.resolvePermission(permId4, 'allow')).toBe(true);
      await waitFor(
        () => !s4.busy && s4.buffer.findByKind('text').some((e) => e.text.includes('echo: NEEDS_PERMISSION')),
        5_000,
        'codex completed after re-raised approval',
      );

      // Turn 4: approval arrives WHILE PA is crashed (`DELAYED_APPROVAL`) -> replayed from holder buffer -> answered on same PID
      s4.prompt('DELAYED_APPROVAL');
      await waitFor(() => s4.busy);
      await new Promise((r) => setTimeout(r, 50));
      await simulateAbruptCrash(b4);
      b4 = null;
      await new Promise((r) => setTimeout(r, 320)); // approval arrives while PA is dead!

      b5 = await boot();
      const s5 = b5.context.sessions.get(created.id) as CodexSession;
      expect(s5.pid).toBe(origPid);
      await waitFor(() => s5.pendingPermissions().length === 1, 5_000, 'codex replayed approval');
      const permId5 = s5.pendingPermissions()[0]!.id;
      expect(s5.resolvePermission(permId5, 'allow')).toBe(true);
      await waitFor(
        () => !s5.busy && s5.buffer.findByKind('text').some((e) => e.text.includes('echo: DELAYED_APPROVAL')),
        5_000,
        'codex completed after replayed approval',
      );

      // Mixed mode: toggle setting OFF and start a DIRECT codex session side-by-side with held codex
      await b5.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(b5.cookie),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      const directRes = await b5.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b5.cookie),
        payload: { agent: 'codex', transport: 'structured', cwd: ws },
      });
      expect(directRes.statusCode).toBe(201);
      const directInfo = directRes.json() as { id: string; holderMode: string; holderDirectReason: string; pid: number };
      expect(directInfo.holderMode).toBe('direct');
      expect(directInfo.holderDirectReason).toBe('setting_disabled');
      expect(directInfo.pid).not.toBe(origPid);

      // Drain blockers skip held mid-turn codex and block ONLY on direct mid-turn codex
      const directSession = b5.context.sessions.get(directInfo.id) as CodexSession;
      s5.prompt('SLOW');
      directSession.prompt('SLOW');
      await waitFor(() => s5.busy && directSession.busy);

      const blockers = b5.context.admin.blockers();
      expect(blockers.some((bl) => bl.id === directInfo.id)).toBe(true);
      expect(blockers.some((bl) => bl.id === created.id)).toBe(false);
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await b3?.app.close().catch(() => undefined);
      await b4?.app.close().catch(() => undefined);
      await b5?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 3. PI RPC
  // =========================================================================

  it('pi: survives crash between turns and mid-tool on same PID, never re-sends mutating RPCs, supports mixed mode and explicit Stop', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-pi-ws-');
    const dataDir = makeTempDir('pa291-pi-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const rpcLog = path.join(ws, 'pi-rpc.jsonl');
    const piBin = writeEnvWrapper(ws, 'fake-pi.sh', FAKE_PI_BIN, {
      FAKE_PI_RPC_LOG: rpcLog,
    });
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      piBin,
    });

    const readPiRpcs = () =>
      fs
        .readFileSync(rpcLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id: string; type: string });

    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    let b3: Awaited<ReturnType<typeof boot>> | null = null;

    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'pi', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;
      expect(origPid).toBeGreaterThan(0);

      const s1 = b1.context.sessions.get(created.id) as PiSession;
      await s1.setModel('anthropic/claude-sonnet-4');
      await s1.setEffort('medium');
      b1.context.sessions.persist(s1);

      // Turn 1: between turns
      s1.prompt('hello pi 1');
      await waitFor(() => !s1.busy && s1.buffer.findByKind('text').some((e) => e.text.includes('echo: hello pi 1')));

      const mutatingBefore = readPiRpcs().filter((r) =>
        ['prompt', 'set_model', 'set_thinking_level'].includes(r.type),
      ).length;

      // Crash 1 (between turns) -> boot b2
      await simulateAbruptCrash(b1);
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id) as PiSession;
      expect(s2).toBeDefined();
      expect(s2.pid).toBe(origPid);
      expect(s2.currentModel).toBe('anthropic/claude-sonnet-4');
      expect(s2.currentThinkingLevel).toBe('medium');
      // Mutating commands must NOT be re-sent on reattach
      const mutatingAfter = readPiRpcs().filter((r) =>
        ['prompt', 'set_model', 'set_thinking_level'].includes(r.type),
      ).length;
      expect(mutatingAfter).toBe(mutatingBefore);

      // Turn 2: mid-tool crash (`DELAYED_TOOL`)
      s2.prompt('DELAYED_TOOL');
      await waitFor(() => s2.busy);
      await new Promise((r) => setTimeout(r, 80));

      await simulateAbruptCrash(b2);
      b2 = null;
      await new Promise((r) => setTimeout(r, 420));
      expect(isPidAlive(origPid)).toBe(true);

      b3 = await boot();
      const s3 = b3.context.sessions.get(created.id) as PiSession;
      expect(s3.pid).toBe(origPid);
      await waitFor(
        () => !s3.busy && s3.buffer.findByKind('text').some((e) => e.text.includes('echo: DELAYED_TOOL')),
        5_000,
        'pi replayed mid-tool output',
      );
      expect(readPiRpcs().filter((r) => r.type === 'prompt').length).toBe(2);

      // Mixed mode: toggle setting OFF and launch a direct pi session alongside held pi
      await b3.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(b3.cookie),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      const directRes = await b3.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b3.cookie),
        payload: { agent: 'pi', transport: 'structured', cwd: ws },
      });
      expect(directRes.statusCode).toBe(201);
      const directInfo = directRes.json() as { id: string; holderMode: string; pid: number };
      expect(directInfo.holderMode).toBe('direct');
      expect(directInfo.pid).not.toBe(origPid);

      const directPi = b3.context.sessions.get(directInfo.id) as PiSession;
      s3.prompt('SLOW');
      directPi.prompt('SLOW');
      await waitFor(() => s3.busy && directPi.busy);

      const blockers = b3.context.admin.blockers();
      expect(blockers.some((bl) => bl.id === directInfo.id)).toBe(true);
      expect(blockers.some((bl) => bl.id === created.id)).toBe(false);

      // Explicit Stop kills the held pi process via pa-holder
      const stopRes = await b3.app.inject({
        method: 'DELETE',
        url: `/api/sessions/${created.id}`,
        headers: authHeaders(b3.cookie),
      });
      expect(stopRes.statusCode).toBe(200);
      await waitFor(() => !isPidAlive(origPid), 4_000, 'held pi process killed on explicit stop');
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await b3?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 4. AGY ACP (permissions, ask_question, PA-183/184/185 state, mixed mode)
  // =========================================================================

  it('agy: survives crash between turns, mid-tool, parked permission, ask_question, PA-183/184/185 state, and mixed mode', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-agy-ws-');
    const dataDir = makeTempDir('pa291-agy-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const rpcLog = path.join(ws, 'agy-rpc.jsonl');
    const promptLog = path.join(ws, 'agy-prompts.jsonl');
    const agyBin = writeEnvWrapper(ws, 'fake-agy.sh', FAKE_AGY_BIN, {
      AGY_FIXTURE_RPC_LOG: rpcLog,
      AGY_FIXTURE_LOG_INIT: '1',
      AGY_FIXTURE_PROMPT_LOG: promptLog,
    });
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      agyBin,
    });

    const readAgyRpcs = () =>
      fs
        .readFileSync(rpcLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method: string; systemPromptAppend?: string });

    const readAgyPrompts = () =>
      fs.existsSync(promptLog)
        ? fs
            .readFileSync(promptLog, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { sessionId: string; text: string; systemPromptAppend: string | null })
        : [];

    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    let b3: Awaited<ReturnType<typeof boot>> | null = null;
    let b4: Awaited<ReturnType<typeof boot>> | null = null;
    let b5: Awaited<ReturnType<typeof boot>> | null = null;
    let b6: Awaited<ReturnType<typeof boot>> | null = null;

    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'agy', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;
      expect(origPid).toBeGreaterThan(0);

      const s1 = b1.context.sessions.get(created.id) as AgySession;
      const origSessionId = s1.agentSessionId!;
      expect(origSessionId).toBeTruthy();

      // Exercise PA-184 latch: switch to 'auto' (latches everAutoApprovedByMode), then back to 'default'
      await s1.setMode('auto');
      expect(s1.everAutoApprovedByMode).toBe(true);
      await s1.setMode('default');
      expect(s1.currentMode).toBe('default');
      expect(s1.everAutoApprovedByMode).toBe(true);

      // Exercise PA-185: enable voice mode -> send Turn 1 -> activates systemPrompt.append via session/resume
      b1.context.sessions.setVoiceModeEnabled(created.id, true);
      s1.prompt('hello agy voice');
      await waitFor(() => !s1.busy && s1.buffer.findByKind('text').some((e) => e.text.includes('echo: hello agy voice')));
      const prompts1 = readAgyPrompts();
      expect(prompts1.at(-1)?.systemPromptAppend).toBeTruthy();

      const initCount1 = readAgyRpcs().filter((r) => r.method === 'initialize').length;
      const sessionNewCount1 = readAgyRpcs().filter((r) => r.method === 'session/new').length;
      expect(initCount1).toBe(1);
      expect(sessionNewCount1).toBe(1);

      // Crash 1 (between turns) -> boot b2 -> verify PA-184 latch & PA-185 append state preserved, NO new initialize/session-new!
      await simulateAbruptCrash(b1);
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id) as AgySession;
      expect(s2.pid).toBe(origPid);
      expect(s2.agentSessionId).toBe(origSessionId);
      expect(s2.currentMode).toBe('default');
      expect(s2.everAutoApprovedByMode).toBe(true);
      expect(s2.supportsSystemPromptAppend).toBe(true);
      expect(readSessionRow(b2.db, created.id)?.skip_permissions).toBe(1);
      expect(readAgyRpcs().filter((r) => r.method === 'initialize').length).toBe(1);
      expect(readAgyRpcs().filter((r) => r.method === 'session/new').length).toBe(1);

      // Voice mode is OFF on fresh boot -> sending a prompt clears PA-185 append via session/close + session/resume
      s2.prompt('after voice off');
      await waitFor(() => !s2.busy && s2.buffer.findByKind('text').some((e) => e.text.includes('echo: after voice off')));
      expect(readAgyPrompts().at(-1)?.systemPromptAppend).toBeNull();
      expect(readAgyRpcs().some((r) => r.method === 'session/close')).toBe(true);

      // Crash 2 (mid-tool with `session/prompt` RPC in flight) -> late RPC reply finishes turn without re-sending prompt!
      const promptCountBeforeDelayed = readAgyPrompts().length;
      s2.prompt('DELAYED_TOOL');
      await waitFor(() => s2.busy);
      await new Promise((r) => setTimeout(r, 80));

      await simulateAbruptCrash(b2);
      b2 = null;
      await new Promise((r) => setTimeout(r, 420));
      expect(isPidAlive(origPid)).toBe(true);

      b3 = await boot();
      const s3 = b3.context.sessions.get(created.id) as AgySession;
      expect(s3.pid).toBe(origPid);
      await waitFor(
        () => !s3.busy && s3.buffer.findByKind('text').some((e) => e.text.includes('delayed tool finished')),
        5_000,
        'agy replayed mid-tool turn completion',
      );
      expect(readAgyPrompts().length).toBe(promptCountBeforeDelayed + 1);

      // Crash 3 (parked `session/request_permission`) -> re-raised with same rpcId -> allow -> completes on same PID
      s3.prompt('NEED_APPROVAL');
      await waitFor(() => s3.pendingPermissions().length === 1, 5_000, 'agy approval parked');
      await simulateAbruptCrash(b3);
      b3 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b4 = await boot();
      const s4 = b4.context.sessions.get(created.id) as AgySession;
      expect(s4.pid).toBe(origPid);
      await waitFor(() => s4.pendingPermissions().length === 1, 5_000, 'agy approval re-raised');
      const permId = s4.pendingPermissions()[0]!.id;
      expect(s4.resolvePermission(permId, 'allow')).toBe(true);
      await waitFor(
        () => !s4.busy && s4.buffer.findByKind('text').some((e) => e.text.includes('ran echo approved')),
        5_000,
        'agy completed after re-raised approval',
      );

      // Crash 4 (parked `ask_question`) -> question card re-raised -> answered on same PID
      s4.prompt('ASK_QUESTION');
      await waitFor(
        () => s4.pendingPermissions().length === 1 && s4.pendingPermissions()[0]!.toolName === 'ask_question',
        5_000,
        'agy ask_question parked',
      );
      await simulateAbruptCrash(b4);
      b4 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b5 = await boot();
      const s5 = b5.context.sessions.get(created.id) as AgySession;
      expect(s5.pid).toBe(origPid);
      await waitFor(
        () => s5.pendingPermissions().length === 1 && s5.pendingPermissions()[0]!.toolName === 'ask_question',
        5_000,
        'agy ask_question re-raised',
      );
      const qPerm = s5.pendingPermissions()[0]!;
      expect(qPerm.questions).toHaveLength(2);
      expect(
        s5.resolvePermission(qPerm.id, 'allow', undefined, {
          answers: { 'Which color?': 'Blue', 'Which sizes?': 'Large' },
        }),
      ).toBe(true);
      await waitFor(
        () => !s5.busy && s5.buffer.findByKind('text').some((e) => e.text.includes('Got:')),
        5_000,
        'agy answered re-raised ask_question on same PID',
      );

      // Crash 5 (PA-183 background command survives restart & reactive completion settles cleanly!)
      s5.prompt('BG_SURVIVE');
      await waitFor(() => s5.backgroundCommands.includes('npm run dev'), 5_000, 'agy background command active');
      await simulateAbruptCrash(b5);
      b5 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b6 = await boot();
      const s6 = b6.context.sessions.get(created.id) as AgySession;
      expect(s6.pid).toBe(origPid);
      await waitFor(
        () => !s6.busy && s6.buffer.findByKind('text').some((e) => e.text.includes('background dev server finished')),
        6_000,
        'agy background command completed reactively after PA restart',
      );

      // Mixed mode: toggle setting OFF -> start direct agy session side-by-side with held agy
      await b6.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(b6.cookie),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      const directRes = await b6.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b6.cookie),
        payload: { agent: 'agy', transport: 'structured', cwd: ws },
      });
      expect(directRes.statusCode).toBe(201);
      const directInfo = directRes.json() as { id: string; holderMode: string; pid: number };
      expect(directInfo.holderMode).toBe('direct');
      expect(directInfo.pid).not.toBe(origPid);

      const directAgy = b6.context.sessions.get(directInfo.id) as AgySession;
      s6.prompt('SLOW_CANCEL');
      directAgy.prompt('SLOW_CANCEL');
      await waitFor(() => s6.busy && directAgy.busy);

      const blockers = b6.context.admin.blockers();
      expect(blockers.some((bl) => bl.id === directInfo.id)).toBe(true);
      expect(blockers.some((bl) => bl.id === created.id)).toBe(false);
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await b3?.app.close().catch(() => undefined);
      await b4?.app.close().catch(() => undefined);
      await b5?.app.close().catch(() => undefined);
      await b6?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('agy: failed startup never leaves a stuck starting row or resurrectable holder process, and an exited held agy process transitions to terminal on reattach', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-agy-fail-ws-');
    const dataDir = makeTempDir('pa291-agy-fail-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const failFlagFile = path.join(ws, 'fail-next-agy-start');
    fs.writeFileSync(failFlagFile, '1');
    const toggleAgyBin = path.join(ws, 'fake-agy-toggle.sh');
    fs.writeFileSync(
      toggleAgyBin,
      `#!/usr/bin/env bash\nif [ -f ${JSON.stringify(failFlagFile)} ]; then\n  export AGY_FIXTURE_FAIL_SESSION_NEW=1\nfi\nexec ${JSON.stringify(FAKE_AGY_BIN)} "$@"\n`,
      { mode: 0o755 },
    );

    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      agyBin: toggleAgyBin,
    });

    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    let b3: Awaited<ReturnType<typeof boot>> | null = null;
    let b4: Awaited<ReturnType<typeof boot>> | null = null;

    try {
      // 1. Handshake failure in held mode must persist status='error', clear
      //    holder_process_id, forget the exited process in pa-holder, and not
      //    resurrect on restart.
      b1 = await boot();
      const failRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: {
          agent: 'agy',
          transport: 'structured',
          cwd: ws,
          resumeAgentSessionId: 'agy-conv-failed-start',
        },
      });
      expect(failRes.statusCode).toBe(500);

      const failedRow = b1.db
        .prepare('SELECT id, status, ended_at, holder_process_id FROM sessions WHERE agent_session_id = ?')
        .get('agy-conv-failed-start') as {
          id: string;
          status: string;
          ended_at: number | null;
          holder_process_id: string | null;
        };
      expect(failedRow.status).toBe('error');
      expect(failedRow.ended_at).not.toBeNull();
      expect(failedRow.holder_process_id).toBeNull();

      await waitFor(
        async () => (await b1!.context.holder.listProcesses()).length === 0,
        5_000,
        'failed agy holder process forgotten after exit',
      );

      await simulateAbruptCrash(b1);
      b1 = null;

      // 2. A running held agy process that exits while PA is down must not
      //    resurrect as status='running' on reattach.
      fs.rmSync(failFlagFile, { force: true });
      b2 = await boot();
      expect(b2.context.sessions.get(failedRow.id)).toBeUndefined();

      const okRes = await b2.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b2.cookie),
        payload: { agent: 'agy', transport: 'structured', cwd: ws },
      });
      expect(okRes.statusCode, okRes.body).toBe(201);
      const okInfo = okRes.json() as { id: string; pid: number; holderProcessId: string };
      expect(okInfo.pid).toBeGreaterThan(0);

      await simulateAbruptCrash(b2);
      b2 = null;

      // Kill the held agy process while PA is stopped so pa-holder retains it as exited.
      process.kill(okInfo.pid, 'SIGTERM');
      await waitFor(() => !isPidAlive(okInfo.pid), 5_000, 'held agy exited while detached');

      b3 = await boot();
      const reattached = b3.context.sessions.get(okInfo.id);
      if (reattached) {
        expect(reattached.isAlive()).toBe(false);
        expect(reattached.status).toBe('killed');
      }
      const rowAfter = readSessionRow(b3.db, okInfo.id);
      expect(rowAfter?.status).toBe('killed');
      expect(rowAfter?.ended_at).not.toBeNull();
      expect(b3.context.sessions.runningCount()).toBe(0);
      await waitFor(
        async () => (await b3!.context.holder.listProcesses()).length === 0,
        5_000,
        'exited held agy process forgotten after boot reattach',
      );

      // 3. A row still in status='starting' with a holder process (crash mid-handshake)
      //    must never be reattached as status='running' on boot.
      const midRes = await b3.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b3.cookie),
        payload: { agent: 'agy', transport: 'structured', cwd: ws },
      });
      expect(midRes.statusCode, midRes.body).toBe(201);
      const midInfo = midRes.json() as { id: string; pid: number };
      b3.db.prepare(`UPDATE sessions SET status = 'starting' WHERE id = ?`).run(midInfo.id);
      await simulateAbruptCrash(b3);
      b3 = null;

      b4 = await boot();
      expect(b4.context.sessions.get(midInfo.id)).toBeUndefined();
      expect(readSessionRow(b4.db, midInfo.id)?.status).toBe('interrupted');
      expect(b4.context.sessions.runningCount()).toBe(0);
      await waitFor(() => !isPidAlive(midInfo.pid), 5_000, 'starting-row held agy signaled on boot');
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await b3?.app.close().catch(() => undefined);
      await b4?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('agy: reattaching a held session prunes persisted synchronous MCP execute calls and settles deferred turn_complete', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa-agy-mcp-prune-ws-');
    const dataDir = makeTempDir('pa-agy-mcp-prune-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      agyBin: FAKE_AGY_BIN,
    });

    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;

    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'agy', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; pid: number };

      // Crash b1 first (detachProcess flushes live state), then overwrite the
      // persisted row to simulate an older server version that stranded a
      // synchronous MCP tool call (kind: 'execute', title: 'MCP Tool swipe')
      // after end_turn (exact shape of prod incident tTWdjQUTXMvX).
      await simulateAbruptCrash(b1);
      b1 = null;
      expect(isPidAlive(created.pid)).toBe(true);

      const editDb = openDatabase(dbPath);
      try {
        const row = editDb
          .prepare('SELECT holder_init_reply_json FROM sessions WHERE id = ?')
          .get(created.id) as { holder_init_reply_json: string };
        const saved = JSON.parse(row.holder_init_reply_json) as Record<string, unknown>;
        saved.inFlightToolCalls = [
          { callId: 'call_swipe_stale', kind: 'execute', name: null, title: 'MCP Tool swipe' },
        ];
        saved.reactivePhase = 'awaiting_background';
        saved.pendingTurnComplete = {
          stopReason: 'end_turn',
          startedAt: Date.now() - 60_000,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: null,
          cacheWriteTokens: null,
        };
        saved.outboundInFlight = [];
        editDb
          .prepare('UPDATE sessions SET holder_init_reply_json = ? WHERE id = ?')
          .run(JSON.stringify(saved), created.id);
      } finally {
        editDb.close();
      }

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id) as AgySession;
      expect(s2).toBeDefined();
      expect(s2.pid).toBe(created.pid);
      await waitFor(() => !s2.busy, 5_000, 'reattached agy session pruned stale MCP tool and settled');
      expect(s2.backgroundCommands).toEqual([]);
      expect(s2.buffer.findByKind('turn_complete').length).toBeGreaterThanOrEqual(1);
      const afterRow = b2.db
        .prepare('SELECT holder_init_reply_json FROM sessions WHERE id = ?')
        .get(created.id) as { holder_init_reply_json: string };
      const afterSaved = JSON.parse(afterRow.holder_init_reply_json) as {
        inFlightToolCalls: unknown[];
        reactivePhase: string;
        pendingTurnComplete: unknown;
      };
      expect(afterSaved.inFlightToolCalls).toEqual([]);
      expect(afterSaved.reactivePhase).toBe('idle');
      expect(afterSaved.pendingTurnComplete).toBeNull();
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 5. DISABLED HOLDER & SETTING OFF -> TODAY'S BEHAVIOUR
  // =========================================================================

  it('disabled holder or setting off runs all four engines in direct mode (today behaviour)', async () => {
    const ws = makeTempDir('pa291-disabled-ws-');
    const dataDir = makeTempDir('pa291-disabled-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: null, // holder disabled
      opencodeBin: FAKE_OPENCODE_BIN,
      codexBin: FAKE_CODEX_BIN,
      piBin: FAKE_PI_BIN,
      agyBin: FAKE_AGY_BIN,
    });

    let b: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      b = await boot();
      for (const agent of ['opencode', 'codex', 'pi', 'agy'] as const) {
        const res = await b.app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers: authHeaders(b.cookie),
          payload: { agent, transport: 'structured', cwd: ws },
        });
        expect(res.statusCode).toBe(201);
        const body = res.json() as { id: string; holderMode: string; holderDirectReason: string; holderProcessId: string | null };
        expect(body.holderMode).toBe('direct');
        expect(body.holderDirectReason).toBe('holder_not_configured');
        expect(body.holderProcessId).toBeNull();
      }
    } finally {
      await b?.app.close().catch(() => undefined);
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 6. REAL SIGKILL (`kill -9`) OF A CHILD PA SERVER PROCESS
  // =========================================================================

  it('survives real SIGKILL (kill -9) of a child PA process and reattaches all 4 engines on their exact same PIDs', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-sigkill-ws-');
    const dataDir = makeTempDir('pa291-sigkill-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const infoFile = path.join(ws, 'spawned.json');

    // Run a real built server child script (tsx/node via compiled dist is not guaranteed
    // before build, so we run a small inline runner using vitest's node + tsx or server dist if built).
    // Even better: check if dist exists or use the server's compiled JS if present; fall back
    // cleanly if running against unbuilt dist.
    const distApp = path.join(REPO_ROOT, 'apps/server/dist/app.js');
    const distDb = path.join(REPO_ROOT, 'apps/server/dist/db/index.js');
    const distConfig = path.join(REPO_ROOT, 'apps/server/dist/config/index.js');

    let b2: Awaited<ReturnType<ReturnType<typeof makeTestAppBuilder>>> | null = null;
    let childPa: ChildProcess | null = null;

    try {
      if (fs.existsSync(distApp) && fs.existsSync(distDb) && fs.existsSync(distConfig)) {
        const runner = path.join(ws, 'pa-child.mjs');
        fs.writeFileSync(
          runner,
          `
import fs from 'node:fs';
import { buildApp } from ${JSON.stringify(distApp)};
import { openDatabase } from ${JSON.stringify(distDb)};
import { loadConfig } from ${JSON.stringify(distConfig)};

const db = openDatabase(${JSON.stringify(dbPath)});
const config = loadConfig({
  ...process.env,
  NODE_ENV: 'test',
  PORT: '18787',
  HOST: '127.0.0.1',
  POCKETAGENT_AUTH_TOKEN: 'test-token-for-sigkill-1234567890',
  POCKETAGENT_WORKSPACE_ROOTS: ${JSON.stringify(ws)},
  POCKETAGENT_DATA_DIR: ${JSON.stringify(dataDir)},
  POCKETAGENT_HOLDER_SOCKET: ${JSON.stringify(holder.socketPath)},
  POCKETAGENT_OPENCODE_BIN: ${JSON.stringify(FAKE_OPENCODE_BIN)},
  POCKETAGENT_CODEX_BIN: ${JSON.stringify(FAKE_CODEX_BIN)},
  POCKETAGENT_PI_BIN: ${JSON.stringify(FAKE_PI_BIN)},
  POCKETAGENT_AGY_BIN: ${JSON.stringify(FAKE_AGY_BIN)},
});
const built = await buildApp({
  config,
  db,
  durableTurnSpacingMs: 0,
  enableDocWorkspaceWatchers: false,
  enableNotesSync: false,
  enableCiWatch: false,
  disableAttachmentRetention: true,
  sessionExpirySweepIntervalMs: 0,
  legacyProviderEnv: {},
});

const out = {};
for (const agent of ['opencode', 'codex', 'pi', 'agy']) {
  const s = await built.context.sessions.create({ agent, transport: 'structured', cwd: ${JSON.stringify(ws)} });
  out[agent] = { id: s.id, pid: s.pid, agentSessionId: s.agentSessionId };
}
// Park approvals on opencode, codex, and agy before SIGKILL!
built.context.sessions.get(out.opencode.id).prompt('NEEDS_PERMISSION');
built.context.sessions.get(out.codex.id).prompt('NEEDS_PERMISSION');
built.context.sessions.get(out.agy.id).prompt('NEED_APPROVAL');
built.context.sessions.get(out.pi.id).prompt('DELAYED_TOOL');

const waitUntil = async (fn) => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting in child PA');
};
await waitUntil(() =>
  built.context.sessions.get(out.opencode.id).pendingPermissions().length === 1 &&
  built.context.sessions.get(out.codex.id).pendingPermissions().length === 1 &&
  built.context.sessions.get(out.agy.id).pendingPermissions().length === 1 &&
  built.context.sessions.get(out.pi.id).busy
);
// Give seq flushes 120ms, then signal readiness for SIGKILL
await new Promise((r) => setTimeout(r, 120));
fs.writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify(out));
// Stay alive until SIGKILL arrives
setInterval(() => {}, 10000);
`,
          'utf8',
        );

        childPa = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
        let childStderr = '';
        childPa.stderr?.on('data', (d: Buffer) => {
          childStderr += d.toString();
        });
        await waitFor(
          () => fs.existsSync(infoFile) || childPa!.exitCode !== null,
          12_000,
          'child PA ready for SIGKILL',
        );
        if (!fs.existsSync(infoFile)) {
          throw new Error(`child PA exited early (${childPa.exitCode}): ${childStderr}`);
        }
        const spawned = JSON.parse(fs.readFileSync(infoFile, 'utf8')) as Record<
          'opencode' | 'codex' | 'pi' | 'agy',
          { id: string; pid: number; agentSessionId: string }
        >;

        // Literal `kill -9` of the PocketAgent Node process!
        const childExited = new Promise<void>((resolve) => childPa!.once('exit', () => resolve()));
        process.kill(childPa.pid!, 'SIGKILL');
        await childExited;
        childPa = null;

        // Every single agent process is still alive inside pa-holder!
        for (const agent of ['opencode', 'codex', 'pi', 'agy'] as const) {
          expect(isPidAlive(spawned[agent].pid)).toBe(true);
        }

        // Wait for pi's DELAYED_TOOL to finish while PA is dead
        await new Promise((r) => setTimeout(r, 400));

        // Boot fresh PocketAgent on the same SQLite DB & holder socket
        const boot = makeTestAppBuilder({
          ws,
          dataDir,
          dbPath,
          holderSocketPath: holder.socketPath,
          opencodeBin: FAKE_OPENCODE_BIN,
          codexBin: FAKE_CODEX_BIN,
          piBin: FAKE_PI_BIN,
          agyBin: FAKE_AGY_BIN,
        });
        b2 = await boot();

        for (const agent of ['opencode', 'codex', 'pi', 'agy'] as const) {
          const s = b2.context.sessions.get(spawned[agent].id);
          expect(s, `reattached ${agent}`).toBeDefined();
          expect(s!.pid).toBe(spawned[agent].pid);
        }

        // Answer all 3 re-raised approvals on their SAME PIDs
        const oc = b2.context.sessions.get(spawned.opencode.id) as OpencodeSession;
        const cx = b2.context.sessions.get(spawned.codex.id) as CodexSession;
        const ag = b2.context.sessions.get(spawned.agy.id) as AgySession;
        const pi = b2.context.sessions.get(spawned.pi.id) as PiSession;

        await waitFor(() => oc.pendingPermissions().length === 1);
        await waitFor(() => cx.pendingPermissions().length === 1);
        await waitFor(() => ag.pendingPermissions().length === 1);

        expect(oc.resolvePermission(oc.pendingPermissions()[0]!.id, 'allow')).toBe(true);
        expect(cx.resolvePermission(cx.pendingPermissions()[0]!.id, 'allow')).toBe(true);
        expect(ag.resolvePermission(ag.pendingPermissions()[0]!.id, 'allow')).toBe(true);

        await waitFor(() => !oc.busy && oc.buffer.findByKind('text').some((e) => e.text.includes('echo: NEEDS_PERMISSION')));
        await waitFor(() => !cx.busy && cx.buffer.findByKind('text').some((e) => e.text.includes('echo: NEEDS_PERMISSION')));
        await waitFor(() => !ag.busy && ag.buffer.findByKind('text').some((e) => e.text.includes('ran echo approved')));
        await waitFor(() => !pi.busy && pi.buffer.findByKind('text').some((e) => e.text.includes('echo: DELAYED_TOOL')));
      }
    } finally {
      if (childPa && childPa.exitCode === null) {
        childPa.kill('SIGKILL');
      }
      await b2?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

// ===========================================================================
// 7. OPT-IN REAL-AGENT INTEGRATION TESTS
// ===========================================================================

const RUN_REAL_ALL = process.env.PA_HOLDER_REAL_ENGINES === '1';
const REAL_OPENCODE_BIN = resolveExecutable('opencode');
const REAL_CODEX_BIN = resolveExecutable('codex');
const REAL_PI_BIN = resolveExecutable('pi');
const REAL_AGY_BIN = resolveExecutable('agy');

describe.skipIf(
  !REAL_HOLDER_BIN || !(RUN_REAL_ALL || process.env.PA_HOLDER_REAL_OPENCODE === '1') || !REAL_OPENCODE_BIN,
)('Real pa-holder + real opencode CLI (opt-in PA_HOLDER_REAL_OPENCODE=1)', () => {
  it('reattaches a real held opencode serve process across PA restart on the same PID', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-real-oc-ws-');
    const dataDir = makeTempDir('pa291-real-oc-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      opencodeBin: REAL_OPENCODE_BIN!,
    });
    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'opencode', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;

      await b1.app.close();
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id);
      expect(s2).toBeDefined();
      expect(s2!.pid).toBe(origPid);
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(
  !REAL_HOLDER_BIN || !(RUN_REAL_ALL || process.env.PA_HOLDER_REAL_CODEX === '1') || !REAL_CODEX_BIN,
)('Real pa-holder + real codex app-server (opt-in PA_HOLDER_REAL_CODEX=1)', () => {
  it('reattaches a real held codex app-server process across PA restart on the same PID', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-real-cx-ws-');
    const dataDir = makeTempDir('pa291-real-cx-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      codexBin: REAL_CODEX_BIN!,
    });
    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'codex', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;

      await b1.app.close();
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id);
      expect(s2).toBeDefined();
      expect(s2!.pid).toBe(origPid);
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(
  !REAL_HOLDER_BIN || !(RUN_REAL_ALL || process.env.PA_HOLDER_REAL_PI === '1') || !REAL_PI_BIN,
)('Real pa-holder + real pi RPC (opt-in PA_HOLDER_REAL_PI=1)', () => {
  it('reattaches a real held pi RPC process across PA restart on the same PID', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-real-pi-ws-');
    const dataDir = makeTempDir('pa291-real-pi-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      piBin: REAL_PI_BIN!,
    });
    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'pi', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;

      await b1.app.close();
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id);
      expect(s2).toBeDefined();
      expect(s2!.pid).toBe(origPid);
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(
  !REAL_HOLDER_BIN || !(RUN_REAL_ALL || process.env.PA_HOLDER_REAL_AGY === '1') || !REAL_AGY_BIN,
)('Real pa-holder + real agy ACP (opt-in PA_HOLDER_REAL_AGY=1)', () => {
  it('reattaches a real held agy ACP process across PA restart on the same PID', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa291-real-agy-ws-');
    const dataDir = makeTempDir('pa291-real-agy-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const boot = makeTestAppBuilder({
      ws,
      dataDir,
      dbPath,
      holderSocketPath: holder.socketPath,
      agyBin: REAL_AGY_BIN!,
    });
    let b1: Awaited<ReturnType<typeof boot>> | null = null;
    let b2: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      b1 = await boot();
      const createRes = await b1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(b1.cookie),
        payload: { agent: 'agy', transport: 'structured', cwd: ws },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const created = createRes.json() as { id: string; holderMode: string; pid: number };
      expect(created.holderMode).toBe('held');
      const origPid = created.pid;

      await b1.app.close();
      b1 = null;
      expect(isPidAlive(origPid)).toBe(true);

      b2 = await boot();
      const s2 = b2.context.sessions.get(created.id);
      expect(s2).toBeDefined();
      expect(s2!.pid).toBe(origPid);
    } finally {
      await b1?.app.close().catch(() => undefined);
      await b2?.app.close().catch(() => undefined);
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
