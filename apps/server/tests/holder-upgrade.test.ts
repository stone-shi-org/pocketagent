import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import {
  checkHolderProtocol,
  compareSemver,
  HolderClient,
  HOLDER_PROTOCOL_MIN_SUPPORTED,
  HOLDER_PROTOCOL_SUPPORTED_RANGE,
  HOLDER_PROTOCOL_VERSION,
  isNewerHolderVersion,
  parseHolderVersionOutput,
  verifyShippedBinaryChecksum,
} from '../src/holder/index.js';
import { findPlannerTool } from '../src/planner/tools.js';
import { authHeaders, createTestApp, makeWorkspace } from './helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FAKE_PI_BIN = path.join(REPO_ROOT, 'apps', 'server', 'tests', 'fixtures', 'fake-pi-rpc.mjs');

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
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not present or not executable.
    }
  }
  return null;
}

const REAL_HOLDER_BIN = resolveRealHolderBinary();

async function waitForHello(socketPath: string, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const client = await HolderClient.connect(socketPath, { timeoutMs: 250 });
      try {
        return await client.hello();
      } finally {
        client.close();
      }
    } catch {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  throw new Error(`Timed out waiting for holder hello on ${socketPath}`);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface RunningHolder {
  dir: string;
  socketPath: string;
  child: ChildProcess;
  stop: () => Promise<void>;
}

async function startRealHolder(
  binPath: string,
  extraArgs: string[] = [],
  existingDir?: string,
): Promise<RunningHolder> {
  const dir = existingDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pa-hu-'));
  const socketPath = path.join(dir, 'h.sock');
  const child = spawn(
    binPath,
    ['--socket', socketPath, '--log-level', 'debug', ...extraArgs],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  await waitForHello(socketPath);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) {
      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      child.kill('SIGTERM');
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3_000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    if (!existingDir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  return { dir, socketPath, child, stop };
}

describe('Session holder upgrade helpers, protocol window, and settings (PA-292)', () => {
  it('compares holder semver versions accurately', () => {
    expect(compareSemver('0.2.0', '0.1.0')).toBe(1);
    expect(compareSemver('0.10.0', '0.2.0')).toBe(1);
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0);
    expect(compareSemver('0.1.9', '0.2.0')).toBe(-1);
    expect(compareSemver('0.2.0', '0.2.0-rc.1')).toBe(1);
    expect(compareSemver('0.2.0-rc.2', '0.2.0-rc.1')).toBe(1);
    expect(compareSemver('invalid', '0.2.0')).toBeNull();

    expect(isNewerHolderVersion('0.2.0', '0.1.0')).toBe(true);
    expect(isNewerHolderVersion('0.2.0', '0.2.0')).toBe(false);
    expect(isNewerHolderVersion('0.1.0', '0.2.0')).toBe(false);
    expect(parseHolderVersionOutput('pa-holder 0.2.0 (protocol 1..=2)\n')).toBe('0.2.0');
  });

  it('supports current protocol version and two previous additive protocol versions', () => {
    expect(HOLDER_PROTOCOL_VERSION).toBe(3);
    expect(HOLDER_PROTOCOL_MIN_SUPPORTED).toBe(1);
    expect(HOLDER_PROTOCOL_SUPPORTED_RANGE).toEqual({ min: 1, max: 3 });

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

    // Hypothetical v4 server supports v2..=v4 (current + two previous).
    const v4Range = { min: 2, max: 4 };
    expect(checkHolderProtocol({ min: 1, max: 1 }, v4Range)).toMatchObject({
      compatible: false,
      reason: 'above_max',
    });
    expect(checkHolderProtocol({ min: 1, max: 2 }, v4Range)).toMatchObject({
      compatible: true,
      negotiatedVersion: 2,
    });
    expect(checkHolderProtocol({ min: 3, max: 3 }, v4Range)).toMatchObject({
      compatible: true,
      negotiatedVersion: 3,
    });
    expect(checkHolderProtocol({ min: 5, max: 6 }, v4Range)).toMatchObject({
      compatible: false,
      reason: 'below_min',
    });
  });

  it('verifies SHA-256 sidecar checksums when present and rejects mismatches', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-sha-'));
    try {
      const bin = path.join(dir, 'pa-holder-test');
      const content = Buffer.from('fake-binary-bytes');
      fs.writeFileSync(bin, content);

      // Without sidecar: passes unverified.
      expect(verifyShippedBinaryChecksum(bin)).toEqual({ ok: true, verified: false });

      // Matching sidecar: passes verified.
      const digest = crypto.createHash('sha256').update(content).digest('hex');
      fs.writeFileSync(`${bin}.sha256`, `${digest}  pa-holder-test\n`);
      expect(verifyShippedBinaryChecksum(bin)).toEqual({ ok: true, verified: true });

      // Tampered binary: fails with mismatch.
      fs.writeFileSync(bin, Buffer.from('tampered-bytes'));
      const bad = verifyShippedBinaryChecksum(bin);
      expect(bad.ok).toBe(false);
      expect(bad.error).toContain('SHA-256 mismatch');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces upgradeHolderAutomatically setting default, persistence, audit log, and MCP/planner refusal', async () => {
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
      // Default on.
      const getRes = await t.app.inject({
        method: 'GET',
        url: '/api/settings',
        headers: authHeaders(t.cookie),
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().settings.upgradeHolderAutomatically).toBe(true);

      // Human PATCH works and audits.
      const patchRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t.cookie),
        payload: { upgradeHolderAutomatically: false },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().settings.upgradeHolderAutomatically).toBe(false);
      expect(logOutput).toContain('session holder auto-upgrade switch changed');

      // MCP principal is refused with 403.
      const mcpPrincipal = t.context.mcpTokens.mint('test-mcp-upgrade-guard', [
        'read',
        'sessions',
        'admin',
      ]);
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
        {
          id: mcpPrincipal.id,
          label: 'test-mcp-upgrade-guard',
          scopes: ['read', 'sessions', 'admin'],
          mintedByHubId: null,
        },
        'PATCH',
        '/api/settings',
        { upgradeHolderAutomatically: true },
      );
      expect(mcpPatch.status).toBe(403);
      expect(mcpPatch.body.error?.code).toBe('forbidden');

      // Planner `update_settings` tool refuses to change it.
      const updateTool = findPlannerTool('update_settings');
      expect(updateTool).toBeDefined();
      const refusal = await updateTool!.execute(
        {
          config: t.context.config,
          db: t.context.db,
          sessions: t.context.sessions,
          customClaudeProviders: t.context.customClaudeProviders,
        } as any,
        { settings: { upgradeHolderAutomatically: true } },
      );
      expect(refusal).toContain('Refusing: upgradeHolderAutomatically');
    } finally {
      await t.cleanup();
    }
  });
});

describe.skipIf(!REAL_HOLDER_BIN)('Real pa-holder automatic in-place upgrade and fallbacks (PA-292)', () => {
  it('automatically upgrades pa-holder in place on boot with live pipe children (same PIDs, no lost output, PA reattaches)', async () => {
    const holder = await startRealHolder(REAL_HOLDER_BIN!, ['--compat-version', '0.1.9']);
    const ws = makeWorkspace();
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa292-db-'));
    const dbPath = path.join(dbDir, 'pa.db');

    let t1: Awaited<ReturnType<typeof createTestApp>> | null = null;
    let t2: Awaited<ReturnType<typeof createTestApp>> | null = null;
    try {
      const helloBefore = await waitForHello(holder.socketPath);
      expect(helloBefore.holderVersion).toBe('0.1.9');
      const holderPidBefore = helloBefore.pid;

      // 1. Spawn a standalone pipe child in the holder to verify raw pipe output & stdin across execve.
      const rawClient = await HolderClient.connect(holder.socketPath);
      let rawId = '';
      let rawPid = 0;
      try {
        await rawClient.hello();
        const spawned = await rawClient.spawn({
          argv: [
            '/bin/sh',
            '-c',
            'echo BEFORE_UPGRADE_PIPE_OUT; read line; echo AFTER_UPGRADE_PIPE_GOT:$line',
          ],
          cwd: '/tmp',
          label: 'test:raw-pipe-child',
        });
        rawId = spawned.id;
        rawPid = spawned.pid;
        await waitUntil(async () => {
          const list = await rawClient.list();
          return list.some((p) => p.id === rawId && p.seq >= 1 && !p.exited);
        });
      } finally {
        rawClient.close();
      }

      // 2. Boot PA #1 (without triggering upgrade yet) and start a live held `pi` session.
      const db1 = openDatabase(dbPath);
      t1 = await createTestApp(
        {
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_WORKSPACE_ROOTS: ws.root,
          POCKETAGENT_PI_BIN: FAKE_PI_BIN,
        },
        db1,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          holderOptions: {
            shippedBinPath: null,
            installedBinPath: null,
            orphanGraceMs: 60_000,
          },
        },
      );

      const createRes = await t1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(t1.cookie),
        payload: { agent: 'pi', cwd: ws.project, transport: 'structured' },
      });
      expect(createRes.statusCode).toBe(201);
      const sessionId = createRes.json().id as string;
      const piPidBefore = createRes.json().pid as number;
      expect(createRes.json().holderMode).toBe('held');
      expect(piPidBefore).toBeGreaterThan(0);

      // Run one prompt on PA #1 so the pi session is initialized and active.
      const piSession1 = t1.context.sessions.get(sessionId) as unknown as {
        prompt: (text: string) => void;
        busy: boolean;
        buffer: { findByKind: (kind: string) => Array<{ text?: string }> };
      };
      piSession1.prompt('before-upgrade');
      await waitUntil(
        () =>
          !piSession1.busy &&
          piSession1.buffer.findByKind('text').some((e) => e.text?.includes('echo: before-upgrade')),
      );

      // Shut down PA #1 (detaches cleanly; holder keeps both raw pipe child and pi child alive).
      await t1.app.close();
      db1.close();
      t1 = null;

      // 3. Boot PA #2 pointing at the shipped 0.2.0 binary -> triggers automatic in-place upgrade!
      const db2 = openDatabase(dbPath);
      t2 = await createTestApp(
        {
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_WORKSPACE_ROOTS: ws.root,
          POCKETAGENT_PI_BIN: FAKE_PI_BIN,
        },
        db2,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          holderOptions: {
            shippedBinPath: REAL_HOLDER_BIN!,
            installedBinPath: null,
            orphanGraceMs: 60_000,
          },
        },
      );

      // Verify holder upgraded in place on the EXACT SAME holder PID!
      const helloAfter = await waitForHello(holder.socketPath);
      expect(helloAfter.pid).toBe(holderPidBefore);
      expect(helloAfter.holderVersion).toBe('0.3.0');
      expect(helloAfter.lastUpgrade).not.toBeNull();
      expect(helloAfter.lastUpgrade?.fromVersion).toBe('0.1.9');
      expect(helloAfter.lastUpgrade?.toVersion).toBe('0.3.0');
      expect(helloAfter.lastUpgrade?.processesKept).toBe(2);

      // Verify GET /api/hosts surfaces the last upgrade record.
      const hostsRes = await t2.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t2.cookie),
      });
      expect(hostsRes.statusCode).toBe(200);
      const holderStatus = hostsRes.json().hosts[0].holder;
      expect(holderStatus.version).toBe('0.3.0');
      expect(holderStatus.upgrade).toMatchObject({
        shippedVersion: '0.3.0',
        pending: false,
        pendingState: null,
        lastUpgrade: {
          fromVersion: '0.1.9',
          toVersion: '0.3.0',
          processesKept: 2,
          method: 'in_place',
        },
      });

      // Verify PA #2 reattached to the live `pi` session on the EXACT SAME child PID!
      const reattachedPi = t2.context.sessions.get(sessionId);
      expect(reattachedPi).toBeDefined();
      expect(reattachedPi?.status).toBe('running');
      expect(reattachedPi?.pid).toBe(piPidBefore);

      // Verify we can still send a new prompt to the reattached `pi` session!
      const piSession2 = reattachedPi as unknown as {
        prompt: (text: string) => void;
        busy: boolean;
        buffer: { findByKind: (kind: string) => Array<{ text?: string }> };
      };
      piSession2.prompt('after-upgrade');
      await waitUntil(
        () =>
          !piSession2.busy &&
          piSession2.buffer.findByKind('text').some((e) => e.text?.includes('echo: after-upgrade')),
      );
      expect(t2.context.sessions.get(sessionId)?.pid).toBe(piPidBefore);

      // Verify raw pipe child kept the EXACT SAME PID, lost zero pre-upgrade output, and still accepts stdin!
      const verifyClient = await HolderClient.connect(holder.socketPath);
      try {
        await verifyClient.hello();
        let output = '';
        let exited = false;
        verifyClient.onEvent((ev) => {
          if (ev.event === 'output' && ev.id === rawId) {
            output += ev.data.toString('utf8');
          } else if (ev.event === 'exit' && ev.id === rawId) {
            exited = true;
          }
        });
        const attach = await verifyClient.attach(rawId, 0);
        expect(attach.pid).toBe(rawPid);
        await waitUntil(() => output.includes('BEFORE_UPGRADE_PIPE_OUT'));
        await verifyClient.write(rawId, 'STILL_WORKS\n');
        await waitUntil(() => exited && output.includes('AFTER_UPGRADE_PIPE_GOT:STILL_WORKS'));
      } finally {
        verifyClient.close();
      }

      await t2.app.close();
      db2.close();
      t2 = null;
    } finally {
      if (t1) await t1.cleanup();
      if (t2) await t2.cleanup();
      await holder.stop();
      ws.cleanup();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('refuses upgrade on --self-test failure, leaves old holder and live children running, and reports why', async () => {
    const holder = await startRealHolder(REAL_HOLDER_BIN!, ['--compat-version', '0.1.9']);
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa292-badbin-'));
    const badBin = path.join(fakeDir, 'pa-holder-broken');
    fs.writeFileSync(
      badBin,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "pa-holder 0.3.0 (protocol 1..=2)"; exit 0; fi',
        'echo "simulated self-test failure" >&2',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.chmodSync(badBin, 0o755);

    let t: Awaited<ReturnType<typeof createTestApp>> | null = null;
    try {
      const helloBefore = await waitForHello(holder.socketPath);
      const client = await HolderClient.connect(holder.socketPath);
      let childId = '';
      let childPid = 0;
      try {
        await client.hello();
        const spawned = await client.spawn({
          argv: ['/bin/sh', '-c', 'sleep 30'],
          cwd: '/tmp',
          label: 'test:stays-alive',
        });
        childId = spawned.id;
        childPid = spawned.pid;
      } finally {
        client.close();
      }

      t = await createTestApp(
        { POCKETAGENT_HOLDER_SOCKET: holder.socketPath },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          holderOptions: {
            shippedBinPath: badBin,
            installedBinPath: null,
            orphanGraceMs: 60_000,
          },
        },
      );

      // Old holder stayed running on the exact same PID with child intact.
      const helloAfter = await waitForHello(holder.socketPath);
      expect(helloAfter.pid).toBe(helloBefore.pid);
      expect(helloAfter.holderVersion).toBe('0.1.9');

      const procs = await t.context.holder.listProcesses();
      expect(procs.some((p) => p.id === childId && p.pid === childPid && !p.exited)).toBe(true);

      // Settings / /api/hosts explains why upgrade was refused.
      const hostsRes = await t.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t.cookie),
      });
      const upgrade = hostsRes.json().hosts[0].holder.upgrade;
      expect(upgrade.shippedVersion).toBe('0.3.0');
      expect(upgrade.pending).toBe(true);
      expect(upgrade.pendingState).toBe('refused');
      expect(upgrade.pendingReason).toContain('simulated self-test failure');
    } finally {
      if (t) await t.cleanup();
      await holder.stop();
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  it('falls back to idle-restart when in-place upgrade is unavailable (protocol v1), shows pending until idle, and upgrades once idle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa292-idle-'));
    let activeHolder = await startRealHolder(
      REAL_HOLDER_BIN!,
      ['--compat-protocol-max', '1', '--compat-version', '0.1.0'],
      dir,
    );

    let t: Awaited<ReturnType<typeof createTestApp>> | null = null;
    try {
      // Spawn a live child in the v1 holder so it is NOT idle at boot.
      const c1 = await HolderClient.connect(activeHolder.socketPath);
      let childId = '';
      let childPid = 0;
      try {
        const h = await c1.hello();
        expect(h.protocol).toEqual({ min: 1, max: 1 });
        expect(h.supportsInPlaceUpgrade).toBe(false);
        const s = await c1.spawn({
          argv: ['/bin/sh', '-c', 'sleep 30'],
          cwd: '/tmp',
          label: 'test:blocks-idle',
        });
        childId = s.id;
        childPid = s.pid;
      } finally {
        c1.close();
      }

      let supervisorRestarts = 0;
      t = await createTestApp(
        { POCKETAGENT_HOLDER_SOCKET: activeHolder.socketPath },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          holderOptions: {
            shippedBinPath: REAL_HOLDER_BIN!,
            installedBinPath: null,
            idlePollIntervalMs: 50,
            orphanGraceMs: 60_000,
            idleRestartHolder: async () => {
              supervisorRestarts += 1;
              await activeHolder.stop();
              activeHolder = await startRealHolder(REAL_HOLDER_BIN!, [], dir);
              return { restarted: true };
            },
          },
        },
      );

      // While child is alive: upgrade must NOT kill it; UI status shows pending until idle!
      const hostsPending = await t.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t.cookie),
      });
      const pendingStatus = hostsPending.json().hosts[0].holder;
      expect(pendingStatus.version).toBe('0.1.0');
      expect(pendingStatus.upgrade.pending).toBe(true);
      expect(pendingStatus.upgrade.pendingState).toBe('pending_until_idle');
      expect(pendingStatus.upgrade.pendingReason.toLowerCase()).toContain(
        'holder upgrade pending until idle',
      );
      expect(supervisorRestarts).toBe(0);

      // Child is still alive untouched!
      const procsBefore = await t.context.holder.listProcesses();
      expect(procsBefore.some((p) => p.id === childId && p.pid === childPid && !p.exited)).toBe(true);

      // Terminate the child so holder becomes idle -> idle watcher restarts holder onto 0.2.0!
      await t.context.holder.signalProcess(childId, 'SIGKILL');

      await waitUntil(() => {
        const status = t!.context.holder.getStatus();
        return (
          status.version === '0.3.0' &&
          status.upgrade?.pending === false &&
          status.upgrade?.lastUpgrade?.method === 'idle_restart'
        );
      }, 6_000);

      expect(supervisorRestarts).toBe(1);
      const hostsAfter = await t.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t.cookie),
      });
      const finalHolder = hostsAfter.json().hosts[0].holder;
      expect(finalHolder.version).toBe('0.3.0');
      expect(finalHolder.upgrade).toMatchObject({
        shippedVersion: '0.3.0',
        pending: false,
        pendingState: null,
        lastUpgrade: {
          fromVersion: '0.1.0',
          toVersion: '0.3.0',
          processesKept: 0,
          method: 'idle_restart',
        },
      });
    } finally {
      if (t) await t.cleanup();
      await activeHolder.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips automatic upgrade when Upgrade holder automatically is off and explains why pending', async () => {
    const holder = await startRealHolder(REAL_HOLDER_BIN!, ['--compat-version', '0.1.9']);
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa292-off-'));
    const dbPath = path.join(dbDir, 'pa.db');

    let t1: Awaited<ReturnType<typeof createTestApp>> | null = null;
    let t2: Awaited<ReturnType<typeof createTestApp>> | null = null;
    try {
      const db1 = openDatabase(dbPath);
      t1 = await createTestApp(
        { POCKETAGENT_HOLDER_SOCKET: holder.socketPath },
        db1,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { holderOptions: { shippedBinPath: null, installedBinPath: null } },
      );

      // Turn off automatic holder upgrades.
      const patch = await t1.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t1.cookie),
        payload: { upgradeHolderAutomatically: false },
      });
      expect(patch.statusCode).toBe(200);
      await t1.app.close();
      db1.close();
      t1 = null;

      // Reboot PA with newer shipped binary: must NOT auto-upgrade while setting is off.
      const db2 = openDatabase(dbPath);
      t2 = await createTestApp(
        { POCKETAGENT_HOLDER_SOCKET: holder.socketPath },
        db2,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { holderOptions: { shippedBinPath: REAL_HOLDER_BIN!, installedBinPath: null } },
      );

      const hosts = await t2.app.inject({
        method: 'GET',
        url: '/api/hosts',
        headers: authHeaders(t2.cookie),
      });
      const h = hosts.json().hosts[0].holder;
      expect(h.version).toBe('0.1.9');
      expect(h.upgrade.pending).toBe(true);
      expect(h.upgrade.pendingState).toBe('disabled');
      expect(h.upgrade.pendingReason).toContain('disabled');

      await t2.app.close();
      db2.close();
      t2 = null;
    } finally {
      if (t1) await t1.cleanup();
      if (t2) await t2.cleanup();
      await holder.stop();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('falls back affected held sessions to PA-199 when holder starts empty after a failed state import', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa292-impfail-'));
    const ws = makeWorkspace();
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa292-impfail-db-'));
    const dbPath = path.join(dbDir, 'pa.db');

    let holder = await startRealHolder(REAL_HOLDER_BIN!, [], dir);
    let t1: Awaited<ReturnType<typeof createTestApp>> | null = null;
    let t2: Awaited<ReturnType<typeof createTestApp>> | null = null;

    try {
      const db1 = openDatabase(dbPath);
      t1 = await createTestApp(
        {
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_WORKSPACE_ROOTS: ws.root,
          POCKETAGENT_PI_BIN: FAKE_PI_BIN,
        },
        db1,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { holderOptions: { shippedBinPath: null, installedBinPath: null } },
      );

      const createRes = await t1.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(t1.cookie),
        payload: { agent: 'pi', cwd: ws.project, transport: 'structured' },
      });
      expect(createRes.statusCode).toBe(201);
      const sessionId = createRes.json().id as string;
      const oldPid = createRes.json().pid as number;

      // Start an active turn and shut down PA #1 mid-turn so PA-199 has a preserved turn to resume.
      (t1.context.sessions.get(sessionId) as unknown as { prompt: (text: string) => void }).prompt(
        'SLOW',
      );
      await waitUntil(() => t1!.context.sessions.get(sessionId)?.busy === true);

      await t1.app.close();
      db1.close();
      t1 = null;

      // Simulate new holder coming up empty after a failed handoff state import:
      // stop old holder and start fresh holder on the same socket (0 processes).
      await holder.stop();
      holder = await startRealHolder(REAL_HOLDER_BIN!, [], dir);

      const db2 = openDatabase(dbPath);
      t2 = await createTestApp(
        {
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_WORKSPACE_ROOTS: ws.root,
          POCKETAGENT_PI_BIN: FAKE_PI_BIN,
        },
        db2,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          durableTurnSpacingMs: 0,
          holderOptions: { shippedBinPath: null, installedBinPath: null },
        },
      );

      // PA #2 could not reattach the lost holder process, so PA-199 recovered the
      // session by launching a fresh process with a new PID!
      await waitUntil(() => {
        const s = t2!.context.sessions.get(sessionId);
        return s !== undefined && s.status === 'running' && s.pid !== null && s.pid !== oldPid;
      }, 6_000);

      const recovered = t2.context.sessions.get(sessionId);
      expect(recovered?.status).toBe('running');
      expect(recovered?.pid).not.toBe(oldPid);

      await t2.app.close();
      db2.close();
      t2 = null;
    } finally {
      if (t1) await t1.cleanup();
      if (t2) await t2.cleanup();
      await holder.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      ws.cleanup();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
