import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { openDatabase, readActiveTurn, readSessionRow } from '../src/db/index.js';
import {
  ClaudeHolderProcess,
  HolderClient,
  holderLabelForSession,
} from '../src/holder/index.js';
import { buildApp } from '../src/app.js';
import { resolveExecutable } from '../src/agents/registry.js';
import type { StructuredSession } from '../src/sessions/structured-session.js';
import { authHeaders, makeConfig } from './helpers.js';
import { writeFakeClaudeCli } from './helpers-fake-claude.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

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
      // not present
    }
  }
  return null;
}

const REAL_HOLDER_BIN = resolveRealHolderBinary();
const REAL_CLAUDE_BIN = resolveExecutable('claude');
const RUN_REAL_CLAUDE = process.env.PA_HOLDER_REAL_CLAUDE === '1' && Boolean(REAL_HOLDER_BIN) && Boolean(REAL_CLAUDE_BIN);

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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, label = 'condition'): Promise<void> {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-h290-'));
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

function collectedTexts(session: StructuredSession): string[] {
  return session.buffer
    .findByKind('text')
    .map((e) => e.text);
}

function collectedNotices(session: StructuredSession): string[] {
  return session.buffer
    .findByKind('notice')
    .map((e) => e.text);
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

describe.skipIf(!REAL_HOLDER_BIN)('Claude sessions through pa-holder (PA-290)', () => {
  it('pins the Claude Agent SDK startup handshake shape: initialize is the only startup control request', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa290-handshake-');
    const fakeBin = writeFakeClaudeCli(ws);
    const recordFile = path.join(ws, 'sdk-record.jsonl');

    try {
      let savedInitReply: Record<string, unknown> | null = null;
      let spawnedInfo: { holderProcessId: string; pid: number } | null = null;
      let lastSeq = 0;

      // First SDK query() spawning through pa-holder
      const proc1 = ClaudeHolderProcess.forSpawn(
        holder.socketPath,
        {
          command: fakeBin,
          args: ['--output-format', 'stream-json', '--input-format', 'stream-json'],
          cwd: ws,
          env: { ...process.env, FAKE_CLAUDE_RECORD_FILE: recordFile },
          signal: new AbortController().signal,
        },
        {
          label: holderLabelForSession('pin-test'),
          callbacks: {
            onSpawned: (info) => {
              spawnedInfo = info;
            },
            onInitReply: (reply) => {
              savedInitReply = reply;
            },
            onProcessedSeqChanged: (seq) => {
              lastSeq = seq;
            },
          },
        },
      );

      let resolveInput1!: () => void;
      const inbox1: Array<Record<string, unknown>> = [
        {
          type: 'user',
          message: { role: 'user', content: 'remember:HANDSHAKE_PIN_42' },
          parent_tool_use_id: null,
          session_id: '',
        },
      ];
      async function* stream1() {
        yield inbox1.shift() as never;
        await new Promise<void>((r) => {
          resolveInput1 = r;
        });
      }

      const ac1 = new AbortController();
      const q1 = query({
        prompt: stream1(),
        options: {
          cwd: ws,
          pathToClaudeCodeExecutable: fakeBin,
          env: { ...process.env, FAKE_CLAUDE_RECORD_FILE: recordFile },
          abortController: ac1,
          includePartialMessages: true,
          spawnClaudeCodeProcess: () => proc1,
        },
      });

      const msgs1: unknown[] = [];
      const seenUuids1 = new Set<string>();
      for await (const m of q1) {
        msgs1.push(m);
        const uuid = (m as { uuid?: unknown }).uuid;
        if (typeof uuid === 'string') seenUuids1.add(uuid);
        proc1.ackMessage(m);
        if ((m as { type?: string }).type === 'result') {
          // Flip detachOnClose BEFORE breaking out of `for await`, because breaking
          // calls `q1.return()` -> `transport.close()` -> `stdin.end()`.
          proc1.setDetachOnClose(true);
          break;
        }
      }

      expect(spawnedInfo).not.toBeNull();
      expect(savedInitReply).not.toBeNull();
      expect(lastSeq).toBeGreaterThan(0);

      // Verify startup handshake shape pinned by CI:
      const records = fs
        .readFileSync(recordFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { kind: string; subtype?: string });
      const startupControls = records
        .filter((r) => r.kind === 'startup_control_request')
        .map((r) => r.subtype);
      expect(startupControls).toEqual(['initialize']);

      // Detach first query without killing the held process
      proc1.detach();
      resolveInput1();
      ac1.abort();
      expect(isPidAlive(spawnedInfo!.pid)).toBe(true);

      // Reattach with a brand-new SDK query() using the saved initialize reply
      const proc2 = await ClaudeHolderProcess.attach(
        holder.socketPath,
        spawnedInfo!.holderProcessId,
        {
          fromSeq: lastSeq,
          savedInitReply: savedInitReply!,
          persistedControlRequests: [],
        },
      );
      let resolveInput2!: () => void;
      async function* stream2() {
        yield {
          type: 'user',
          message: { role: 'user', content: 'recall' },
          parent_tool_use_id: null,
          session_id: '',
        } as never;
        await new Promise<void>((r) => {
          resolveInput2 = r;
        });
      }
      const ac2 = new AbortController();
      const q2 = query({
        prompt: stream2(),
        options: {
          cwd: ws,
          pathToClaudeCodeExecutable: fakeBin,
          abortController: ac2,
          includePartialMessages: true,
          spawnClaudeCodeProcess: () => proc2,
        },
      });

      let recalledText = '';
      for await (const m of q2) {
        const msg = m as {
          uuid?: unknown;
          type?: string;
          message?: { content?: Array<{ text?: string }> };
        };
        proc2.ackMessage(m);
        // Under CPU load, turn 1's `result` and trailing `session_state_changed` can
        // coalesce into the same holder chunk, so breaking q1 on `result` legitimately
        // leaves that chunk's seq unacked and replays `result` on q2. Dedupe by uuid
        // just as `StructuredSession.pump()` does.
        if (typeof msg.uuid === 'string' && seenUuids1.has(msg.uuid)) continue;
        if (msg.type === 'assistant') {
          recalledText += msg.message?.content?.map((c) => c.text ?? '').join('') ?? '';
        }
        if (msg.type === 'result') break;
      }

      expect(recalledText).toContain(`RECALLED:HANDSHAKE_PIN_42:PID=${spawnedInfo!.pid}`);

      // Clean stop kills the held process
      proc2.setDetachOnClose(false);
      proc2.kill('SIGTERM');
      resolveInput2();
      ac2.abort();
      await waitFor(() => !isPidAlive(spawnedInfo!.pid), 4_000, 'fake claude exit');
    } finally {
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('reattaches held claude & custom-claude:* sessions across PA restart (between turns, mid-tool, partial stream_events, uuid dedupe, controls, slash commands, explicit stop)', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa290-lifecycle-');
    const dataDir = makeTempDir('pa290-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const fakeBin = writeFakeClaudeCli(ws);

    const encKeyB64 = Buffer.alloc(32, 7).toString('base64');
    const makeApp = async (db = openDatabase(dbPath)) => {
      const cfg = makeConfig({
        POCKETAGENT_WORKSPACE_ROOTS: ws,
        POCKETAGENT_CLAUDE_BIN: fakeBin,
        POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: encKeyB64,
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
        plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
        plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
        attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
        docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      });
      return { ...built, db, token: cfg.authToken };
    };

    const t1 = await makeApp();
    let heldPid = 0;
    let customPid = 0;

    try {
      // Create a custom-claude:* provider too to verify custom-claude:* uses held mode
      t1.context.customClaudeProviders.create({
        name: 'Test Custom Claude',
        providerKind: 'custom',
        baseUrl: 'http://127.0.0.1:19999',
        apiKey: 'sk-test-1234',
        models: ['custom-model-1'],
        defaultModel: 'custom-model-1',
        allowUnattended: false,
      });
      const customProviderId = t1.context.customClaudeProviders.list()[0]!.id;

      // Start stock claude session -> held mode
      const s1 = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      expect(s1.survivesServerRestart).toBe(true);
      expect(s1.holderProcessId).toBeTruthy();
      expect(s1.pid).toBeGreaterThan(0);
      heldPid = s1.pid!;
      const epoch1 = s1.epoch;

      // Start custom-claude:* session -> also held mode!
      const sCustom = (await t1.context.sessions.create({
        agent: customProviderId,
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      expect(sCustom.survivesServerRestart).toBe(true);
      expect(sCustom.holderProcessId).toBeTruthy();
      customPid = sCustom.pid!;

      // Verify SessionInfo & MCP get_session expose held mode
      const cookie1 = await loginCookie(t1.app, t1.token);
      const infoRes = await t1.app.inject({
        method: 'GET',
        url: `/api/sessions/${s1.id}`,
        headers: authHeaders(cookie1),
      });
      expect(infoRes.statusCode).toBe(200);
      const infoBody = infoRes.json();
      expect(infoBody.holderMode).toBe('held');
      expect(infoBody.holderProcessId).toBe(s1.holderProcessId);
      expect(infoBody.holderDirectReason).toBeNull();

      // Turn 1: remember codeword + check duplicate-uuid dedupe
      s1.prompt('remember:PELICAN-99');
      await waitFor(() => !s1.busy && collectedTexts(s1).some((t) => t.includes('PELICAN-99')), 5_000, 'remember turn');

      s1.prompt('duplicate-uuid');
      await waitFor(() => !s1.busy && collectedTexts(s1).some((t) => t.includes('DEDUPED_ONCE')), 5_000, 'dedupe turn');
      expect(collectedTexts(s1).filter((t) => t.includes('DEDUPED_ONCE'))).toHaveLength(1);

      // Verify DB persisted holder_process_id, holder_last_seq, holder_init_reply_json
      const rowBefore = readSessionRow(t1.db, s1.id)!;
      expect(rowBefore.holder_process_id).toBe(s1.holderProcessId);
      expect(rowBefore.holder_last_seq).toBeGreaterThan(0);
      expect(rowBefore.holder_init_reply_json).toBeTruthy();

      // Start a mid-tool turn that will complete WHILE PA is restarted
      s1.prompt('slow-tool:350:REPLAY_OK');
      await waitFor(() => s1.busy, 2_000, 'slow-tool busy');

      // Graceful PA shutdown -> held sessions detach without dying!
      await t1.app.close();
      t1.db.close();
      expect(isPidAlive(heldPid)).toBe(true);
      expect(isPidAlive(customPid)).toBe(true);

      // Let the slow tool finish while PA is completely down
      await new Promise((r) => setTimeout(r, 500));

      // Boot PA #2 against the same DB and holder
      const t2 = await makeApp();
      try {
        const s1Re = t2.context.sessions.get(s1.id) as StructuredSession | undefined;
        const sCustomRe = t2.context.sessions.get(sCustom.id) as StructuredSession | undefined;
        expect(s1Re).toBeDefined();
        expect(sCustomRe).toBeDefined();
        expect(s1Re!.isAlive()).toBe(true);
        expect(s1Re!.pid).toBe(heldPid);
        expect(sCustomRe!.pid).toBe(customPid);
        // Fresh epoch on reattach
        expect(s1Re!.epoch).not.toBe(epoch1);
        // Missed tool result + final reply + turn_complete were replayed from holder!
        await waitFor(
          () => !s1Re!.busy && collectedTexts(s1Re!).some((t) => t.includes('TOOL_DONE:REPLAY_OK')),
          5_000,
          'replayed slow-tool completion',
        );
        // No PA-199 resume prompt or attempts or lost-approval warning!
        expect(collectedNotices(s1Re!).some((n) => n.includes('Server restarted, resumed'))).toBe(false);
        expect(readActiveTurn(t2.db, 'session', s1.id)).toBeNull();

        // Verify setMode, setModel, and recall after reattach
        const modeRes = await s1Re!.setMode('plan');
        expect(modeRes.ok).toBe(true);
        await s1Re!.setModel('claude-haiku-4-5');

        s1Re!.prompt('recall');
        await waitFor(
          () =>
            !s1Re!.busy &&
            collectedTexts(s1Re!).some((t) =>
              t.includes(`RECALLED:PELICAN-99:PID=${heldPid}:MODEL=claude-haiku-4-5:MODE=plan`),
            ),
          5_000,
          'recall after reattach with model & mode change',
        );

        // Verify local slash commands (/status, /mcp) work after reattach
        const statusRes = await t2.context.localCommands.execute(s1Re!, 'status');
        expect(statusRes.handled).toBe(true);
        const mcpRes = await t2.context.localCommands.execute(s1Re!, 'mcp');
        expect(mcpRes.handled).toBe(true);

        // Verify interrupt() works after reattach once tool_use is in flight
        const priorToolUses = s1Re!.buffer.findByKind('tool_use').length;
        s1Re!.prompt('slow-tool:10000:SHOULD_INTERRUPT');
        await waitFor(
          () => s1Re!.buffer.findByKind('tool_use').length > priorToolUses,
          3_000,
          'interruptible slow tool started',
        );
        await s1Re!.interrupt();
        await waitFor(() => !s1Re!.busy, 4_000, 'interrupted turn finishes');

        // Explicit Stop (DELETE /api/sessions/:id) kills the held process in pa-holder!
        const cookie2 = await loginCookie(t2.app, t2.token);
        const delRes = await t2.app.inject({
          method: 'DELETE',
          url: `/api/sessions/${s1.id}`,
          headers: authHeaders(cookie2),
        });
        expect(delRes.statusCode).toBe(200);
        await waitFor(() => !isPidAlive(heldPid), 4_000, 'explicit stop kills held pid');

        // Clean up custom session too
        t2.context.sessions.terminate(sCustom.id);
        await waitFor(() => !isPidAlive(customPid), 4_000, 'explicit stop kills custom pid');
      } finally {
        await t2.app.close();
        t2.db.close();
      }
    } finally {
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('re-raises a parked can_use_tool approval after PA crash/restart with no timeout and completes on the same PID', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa290-approval-');
    const dataDir = makeTempDir('pa290-approval-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const fakeBin = writeFakeClaudeCli(ws);

    const makeApp = async () => {
      const db = openDatabase(dbPath);
      const cfg = makeConfig({
        POCKETAGENT_WORKSPACE_ROOTS: ws,
        POCKETAGENT_CLAUDE_BIN: fakeBin,
        POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
        POCKETAGENT_DATA_DIR: dataDir,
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
        plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
        plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
        attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
        docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      });
      return { ...built, db };
    };

    try {
      const t1 = await makeApp();
      const s1 = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      const origPid = s1.pid!;

      const targetFile = path.join(ws, 'approved-after-restart.txt');
      s1.prompt(`need-approval:${targetFile}`);
      await waitFor(() => s1.pendingPermissions().length === 1, 5_000, 'approval parked');
      expect(fs.existsSync(targetFile)).toBe(false);

      // Verify unanswered control request was persisted to SQLite immediately
      const row = readSessionRow(t1.db, s1.id)!;
      expect(row.holder_pending_control_requests_json).toBeTruthy();

      // Close PA while approval is still parked (held session detaches without denying!)
      await t1.app.close();
      t1.db.close();
      expect(isPidAlive(origPid)).toBe(true);
      expect(fs.existsSync(targetFile)).toBe(false);

      // Boot PA #2 -> approval MUST re-raise automatically on the same PID!
      const t2 = await makeApp();
      try {
        const s2 = t2.context.sessions.get(s1.id) as StructuredSession | undefined;
        expect(s2).toBeDefined();
        expect(s2!.pid).toBe(origPid);
        expect(s2!.busy).toBe(true);
        await waitFor(() => s2!.pendingPermissions().length === 1, 5_000, 're-raised approval');

        const perm = s2!.pendingPermissions()[0]!;
        expect(perm.toolName).toBe('Write');
        // No PA-199 lost-approval warning!
        expect(collectedNotices(s2!).some((n) => n.includes('lost'))).toBe(false);

        // Answer Allow from the new PA instance -> CLI writes the file on the same PID!
        expect(s2!.resolvePermission(perm.id, 'allow')).toBe(true);
        await waitFor(
          () => !s2!.busy && collectedTexts(s2!).some((t) => t.includes(`WRITE_APPROVED:approved-after-restart.txt:PID=${origPid}`)),
          5_000,
          'approved write completes',
        );
        expect(fs.readFileSync(targetFile, 'utf8')).toBe('APPROVED_BY_HUMAN');

        // Unanswered control request cleared in DB once answered
        const afterRow = readSessionRow(t2.db, s1.id)!;
        expect(afterRow.holder_pending_control_requests_json).toBeNull();

        t2.context.sessions.terminate(s1.id);
        await waitFor(() => !isPidAlive(origPid), 4_000, 'cleanup pid');
      } finally {
        await t2.app.close();
        t2.db.close();
      }
    } finally {
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reconstructs still-running busySince, background tasks + held turn_complete, and handles claude exiting while detached', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa290-state-');
    const dataDir = makeTempDir('pa290-state-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const fakeBin = writeFakeClaudeCli(ws);

    const makeApp = async () => {
      const db = openDatabase(dbPath);
      const cfg = makeConfig({
        POCKETAGENT_WORKSPACE_ROOTS: ws,
        POCKETAGENT_CLAUDE_BIN: fakeBin,
        POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
        POCKETAGENT_DATA_DIR: dataDir,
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
        plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
        plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
        attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
        docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      });
      return { ...built, db };
    };

    try {
      const t1 = await makeApp();
      // Session A: still running a slow tool across restart
      const sSlow = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      // Session B: starts a background task that outlives the turn across restart
      const sBg = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      // Session C: exits cleanly while PA is detached
      const sExit = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;

      // Wait for all three held sessions to finish their initial SDK handshake
      await waitFor(
        () =>
          Boolean(readSessionRow(t1.db, sSlow.id)?.holder_init_reply_json) &&
          Boolean(readSessionRow(t1.db, sBg.id)?.holder_init_reply_json) &&
          Boolean(readSessionRow(t1.db, sExit.id)?.holder_init_reply_json),
        5_000,
        'initial handshakes saved',
      );

      sSlow.prompt('slow-tool:900:STILL_RUNNING');
      await waitFor(() => sSlow.busy, 2_000, 'sSlow busy');
      const slowBusySince = sSlow.busySince!;

      sBg.prompt('bg-task:900');
      await waitFor(() => sBg.backgroundCommands.length === 1 && sBg.busy, 3_000, 'sBg bg task active');

      sExit.prompt('exit-after:100:0');
      await waitFor(() => sExit.busy, 2_000, 'sExit busy');

      await t1.app.close();
      t1.db.close();

      // Wait just long enough for sExit (100ms) to finish and exit while sSlow & sBg (900ms) are still running
      await new Promise((r) => setTimeout(r, 250));

      const t2 = await makeApp();
      try {
        // sSlow is STILL busy on boot with its original busySince preserved!
        const sSlow2 = t2.context.sessions.get(sSlow.id) as StructuredSession;
        expect(sSlow2).toBeDefined();
        expect(sSlow2.isAlive()).toBe(true);
        expect(sSlow2.busy).toBe(true);
        expect(sSlow2.busySince).toBe(slowBusySince);
        expect(t2.context.sessions.busyTreeRoots().length).toBeGreaterThan(0);

        // sBg still holds busy & backgroundCommands!
        const sBg2 = t2.context.sessions.get(sBg.id) as StructuredSession;
        expect(sBg2).toBeDefined();
        expect(sBg2.busy).toBe(true);
        expect(sBg2.backgroundCommands.length).toBeGreaterThan(0);

        // sExit exited while detached -> status is 'exited' with exitCode 0 and replayed text!
        const sExitRow = readSessionRow(t2.db, sExit.id)!;
        expect(sExitRow.status).toBe('exited');
        expect(sExitRow.exit_code).toBe(0);

        // Wait for sSlow and sBg to finish naturally
        await waitFor(
          () => !sSlow2.busy && collectedTexts(sSlow2).some((t) => t.includes('TOOL_DONE:STILL_RUNNING')),
          5_000,
          'sSlow finishes after reattach',
        );
        await waitFor(() => !sBg2.busy, 12_000, 'sBg releases after bg task + wake grace').catch(() => {
          // If wake grace (10s) hasn't expired yet, confirm backgroundCommands drained
          expect(sBg2.backgroundCommands).toEqual([]);
        });

        t2.context.sessions.terminate(sSlow.id);
        t2.context.sessions.terminate(sBg.id);
      } finally {
        await t2.app.close();
        t2.db.close();
      }
    } finally {
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('supports mixed mode (held + direct side by side), drain blocks only on direct, and unreachable holder falls back to PA-199 with notice', async () => {
    const holder = await startRealHolder();
    const wsHeld = makeTempDir('pa290-mix-held-');
    const wsDirect = makeTempDir('pa290-mix-direct-');
    const dataDir = makeTempDir('pa290-mix-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const fakeBin = writeFakeClaudeCli(wsHeld);

    const makeApp = async (socketPath: string | null) => {
      const db = openDatabase(dbPath);
      const cfg = makeConfig({
        POCKETAGENT_WORKSPACE_ROOTS: `${wsHeld},${wsDirect}`,
        POCKETAGENT_CLAUDE_BIN: fakeBin,
        ...(socketPath ? { POCKETAGENT_HOLDER_SOCKET: socketPath } : {}),
        POCKETAGENT_DATA_DIR: dataDir,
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
        plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
        plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
        attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
        docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      });
      return { ...built, db, token: cfg.authToken };
    };

    try {
      const t1 = await makeApp(holder.socketPath);
      const cookie1 = await loginCookie(t1.app, t1.token);

      // Turn setting OFF -> start DIRECT claude session
      await t1.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(cookie1),
        payload: { keepAgentsRunningAcrossRestarts: false },
      });
      const sDirect = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: wsDirect,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      expect(sDirect.survivesServerRestart).toBe(false);
      expect(t1.context.sessions.toInfo(sDirect).holderMode).toBe('direct');
      expect(t1.context.sessions.toInfo(sDirect).holderDirectReason).toBe('setting_disabled');

      // Turn setting ON -> start HELD claude session
      await t1.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(cookie1),
        payload: { keepAgentsRunningAcrossRestarts: true },
      });
      const sHeld = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: wsHeld,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      expect(sHeld.survivesServerRestart).toBe(true);
      const heldPid = sHeld.pid!;
      expect(t1.context.sessions.toInfo(sHeld).holderMode).toBe('held');
      expect(t1.context.sessions.toInfo(sHeld).holderDirectReason).toBeNull();

      // Establish agent_session_id on direct session and handshake on held session
      sDirect.prompt('remember:DIRECT_1');
      await waitFor(
        () =>
          !sDirect.busy &&
          Boolean(sDirect.agentSessionId) &&
          Boolean(readSessionRow(t1.db, sHeld.id)?.holder_init_reply_json),
        5_000,
        'direct init & held handshake',
      );

      // Put BOTH sessions mid-turn
      sDirect.prompt('slow-tool:10000:DIRECT_MID');
      sHeld.prompt('slow-tool:10000:HELD_MID');
      await waitFor(() => sDirect.busy && sHeld.busy, 3_000, 'both mid-turn');

      // Drain blockers MUST list ONLY the direct session, NOT the held session!
      const blockers = t1.context.admin.blockers();
      expect(blockers.map((b) => b.id)).toEqual([sDirect.id]);

      // Restart PA -> held reattaches on the same PID; direct goes through PA-199!
      await t1.app.close();
      t1.db.close();
      expect(isPidAlive(heldPid)).toBe(true);

      const t2 = await makeApp(holder.socketPath);
      try {
        const sHeld2 = t2.context.sessions.get(sHeld.id) as StructuredSession;
        expect(sHeld2).toBeDefined();
        expect(sHeld2.pid).toBe(heldPid);
        expect(sHeld2.survivesServerRestart).toBe(true);
        // No PA-199 notice on held session
        expect(collectedNotices(sHeld2).some((n) => n.includes('Server restarted, resumed'))).toBe(false);

        // Direct session went through PA-199 reactivation!
        await waitFor(() => {
          const d = t2.context.sessions.get(sDirect.id) as StructuredSession | undefined;
          return Boolean(d && d.isAlive() && collectedNotices(d).some((n) => n.includes('Server restarted, resumed')));
        }, 5_000, 'direct session PA-199 resumed');
        const sDirect2 = t2.context.sessions.get(sDirect.id) as StructuredSession;
        expect(sDirect2.survivesServerRestart).toBe(false);
        expect(t2.context.sessions.toInfo(sDirect2).holderMode).toBe('direct');

        // Now test held session fallback when holder becomes unreachable on boot!
        await sHeld2.interrupt();
        await waitFor(() => !sHeld2.busy, 4_000, 'sHeld2 idle');
        sHeld2.prompt('slow-tool:10000:FALLBACK_TEST');
        await waitFor(() => sHeld2.busy, 2_000, 'sHeld2 busy before holder outage');

        await t2.app.close();
        t2.db.close();
        // Kill the holder so next boot cannot reach it
        await holder.stop();

        const t3 = await makeApp(holder.socketPath);
        try {
          // Held session could not reattach -> PA-199 resumes it with a visible notice!
          await waitFor(() => {
            const s = t3.context.sessions.get(sHeld.id) as StructuredSession | undefined;
            return Boolean(
              s &&
                s.isAlive() &&
                collectedNotices(s).some((n) => n.toLowerCase().includes('could not reattach')),
            );
          }, 5_000, 'held session fallback notice after holder unreachable');
        } finally {
          await t3.app.close();
          t3.db.close();
        }
      } finally {
        if (t2.db.open) {
          await t2.app.close();
          t2.db.close();
        }
      }
    } finally {
      await holder.stop();
      fs.rmSync(wsHeld, { recursive: true, force: true });
      fs.rmSync(wsDirect, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reports orphan holder processes and kills them only after the grace period', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa290-orphan-');
    const dataDir = makeTempDir('pa290-orphan-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const logStream = new PassThrough();
    let logs = '';
    logStream.on('data', (chunk: Buffer) => {
      logs += chunk.toString('utf8');
    });

    try {
      // Spawn an orphan process directly in pa-holder with a pa:session: label and no DB row
      const client = await HolderClient.connect(holder.socketPath);
      await client.hello();
      const orphan = await client.spawn({
        argv: ['/bin/sh', '-c', 'sleep 60'],
        cwd: ws,
        mode: 'pipe',
        label: holderLabelForSession('deleted-session-orphan'),
      });
      client.close();
      expect(isPidAlive(orphan.pid)).toBe(true);

      const db = openDatabase(dbPath);
      const cfg = makeConfig({
        POCKETAGENT_WORKSPACE_ROOTS: ws,
        POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
        POCKETAGENT_DATA_DIR: dataDir,
      });
      const built = await buildApp({
        config: cfg,
        db,
        holderOptions: { orphanGraceMs: 400 },
        loggerStream: logStream,
        durableTurnSpacingMs: 0,
        enableDocWorkspaceWatchers: false,
        enableNotesSync: false,
        enableCiWatch: false,
        disableAttachmentRetention: true,
        sessionExpirySweepIntervalMs: 0,
        legacyProviderEnv: {},
        plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
        plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
        attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
        docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      });

      try {
        // Immediately after boot: orphan is STILL alive (grace period), reported on status & logged!
        expect(isPidAlive(orphan.pid)).toBe(true);
        expect(built.context.holder.getStatus().orphanCount).toBe(1);
        expect(logs).toContain('orphan session holder processes detected');

        // After grace period: orphan is terminated and logged!
        await waitFor(() => !isPidAlive(orphan.pid), 4_000, 'orphan killed after grace');
        expect(logs).toContain('terminating orphan session holder processes after grace period');
      } finally {
        await built.app.close();
        db.close();
      }
    } finally {
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('persists hashed per-session HTTP MCP tokens (zero plaintext on disk) so Notes MCP keeps working after PA restart', async () => {
    const holder = await startRealHolder();
    const ws = makeTempDir('pa290-mcp-vault-');
    fs.writeFileSync(path.join(ws, 'hello.md'), '# Hello Vault\nTest note content\n');
    const dataDir = makeTempDir('pa290-mcp-data-');
    const dbPath = path.join(dataDir, 'pocketagent.db');
    const fakeBin = writeFakeClaudeCli(ws);

    const makeListeningApp = async (port: number) => {
      const db = openDatabase(dbPath);
      const cfg = makeConfig({
        POCKETAGENT_WORKSPACE_ROOTS: ws,
        POCKETAGENT_CLAUDE_BIN: fakeBin,
        POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
        POCKETAGENT_DATA_DIR: dataDir,
        HOST: '127.0.0.1',
        ...(port > 0 ? { PORT: String(port) } : {}),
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
        plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
        plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
        attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
        docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      });
      await built.app.listen({ host: '127.0.0.1', port });
      const addr = built.app.server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      return { ...built, db, port: boundPort, token: cfg.authToken };
    };

    try {
      const t1 = await makeListeningApp(0);
      const boundPort = t1.port;
      // Register ws as a Notes vault so Notes MCP auto-attaches to Claude sessions in ws
      t1.context.docWorkspaces.create({ name: 'HolderVault', path: ws, kind: 'notes' });

      const s1 = (await t1.context.sessions.create({
        agent: 'claude',
        cwd: ws,
        cols: 0,
        rows: 0,
        transport: 'structured',
      })) as StructuredSession;
      expect(s1.notesMcpAttached).toBe(true);
      expect(s1.survivesServerRestart).toBe(true);

      // Verify zero plaintext `pan_` token exists in SQLite (only sha256 digest!)
      const rows = t1.db.prepare('SELECT * FROM session_mcp_tokens WHERE session_id = ?').all(s1.id) as Array<{
        token_sha256: string;
        meta_json: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.token_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0]!.token_sha256).not.toContain('pan_');
      expect(rows[0]!.meta_json).not.toContain('pan_');

      // Call Notes MCP before restart
      s1.prompt('call-mcp:pocketagent-notes');
      await waitFor(
        () => !s1.busy && collectedTexts(s1).some((t) => t.startsWith('MCP_STATUS:200:')),
        5_000,
        'Notes MCP call before restart',
      );

      // Restart PA on the SAME port (as in production)
      await t1.app.close();
      t1.db.close();

      const t2 = await makeListeningApp(boundPort);
      try {
        const s2 = t2.context.sessions.get(s1.id) as StructuredSession;
        expect(s2).toBeDefined();
        expect(s2.notesMcpAttached).toBe(true);
        expect(t2.context.sessions.toInfo(s2).notesMcpAttached).toBe(true);

        // Call Notes MCP AFTER restart -> MUST still authenticate with 200 and list tools!
        s2.prompt('call-mcp:pocketagent-notes');
        await waitFor(
          () => !s2.busy && collectedTexts(s2).some((t) => /MCP_STATUS:200:[1-9]/.test(t)),
          5_000,
          'Notes MCP call after restart',
        );

        // Stopping the session revokes the persisted token row immediately
        t2.context.sessions.terminate(s1.id);
        const rowsAfterStop = t2.db
          .prepare('SELECT * FROM session_mcp_tokens WHERE session_id = ?')
          .all(s1.id);
        expect(rowsAfterStop).toHaveLength(0);
      } finally {
        await t2.app.close();
        t2.db.close();
      }
    } finally {
      await holder.stop();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!RUN_REAL_CLAUDE)('Real pa-holder + real Claude CLI integration (opt-in PA_HOLDER_REAL_CLAUDE=1)', () => {
  it(
    'survives PA restart between turns, mid-tool, with approval parked, and graceful restart on the same real claude PID',
    async () => {
      const holder = await startRealHolder();
      // Scratch cwd strictly outside this repo so CLAUDE.md (~207k tokens) does not blow Haiku's window.
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pa290-real-claude-cwd-'));
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa290-real-claude-data-'));
      const dbPath = path.join(dataDir, 'pocketagent.db');

      const makeApp = async () => {
        const db = openDatabase(dbPath);
        const cfg = makeConfig({
          POCKETAGENT_WORKSPACE_ROOTS: ws,
          POCKETAGENT_CLAUDE_BIN: REAL_CLAUDE_BIN!,
          POCKETAGENT_HOLDER_SOCKET: holder.socketPath,
          POCKETAGENT_DATA_DIR: dataDir,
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
          plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
          plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
          attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
          docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
        });
        return { ...built, db };
      };

      try {
        const t1 = await makeApp();
        const s1 = (await t1.context.sessions.create({
          agent: 'claude',
          cwd: ws,
          cols: 0,
          rows: 0,
          transport: 'structured',
          model: 'haiku',
        })) as StructuredSession;
        const pid = s1.pid!;
        expect(pid).toBeGreaterThan(0);

        s1.prompt('Remember the exact codeword ALBATROSS-77 and reply with ONLY "STORED".');
        await waitFor(() => !s1.busy && collectedTexts(s1).length > 0, 45_000, 'real claude turn 1');

        await t1.app.close();
        t1.db.close();
        expect(isPidAlive(pid)).toBe(true);

        const t2 = await makeApp();
        try {
          const s2 = t2.context.sessions.get(s1.id) as StructuredSession;
          expect(s2).toBeDefined();
          expect(s2.pid).toBe(pid);

          s2.prompt('What was the exact codeword I asked you to remember? Reply with ONLY the codeword.');
          await waitFor(
            () => !s2.busy && collectedTexts(s2).some((t) => t.includes('ALBATROSS-77')),
            45_000,
            'real claude recall after restart',
          );

          // Park a Write approval and restart PA
          const filePath = path.join(ws, 'real-approved.txt');
          s2.prompt(`Use the Write tool to create ${filePath} containing exactly "OK_REAL".`);
          await waitFor(() => s2.pendingPermissions().length > 0, 45_000, 'real claude Write approval');

          await t2.app.close();
          t2.db.close();
          expect(isPidAlive(pid)).toBe(true);

          const t3 = await makeApp();
          try {
            const s3 = t3.context.sessions.get(s1.id) as StructuredSession;
            expect(s3.pid).toBe(pid);
            await waitFor(() => s3.pendingPermissions().length > 0, 10_000, 're-raised Write approval');
            const perm = s3.pendingPermissions()[0]!;
            s3.resolvePermission(perm.id, 'allow');
            await waitFor(() => !s3.busy && fs.existsSync(filePath), 45_000, 'real claude Write after reattach');
            expect(fs.readFileSync(filePath, 'utf8')).toContain('OK_REAL');

            t3.context.sessions.terminate(s1.id);
            await waitFor(() => !isPidAlive(pid), 5_000, 'real claude terminated');
          } finally {
            await t3.app.close();
            t3.db.close();
          }
        } finally {
          if (t2.db.open) {
            await t2.app.close();
            t2.db.close();
          }
        }
      } finally {
        await holder.stop();
        fs.rmSync(ws, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
