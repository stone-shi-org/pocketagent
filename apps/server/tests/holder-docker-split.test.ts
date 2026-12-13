import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import {
  computeRunnerImageReleasesBehind,
  HolderClient,
} from '../src/holder/index.js';
import { authHeaders, createTestApp, makeWorkspace } from './helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER_SHIM = path.join(REPO_ROOT, 'docker', 'pa-holder-runner.sh');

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

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not present.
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
  timeoutMs = 8_000,
  stepMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  envOverride?: NodeJS.ProcessEnv,
): Promise<RunningHolder> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ds-'));
  const socketPath = path.join(dir, 'holder.sock');
  const child = spawn(
    binPath,
    ['--socket', socketPath, '--log-level', 'debug', ...extraArgs],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(envOverride ? { env: envOverride } : {}),
    },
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
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, socketPath, child, stop };
}

describe('PA-293 runner image release lag calculation', () => {
  it('computes patch, minor, major, prerelease, and up-to-date states cleanly', () => {
    expect(computeRunnerImageReleasesBehind('1.2.3', null)).toBeNull();
    expect(computeRunnerImageReleasesBehind('1.2.3', 'not-a-semver')).toBeNull();
    expect(computeRunnerImageReleasesBehind('1.2.3', '1.2.3')).toBe(0);
    expect(computeRunnerImageReleasesBehind('1.2.3', '1.2.4')).toBe(0);
    expect(computeRunnerImageReleasesBehind('1.2.5', '1.2.2')).toBe(3);
    expect(computeRunnerImageReleasesBehind('1.5.0', '1.2.9')).toBe(3);
    expect(computeRunnerImageReleasesBehind('2.0.0', '1.9.9')).toBe(1);
    expect(computeRunnerImageReleasesBehind('1.2.3', '1.2.3-rc.1')).toBe(1);
  });
});

describe('PA-293 Docker pa-holder-runner shim security and version selection', () => {
  function writeFakeHolder(filePath: string, version: string, selfTestOk = true, mode = 0o700): void {
    const script = [
      '#!/bin/sh',
      'for a in "$@"; do',
      `  if [ "$a" = "--version" ]; then echo "pa-holder ${version} (protocol 1..=3)"; exit 0; fi`,
      `  if [ "$a" = "--self-test" ]; then ${selfTestOk ? 'echo "{\\"ok\\":true}"; exit 0' : 'exit 1'}; fi`,
      'done',
      `echo "EXEC:${version}:$*"`,
    ].join('\n');
    fs.writeFileSync(filePath, script, { mode });
    fs.chmodSync(filePath, mode);
  }

  it('picks newest valid volume binary and rejects symlinks, group/world-writable, and failing self-test', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-shim-'));
    try {
      const sockDir = path.join(tmp, 'run');
      const binDir = path.join(sockDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
      const sockPath = path.join(sockDir, 'holder.sock');

      const imageBin = path.join(tmp, 'image-pa-holder');
      writeFakeHolder(imageBin, '0.2.0', true, 0o755);

      // 1. Empty bin dir -> runs image binary and passes --image-version from POCKETAGENT_BUILD_VERSION.
      const resEmpty = spawnSync('/bin/sh', [RUNNER_SHIM, '--socket', sockPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PA_IMAGE_HOLDER_BIN: imageBin,
          POCKETAGENT_BUILD_VERSION: '1.2.0',
        },
      });
      expect(resEmpty.status).toBe(0);
      expect(resEmpty.stdout).toContain('EXEC:0.2.0:');
      expect(resEmpty.stdout).toContain('--image-version 1.2.0');

      // 2. Plant invalid higher-version candidates: symlink, group-writable, world-writable, broken self-test.
      const validHigher = path.join(binDir, 'pa-holder-0.3.0');
      writeFakeHolder(validHigher, '0.3.0', true, 0o700);

      const badTarget = path.join(tmp, 'outside-holder');
      writeFakeHolder(badTarget, '9.9.9', true, 0o700);
      fs.symlinkSync(badTarget, path.join(binDir, 'pa-holder-9.9.9'));

      writeFakeHolder(path.join(binDir, 'pa-holder-8.8.8'), '8.8.8', true, 0o775); // group-writable
      writeFakeHolder(path.join(binDir, 'pa-holder-7.7.7'), '7.7.7', true, 0o757); // world-writable
      writeFakeHolder(path.join(binDir, 'pa-holder-6.6.6'), '6.6.6', false, 0o700); // self-test fails

      const resPick = spawnSync('/bin/sh', [RUNNER_SHIM, '--socket', sockPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PA_IMAGE_HOLDER_BIN: imageBin,
          POCKETAGENT_BUILD_VERSION: '1.2.0',
        },
      });
      expect(resPick.status).toBe(0);
      expect(resPick.stdout).toContain('EXEC:0.3.0:');
      expect(resPick.stderr).toContain('group- or world-writable');
      expect(resPick.stderr).toContain('--self-test failed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

const describeWithHolder = REAL_HOLDER_BIN ? describe : describe.skip;

describeWithHolder('PA-293 Docker two-container split integration (PTY, volume upgrade, runner probes)', () => {
  it(
    'runs terminal sessions in holder PTY mode with resize and survives server restart on the same PID',
    async () => {
      const holder = await startRealHolder(REAL_HOLDER_BIN!, ['--image-version', '0.1.0']);
      const ws = makeWorkspace();
      const dbPath = path.join(ws.root, 'pa-pty.db');
      const db1 = openDatabase(dbPath);

      const t1 = await createTestApp(
        {
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_BACKEND: 'direct',
          POCKETAGENT_SHELL: '/bin/sh',
          POCKETAGENT_HOLDER_TERMINALS: 'true',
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
          workspace: ws,
          holderOptions: {
            shippedBinPath: null,
            installedBinPath: null,
            serverVersion: '0.4.0',
          },
        },
      );

      let ptyPid = 0;
      let sessionId = '';
      try {
        // Native tmux stays on tmux; container/direct uses holder PTY.
        expect(t1.context.holder.shouldUseForTerminals('tmux', true)).toBe(false);
        expect(t1.context.holder.shouldUseForTerminals('direct', false)).toBe(true);

        const createRes = await t1.app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers: authHeaders(t1.cookie),
          payload: { agent: 'shell', cwd: ws.project, cols: 92, rows: 27 },
        });
        expect(createRes.statusCode).toBe(201);
        const created = createRes.json() as {
          id: string;
          pid: number;
          backend: string;
          holderMode: string;
          holderProcessId: string | null;
        };
        sessionId = created.id;
        ptyPid = created.pid;
        expect(created.backend).toBe('holder');
        expect(created.holderMode).toBe('held');
        expect(created.holderProcessId).toBeTruthy();
        expect(isPidAlive(ptyPid)).toBe(true);

        const sess1 = t1.context.sessions.get(sessionId);
        expect(sess1?.transport).toBe('terminal');
        if (sess1?.transport === 'terminal') {
          sess1.write('echo BEFORE_RESTART_MARKER\n');
          sess1.resize(124, 38);
          sess1.write('stty size\n');
          await waitUntil(() => {
            const out = sess1.buffer.replayAfter(0).data;
            return out.includes('BEFORE_RESTART_MARKER') && out.includes('38 124');
          });
        }

        // Graceful shutdown of server 1 -> detaches holder PTY without killing it!
        await t1.app.close();
        db1.close();
        expect(isPidAlive(ptyPid)).toBe(true);

        // Boot server 2 against the same DB -> recovers held PTY on exact same PID!
        const db2 = openDatabase(dbPath);
        const t2 = await createTestApp(
          {
            POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
            POCKETAGENT_BACKEND: 'direct',
            POCKETAGENT_SHELL: '/bin/sh',
            POCKETAGENT_HOLDER_TERMINALS: 'true',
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
            workspace: ws,
            holderOptions: {
              shippedBinPath: null,
              installedBinPath: null,
              orphanGraceMs: 200,
              serverVersion: '0.4.0',
            },
          },
        );
        try {
          const recovered = t2.context.sessions.get(sessionId);
          expect(recovered).toBeDefined();
          expect(recovered?.status).toBe('running');
          expect(recovered?.pid).toBe(ptyPid);
          expect(t2.context.holder.getOrphanProcessIds()).toEqual([]);

          if (recovered?.transport === 'terminal') {
            // Replay from holder populated buffer across server restart.
            await waitUntil(() => recovered.buffer.replayAfter(0).data.includes('BEFORE_RESTART_MARKER'));
            recovered.write('echo AFTER_RESTART_ALIVE\n');
            await waitUntil(() => recovered.buffer.replayAfter(0).data.includes('AFTER_RESTART_ALIVE'));
          }

          // Wait past orphanGraceMs to confirm the held PTY was NOT reaped as an orphan.
          await new Promise((r) => setTimeout(r, 350));
          expect(isPidAlive(ptyPid)).toBe(true);
        } finally {
          await t2.cleanup();
          db2.close();
        }
      } finally {
        await holder.stop();
        ws.cleanup();
      }
    },
    20_000,
  );

  it(
    'stages holder binary in socket volume, upgrades in place keeping pipe + PTY children, and reports runner image lag',
    async () => {
      const holder = await startRealHolder(REAL_HOLDER_BIN!, [
        '--compat-version',
        '0.1.0',
        '--image-version',
        '0.1.0',
      ]);
      const ws = makeWorkspace();
      try {
        // Spawn one live pipe child and one live PTY child before boot upgrade.
        const c = await HolderClient.connect(holder.socketPath);
        let pipePid = 0;
        let ptyPid = 0;
        let holderPidBefore = 0;
        try {
          const h0 = await c.hello();
          holderPidBefore = h0.pid;
          expect(h0.holderVersion).toBe('0.1.0');
          expect(h0.runnerImageVersion).toBe('0.1.0');

          const p1 = await c.spawn({
            argv: ['/bin/sh', '-c', 'sleep 30'],
            cwd: ws.project,
            mode: 'pipe',
            label: 'external:pipe-child',
          });
          pipePid = p1.pid;

          const p2 = await c.spawn({
            argv: ['/bin/sh', '-c', 'sleep 30'],
            cwd: ws.project,
            mode: 'pty',
            cols: 80,
            rows: 24,
            label: 'external:pty-child',
          });
          ptyPid = p2.pid;
        } finally {
          c.close();
        }

        const t = await createTestApp(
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
            workspace: ws,
            holderOptions: {
              shippedBinPath: REAL_HOLDER_BIN!,
              installedBinPath: null,
              serverVersion: '0.4.0',
            },
          },
        );
        try {
          // Verify binary was staged into `<socketDir>/bin/pa-holder-0.3.0` with mode 0700.
          const stagedPath = path.join(holder.dir, 'bin', 'pa-holder-0.3.0');
          const st = fs.lstatSync(stagedPath);
          expect(st.isFile()).toBe(true);
          expect(st.isSymbolicLink()).toBe(false);
          expect(st.uid).toBe(process.getuid?.());
          expect(st.mode & 0o022).toBe(0);

          // Verify GET /api/hosts reports upgraded holder + runner image 3 releases behind.
          const hostsRes = await t.app.inject({
            method: 'GET',
            url: '/api/hosts',
            headers: authHeaders(t.cookie),
          });
          expect(hostsRes.statusCode).toBe(200);
          const host = (hostsRes.json() as { hosts: Array<{ holder?: Record<string, unknown> }> }).hosts[0]!;
          expect(host.holder?.version).toBe('0.3.0');
          expect(host.holder?.supportsPty).toBe(true);
          expect(host.holder?.runnerImageVersion).toBe('0.1.0');
          expect(host.holder?.runnerImageReleasesBehind).toBe(3);

          // Same holder PID and both children (pipe + PTY) survived!
          const hAfter = await waitForHello(holder.socketPath);
          expect(hAfter.pid).toBe(holderPidBefore);
          expect(isPidAlive(pipePid)).toBe(true);
          expect(isPidAlive(ptyPid)).toBe(true);
        } finally {
          await t.cleanup();
        }
      } finally {
        await holder.stop();
        ws.cleanup();
      }
    },
    20_000,
  );

  it(
    'routes executable resolution, version/auth probes, and claude update through the holder runner',
    async () => {
      const ws = makeWorkspace();
      // Create a runner-only fake `claude` binary under a fake AGENT_IMAGE_HOME layout
      // that is ONLY on the holder's PATH (not on the server process's PATH!).
      const runnerOptHome = path.join(ws.root, 'runner-opt-agents');
      const runnerRealDir = path.join(runnerOptHome, '.local', 'share', 'claude', 'versions', '2.9.9');
      const runnerBinDir = path.join(ws.root, 'runner-usr-local-bin');
      fs.mkdirSync(runnerRealDir, { recursive: true });
      fs.mkdirSync(runnerBinDir, { recursive: true });

      const updateMarker = path.join(ws.root, 'claude-update-ran-in-runner.txt');
      const fakeClaudeReal = path.join(runnerRealDir, 'claude');
      fs.writeFileSync(
        fakeClaudeReal,
        [
          '#!/bin/sh',
          'if [ "${1:-}" = "--version" ]; then echo "2.9.9 (Claude Code)"; exit 0; fi',
          'if [ "${1:-}" = "auth" ] && [ "${2:-}" = "status" ]; then echo \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi',
          `if [ "\${1:-}" = "update" ]; then echo "RUNNER_UPDATE_OK" > "${updateMarker}"; echo "Updated claude in runner"; exit 0; fi`,
          'exit 0',
        ].join('\n'),
        { mode: 0o755 },
      );
      const fakeClaudeLink = path.join(runnerBinDir, 'claude');
      fs.symlinkSync(fakeClaudeReal, fakeClaudeLink);

      // Start pa-holder with isolated HOME + runnerBinDir on its PATH and AGENT_IMAGE_HOME set.
      const runnerHome = path.join(ws.root, 'runner-home');
      fs.mkdirSync(runnerHome, { recursive: true });
      const holder = await startRealHolder(
        REAL_HOLDER_BIN!,
        ['--image-version', '0.1.0'],
        {
          ...process.env,
          HOME: runnerHome,
          PATH: `${runnerBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          AGENT_IMAGE_HOME: runnerOptHome,
        },
      );

      // Server itself uses a bare binary name `claude-runner-only`? Let's use `claude`
      // by ensuring `claude` is linked under runnerBinDir and checking resolvedPath matches runnerBinDir!
      const t = await createTestApp(
        {
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_CLAUDE_BIN: 'claude',
        },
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
          workspace: ws,
          holderOptions: {
            shippedBinPath: null,
            installedBinPath: null,
          },
        },
      );

      try {
        // 1. Executable resolution in GET /api/agents reflects runner's binary (not server's!).
        const listRes = await t.app.inject({
          method: 'GET',
          url: '/api/agents',
          headers: authHeaders(t.cookie),
        });
        expect(listRes.statusCode).toBe(200);
        const agentsBefore = (listRes.json() as { agents: Array<Record<string, unknown>> }).agents;
        const claudeBefore = agentsBefore.find((a) => a.id === 'claude');
        expect(claudeBefore?.available).toBe(true);
        expect(claudeBefore?.resolvedPath).toBe(fakeClaudeLink);
        expect(claudeBefore?.officialInstall).toBe(true);

        // 2. POST /api/agents/refresh runs version & auth probes inside runner!
        const refreshRes = await t.app.inject({
          method: 'POST',
          url: '/api/agents/refresh',
          headers: authHeaders(t.cookie),
        });
        expect(refreshRes.statusCode).toBe(200);
        const agentsAfter = (refreshRes.json() as { agents: Array<Record<string, unknown>> }).agents;
        const claudeAfter = agentsAfter.find((a) => a.id === 'claude');
        expect(claudeAfter?.installedVersion).toBe('2.9.9');
        expect(claudeAfter?.setupState).toBe('ready');

        // 3. POST /api/agents/install (target: 'update') runs `claude update` through the holder!
        const updateRes = await t.app.inject({
          method: 'POST',
          url: '/api/agents/install',
          headers: authHeaders(t.cookie),
          payload: { id: 'claude', target: 'update' },
        });
        expect(updateRes.statusCode).toBe(200);
        await t.context.agentInstall.settle();
        expect(fs.existsSync(updateMarker)).toBe(true);
        expect(fs.readFileSync(updateMarker, 'utf8').trim()).toBe('RUNNER_UPDATE_OK');
      } finally {
        await t.cleanup();
        await holder.stop();
        ws.cleanup();
      }
    },
    20_000,
  );
});
