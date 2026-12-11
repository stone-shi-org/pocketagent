import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  JIRA_SAMPLE_PAYLOAD,
  PROTOCOL_VERSION,
  RestartRequest,
  type PushPayload,
  type ServerMessage,
} from '@pocketagent/protocol';
import { encryptSecret } from '@pocketagent/node-kit';
import {
  deleteActiveTurn,
  insertCronRun,
  insertPlannerMailboxMessage,
  insertQueuedPrompt,
  openDatabase,
  readActiveTurn,
  readAllActiveTurns,
  readAllPlannerMailboxForChat,
  readAllPlannerTimers,
  readAllSubagentWatches,
  readCronRun,
  readMcpOwnedWork,
  readQueuedPrompts,
  readSessionRow,
  readWebhook,
  readWebhookDelivery,
  upsertActiveTurn,
  upsertPlannerTimer,
  upsertSubagentWatch,
  writeSetting,
  type Db,
} from '../src/db/index.js';
import {
  PLANNER_LAST_MODEL_ID_KEY,
  insertPlannerModel,
  insertPlannerProvider,
  insertPlannerQueuedPrompt,
  readPlannerQueuedPrompts,
} from '../src/planner/store.js';
import {
  CODING_SESSION_LOST_APPROVAL_NOTICE,
  CODING_SESSION_RESUME_PROMPT,
  MAX_DURABLE_TURN_ATTEMPTS,
  PLANNER_CHAT_RESUME_PROMPT,
  REPEATED_INTERRUPT_REASON,
} from '../src/runs/durable-turns.js';
import { treeRootOf } from '../src/git/worktree-paths.js';
import { DEFAULT_MAX_QUEUED_PER_KEY, RunQueue } from '../src/runs/queue.js';
import { PlannerChatError } from '../src/planner/chats.js';
import { SessionError } from '../src/sessions/manager.js';
import { TelegramBridge } from '../src/telegram/bridge.js';
import { authHeaders, createTestApp, sleep, waitFor, type TestApp } from './helpers.js';

const AGY_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-agy.mjs',
);

// ---------------------------------------------------------------------------
// Controllable Claude Agent SDK mock
// ---------------------------------------------------------------------------

interface SdkCallRecord {
  agentSessionId: string;
  options: Record<string, unknown>;
  prompts: string[];
  setModels: string[];
  flagSettings: Record<string, unknown>[];
  /** Call to complete the currently hanging turn (if any). */
  release: (opts?: { isError?: boolean; text?: string }) => void;
}

type SdkTurnMode = 'hang' | 'complete' | 'park-approval' | 'park-question' | 'hold-bg-command';

let sdkCallSeq = 0;
let sdkHangMode: SdkTurnMode = 'complete';
let sdkCallRecords: SdkCallRecord[] = [];
/** Optional per-call override: returns turn mode for `(callIndex, options, promptIndex)`. */
let sdkModeForCall:
  | ((callIndex: number, options: Record<string, unknown>, promptIndex: number) => SdkTurnMode)
  | null = null;

function extractPromptText(msg: unknown): string {
  if (!msg || typeof msg !== 'object') return '';
  const m = msg as { message?: { content?: unknown } };
  const content = m.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('');
  }
  return '';
}

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt, options = {} }: { prompt: AsyncIterable<unknown>; options?: Record<string, unknown> }) => {
    const callIdx = sdkCallRecords.length;
    const agentSessionId =
      typeof options.resume === 'string' && options.resume
        ? options.resume
        : `claude-conv-${++sdkCallSeq}`;
    let pendingResolver: ((val: { isError?: boolean; text?: string }) => void) | null = null;
    let aborted = false;

    const record: SdkCallRecord = {
      agentSessionId,
      options: { ...options },
      prompts: [],
      setModels: [],
      flagSettings: [],
      release: (res = {}) => {
        const fn = pendingResolver;
        pendingResolver = null;
        fn?.(res);
      },
    };
    sdkCallRecords.push(record);

    const abortController = options.abortController as AbortController | undefined;
    abortController?.signal.addEventListener('abort', () => {
      aborted = true;
      const fn = pendingResolver;
      pendingResolver = null;
      fn?.({ isError: false });
    });

    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: agentSessionId };
        for await (const msg of prompt) {
          if (aborted) return;
          const text = extractPromptText(msg);
          const promptIdx = record.prompts.length;
          record.prompts.push(text);
          const mode = sdkModeForCall ? sdkModeForCall(callIdx, options, promptIdx) : sdkHangMode;
          let outcome: { isError?: boolean; text?: string } = { isError: false };
          if (mode === 'park-approval' || mode === 'park-question') {
            const canUseTool = options.canUseTool as
              | ((
                  toolName: string,
                  input: Record<string, unknown>,
                  opts: { signal: AbortSignal },
                ) => Promise<unknown>)
              | undefined;
            if (canUseTool && abortController) {
              const toolName = mode === 'park-question' ? 'AskUserQuestion' : 'Bash';
              const input =
                mode === 'park-question'
                  ? {
                      questions: [
                        {
                          question: 'Proceed with migration?',
                          header: 'Confirm',
                          options: [
                            { label: 'Yes', description: 'Run now' },
                            { label: 'No', description: 'Abort' },
                          ],
                          multiSelect: false,
                        },
                      ],
                    }
                  : { command: 'rm -rf /tmp/pa-test' };
              await canUseTool(toolName, input, { signal: abortController.signal }).catch(
                () => undefined,
              );
            }
            if (aborted) return;
          } else if (mode === 'hold-bg-command') {
            yield {
              type: 'system',
              subtype: 'background_tasks_changed',
              tasks: [
                {
                  task_id: 'bg-dev-1',
                  task_type: 'local_bash',
                  description: 'npm run dev',
                },
              ],
            };
          } else if (mode === 'hang') {
            outcome = await new Promise<{ isError?: boolean; text?: string }>((resolve) => {
              if (aborted) return resolve({ isError: false });
              pendingResolver = resolve;
            });
            if (aborted) return;
          }
          yield {
            type: 'assistant',
            message: {
              id: `msg_${callIdx}_${record.prompts.length}`,
              content: [{ type: 'text', text: outcome.text ?? `Reply to: ${text.slice(0, 60)}` }],
            },
          };
          yield {
            type: 'result',
            subtype: outcome.isError ? 'error_during_execution' : 'success',
            is_error: outcome.isError === true,
            num_turns: 1,
            duration_ms: 5,
            total_cost_usd: 0,
            usage: { input_tokens: 10, output_tokens: 10 },
          };
        }
      },
      interrupt: async () => {
        aborted = true;
        record.release();
      },
      setPermissionMode: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setModel: async (m: string) => {
        record.setModels.push(m);
      },
      applyFlagSettings: async (settings: Record<string, unknown>) => {
        record.flagSettings.push(settings);
      },
    };
  },
}));

// ---------------------------------------------------------------------------
// Fake Planner LLM helpers
// ---------------------------------------------------------------------------

function sseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function textReply(content: string): Response {
  return sseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
}

function toolCallReply(name: string, args: Record<string, unknown>, callId = 'call_1'): Response {
  return sseResponse([
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: callId, function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    }),
  ]);
}

function hangingFetch(onStarted?: (body: unknown) => void): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    onStarted?.(parsed);
    await new Promise<void>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      signal?.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true },
      );
    });
    return textReply('never reached');
  }) as unknown as typeof fetch;
}

// ---------------------------------------------------------------------------
// Shared restart harness (graceful `app.close()` AND SIGKILL snapshot)
// ---------------------------------------------------------------------------

interface SharedEnv {
  tmpDir: string;
  dbPath: string;
  workspace: { root: string; project: string };
  apps: TestApp[];
  dbs: Db[];
  boot: (opts?: {
    dbPath?: string;
    configOverrides?: Record<string, string>;
    plannerLlmFetch?: typeof fetch;
    telegramFetch?: typeof fetch;
    geminiFetch?: typeof fetch;
    loggerLines?: Record<string, unknown>[];
    durableTurnSpacingMs?: number;
  }) => Promise<TestApp>;
  /**
   * Simulates SIGKILL: checkpoints WAL and copies the SQLite file WITHOUT
   * calling `app.close()`, so zero shutdown hooks run on the snapshot DB.
   */
  sigkillSnapshot: (sourceDb: Db) => string;
  cleanup: () => Promise<void>;
}

function makeSharedEnv(): SharedEnv {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-durable-')));
  const dbPath = path.join(tmpDir, 'pocketagent.db');
  const wsRoot = path.join(tmpDir, 'ws');
  const project = path.join(wsRoot, 'project');
  fs.mkdirSync(project, { recursive: true });

  const apps: TestApp[] = [];
  const dbs: Db[] = [];
  let snapshotSeq = 0;

  return {
    tmpDir,
    dbPath,
    workspace: { root: wsRoot, project },
    apps,
    dbs,
    async boot(opts = {}) {
      const targetDbPath = opts.dbPath ?? dbPath;
      const db = openDatabase(targetDbPath);
      dbs.push(db);
      let loggerStream: Writable | undefined;
      if (opts.loggerLines) {
        const lines = opts.loggerLines;
        loggerStream = new Writable({
          write(chunk, _enc, cb) {
            for (const raw of chunk.toString('utf8').split('\n')) {
              const trimmed = raw.trim();
              if (!trimmed) continue;
              try {
                lines.push(JSON.parse(trimmed) as Record<string, unknown>);
              } catch {
                // ignore non-JSON
              }
            }
            cb();
          },
        });
      }
      const t = await createTestApp(
        {
          ...(opts.loggerLines ? { LOG_LEVEL: 'info' } : {}),
          ...opts.configOverrides,
        },
        db,
        undefined,
        undefined,
        opts.plannerLlmFetch,
        opts.telegramFetch,
        undefined,
        loggerStream,
        opts.geminiFetch,
        undefined,
        undefined,
        {
          workspace: { root: wsRoot, project },
          durableTurnSpacingMs: opts.durableTurnSpacingMs ?? 0,
        },
      );
      apps.push(t);
      return t;
    },
    sigkillSnapshot(sourceDb: Db) {
      sourceDb.pragma('wal_checkpoint(TRUNCATE)');
      const snapPath = path.join(tmpDir, `crash-${++snapshotSeq}.db`);
      fs.copyFileSync(sourceDb.name, snapPath);
      return snapPath;
    },
    async cleanup() {
      for (const t of apps.splice(0)) {
        try {
          await t.cleanup();
        } catch {
          // already closed
        }
      }
      for (const db of dbs.splice(0)) {
        try {
          if (db.open) db.close();
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const ENC_KEY = crypto.randomBytes(32).toString('base64');

async function configurePlannerLlm(t: TestApp): Promise<void> {
  const res = await t.app.inject({
    method: 'PATCH',
    url: '/api/planner/settings',
    headers: authHeaders(t.cookie),
    payload: { baseUrl: 'https://api.example.com' },
  });
  expect(res.statusCode).toBe(200);
}

const sign = (secret: string, body: string): string =>
  `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PA-199: Durable turns & restart recovery', () => {
  let env: SharedEnv;

  beforeEach(() => {
    sdkCallSeq = 0;
    sdkHangMode = 'complete';
    sdkCallRecords = [];
    sdkModeForCall = null;
    env = makeSharedEnv();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await env.cleanup();
  });

  it('re-activates an interrupted Claude session in place under the same id with a fresh epoch after graceful restart AND SIGKILL, restoring model/effort/skipPermissions/Fleet MCP', async () => {
    for (const mode of ['graceful', 'sigkill'] as const) {
      await env.cleanup();
      sdkCallRecords = [];
      sdkHangMode = 'hang';
      sdkModeForCall = null;
      env = makeSharedEnv();

      const t1 = await env.boot({
        configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      });
      t1.context.fleetMcp.set('https://hub.example.test/mcp', 'phm_testtoken12345678901234567890');

      const created = await t1.context.sessions.create({
        agent: 'claude',
        cwd: t1.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Fix auth bug',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        skipPermissions: true,
        attachFleetMcp: true,
      });
      const sessionId = created.id;
      const oldEpoch = created.epoch;
      await waitFor(() => created.agentSessionId !== null);
      const oldConvId = created.agentSessionId!;

      // Start a mid-turn prompt that hangs
      t1.context.sessions.setPendingTurnContext(sessionId, { origin: 'human' });
      expect((created as { prompt: (s: string) => boolean }).prompt('Implement feature X')).toBe(true);
      await waitFor(() => readActiveTurn(t1.db, 'session', sessionId) !== null);
      expect(sdkCallRecords).toHaveLength(1);

      let bootDbPath = env.dbPath;
      if (mode === 'graceful') {
        await t1.app.close();
        // Graceful shutdown must leave status='interrupted' (not 'killed') and active_turns intact
        const checkDb = openDatabase(env.dbPath);
        try {
          expect(readSessionRow(checkDb, sessionId)?.status).toBe('interrupted');
          expect(readActiveTurn(checkDb, 'session', sessionId)).not.toBeNull();
        } finally {
          checkDb.close();
        }
      } else {
        bootDbPath = env.sigkillSnapshot(t1.db);
      }

      // Now boot server #2 where the resumed turn completes cleanly IN PLACE under `sessionId`
      sdkHangMode = 'complete';
      const logs: Record<string, unknown>[] = [];
      const t2 = await env.boot({
        dbPath: bootDbPath,
        configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
        loggerLines: logs,
      });

      await waitFor(() => sdkCallRecords.length >= 2);
      const reactivated = t2.context.sessions.get(sessionId);
      expect(reactivated?.transport).toBe('structured');
      expect(reactivated?.isAlive()).toBe(true);
      expect(reactivated?.epoch).toBeTruthy();
      expect(reactivated?.epoch).not.toBe(oldEpoch);
      expect(readSessionRow(t2.db, sessionId)?.status).toBe('running');

      // Verify HTTP GET /api/sessions/:id reports the reactivated live session in place
      const resLive = await t2.app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionId}`,
        headers: authHeaders(t2.cookie),
      });
      expect(resLive.statusCode).toBe(200);
      expect(resLive.json().id).toBe(sessionId);
      expect(resLive.json().status).toBe('running');
      expect(resLive.json().resuming).toBeUndefined();

      // Verify SDK received resume + model + effort + skipPermissions + Fleet MCP + background-work prompt
      const resumedCall = sdkCallRecords[1]!;
      expect(resumedCall.options.resume).toBe(oldConvId);
      expect(resumedCall.options.forkSession).not.toBe(true);
      expect(resumedCall.setModels).toContain('claude-sonnet-4-6');
      expect(resumedCall.flagSettings).toContainEqual(expect.objectContaining({ effortLevel: 'high' }));
      expect(resumedCall.options.permissionMode).toBe('bypassPermissions');
      expect(resumedCall.options.mcpServers).toBeDefined();
      expect(resumedCall.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
      expect(resumedCall.prompts[0]).toContain('Background commands you started');

      // Verify visible transcript notice on the reactivated session
      await waitFor(() => readActiveTurn(t2.db, 'session', sessionId) === null);
      const events = (
        reactivated as {
          buffer: { replayAfter: (s: number) => { events: Array<{ event: { kind: string; text?: string } }> } };
        }
      ).buffer
        .replayAfter(0)
        .events.map((e) => e.event);
      expect(
        events.some((e) => e.kind === 'notice' && e.text === 'Server restarted, resumed (attempt 1).'),
      ).toBe(true);

      // Verify structured log line emitted with ids/origin/attempt and NEVER prompt text
      const logLine = logs.find((l) => l.msg === 're-activated interrupted turn');
      expect(logLine).toBeDefined();
      expect(logLine?.kind).toBe('session');
      expect(logLine?.sessionId).toBe(sessionId);
      expect(logLine?.origin).toBe('human');
      expect(logLine?.attempt).toBe(1);
      expect(JSON.stringify(logs)).not.toContain('Implement feature X');
      expect(JSON.stringify(logs)).not.toContain('Background commands you started');
    }
  });

  it('resumes without Fleet MCP and emits a warning notice when Fleet MCP became unavailable at boot (Design Review #6)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
    });
    t1.context.fleetMcp.set('https://hub.example.test/mcp', 'phm_testtoken12345678901234567890');

    const created = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Fleet task',
      attachFleetMcp: true,
    });
    await waitFor(() => created.agentSessionId !== null);
    (created as { prompt: (s: string) => boolean }).prompt('work');
    await waitFor(() => readActiveTurn(t1.db, 'session', created.id) !== null);
    await t1.app.close();

    // Boot #2 WITHOUT POCKETAGENT_SETTINGS_ENC_KEY -> Fleet MCP is unavailable
    sdkHangMode = 'complete';
    const t2 = await env.boot();
    await waitFor(() => sdkCallRecords.length >= 2);
    expect(sdkCallRecords[1]!.options.mcpServers).toBeUndefined();
    const reactivated = t2.context.sessions.get(created.id)!;
    expect(reactivated.isAlive()).toBe(true);
    const events = (
      reactivated as {
        buffer: { replayAfter: (s: number) => { events: Array<{ event: { kind: string; level?: string; text?: string } }> } };
      }
    ).buffer
      .replayAfter(0)
      .events.map((e) => e.event);
    expect(
      events.some(
        (e) =>
          e.kind === 'notice' &&
          e.level === 'warn' &&
          e.text?.includes('Fleet MCP was attached before the restart'),
      ),
    ).toBe(true);
  });

  it('resumes an agy session with its mode restored and never escalates bypassedBySettings to --dangerously-skip-permissions (Design Review #6)', async () => {
    const fakeHome = path.join(env.tmpDir, 'fake-home');
    const agySettingsDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agySettingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agySettingsDir, 'settings.json'),
      JSON.stringify({ toolPermission: 'proceed-in-sandbox' }),
    );
    const argvFile = path.join(env.tmpDir, 'agy-argv.log');
    const promptLog = path.join(env.tmpDir, 'agy-prompts.log');

    const origArgvEnv = process.env.AGY_FIXTURE_ARGV_FILE;
    const origPromptEnv = process.env.AGY_FIXTURE_PROMPT_LOG;
    process.env.AGY_FIXTURE_ARGV_FILE = argvFile;
    process.env.AGY_FIXTURE_PROMPT_LOG = promptLog;

    try {
      const t1 = await env.boot({
        configOverrides: {
          HOME: fakeHome,
          POCKETAGENT_AGY_BIN: AGY_FIXTURE,
        },
      });

      const created = await t1.context.sessions.create({
        agent: 'agy',
        cwd: t1.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Agy plan task',
        mode: 'plan',
        skipPermissions: false,
      });
      await waitFor(() => created.agentSessionId !== null);
      // Confirm sticky skip_permissions is 1 (bypassedBySettings) while explicit_skip_permissions is 0
      const rowBefore = readSessionRow(t1.db, created.id)!;
      expect(rowBefore.skip_permissions).toBe(1);
      expect(rowBefore.explicit_skip_permissions).toBe(0);
      expect(rowBefore.mode).toBe('plan');

      (created as { prompt: (s: string) => boolean }).prompt('SLOW_CANCEL');
      await waitFor(() => readActiveTurn(t1.db, 'session', created.id) !== null);
      await t1.app.close();

      const t2 = await env.boot({
        configOverrides: {
          HOME: fakeHome,
          POCKETAGENT_AGY_BIN: AGY_FIXTURE,
        },
      });
      await waitFor(() => t2.context.sessions.get(created.id)?.isAlive() === true);
      await waitFor(() => readActiveTurn(t2.db, 'session', created.id) === null);

      const resumedRow = readSessionRow(t2.db, created.id)!;
      expect(resumedRow.mode).toBe('plan');
      expect(resumedRow.explicit_skip_permissions).toBe(0);
      expect(resumedRow.status).toBe('running');

      // Verify neither boot passed --dangerously-skip-permissions to agy
      const argvLines = fs
        .readFileSync(argvFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[]);
      expect(argvLines.length).toBeGreaterThanOrEqual(2);
      for (const argv of argvLines) {
        expect(argv).not.toContain('--dangerously-skip-permissions');
      }

      const prompts = fs
        .readFileSync(promptLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { sessionId: string; text: string });
      expect(prompts.some((p) => p.text === CODING_SESSION_RESUME_PROMPT)).toBe(true);
    } finally {
      if (origArgvEnv === undefined) delete process.env.AGY_FIXTURE_ARGV_FILE;
      else process.env.AGY_FIXTURE_ARGV_FILE = origArgvEnv;
      if (origPromptEnv === undefined) delete process.env.AGY_FIXTURE_PROMPT_LOG;
      else process.env.AGY_FIXTURE_PROMPT_LOG = origPromptEnv;
    }
  });

  it('re-activates an interrupted Pocket Agent turn after graceful restart AND SIGKILL without downgrading is_wake (Design Review #7)', async () => {
    for (const mode of ['graceful', 'sigkill'] as const) {
      await env.cleanup();
      env = makeSharedEnv();

      let llmStarted = false;
      const t1 = await env.boot({
        plannerLlmFetch: hangingFetch(() => {
          llmStarted = true;
        }),
      });
      await configurePlannerLlm(t1);
      const chat = t1.context.plannerChats.create({ title: 'Planner work', modelId: 'gpt-4o-mini' });

      // Start an interactive (is_wake=0) turn that hangs waiting on the LLM
      const turnGen = t1.context.plannerChats.sendMessage(chat.id, 'Draft the release checklist', {
        origin: 'human',
      });
      const turnDone = (async () => {
        for await (const _ev of turnGen) {
          // drain
        }
      })();
      await waitFor(() => llmStarted && readActiveTurn(t1.db, 'planner_chat', chat.id) !== null);
      expect(readActiveTurn(t1.db, 'planner_chat', chat.id)?.is_wake).toBe(0);

      let bootDbPath = env.dbPath;
      if (mode === 'graceful') {
        await t1.app.close();
        await turnDone.catch(() => undefined);
        const checkDb = openDatabase(env.dbPath);
        try {
          expect(readActiveTurn(checkDb, 'planner_chat', chat.id)).not.toBeNull();
        } finally {
          checkDb.close();
        }
      } else {
        bootDbPath = env.sigkillSnapshot(t1.db);
      }

      const receivedBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
      let observedIsWakeDuringResume: boolean | null = null;
      const t2 = await env.boot({
        dbPath: bootDbPath,
        plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}'));
          receivedBodies.push(body);
          observedIsWakeDuringResume = readActiveTurn(t2.db, 'planner_chat', chat.id)?.is_wake === 1;
          return textReply('Checklist completed after restart.');
        }) as unknown as typeof fetch,
      });

      await waitFor(() => receivedBodies.length >= 1 && readActiveTurn(t2.db, 'planner_chat', chat.id) === null);
      expect(observedIsWakeDuringResume).toBe(false);

      const history = await t2.context.plannerChats.history(chat.id);
      expect(
        history.some(
          (e) => e.kind === 'notice' && e.text === 'Server restarted, resumed (attempt 1).',
        ),
      ).toBe(true);
      expect(
        history.some((e) => e.kind === 'user_prompt' && e.text.includes(PLANNER_CHAT_RESUME_PROMPT)),
      ).toBe(true);
      expect(
        history.some((e) => e.kind === 'text' && e.text.includes('Checklist completed after restart.')),
      ).toBe(true);
    }
  });

  it('never treats a lost Pocket Agent approval as granted — denies orphaned approval, closes tool_use, and lets model re-request approval', async () => {
    const targetFile = path.join(env.workspace.root, 'planner-workspaces');
    const t1 = await env.boot({
      plannerLlmFetch: vi.fn().mockImplementationOnce(() =>
        toolCallReply('write_file', { path: 'danger.txt', content: 'should-not-run' }, 'call_mut_1'),
      ) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t1);
    const chat = t1.context.plannerChats.create({ title: 'Approval test', modelId: 'gpt-4o-mini' });

    for await (const _ev of t1.context.plannerChats.sendMessage(chat.id, 'Write danger.txt')) {
      // runs until parked on approval
    }
    expect(t1.context.plannerChats.isBusy(chat.id)).toBe(true);
    expect(readActiveTurn(t1.db, 'planner_chat', chat.id)?.parked_kind).toBe('approval');

    // Confirm the mutating tool did NOT execute
    const ws = t1.context.plannerWorkspaces.get(chat.workspaceId!)!;
    expect(fs.existsSync(path.join(ws.path, 'danger.txt'))).toBe(false);
    expect(targetFile).toBeTruthy();

    await t1.app.close();

    // Boot #2: LLM sees the denied tool_result + lost-approval notice, and re-requests write_file
    const seenMessages: Array<{ role: string; content: unknown; tool_call_id?: string }>[] = [];
    const t2 = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        seenMessages.push(body.messages);
        return toolCallReply('write_file', { path: 'danger.txt', content: 're-requested' }, 'call_mut_2');
      }) as unknown as typeof fetch,
    });

    await waitFor(
      () => seenMessages.length >= 1 && t2.context.plannerChats.get(chat.id)?.awaitingApproval === true,
    );

    // The file STILL must not exist — approval was NEVER granted across restart
    expect(fs.existsSync(path.join(ws.path, 'danger.txt'))).toBe(false);

    // Transcript must contain permission_resolved(deny) + tool_result(isError:true) for call_mut_1
    const history = await t2.context.plannerChats.history(chat.id);
    expect(history.some((e) => e.kind === 'permission_resolved' && e.decision === 'deny')).toBe(true);
    expect(
      history.some(
        (e) =>
          e.kind === 'tool_result' &&
          e.toolUseId === 'call_mut_1' &&
          e.isError === true &&
          e.content.includes('did NOT run'),
      ),
    ).toBe(true);

    // The new turn is parked on a fresh permission_request
    expect(readActiveTurn(t2.db, 'planner_chat', chat.id)?.parked_kind).toBe('approval');
  });

  it('re-activates a coding subagent worker and wakes its idle parent chat exactly once when the worker finishes', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({
      plannerLlmFetch: (async () => textReply('Parent handled subagent result.')) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t1);
    const parent = t1.context.plannerChats.create({ title: 'Orchestrator', modelId: 'gpt-4o-mini' });

    const worker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Worker task',
      plannerChatId: parent.id,
    });
    await waitFor(() => worker.agentSessionId !== null);
    t1.context.plannerChats.getSupervisor().trackCodingSubagent(worker.id, parent.id);
    t1.context.sessions.setPendingTurnContext(worker.id, {
      origin: 'subagent',
      parentChatId: parent.id,
    });
    (worker as { prompt: (s: string) => boolean }).prompt('Run worker task');
    await waitFor(() => readActiveTurn(t1.db, 'session', worker.id) !== null);
    expect(readAllSubagentWatches(t1.db)).toHaveLength(1);

    await t1.app.close();

    // Boot #2: worker resumes (completes cleanly), then parent wakes ONCE
    sdkHangMode = 'complete';
    let parentLlmCalls = 0;
    const t2 = await env.boot({
      plannerLlmFetch: (async () => {
        parentLlmCalls++;
        return textReply('Parent summarized worker output.');
      }) as unknown as typeof fetch,
    });

    await waitFor(() => parentLlmCalls === 1 && !t2.context.plannerChats.isBusy(parent.id));
    expect(readAllSubagentWatches(t2.db)).toHaveLength(0);
    expect(readAllPlannerMailboxForChat(t2.db, parent.id)).toHaveLength(0);

    // Boot #3: verify parent is NOT woken a second time
    await t2.app.close();
    const t3 = await env.boot({
      plannerLlmFetch: (async () => {
        parentLlmCalls++;
        return textReply('unexpected extra wake');
      }) as unknown as typeof fetch,
    });
    await sleep(100);
    expect(parentLlmCalls).toBe(1);
    expect(readAllActiveTurns(t3.db)).toHaveLength(0);
  });

  it('flushes an already-finished undelivered subagent watch into planner_mailbox once at boot without re-delivering historical subagents', async () => {
    const t1 = await env.boot({
      plannerLlmFetch: (async () => textReply('unused')) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t1);
    const parent = t1.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const child = t1.context.plannerChats.create({
      title: 'Finished child',
      modelId: 'gpt-4o-mini',
      parentChatId: parent.id,
    });
    const historicalChild = t1.context.plannerChats.create({
      title: 'Historical child',
      modelId: 'gpt-4o-mini',
      parentChatId: parent.id,
    });
    // Record watch ONLY for `child` (finished right before crash before mailbox write);
    // `historicalChild` has parent_chat_id set permanently but NO watch row.
    upsertSubagentWatch(t1.db, {
      kind: 'pocket_agent',
      subagent_id: child.id,
      parent_chat_id: parent.id,
    });
    expect(historicalChild.parentChatId).toBe(parent.id);
    await t1.app.close();

    const wakePrompts: string[] = [];
    const t2 = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const last = [...body.messages].reverse().find((m) => m.role === 'user');
        wakePrompts.push(String(last?.content ?? ''));
        return textReply('Parent acknowledged finished child.');
      }) as unknown as typeof fetch,
    });

    await waitFor(() => wakePrompts.length === 1 && !t2.context.plannerChats.isBusy(parent.id));
    expect(wakePrompts[0]).toContain(child.id);
    expect(wakePrompts[0]).not.toContain(historicalChild.id);
    expect(readAllSubagentWatches(t2.db)).toHaveLength(0);
  });

  it('commits planner_mailbox rows only on wake-turn completion so a cut-off wake turn re-receives its messages (Design Review #4)', async () => {
    let firstWakeStarted = false;
    const t1 = await env.boot({
      plannerLlmFetch: hangingFetch(() => {
        firstWakeStarted = true;
      }),
    });
    await configurePlannerLlm(t1);
    const parent = t1.context.plannerChats.create({ title: 'Wake parent', modelId: 'gpt-4o-mini' });

    // Enqueue a durable mailbox message while parent is idle -> triggers wake turn that hangs
    t1.context.plannerChats.enqueueMailbox(parent.id, {
      subagentId: 'worker-42',
      kind: 'coding_agent',
      status: 'idle',
      summary: 'Worker 42 built the binary.',
    });

    await waitFor(() => firstWakeStarted && readActiveTurn(t1.db, 'planner_chat', parent.id) !== null);
    // Row MUST still exist in planner_mailbox (claimed, not deleted!)
    const rowsBeforeCrash = readAllPlannerMailboxForChat(t1.db, parent.id);
    expect(rowsBeforeCrash).toHaveLength(1);
    expect(rowsBeforeCrash[0]!.claimed_by_turn_id).not.toBeNull();

    const snapPath = env.sigkillSnapshot(t1.db);

    const seenPrompts: string[] = [];
    const t2 = await env.boot({
      dbPath: snapPath,
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        if (lastUser) seenPrompts.push(String(lastUser.content));
        return textReply('Got worker 42 result.');
      }) as unknown as typeof fetch,
    });

    await waitFor(
      () => seenPrompts.length >= 1 && readActiveTurn(t2.db, 'planner_chat', parent.id) === null,
    );
    expect(seenPrompts[0]).toContain('Worker 42 built the binary.');
    // Once wake turn completes, mailbox row is deleted atomically
    expect(readAllPlannerMailboxForChat(t2.db, parent.id)).toHaveLength(0);
  });

  it('persists check_back_in timers across restarts (firing overdue timers once at boot and re-arming future ones)', async () => {
    const t1 = await env.boot({
      plannerLlmFetch: (async () => textReply('unused')) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t1);
    const overdueChat = t1.context.plannerChats.create({ title: 'Overdue timer', modelId: 'gpt-4o-mini' });
    const futureChat = t1.context.plannerChats.create({ title: 'Future timer', modelId: 'gpt-4o-mini' });

    upsertPlannerTimer(t1.db, {
      chat_id: overdueChat.id,
      due_at: Date.now() - 5000,
      delay_seconds: 30,
    });
    upsertPlannerTimer(t1.db, {
      chat_id: futureChat.id,
      due_at: Date.now() + 150,
      delay_seconds: 1,
    });
    await t1.app.close();

    const wokenChats: string[] = [];
    const t2 = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const last = [...body.messages].reverse().find((m) => m.role === 'user');
        wokenChats.push(String(last?.content ?? ''));
        return textReply('Timer acknowledged.');
      }) as unknown as typeof fetch,
    });

    await waitFor(() => wokenChats.length >= 2 && readAllPlannerTimers(t2.db).length === 0);
    expect(wokenChats.some((p) => p.includes('check_back_in fired after 30s'))).toBe(true);
    expect(wokenChats.some((p) => p.includes('check_back_in fired after 1s'))).toBe(true);
    expect(readAllPlannerTimers(t2.db)).toHaveLength(0);
  });

  it('enforces the crash-loop cap after 2 attempts in place on the same session id, fails linked webhook, and sends privacy-safe Web Push', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();

    // Create a webhook and trigger a delivery that stays mid-turn
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Crash-loop hook',
        slug: 'crash-loop',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whRes.statusCode).toBe(201);
    const { secret } = whRes.json() as { secret: string };

    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/crash-loop',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    expect(delRes.statusCode).toBe(202);
    const deliveryId = delRes.json().deliveryId as string;

    await waitFor(() => {
      const d = readWebhookDelivery(t1.db, deliveryId);
      return d?.session_id != null && readActiveTurn(t1.db, 'session', d.session_id) !== null;
    });
    const s1 = readWebhookDelivery(t1.db, deliveryId)!.session_id!;
    await waitFor(() => t1.context.sessions.get(s1)?.agentSessionId !== null);

    // Restart #1 -> attempt 1 in place (still hangs)
    await t1.app.close();
    const t2 = await env.boot();
    await waitFor(() => t2.context.sessions.get(s1)?.isAlive() === true);
    await waitFor(() => readActiveTurn(t2.db, 'session', s1)?.attempts === 1);
    expect(readWebhookDelivery(t2.db, deliveryId)?.status).toBe('running');
    expect(readWebhookDelivery(t2.db, deliveryId)?.session_id).toBe(s1);

    // Restart #2 -> attempt 2 in place (still hangs)
    await t2.app.close();
    const t3 = await env.boot();
    await waitFor(() => t3.context.sessions.get(s1)?.isAlive() === true);
    await waitFor(() => readActiveTurn(t3.db, 'session', s1)?.attempts === 2);
    expect(readWebhookDelivery(t3.db, deliveryId)?.status).toBe('running');
    expect(readWebhookDelivery(t3.db, deliveryId)?.session_id).toBe(s1);

    // Restart #3 -> past cap (attempts >= 2): MUST NOT resume!
    await t3.app.close();
    const callsBeforeBoot4 = sdkCallRecords.length;
    const pushes: PushPayload[] = [];
    const t4 = await env.boot();
    expect(sdkCallRecords.length).toBe(callsBeforeBoot4);
    expect(readActiveTurn(t4.db, 'session', s1)).toBeNull();
    expect(t4.context.sessions.get(s1)).toBeUndefined();
    expect(t4.context.sessions.find(s1)?.status).toBe('error');
    const finalDel = readWebhookDelivery(t4.db, deliveryId)!;
    expect(finalDel.status).toBe('failed');
    expect(finalDel.error).toBe(REPEATED_INTERRUPT_REASON);

    // Also verify privacy-safe push payload directly when a capped turn hits prepareBoot
    const unsub = t4.context.push.subscribeEvents((p) => pushes.push(p));
    upsertActiveTurn(t4.db, {
      kind: 'session',
      target_id: s1,
      origin: 'human',
      attempts: 2,
    });
    await t4.context.durableTurns.prepareBoot();
    unsub();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.url).toBe(`/#/s/${encodeURIComponent(s1)}`);
    expect(pushes[0]!.body).toContain('interrupted repeatedly');
    expect(pushes[0]!.body).not.toContain('Implement');
  });

  it('keeps interrupted webhook deliveries and cron runs open across restart and settles them on resumed outcome, while failing unrecorded stale rows as today', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();

    // 1) Webhook delivery with active_turns (resumable)
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Durable hook',
        slug: 'durable-hook',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/durable-hook',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const deliveryId = delRes.json().deliveryId as string;
    await waitFor(() => {
      const d = readWebhookDelivery(t1.db, deliveryId);
      return d?.session_id != null && readActiveTurn(t1.db, 'session', d.session_id) !== null;
    });
    const whSess1 = readWebhookDelivery(t1.db, deliveryId)!.session_id!;
    await waitFor(() => t1.context.sessions.get(whSess1)?.agentSessionId !== null);

    // 2) Cron run with active_turns (resumable) + stale cron run with NO active_turns
    const jobDir = path.join(t1.workspaceRoot, 'cron-project');
    fs.mkdirSync(jobDir, { recursive: true });
    const createCronRes = await t1.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Durable cron',
        cwd: jobDir,
        agent: 'claude',
        prompt: 'Check status',
        cronExpr: '0 3 * * *',
        timeZone: 'UTC',
        skipPermissions: true,
      },
    });
    expect(createCronRes.statusCode).toBe(201);
    const jobId = createCronRes.json().id as string;
    const cronRun = await t1.context.cron.runNow(jobId);
    await waitFor(() => {
      const r = readCronRun(t1.db, cronRun.id);
      return r?.session_id != null && readActiveTurn(t1.db, 'session', r.session_id) !== null;
    });
    const cronSess1 = readCronRun(t1.db, cronRun.id)!.session_id!;
    await waitFor(() => t1.context.sessions.get(cronSess1)?.agentSessionId !== null);

    // Insert a stale cron run row with NO active_turns record (must fail at boot!)
    const staleRunId = 'stale-cron-run';
    insertCronRun(t1.db, {
      id: staleRunId,
      job_id: jobId,
      job_name: 'Durable cron',
      agent: 'claude',
      status: 'running',
      trigger: 'schedule',
      scheduled_for: Date.now() - 10_000,
      started_at: Date.now() - 10_000,
      finished_at: null,
      session_id: 'gone-session',
      agent_session_id: null,
      cwd: jobDir,
      error: null,
      planner_chat_id: null,
    });

    await t1.app.close();

    // Boot #2: both resumed turns complete in place -> both settle 'succeeded'; stale row settles 'failed'
    sdkHangMode = 'complete';
    const t2 = await env.boot();
    await waitFor(
      () =>
        readWebhookDelivery(t2.db, deliveryId)?.status === 'succeeded' &&
        readCronRun(t2.db, cronRun.id)?.status === 'succeeded',
    );
    expect(readWebhookDelivery(t2.db, deliveryId)?.session_id).toBe(whSess1);
    expect(readCronRun(t2.db, cronRun.id)?.session_id).toBe(cronSess1);
    expect(readCronRun(t2.db, staleRunId)?.status).toBe('failed');
  });

  it('enforces maxSessions admission cap by holding over-cap turns visibly resuming, respects spacing, and launches workers before parents (Design Review #5)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({ configOverrides: { MAX_SESSIONS: '2' } });
    const dir2 = path.join(t1.workspaceRoot, 'project-2');
    fs.mkdirSync(dir2, { recursive: true });

    const sA = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session A',
    });
    const sB = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session B',
    });
    await waitFor(() => sA.agentSessionId !== null && sB.agentSessionId !== null);
    (sA as { prompt: (s: string) => boolean }).prompt('Work A');
    (sB as { prompt: (s: string) => boolean }).prompt('Work B');
    await waitFor(
      () =>
        readActiveTurn(t1.db, 'session', sA.id) !== null &&
        readActiveTurn(t1.db, 'session', sB.id) !== null,
    );
    // Lower persisted maxSessions to 1 before restarting (DB settings outrank .env on boot)
    const patchCap = await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    expect(patchCap.statusCode).toBe(200);
    await t1.app.close();

    // Boot #2 with maxSessions=1 -> 1st launches in place, 2nd stays visibly resuming until 1st terminates
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot();
    await waitFor(() => sdkCallRecords.length === 1);
    expect(t2.context.durableTurns.pendingCount()).toBe(1);

    const reactivatedEvents: string[] = [];
    t2.context.sessions.onSessionReactivated((id) => reactivatedEvents.push(id));
    const launchedId = t2.context.sessions.get(sA.id)?.isAlive() ? sA.id : sB.id;
    const waitingId = launchedId === sA.id ? sB.id : sA.id;
    const waitingInfo = t2.context.sessions.find(waitingId);
    expect(waitingInfo?.resuming).toBe(true);
    expect(waitingInfo?.resumingReason).toBe('Resuming — waiting for a free session slot');

    // Terminate the first resumed session -> slot opens -> 2nd automatically reactivates in place!
    t2.context.sessions.terminate(launchedId);
    await waitFor(() => sdkCallRecords.length === 2 && reactivatedEvents.length === 1);
    expect(reactivatedEvents).toEqual([waitingId]);
    expect(t2.context.durableTurns.pendingCount()).toBe(0);
    expect(t2.context.sessions.get(waitingId)?.isAlive()).toBe(true);

    // Also test workers-before-parents ordering + spacing
    await t2.app.close();
    await env.cleanup();
    env = makeSharedEnv();
    sdkCallRecords = [];
    sdkHangMode = 'hang';

    const t3 = await env.boot({
      plannerLlmFetch: hangingFetch(),
    });
    await configurePlannerLlm(t3);
    const parent = t3.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const worker = await t3.context.sessions.create({
      agent: 'claude',
      cwd: t3.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Child worker',
      plannerChatId: parent.id,
    });
    await waitFor(() => worker.agentSessionId !== null);
    t3.context.plannerChats.getSupervisor().trackCodingSubagent(worker.id, parent.id);
    t3.context.sessions.setPendingTurnContext(worker.id, {
      origin: 'subagent',
      parentChatId: parent.id,
    });
    (worker as { prompt: (s: string) => boolean }).prompt('worker job');
    const pGen = t3.context.plannerChats.sendMessage(parent.id, 'parent job', { origin: 'human' });
    void (async () => {
      for await (const _e of pGen) {
        // drain
      }
    })();
    await waitFor(
      () =>
        sdkCallRecords[0]?.prompts.length === 1 &&
        readActiveTurn(t3.db, 'session', worker.id) !== null &&
        readActiveTurn(t3.db, 'planner_chat', parent.id) !== null,
    );
    const snap = env.sigkillSnapshot(t3.db);

    const launchOrder: Array<{ who: string; at: number }> = [];
    sdkModeForCall = (_idx, opts) => {
      if (opts.resume) launchOrder.push({ who: 'worker', at: Date.now() });
      return 'complete';
    };
    const t4 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 180,
      plannerLlmFetch: (async () => {
        launchOrder.push({ who: 'parent', at: Date.now() });
        return textReply('parent done');
      }) as unknown as typeof fetch,
    });
    await waitFor(() => launchOrder.length >= 2);
    expect(launchOrder[0]!.who).toBe('worker');
    expect(launchOrder[1]!.who).toBe('parent');
    expect(launchOrder[1]!.at - launchOrder[0]!.at).toBeGreaterThanOrEqual(90);
    expect(t4.context.sessions.get(worker.id)?.isAlive()).toBe(true);
  });

  it('preserves MCP ownership in place and resolves waitForTurn(sessionId) seamlessly across restart', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const principal = { id: 'client-1', label: 'CI Bot', scopes: ['read', 'sessions'] as const };
    const started = await t1.context.mcpWork.startSession(principal, 0, {
      agent: 'claude',
      cwd: t1.projectDir,
      prompt: 'Run integration checks',
      waitSeconds: 0,
    });
    const sessionId = started.sessionId!;
    await waitFor(() => t1.context.sessions.get(sessionId)?.agentSessionId !== null);
    await waitFor(() => readActiveTurn(t1.db, 'session', sessionId) !== null);
    expect(readMcpOwnedWork(t1.db, 'session', sessionId)?.client_id).toBe('client-1');

    await t1.app.close();

    // Boot #2: resumed turn hangs briefly under the SAME id so waitForTurn attaches live, then release
    sdkHangMode = 'hang';
    const t2 = await env.boot();
    await waitFor(() => t2.context.sessions.get(sessionId)?.isAlive() === true);
    expect(readMcpOwnedWork(t2.db, 'session', sessionId)?.client_id).toBe('client-1');

    const waitPromise = t2.context.mcpWork.waitForTurn(sessionId, 10);
    await sleep(30);
    sdkCallRecords[sdkCallRecords.length - 1]!.release({ text: 'Checks passed!' });
    const result = await waitPromise;
    expect(result.sessionId).toBe(sessionId);
    expect(result.state).toBe('complete');
    expect(result.finalText).toContain('Checks passed!');
  });

  it('re-attaches Telegram reply channel at boot for interrupted telegram-origin Pocket Agent turns (Design Review #3)', async () => {
    let llmStarted = false;
    const telegramCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeTelegramFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/sendMessage')) {
        telegramCalls.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      // `getUpdates` long-poll: park on AbortSignal so the poller never spins.
      await new Promise<void>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        init?.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const t1 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      plannerLlmFetch: hangingFetch(() => {
        llmStarted = true;
      }),
      telegramFetch: fakeTelegramFetch,
    });
    await configurePlannerLlm(t1);
    const bot = t1.context.telegramBots.create({
      name: 'Ops Bot',
      botToken: '123456:ABC-DEF-telegram-test-token',
      enabled: true,
    });
    const chat = t1.context.plannerChats.create({ title: 'Telegram chat', modelId: 'gpt-4o-mini' });
    t1.context.telegramLinks.create(bot.id, {
      telegramChatId: '4242',
      workspaceId: chat.workspaceId!,
    });
    t1.context.telegramLinks.setPlannerChatId(bot.id, '4242', chat.id);
    const link = t1.context.telegramLinks.get(bot.id, '4242');
    expect(link?.plannerChatId).toBe(chat.id);

    const turnGen = t1.context.plannerChats.sendMessage(chat.id, 'Status?', { origin: 'telegram' });
    void (async () => {
      for await (const _e of turnGen) {
        // drain
      }
    })();
    await waitFor(() => llmStarted && readActiveTurn(t1.db, 'planner_chat', chat.id) !== null);
    const snap = env.sigkillSnapshot(t1.db);

    const t2 = await env.boot({
      dbPath: snap,
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      plannerLlmFetch: (async () => textReply('All systems green on Telegram!')) as unknown as typeof fetch,
      telegramFetch: fakeTelegramFetch,
    });

    // `TelegramBridge` sends `/sendMessage` as soon as `finishTurn` emits the
    // `text` event, before `turn_complete` is persisted and `active_turns` is
    // cleared by `completePlannerTurnAndCommitMailbox`.
    await waitFor(
      () => telegramCalls.length >= 1 && readActiveTurn(t2.db, 'planner_chat', chat.id) === null,
    );
    expect(String(telegramCalls[0]!.body.chat_id)).toBe('4242');
    expect(String(telegramCalls[0]!.body.text)).toContain('All systems green on Telegram!');
    expect(readActiveTurn(t2.db, 'planner_chat', chat.id)).toBeNull();
  });

  it('honours durableTurnsHumanEnabled and durableTurnsUnattendedEnabled independently (both default ON; off matches legacy behaviour)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();

    // Default settings are both ON, and live-editable via PATCH /api/settings
    const getSettings = await t1.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
    });
    expect(getSettings.json().settings.durableTurnsHumanEnabled).toBe(true);
    expect(getSettings.json().settings.durableTurnsUnattendedEnabled).toBe(true);
    expect(getSettings.json().restartRequiredKeys).not.toContain('durableTurnsHumanEnabled');
    expect(getSettings.json().restartRequiredKeys).not.toContain('durableTurnsUnattendedEnabled');

    // Turn OFF human durable turns, keep unattended ON
    const patchRes = await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { durableTurnsHumanEnabled: false, durableTurnsUnattendedEnabled: true },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().settings.durableTurnsHumanEnabled).toBe(false);

    // Start one human session + one webhook session
    const dir2 = path.join(t1.workspaceRoot, 'wh-dir');
    fs.mkdirSync(dir2, { recursive: true });
    const humanSess = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Human chat',
    });
    await waitFor(() => humanSess.agentSessionId !== null);
    t1.context.sessions.setPendingTurnContext(humanSess.id, { origin: 'human' });
    (humanSess as { prompt: (s: string) => boolean }).prompt('human prompt');

    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Split hook',
        slug: 'split-hook',
        cwd: dir2,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/split-hook',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const deliveryId = delRes.json().deliveryId as string;

    await waitFor(() => {
      const d = readWebhookDelivery(t1.db, deliveryId);
      return (
        readActiveTurn(t1.db, 'session', humanSess.id) !== null &&
        d?.session_id != null &&
        readActiveTurn(t1.db, 'session', d.session_id) !== null
      );
    });
    const whSessId = readWebhookDelivery(t1.db, deliveryId)!.session_id!;
    await waitFor(() => t1.context.sessions.get(whSessId)?.agentSessionId !== null);

    // Graceful restart: human session is NOT preserved (killed), webhook IS preserved (interrupted)
    await t1.app.close();

    sdkHangMode = 'complete';
    const t2 = await env.boot();
    await waitFor(() => readWebhookDelivery(t2.db, deliveryId)?.status === 'succeeded');
    expect(t2.context.sessions.get(humanSess.id)).toBeUndefined();
    expect(t2.context.sessions.find(humanSess.id)?.status).toBe('killed');
    expect(t2.context.sessions.get(whSessId)?.isAlive()).toBe(true);

    // Nit 2 / Design Review #3: even when BOTH switches are off, interrupted
    // active turns are not re-activated, while persistent mailbox, check-back
    // timers, and subagent watches STILL persist across restarts.
    await t2.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t2.cookie),
      payload: { durableTurnsHumanEnabled: false, durableTurnsUnattendedEnabled: false },
    });
    await configurePlannerLlm(t2);
    const chat = t2.context.plannerChats.create({
      title: 'Persistent state when switches off',
      modelId: 'gpt-4o-mini',
    });
    upsertActiveTurn(t2.db, {
      kind: 'planner_chat',
      target_id: chat.id,
      origin: 'human',
    });
    insertPlannerMailboxMessage(t2.db, {
      id: 'persist-m1',
      chat_id: chat.id,
      subagent_id: 's-persist',
      kind: 'coding_agent',
      status: 'idle',
      summary: 'Worker finished before restart.',
    });
    upsertPlannerTimer(t2.db, { chat_id: chat.id, due_at: Date.now() + 60_000, delay_seconds: 60 });
    await t2.app.close();

    const wakePrompts: string[] = [];
    const t3 = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const last = [...body.messages].reverse().find((m) => m.role === 'user');
        wakePrompts.push(String(last?.content ?? ''));
        return textReply('Handled persisted mailbox.');
      }) as unknown as typeof fetch,
    });
    await waitFor(() => wakePrompts.length === 1 && !t3.context.plannerChats.isBusy(chat.id));
    // Active turn was NOT resumed (no resume prompt), but mailbox drained & future timer stayed armed!
    expect(wakePrompts[0]).toContain('Worker finished before restart.');
    expect(wakePrompts[0]).not.toContain(PLANNER_CHAT_RESUME_PROMPT);
    expect(readAllActiveTurns(t3.db)).toHaveLength(0);
    expect(readAllPlannerTimers(t3.db)).toHaveLength(1);
    expect(readAllPlannerTimers(t3.db)[0]!.chat_id).toBe(chat.id);
  });

  it('preserves PA-69 admin restart invariants (drain-state includes switches; RestartRequest stays force-only)', async () => {
    const t1 = await env.boot();
    const drain = await t1.app.inject({
      method: 'GET',
      url: '/api/admin/drain-state',
      headers: authHeaders(t1.cookie),
    });
    expect(drain.statusCode).toBe(200);
    expect(drain.json().durableTurnsHumanEnabled).toBe(true);
    expect(drain.json().durableTurnsUnattendedEnabled).toBe(true);
    expect(Object.keys(RestartRequest.shape)).toEqual(['force']);
  });

  // -------------------------------------------------------------------------
  // Code Review Regression Tests (Fixes 2–8, Nit 1, and Background Commands)
  // -------------------------------------------------------------------------

  it('Fix 2: turns finishing naturally during graceful shutdown settle once and are NOT re-run on boot', async () => {
    sdkHangMode = 'hang';
    let releasePlanner!: () => void;
    let plannerStarted = false;
    const t1 = await env.boot({
      plannerLlmFetch: (async () => {
        plannerStarted = true;
        await new Promise<void>((resolve) => {
          releasePlanner = resolve;
        });
        return textReply('Planner finished naturally during shutdown.');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t1);

    // 1) Webhook coding session that will finish naturally during `notesSync.stop()`
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Shutdown finish hook',
        slug: 'shutdown-finish',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/shutdown-finish',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const deliveryId = delRes.json().deliveryId as string;
    await waitFor(() => {
      const d = readWebhookDelivery(t1.db, deliveryId);
      return d?.session_id != null && readActiveTurn(t1.db, 'session', d.session_id) !== null;
    });
    const finishingSessId = readWebhookDelivery(t1.db, deliveryId)!.session_id!;
    await waitFor(() => t1.context.sessions.get(finishingSessId)?.agentSessionId !== null);

    // 2) Second coding session that stays mid-turn and MUST still be preserved
    const dir2 = path.join(t1.workspaceRoot, 'still-running');
    fs.mkdirSync(dir2, { recursive: true });
    const cutOffSess = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Still busy at cut-off',
    });
    await waitFor(() => cutOffSess.agentSessionId !== null);
    (cutOffSess as { prompt: (s: string) => boolean }).prompt('Long running task');
    await waitFor(() => readActiveTurn(t1.db, 'session', cutOffSess.id) !== null);

    // 3) Pocket Agent turn that will ALSO finish naturally during `notesSync.stop()`
    const chat = t1.context.plannerChats.create({ title: 'Natural finish chat', modelId: 'gpt-4o-mini' });
    const chatStream = t1.context.plannerChats.sendMessage(chat.id, 'Wrap up quickly', { origin: 'human' });
    const chatFinished = (async () => {
      for await (const _e of chatStream) {
        // drain
      }
    })();
    await waitFor(() => plannerStarted && readActiveTurn(t1.db, 'planner_chat', chat.id) !== null);

    // Pause inside `notesSync.stop()` during `app.close()`, let BOTH turns finish
    // naturally, and verify they clear `active_turns` and settle cleanly!
    const origNotesStop = t1.context.notesSync.stop.bind(t1.context.notesSync);
    vi.spyOn(t1.context.notesSync, 'stop').mockImplementation(async () => {
      sdkCallRecords[0]!.release({ text: 'Done before cut-off!' });
      releasePlanner();
      await chatFinished;
      await waitFor(
        () =>
          readWebhookDelivery(t1.db, deliveryId)?.status === 'succeeded' &&
          readActiveTurn(t1.db, 'session', finishingSessId) === null &&
          readActiveTurn(t1.db, 'planner_chat', chat.id) === null,
      );
      await origNotesStop();
    });

    await t1.app.close();

    const checkDb = openDatabase(env.dbPath);
    let settledFinishedAt: number | null = null;
    try {
      const delAfterClose = readWebhookDelivery(checkDb, deliveryId)!;
      expect(delAfterClose.status).toBe('succeeded');
      settledFinishedAt = delAfterClose.finished_at;
      expect(settledFinishedAt).not.toBeNull();
      // Only the genuinely cut-off session remains in `active_turns`
      expect(readActiveTurn(checkDb, 'session', finishingSessId)).toBeNull();
      expect(readActiveTurn(checkDb, 'planner_chat', chat.id)).toBeNull();
      expect(readActiveTurn(checkDb, 'session', cutOffSess.id)).not.toBeNull();
    } finally {
      checkDb.close();
    }

    // Boot #2: ONLY `cutOffSess` resumes; the finished webhook & chat are NOT re-run
    const callsBeforeBoot2 = sdkCallRecords.length;
    let boot2PlannerCalls = 0;
    sdkHangMode = 'complete';
    const t2 = await env.boot({
      plannerLlmFetch: (async () => {
        boot2PlannerCalls++;
        return textReply('unexpected re-run');
      }) as unknown as typeof fetch,
    });
    await waitFor(() => t2.context.sessions.get(cutOffSess.id)?.isAlive() === true);
    await waitFor(() => readActiveTurn(t2.db, 'session', cutOffSess.id) === null);
    await sleep(60);

    expect(sdkCallRecords.length).toBe(callsBeforeBoot2 + 1);
    expect(boot2PlannerCalls).toBe(0);
    expect(t2.context.sessions.get(finishingSessId)).toBeUndefined();
    const delAfterBoot2 = readWebhookDelivery(t2.db, deliveryId)!;
    expect(delAfterBoot2.status).toBe('succeeded');
    expect(delAfterBoot2.finished_at).toBe(settledFinishedAt);
  });

  it('Fix 3: spaced boot does not drop queued human prompts or let queued webhooks steal reserved trees', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const dir2 = path.join(t1.workspaceRoot, 'project-2');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Tree 1 session',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Tree 2 session',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    // Guarantee `s1` has an earlier `started_at` than `s2` so `s1` deterministically
    // launches first at boot while `s2` waits behind the 120 ms spacing timer.
    (s1 as { prompt: (s: string) => boolean }).prompt('Work 1');
    await waitFor(() => readActiveTurn(t1.db, 'session', s1.id) !== null);
    await sleep(15);
    (s2 as { prompt: (s: string) => boolean }).prompt('Work 2');
    await waitFor(() => readActiveTurn(t1.db, 'session', s2.id) !== null);

    // Queue a human prompt behind `s2` on `dir2`
    insertQueuedPrompt(t1.db, {
      id: 'queued-human-prompt-1',
      session_id: s2.id,
      tree_root: dir2,
      text: 'Human follow-up on dir2',
      created_at: Date.now() - 100,
    });

    // Queue a real webhook delivery on `dir2` (parks in `queued` because `s2` holds `dir2`)
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Queued hook on dir2',
        slug: 'queued-dir2',
        cwd: dir2,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/queued-dir2',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    expect(delRes.statusCode).toBe(202);
    const queuedDeliveryId = delRes.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(t1.db, queuedDeliveryId)?.status === 'queued');

    const snap = env.sigkillSnapshot(t1.db);

    // Boot #2 with non-zero spacing (120 ms): `s1` launches first while `s2` waits in boot gate
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 120,
    });

    // Right after `s1` launches (before `s2` resumes), `s2` holds a boot reservation on `dir2`,
    // the human prompt stays persisted under `s2.id`, and the queued webhook stays `queued`!
    await waitFor(() => sdkCallRecords.length === 1);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);
    expect(t2.context.sessions.find(s2.id)?.resuming).toBe(true);
    expect(readQueuedPrompts(t2.db).some((p) => p.id === 'queued-human-prompt-1')).toBe(true);
    expect(readWebhookDelivery(t2.db, queuedDeliveryId)?.status).toBe('queued');

    // Wait for `s2` to resume in place after spacing -> `s2` holds `dir2`, prompt stays under `s2.id`
    await waitFor(() => t2.context.sessions.get(s2.id)?.isAlive() === true);
    await waitFor(() => sdkCallRecords.length === 2 && sdkCallRecords[1]!.prompts.length === 1);
    expect(sdkCallRecords[1]!.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    expect(readWebhookDelivery(t2.db, queuedDeliveryId)?.status).toBe('queued');
    expect(readQueuedPrompts(t2.db).find((p) => p.id === 'queued-human-prompt-1')?.session_id).toBe(
      s2.id,
    );

    // Finish `s2`'s resumed turn -> queued human prompt is delivered to `s2` in place!
    sdkCallRecords[1]!.release({ text: 'Resumed work done' });
    await waitFor(() => sdkCallRecords[1]!.prompts.includes('Human follow-up on dir2'));
    expect(readQueuedPrompts(t2.db)).toHaveLength(0);

    // Finish `s2`'s human follow-up -> queued webhook finally gets `dir2` and succeeds!
    sdkHangMode = 'complete';
    sdkCallRecords[1]!.release({ text: 'Follow-up done' });
    await waitFor(() => readWebhookDelivery(t2.db, queuedDeliveryId)?.status === 'succeeded');
  });

  it('Fix 4: explicit_skip_permissions records caller opt-in only, so disabling globalSkipPermissions resumes supervised', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({
      configOverrides: { POCKETAGENT_GLOBAL_SKIP_PERMISSIONS: 'true' },
    });

    const created = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Global-bypass only session',
      skipPermissions: false,
    });
    await waitFor(() => created.agentSessionId !== null);

    // Audit column `skip_permissions` is 1 (truthful), while `explicit_skip_permissions` is 0
    const rowBefore = readSessionRow(t1.db, created.id)!;
    expect(rowBefore.skip_permissions).toBe(1);
    expect(rowBefore.explicit_skip_permissions).toBe(0);

    (created as { prompt: (s: string) => boolean }).prompt('Work while global switch is on');
    await waitFor(() => readActiveTurn(t1.db, 'session', created.id) !== null);
    // Still 0 even after `persist()` ran during busy!
    expect(readSessionRow(t1.db, created.id)?.explicit_skip_permissions).toBe(0);

    // Operator disables the global switch before restart
    const patchOff = await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { skipPermissionsEnabled: false },
    });
    expect(patchOff.statusCode).toBe(200);
    expect(patchOff.json().settings.skipPermissionsEnabled).toBe(false);
    await t1.app.close();

    // Boot #2: global switch is OFF -> resumed session MUST run supervised (NOT bypassPermissions)!
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    const t2 = await env.boot({
      configOverrides: { POCKETAGENT_GLOBAL_SKIP_PERMISSIONS: 'false' },
    });
    await waitFor(() => sdkCallRecords.length === 1);
    expect(t2.context.sessions.get(created.id)?.isAlive()).toBe(true);
    expect(sdkCallRecords[0]!.options.permissionMode).not.toBe('bypassPermissions');
    expect(t2.context.sessions.find(created.id)?.skipPermissionsEnabled).toBe(false);
    expect(readSessionRow(t2.db, created.id)?.explicit_skip_permissions).toBe(0);
  });

  it('Fix 5 (Round 4 §2 boot gate): a resuming Pocket Agent chat is busy during boot spacing, rejects direct sendMessage (409), and runs queued user prompts after resume', async () => {
    let startedCount = 0;
    const t1 = await env.boot({
      plannerLlmFetch: hangingFetch(() => {
        startedCount++;
      }),
    });
    await configurePlannerLlm(t1);
    const parent = t1.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const chatA = t1.context.plannerChats.create({ title: 'Chat A', modelId: 'gpt-4o-mini' });
    const chatB = t1.context.plannerChats.create({
      title: 'Chat B',
      modelId: 'gpt-4o-mini',
      parentChatId: parent.id,
    });

    const gA = t1.context.plannerChats.sendMessage(chatA.id, 'Task A', { origin: 'human' });
    const gB = t1.context.plannerChats.sendMessage(chatB.id, 'Task B', {
      origin: 'subagent',
      parentChatId: parent.id,
    });
    void (async () => {
      for await (const _e of gA) {
        // drain
      }
    })();
    void (async () => {
      for await (const _e of gB) {
        // drain
      }
    })();
    await waitFor(
      () =>
        startedCount >= 2 &&
        readActiveTurn(t1.db, 'planner_chat', chatA.id) !== null &&
        readActiveTurn(t1.db, 'planner_chat', chatB.id) !== null,
    );
    const snap = env.sigkillSnapshot(t1.db);

    const seenUserPrompts: string[] = [];
    const t2 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 180,
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const last = [...body.messages].reverse().find((m) => m.role === 'user');
        const txt = String(last?.content ?? '');
        if (txt.includes(PLANNER_CHAT_RESUME_PROMPT) || txt.includes('Queued behind boot resume')) {
          seenUserPrompts.push(txt);
        }
        return textReply(
          txt.includes('Queued behind boot resume') ? 'Handled queued message.' : 'Resumed boot turn.',
        );
      }) as unknown as typeof fetch,
    });

    // `chatB` (worker, depth 1) launches immediately while `chatA` (depth 0) waits in boot gate
    await waitFor(() => t2.context.durableTurns.pendingCount() === 1);
    expect(t2.context.durableTurns.isChatResuming(chatA.id)).toBe(true);
    // Round 4 §2: a resuming chat IS busy — direct sendMessage (and unattended triggers) get 409!
    expect(t2.context.plannerChats.isBusy(chatA.id)).toBe(true);
    await expect(
      (async () => {
        for await (const _e of t2.context.plannerChats.sendMessage(chatA.id, 'Direct race')) {
          // should throw busy
        }
      })(),
    ).rejects.toThrow(PlannerChatError);

    // Web chat / Telegram queue behind the resuming chat via `queuePrompt` (PA-122)
    const queued = t2.context.plannerChats.queuePrompt(chatA.id, 'Queued behind boot resume');
    expect(queued.text).toBe('Queued behind boot resume');

    // Wait for `chatA`'s resume turn AND its queued follow-up turn to both complete in order!
    await waitFor(
      () =>
        seenUserPrompts.some((p) => p.includes('Queued behind boot resume')) &&
        !t2.context.plannerChats.isBusy(chatA.id),
    );
    const historyA = await t2.context.plannerChats.history(chatA.id);
    const resumeIdx = historyA.findIndex(
      (e) => e.kind === 'user_prompt' && e.text.includes(PLANNER_CHAT_RESUME_PROMPT),
    );
    const queuedIdx = historyA.findIndex(
      (e) => e.kind === 'user_prompt' && e.text.includes('Queued behind boot resume'),
    );
    expect(resumeIdx).toBeGreaterThan(-1);
    expect(queuedIdx).toBeGreaterThan(resumeIdx);
    expect(readActiveTurn(t2.db, 'planner_chat', chatA.id)).toBeNull();
  });

  it('Fix 6: re-activation enforces allow_unattended immediately for custom Claude providers (blocking webhook, allowing human)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
    });

    // Create a custom Claude provider initially allowing unattended use
    const createProv = await t1.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Gateway Claude',
        baseUrl: 'https://gateway.example.test',
        apiKey: 'sk-test-gateway-key',
        models: ['claude-sonnet-4-6'],
        defaultModel: 'claude-sonnet-4-6',
        allowUnattended: true,
      },
    });
    expect(createProv.statusCode).toBe(201);
    const providerId = createProv.json().id as string;
    const agentId = providerId;

    // Start a webhook delivery on `agentId`
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Custom Claude hook',
        slug: 'custom-claude-hook',
        cwd: t1.projectDir,
        agent: agentId,
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whRes.statusCode).toBe(201);
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/custom-claude-hook',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    expect(delRes.statusCode).toBe(202);
    const deliveryId = delRes.json().deliveryId as string;

    // Also start a human session on that SAME custom Claude provider in dir2
    const dir2 = path.join(t1.workspaceRoot, 'human-custom-dir');
    fs.mkdirSync(dir2, { recursive: true });
    const humanSess = await t1.context.sessions.create({
      agent: agentId,
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Human custom provider session',
    });
    await waitFor(() => humanSess.agentSessionId !== null);
    (humanSess as { prompt: (s: string) => boolean }).prompt('Human work');

    await waitFor(() => {
      const d = readWebhookDelivery(t1.db, deliveryId);
      return (
        d?.session_id != null &&
        readActiveTurn(t1.db, 'session', d.session_id) !== null &&
        readActiveTurn(t1.db, 'session', humanSess.id) !== null
      );
    });
    const whSessId = readWebhookDelivery(t1.db, deliveryId)!.session_id!;
    await waitFor(() => t1.context.sessions.get(whSessId)?.agentSessionId !== null);

    // Operator disables `allowUnattended` before restart -> must tighten immediately!
    const patchProv = await t1.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${providerId}`,
      headers: authHeaders(t1.cookie),
      payload: { allowUnattended: false },
    });
    expect(patchProv.statusCode).toBe(200);
    await t1.app.close();

    // Boot #2: webhook turn is REFUSED & settled failed; human turn STILL resumes in place!
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    const t2 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
    });
    await waitFor(() => t2.context.sessions.get(humanSess.id)?.isAlive() === true);
    await waitFor(() => readActiveTurn(t2.db, 'session', humanSess.id) === null);

    expect(sdkCallRecords).toHaveLength(1);
    expect(t2.context.sessions.get(whSessId)).toBeUndefined();
    expect(t2.context.sessions.find(whSessId)?.status).toBe('error');
    const delAfter = readWebhookDelivery(t2.db, deliveryId)!;
    expect(delAfter.status).toBe('failed');
    expect(delAfter.error).toContain('only available for sessions you start yourself');
  });

  it('Fix 7: later unstamped turns do not inherit settled webhook/cron trigger IDs, and reattach/settle guard already-settled rows', async () => {
    // First turn completes cleanly; second unstamped turn hangs!
    sdkModeForCall = (_callIdx, _opts, promptIdx) => (promptIdx === 0 ? 'complete' : 'hang');
    const t1 = await env.boot();

    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Settled hook',
        slug: 'settled-hook',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { webhook, secret } = whRes.json() as { webhook: { id: string }; secret: string };
    const webhookId = webhook.id;
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/settled-hook',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const deliveryId = delRes.json().deliveryId as string;

    // Wait for Turn 1 to finish and settle the webhook delivery
    await waitFor(() => readWebhookDelivery(t1.db, deliveryId)?.status === 'succeeded');
    const settledBefore = readWebhookDelivery(t1.db, deliveryId)!;
    const origFinishedAt = settledBefore.finished_at;
    const sessId = settledBefore.session_id!;
    expect(readActiveTurn(t1.db, 'session', sessId)).toBeNull();

    // Now start a LATER unstamped turn on that same live session (no `setPendingTurnContext`)
    const liveSess = t1.context.sessions.get(sessId)!;
    expect((liveSess as { prompt: (s: string) => boolean }).prompt('Unstamped later turn')).toBe(true);
    await waitFor(() => readActiveTurn(t1.db, 'session', sessId) !== null);
    const laterTurnRow = readActiveTurn(t1.db, 'session', sessId)!;
    expect(laterTurnRow.webhook_delivery_id).toBeNull();
    expect(laterTurnRow.cron_run_id).toBeNull();
    expect(laterTurnRow.origin).toBe('human');

    await t1.app.close();

    // Boot #2: later turn resumes in place and finishes, while the already-settled delivery is untouched
    sdkModeForCall = null;
    sdkHangMode = 'complete';
    const t2 = await env.boot();
    await waitFor(() => t2.context.sessions.get(sessId)?.isAlive() === true);
    await waitFor(() => readActiveTurn(t2.db, 'session', sessId) === null);

    // Even calling `reattachResumedSession` directly on an already-settled delivery is a no-op
    const liveResumed = t2.context.sessions.get(sessId)!;
    t2.context.webhooks.reattachResumedSession(deliveryId, liveResumed as never);
    t2.context.webhooks.failDeliveryAtBoot(deliveryId, 'must not overwrite');

    const settledAfter = readWebhookDelivery(t2.db, deliveryId)!;
    expect(settledAfter.status).toBe('succeeded');
    expect(settledAfter.finished_at).toBe(origFinishedAt);
    expect(settledAfter.error).toBeNull();
    expect(readWebhook(t2.db, webhookId)?.last_delivery_status).toBe('succeeded');
  });

  it('Fix 8: coding session parked on approval or question records parked_kind and appends the lost-approval warning on resume', async () => {
    for (const kind of ['approval', 'question'] as const) {
      await env.cleanup();
      sdkCallRecords = [];
      sdkModeForCall = null;
      sdkHangMode = kind === 'question' ? 'park-question' : 'park-approval';
      env = makeSharedEnv();

      const t1 = await env.boot();
      const created = await t1.context.sessions.create({
        agent: 'claude',
        cwd: t1.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: `Parked ${kind}`,
        skipPermissions: false,
      });
      await waitFor(() => created.agentSessionId !== null);
      (created as { prompt: (s: string) => boolean }).prompt(`Do action needing ${kind}`);

      await waitFor(() => readActiveTurn(t1.db, 'session', created.id)?.parked_kind === kind);

      // Graceful shutdown MUST keep `parked_kind` intact even as `terminate()` clears pending cards
      await t1.app.close();
      const checkDb = openDatabase(env.dbPath);
      try {
        expect(readActiveTurn(checkDb, 'session', created.id)?.parked_kind).toBe(kind);
      } finally {
        checkDb.close();
      }

      // Boot #2: resume prompt MUST include the exact lost-approval/question sentence
      sdkCallRecords = [];
      sdkHangMode = 'complete';
      await env.boot();
      await waitFor(() => sdkCallRecords.length === 1 && sdkCallRecords[0]!.prompts.length === 1);
      expect(sdkCallRecords[0]!.prompts[0]).toContain(CODING_SESSION_RESUME_PROMPT);
      expect(sdkCallRecords[0]!.prompts[0]).toContain(CODING_SESSION_LOST_APPROVAL_NOTICE);
    }
  });

  it('Nit 1: pendingChatIds stays held across vaultWriteLock until sendMessage claims mailbox rows (preventing duplicate wake turns)', async () => {
    let llmCalls = 0;
    const t = await env.boot({
      plannerLlmFetch: (async () => {
        llmCalls++;
        await sleep(30);
        return textReply('Single resumed turn handled mailbox.');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);
    // Create a notes doc workspace so `sendMessage` awaits `vaultWriteLock` BEFORE `claimPlannerMailboxRows`
    const vaultDir = path.join(t.workspaceRoot, 'notes-vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const vault = t.context.docWorkspaces.create({ name: 'Notes', path: vaultDir, kind: 'notes' });
    const chat = t.context.plannerChats.create({
      title: 'Mailbox race chat',
      modelId: 'gpt-4o-mini',
      docWorkspaceId: vault.id,
    });

    // Seed an interrupted turn + unclaimed mailbox row directly, then invoke boot recovery
    // while `vaultWriteLock` deliberately pauses and kicks `drainAllUnclaimedMailboxes()`.
    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: chat.id,
      origin: 'human',
    });
    insertPlannerMailboxMessage(t.db, {
      id: 'race-m1',
      chat_id: chat.id,
      subagent_id: 'w-race',
      kind: 'coding_agent',
      status: 'idle',
      summary: 'Worker finished right before restart.',
    });

    let lockEntered = false;
    t.context.plannerChats.attachVaultWriteLock(async (_vaultId, fn) => {
      lockEntered = true;
      // Trigger a concurrent mailbox drain RIGHT inside the vaultWriteLock await window
      // (before `claimPlannerMailboxRows` has run). `pendingChatIds` MUST still block it!
      t.context.plannerChats.drainAllUnclaimedMailboxes();
      await sleep(40);
      return fn();
    });

    await t.context.durableTurns.prepareBoot();
    await t.context.durableTurns.startBootRecovery();
    await waitFor(() => lockEntered && llmCalls >= 1 && !t.context.plannerChats.isBusy(chat.id));
    await sleep(60);
    expect(lockEntered).toBe(true);
    expect(llmCalls).toBe(1);
    expect(readAllPlannerMailboxForChat(t.db, chat.id)).toHaveLength(0);
  });

  it('upgrades an older active_turns schema idempotently to accept parked_kind="question" and background_commands_json', () => {
    const legacyDbPath = path.join(env.tmpDir, 'legacy-active-turns.db');
    const db1 = openDatabase(legacyDbPath);
    // Replace active_turns with the pre-fix schema (no 'question' in CHECK, no background_commands_json)
    db1.exec(`
      DROP TABLE active_turns;
      CREATE TABLE active_turns (
        kind                TEXT NOT NULL CHECK (kind IN ('session', 'planner_chat')),
        target_id           TEXT NOT NULL,
        origin              TEXT NOT NULL CHECK (origin IN ('human', 'webhook', 'cron', 'mcp', 'subagent', 'telegram')),
        parent_chat_id      TEXT,
        webhook_delivery_id TEXT,
        cron_run_id         TEXT,
        started_at          INTEGER NOT NULL,
        attempts            INTEGER NOT NULL DEFAULT 0,
        is_wake             INTEGER NOT NULL DEFAULT 0,
        parked_kind         TEXT CHECK (parked_kind IS NULL OR parked_kind IN ('approval', 'browser_help')),
        PRIMARY KEY (kind, target_id)
      );
      INSERT INTO active_turns (kind, target_id, origin, started_at, attempts, is_wake, parked_kind)
      VALUES ('session', 's-old', 'human', 12345, 1, 0, 'approval');
    `);
    db1.close();

    // Re-opening upgrades the table in place, preserving existing rows and enabling new columns/values
    const db2 = openDatabase(legacyDbPath);
    try {
      expect(readActiveTurn(db2, 'session', 's-old')?.attempts).toBe(1);
      expect(readActiveTurn(db2, 'session', 's-old')?.parked_kind).toBe('approval');
      upsertActiveTurn(db2, {
        kind: 'session',
        target_id: 's-q',
        origin: 'human',
        parked_kind: 'question',
        background_commands_json: JSON.stringify(['npm run dev']),
      });
      const upgraded = readActiveTurn(db2, 'session', 's-q')!;
      expect(upgraded.parked_kind).toBe('question');
      expect(upgraded.background_commands_json).toBe('["npm run dev"]');
    } finally {
      db2.close();
    }
  });

  it('Second design review: boot notice names held background commands that kept a session busy before restart', async () => {
    sdkHangMode = 'hold-bg-command';
    const t1 = await env.boot();
    const created = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Dev server session',
    });
    await waitFor(() => created.agentSessionId !== null);
    (created as { prompt: (s: string) => boolean }).prompt('Start the dev server in background');

    // Wait until turn ends while `npm run dev` keeps the session busy and persisted on `active_turns`
    await waitFor(() => {
      const row = readActiveTurn(t1.db, 'session', created.id);
      return Boolean(row?.background_commands_json?.includes('npm run dev'));
    });

    await t1.app.close();

    // Boot #2: visible boot notice on the reactivated session names `npm run dev`
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    const t2 = await env.boot();
    await waitFor(() => t2.context.sessions.get(created.id)?.isAlive() === true);
    await waitFor(() => readActiveTurn(t2.db, 'session', created.id) === null);

    const reactivated = t2.context.sessions.get(created.id)!;
    const events = (
      reactivated as {
        buffer: { replayAfter: (s: number) => { events: Array<{ event: { kind: string; text?: string } }> } };
      }
    ).buffer
      .replayAfter(0)
      .events.map((e) => e.event);
    expect(
      events.some(
        (e) =>
          e.kind === 'notice' &&
          e.text?.includes('Server restarted, resumed (attempt 1).') &&
          e.text?.includes('npm run dev'),
      ),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Code Review Round 2 Regression Tests (R2-1 through R2-6, Nits 2 & 3)
  // -------------------------------------------------------------------------

  it('R2-1: queued prompt with mismatched tree_root for a pending session does NOT hang RunQueue.pump() and delivers once resumed', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({ configOverrides: { MAX_SESSIONS: '2' } });
    const dir2 = path.join(t1.workspaceRoot, 'project-r2-1');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session 1',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session 2',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Work 1');
    await waitFor(() => readActiveTurn(t1.db, 'session', s1.id) !== null);
    await sleep(15);
    (s2 as { prompt: (s: string) => boolean }).prompt('Work 2');
    await waitFor(() => readActiveTurn(t1.db, 'session', s2.id) !== null);

    // Lower maxSessions to 1 so `s2` stays cap-blocked in `pendingQueue` while
    // `RunQueue.init()` runs on boot.
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });

    // Queue a prompt for `s2` whose saved `tree_root` differs from `s2`'s
    // current resolved cwd (e.g. a symlink changed between queue time and boot).
    const mismatchedTree = path.join(t1.workspaceRoot, 'old-symlink-tree');
    insertQueuedPrompt(t1.db, {
      id: 'r2-1-symlink-prompt',
      session_id: s2.id,
      tree_root: mismatchedTree,
      text: 'Prompt after symlink move',
      created_at: Date.now(),
    });

    await t1.app.close();

    // Boot #2: `s1` takes the 1 slot, `s2` is cap-blocked, and `RunQueue.init()`
    // runs right away. Must NOT hang!
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot();
    await waitFor(() => sdkCallRecords.length === 1);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);
    // Even manually forcing a queue pump must return immediately without spinning
    // or deleting the prompt.
    t2.context.webhooks.pumpQueue();
    expect(readQueuedPrompts(t2.db).some((p) => p.id === 'r2-1-symlink-prompt')).toBe(true);

    // Terminate `s1` -> `s2` reactivates in place -> prompt delivers to `s2.id`!
    sdkHangMode = 'complete';
    t2.context.sessions.terminate(s1.id);
    await waitFor(() => t2.context.sessions.get(s2.id)?.isAlive() === true);
    await waitFor(() =>
      sdkCallRecords.some((r) => r.prompts.includes('Prompt after symlink move')),
    );
    expect(readQueuedPrompts(t2.db)).toHaveLength(0);
  });

  it('R2-2: delayed RunQueue.init() skips already-enqueued/granted items and missing-row deliver() releases the tree grant', async () => {
    // 1) Direct unit check on RunQueue.init() deduplication
    let busyRoots: string[] = ['/tree-a'];
    const queue = new RunQueue({ busyTreeRoots: () => busyRoots });
    let runCount = 0;
    const item = {
      id: 'dup-item-1',
      key: '/tree-a',
      enqueuedAt: 100,
      run: async () => {
        runCount++;
      },
    };
    const store = {
      pending: () => [item],
      onQueued: () => {},
      onDequeued: () => {},
    };
    queue.register(store);
    // Live traffic enqueues `item` BEFORE delayed `init()` runs
    expect(queue.enqueue(item, store)).toBe(true);
    expect(queue.depth('/tree-a')).toBe(1);
    queue.init();
    // Duplicate MUST be skipped — depth stays 1 (not 2)!
    expect(queue.depth('/tree-a')).toBe(1);

    // Release busy root -> `item` runs ONCE and holds grant -> another `init()` skips granted item too!
    busyRoots = [];
    queue.pump();
    expect(runCount).toBe(1);
    expect(queue.grantedTo('/tree-a')).toBe('dup-item-1');
    queue.init();
    expect(queue.depth('/tree-a')).toBe(0);
    queue.release('/tree-a', 'dup-item-1');
    expect(queue.grantedTo('/tree-a')).toBeNull();

    // 2) Full integration check: live prompt submitted during boot spacing is NOT
    //    adopted twice when delayed `RunQueue.init()` fires, and tree stays unblocked!
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const dir2 = path.join(t1.workspaceRoot, 'project-r2-2');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Dir1 session',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Dir2 session',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Work 1');
    await waitFor(() => readActiveTurn(t1.db, 'session', s1.id) !== null);
    await sleep(15);
    (s2 as { prompt: (s: string) => boolean }).prompt('Work 2');
    await waitFor(() => readActiveTurn(t1.db, 'session', s2.id) !== null);
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap, durableTurnSpacingMs: 150 });
    // `s1` resumes in place first while `s2` waits on 150 ms spacing
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);

    // Create a second session in `t1.projectDir` and submit a LIVE queued prompt
    // while `s1` holds `t1.projectDir` during spacing!
    const otherOnDir1 = await t2.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Second session on dir1',
    });
    await waitFor(() => otherOnDir1.agentSessionId !== null);
    const submit1 = t2.context.promptQueue.submit(otherOnDir1 as never, 'Live prompt during spacing');
    expect(submit1.queued).toBe(true);

    // Wait for `s2` to launch in place too
    await waitFor(() => t2.context.sessions.get(s2.id)?.isAlive() === true);

    // Release `s1` -> `otherOnDir1` gets `'Live prompt during spacing'` ONCE
    sdkCallRecords[0]!.release({ text: 's1 resumed done' });
    await waitFor(() => sdkCallRecords[1]!.prompts.includes('Live prompt during spacing'));
    sdkCallRecords[1]!.release({ text: 'first live prompt done' });
    await waitFor(() => !otherOnDir1.busy);

    // Tree `t1.projectDir` MUST NOT be permanently blocked by a duplicate ghost grant!
    const submit2 = t2.context.promptQueue.submit(otherOnDir1 as never, 'Follow-up after queue drain');
    expect(submit2.queued).toBe(false);
    expect(t2.context.webhooks.queue.grantedTo(t1.projectDir)).toBeNull();
  });

  it('R2-3: forcing a queued human prompt during boot spacing refuses rather than losing the prompt', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const dir2 = path.join(t1.workspaceRoot, 'project-r2-3');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session 1',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session 2',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Work 1');
    await waitFor(() => readActiveTurn(t1.db, 'session', s1.id) !== null);
    await sleep(15);
    (s2 as { prompt: (s: string) => boolean }).prompt('Work 2');
    await waitFor(() => readActiveTurn(t1.db, 'session', s2.id) !== null);

    insertQueuedPrompt(t1.db, {
      id: 'r2-3-force-prompt',
      session_id: s2.id,
      tree_root: dir2,
      text: 'Do not lose me on force',
      created_at: Date.now(),
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap, durableTurnSpacingMs: 160 });
    await waitFor(() => sdkCallRecords.length === 1);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);
    expect(t2.context.promptQueue.isPromptWaitingForResume('r2-3-force-prompt')).toBe(true);

    // Calling "Send anyway" (`force`) while `s2` has not yet resumed MUST return
    // false and keep the row intact in SQLite!
    expect(t2.context.promptQueue.resolve('r2-3-force-prompt', 'force')).toBe(false);
    expect(readQueuedPrompts(t2.db).some((p) => p.id === 'r2-3-force-prompt')).toBe(true);

    // Once `s2` resumes in place and finishes its resumed turn, the prompt delivers normally!
    await waitFor(() => t2.context.sessions.get(s2.id)?.isAlive() === true);
    await waitFor(() => sdkCallRecords.length === 2 && sdkCallRecords[1]!.prompts.length === 1);
    sdkCallRecords[1]!.release({ text: 's2 resumed done' });
    await waitFor(() => sdkCallRecords[1]!.prompts.includes('Do not lose me on force'));
    expect(readQueuedPrompts(t2.db)).toHaveLength(0);
  });

  it('R2-4: resumed Pocket Agent turn throwing AFTER recording active_turns still settles cron/webhook/parent and frees slots', async () => {
    const t = await env.boot({
      plannerLlmFetch: (async () => textReply('unused')) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);

    const parent = t.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const chat = t.context.plannerChats.create({
      title: 'Failing resumed chat',
      modelId: 'gpt-4o-mini',
      parentChatId: parent.id,
    });

    // Create a skip-overlap cron job and an open cron run + open webhook delivery
    const wsId = chat.workspaceId!;
    const createCronRes = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Pocket cron',
        cwd: wsId,
        agent: 'pocketagent',
        prompt: 'Check things',
        cronExpr: '0 3 * * *',
        timeZone: 'UTC',
        overlapPolicy: 'skip',
        skipPermissions: true,
      },
    });
    expect(createCronRes.statusCode).toBe(201);
    const jobId = createCronRes.json().id as string;
    const cronRunId = 'r2-4-cron-run';
    insertCronRun(t.db, {
      id: cronRunId,
      job_id: jobId,
      job_name: 'Pocket cron',
      agent: 'pocketagent',
      status: 'running',
      trigger: 'schedule',
      scheduled_for: Date.now() - 1000,
      started_at: Date.now() - 1000,
      finished_at: null,
      session_id: null,
      agent_session_id: null,
      cwd: wsId,
      error: null,
      planner_chat_id: chat.id,
    });

    const whRes = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Pocket hook',
        slug: 'r2-4-pocket-hook',
        cwd: t.projectDir,
        agent: `pocket:${wsId}`,
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whRes.statusCode).toBe(201);
    const webhookId = (whRes.json() as { webhook: { id: string } }).webhook.id;
    const deliveryId = 'r2-4-delivery';
    t.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
            signature_state, skip_permissions_enabled, payload_json, payload_bytes,
            payload_truncated, received_at, started_at, planner_chat_id, cwd)
         VALUES (?, ?, 'Pocket hook', ?, 'running', 'webhook', 'hash1', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
      )
      .run(deliveryId, webhookId, `pocket:${wsId}`, Date.now() - 1000, Date.now() - 1000, chat.id, t.projectDir);

    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: chat.id,
      origin: 'cron',
      parent_chat_id: parent.id,
      webhook_delivery_id: deliveryId,
      cron_run_id: cronRunId,
    });
    upsertSubagentWatch(t.db, {
      kind: 'pocket_agent',
      subagent_id: chat.id,
      parent_chat_id: parent.id,
    });

    // Inject a failure AFTER `sendMessage` writes `active_turns` (simulating ENOSPC
    // when persisting the resumed `user_prompt` event).
    const origPersist = (
      t.context.plannerChats as unknown as {
        persist: (wsPath: string, chatId: string, event: { kind: string }) => Promise<void>;
      }
    ).persist.bind(t.context.plannerChats);
    vi.spyOn(
      t.context.plannerChats as unknown as {
        persist: (wsPath: string, chatId: string, event: { kind: string }) => Promise<void>;
      },
      'persist',
    ).mockImplementation(async (wsPath, cid, event) => {
      if (cid === chat.id && event.kind === 'user_prompt') {
        throw new Error('ENOSPC: simulated disk full');
      }
      return origPersist(wsPath, cid, event);
    });

    await t.context.durableTurns.prepareBoot();
    await t.context.durableTurns.startBootRecovery();

    // Wait for `sendMessage` to fail and `handleTurnError` to settle EVERYTHING!
    await waitFor(
      () =>
        readCronRun(t.db, cronRunId)?.status === 'failed' &&
        readWebhookDelivery(t.db, deliveryId)?.status === 'failed',
    );
    expect(readActiveTurn(t.db, 'planner_chat', chat.id)).toBeNull();
    expect(readCronRun(t.db, cronRunId)?.error).toContain('ENOSPC');
    expect(readWebhookDelivery(t.db, deliveryId)?.error).toContain('ENOSPC');

    // Concurrency slots MUST be freed: cron `skip`-overlap job can fire again!
    const nextRun = await t.context.cron.runNow(jobId);
    expect(nextRun.status).not.toBe('skipped');
    // Parent chat MUST have been notified (either in mailbox or already woken)
    await waitFor(
      async () =>
        readAllPlannerMailboxForChat(t.db, parent.id).length > 0 ||
        (await t.context.plannerChats.history(parent.id)).some(
          (e) => e.kind === 'user_prompt' && e.text.includes('ENOSPC'),
        ),
    );
  });

  it('R2-5: interrupted subagent turns on attended-only custom Claude and subscription Pocket Agent models still resume (matching live)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      plannerLlmFetch: hangingFetch(),
    });
    await configurePlannerLlm(t1);

    // 1) Custom Claude provider with `allowUnattended: false`
    const createProv = await t1.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Attended Custom Claude',
        baseUrl: 'https://gateway.example.test',
        apiKey: 'sk-test-attended-only',
        models: ['claude-sonnet-4-6'],
        defaultModel: 'claude-sonnet-4-6',
        allowUnattended: false,
      },
    });
    expect(createProv.statusCode).toBe(201);
    const customAgentId = createProv.json().id as string;

    // 2) Subscription Pocket Agent provider with `allowUnattended: false`
    const subProv = insertPlannerProvider(t1.db, {
      id: 'sub-prov-r2-5',
      label: 'Claude Subscription',
      kind: 'claude-oauth',
      baseUrl: 'https://api.anthropic.com',
      secretCiphertext: encryptSecret(
        JSON.stringify({
          accessToken: 'tok-r2-5',
          refreshToken: 'ref-r2-5',
          expiresAt: Date.now() + 3_600_000,
        }),
        Buffer.from(ENC_KEY, 'base64'),
      ),
      allowUnattended: false,
      sortOrder: 5,
      createdAt: Date.now(),
    });
    insertPlannerModel(t1.db, {
      id: 'sub-model-row-r2-5',
      providerId: subProv.id,
      modelId: 'claude-sub-sonnet',
      label: 'Claude Sub Sonnet',
      sortOrder: 5,
      createdAt: Date.now(),
    });

    const parent = t1.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const codingSub = await t1.context.sessions.create({
      agent: customAgentId,
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Coding subagent on attended-only provider',
      plannerChatId: parent.id,
    });
    await waitFor(() => codingSub.agentSessionId !== null);
    t1.context.sessions.setPendingTurnContext(codingSub.id, {
      origin: 'subagent',
      parentChatId: parent.id,
    });
    (codingSub as { prompt: (s: string) => boolean }).prompt('Subagent coding work');
    await waitFor(() => readActiveTurn(t1.db, 'session', codingSub.id) !== null);

    const pocketSub = t1.context.plannerChats.create({
      title: 'Pocket subagent on subscription model',
      modelId: 'claude-sub-sonnet',
      parentChatId: parent.id,
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: pocketSub.id,
      origin: 'subagent',
      parent_chat_id: parent.id,
    });

    const snap = env.sigkillSnapshot(t1.db);

    // Boot #2: BOTH subagents MUST be admitted (not rejected by `allow_unattended`)!
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    let pocketSubResumed = false;
    const t2 = await env.boot({
      dbPath: snap,
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        if (body.model === 'claude-sub-sonnet') {
          pocketSubResumed = true;
          const anthropicSse =
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":5}}}\n\n' +
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Subagent resumed cleanly."}}\n\n' +
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n';
          return new Response(anthropicSse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return textReply('Subagent resumed cleanly.');
      }) as unknown as typeof fetch,
    });

    await waitFor(
      () =>
        t2.context.sessions.get(codingSub.id)?.isAlive() === true && pocketSubResumed,
    );
    expect(t2.context.sessions.find(codingSub.id)?.status).toBe('running');
  });

  it('R2-6: a slow vaultWriteLock on one Pocket Agent chat does NOT stall other boot re-activations', async () => {
    const llmChats: string[] = [];
    const t = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const last = [...body.messages].reverse().find((m) => m.role === 'user');
        llmChats.push(String(last?.content ?? ''));
        return textReply('Done');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);

    const vaultDir = path.join(t.workspaceRoot, 'slow-notes-vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const vault = t.context.docWorkspaces.create({ name: 'Slow Notes', path: vaultDir, kind: 'notes' });

    const slowChat = t.context.plannerChats.create({
      title: 'Slow vault chat',
      modelId: 'gpt-4o-mini',
      docWorkspaceId: vault.id,
    });
    const fastChat = t.context.plannerChats.create({
      title: 'Fast normal chat',
      modelId: 'gpt-4o-mini',
    });

    // Give `slowChat` an earlier `started_at` so `pump()` pops `slowChat` FIRST!
    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: slowChat.id,
      origin: 'human',
      started_at: Date.now() - 5000,
    });
    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: fastChat.id,
      origin: 'human',
      started_at: Date.now() - 1000,
    });
    insertPlannerMailboxMessage(t.db, {
      id: 'r2-6-slow-m1',
      chat_id: slowChat.id,
      subagent_id: 'w-slow',
      kind: 'coding_agent',
      status: 'idle',
      summary: 'Slow vault mailbox payload',
    });

    let releaseSlowLock!: () => void;
    let slowLockEntered = false;
    t.context.plannerChats.attachVaultWriteLock(async (_vaultId, fn) => {
      slowLockEntered = true;
      await new Promise<void>((resolve) => {
        releaseSlowLock = resolve;
      });
      return fn();
    });

    await t.context.durableTurns.prepareBoot();
    // `startBootRecovery()` MUST resolve immediately while `slowChat` is still
    // blocked inside `vaultWriteLock`, and `fastChat` MUST run without waiting!
    await t.context.durableTurns.startBootRecovery();
    await waitFor(() => slowLockEntered && llmChats.length === 1);
    expect(llmChats[0]).not.toContain('Slow vault mailbox payload');
    // Meanwhile, concurrent drain on `slowChat` is STILL blocked by `pendingChatIds` (Nit 1)
    t.context.plannerChats.drainAllUnclaimedMailboxes();
    await sleep(30);
    expect(llmChats).toHaveLength(1);

    // Now release `slowChat`'s lock -> it claims its mailbox and completes ONCE
    releaseSlowLock();
    await waitFor(() => llmChats.length === 2 && !t.context.plannerChats.isBusy(slowChat.id));
    expect(llmChats[1]).toContain('Slow vault mailbox payload');
    expect(readAllPlannerMailboxForChat(t.db, slowChat.id)).toHaveLength(0);
  });

  it('Round-2 Nit 2 & Nit 3: RunQueue starts once coding sessions launch (not behind planner spacing), and boot model check matches resolveModelId', async () => {
    // --- Nit 2: 1 coding session + 2 planner chats with 400 ms spacing ---
    sdkHangMode = 'hang';
    const t1 = await env.boot({ plannerLlmFetch: hangingFetch() });
    await configurePlannerLlm(t1);

    const dir2 = path.join(t1.workspaceRoot, 'nit2-dir');
    fs.mkdirSync(dir2, { recursive: true });
    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Only coding session',
    });
    await waitFor(() => s1.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Work 1');
    await waitFor(() => readActiveTurn(t1.db, 'session', s1.id) !== null);

    // Queue a webhook delivery on a DIFFERENT tree (`dir2`) by briefly occupying `dir2`
    const blocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Temp blocker',
    });
    await waitFor(() => blocker.agentSessionId !== null);
    (blocker as { prompt: (s: string) => boolean }).prompt('Block dir2');
    await waitFor(() => blocker.busy);

    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Nit 2 queued hook',
        slug: 'nit2-hook',
        cwd: dir2,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/nit2-hook',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const queuedDeliveryId = delRes.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(t1.db, queuedDeliveryId)?.status === 'queued');

    const p1 = t1.context.plannerChats.create({ title: 'Spaced planner 1', modelId: 'gpt-4o-mini' });
    const p2 = t1.context.plannerChats.create({ title: 'Spaced planner 2', modelId: 'gpt-4o-mini' });
    upsertActiveTurn(t1.db, { kind: 'planner_chat', target_id: p1.id, origin: 'human' });
    upsertActiveTurn(t1.db, { kind: 'planner_chat', target_id: p2.id, origin: 'human' });

    // Snapshot while `blocker` keeps `queuedDeliveryId` in `queued`, then remove
    // `blocker` from `active_turns` on the snapshot DB so ONLY `s1` (1 coding
    // session) + `p1` & `p2` (2 planner chats) are queued at boot.
    const snap = env.sigkillSnapshot(t1.db);
    const snapDb = openDatabase(snap);
    try {
      deleteActiveTurn(snapDb, 'session', blocker.id);
      expect(readWebhookDelivery(snapDb, queuedDeliveryId)?.status).toBe('queued');
    } finally {
      snapDb.close();
    }

    // Boot #2 with 400 ms spacing: `s1` launches immediately, then `p1` and `p2`
    // wait on spacing (800 ms total). `RunQueue` MUST start immediately after `s1`
    // so `queuedDeliveryId` runs BEFORE `p1`/`p2` finish spacing!
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    const bootStart = Date.now();
    const t2 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 400,
      plannerLlmFetch: (async () => textReply('planner ok')) as unknown as typeof fetch,
    });
    await waitFor(() => readWebhookDelivery(t2.db, queuedDeliveryId)?.status === 'succeeded');
    expect(Date.now() - bootStart).toBeLessThan(350);

    // --- Nit 3: chat.lastModelId=null with API-key workspace default vs subscription global default ---
    const subProv = insertPlannerProvider(t2.db, {
      id: 'sub-prov-nit3',
      label: 'Sub Provider Nit3',
      kind: 'claude-oauth',
      baseUrl: 'https://api.anthropic.com',
      allowUnattended: false,
      sortOrder: 9,
      createdAt: Date.now(),
    });
    insertPlannerModel(t2.db, {
      id: 'sub-model-nit3',
      providerId: subProv.id,
      modelId: 'claude-sub-nit3',
      label: 'Claude Sub Nit3',
      sortOrder: 9,
      createdAt: Date.now(),
    });
    // Workspace default is an API-key model, but global lastModelId (what `resolveModelId`
    // actually chooses when `chat.lastModelId` is null!) is the subscription model!
    const ws = t2.context.plannerWorkspaces.getDefault()!;
    // Create the chat BEFORE setting workspace default so `chat.lastModelId` is NULL,
    // then set workspace default to an API-key model (`gpt-4o-mini`) while global
    // `PLANNER_LAST_MODEL_ID_KEY` (what `resolveModelId` actually picks!) is the
    // subscription model (`claude-sub-nit3`, `allowUnattended: false`).
    const nullModelChat = t2.context.plannerChats.create({ title: 'Null lastModelId chat' });
    expect(nullModelChat.lastModelId).toBeNull();
    t2.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o-mini');
    writeSetting(t2.db, PLANNER_LAST_MODEL_ID_KEY, 'claude-sub-nit3');

    const whNit3 = await t2.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t2.cookie),
      payload: {
        name: 'Nit 3 hook',
        slug: 'nit3-hook',
        cwd: dir2,
        agent: `pocket:${ws.id}`,
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const whNit3Id = (whNit3.json() as { webhook: { id: string } }).webhook.id;
    const delNit3 = 'nit3-delivery';
    t2.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
            signature_state, skip_permissions_enabled, payload_json, payload_bytes,
            payload_truncated, received_at, started_at, planner_chat_id, cwd)
         VALUES (?, ?, 'Nit 3 hook', ?, 'running', 'webhook', 'hash2', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
      )
      .run(delNit3, whNit3Id, `pocket:${ws.id}`, Date.now(), Date.now(), nullModelChat.id, dir2);
    upsertActiveTurn(t2.db, {
      kind: 'planner_chat',
      target_id: nullModelChat.id,
      origin: 'webhook',
      webhook_delivery_id: delNit3,
    });

    await t2.context.durableTurns.prepareBoot();
    await t2.context.durableTurns.startBootRecovery();
    // MUST be refused because `resolveModelId` would pick `claude-sub-nit3` (allowUnattended=false)!
    const delAfter = readWebhookDelivery(t2.db, delNit3)!;
    expect(delAfter.status).toBe('failed');
    expect(delAfter.error).toContain('unattended use disabled');
    expect(readActiveTurn(t2.db, 'planner_chat', nullModelChat.id)).toBeNull();
  });

  it('R3-1: deferred human prompt is visible in queuedByTree, forSession, WS attach replay, and MCP waitForTurn, refuses force, and can be cancelled', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const dir2 = path.join(t1.workspaceRoot, 'r3-1-dir2');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Slot holder',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Cap-held session',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Hold slot 1');
    (s2 as { prompt: (s: string) => boolean }).prompt('Interrupted in dir2');
    await waitFor(
      () => readActiveTurn(t1.db, 'session', s1.id) !== null && readActiveTurn(t1.db, 'session', s2.id) !== null,
    );

    const now = Date.now();
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 5000, 'session', s1.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 1000, 'session', s2.id);

    const deferredPromptId = 'r3-1-deferred-prompt';
    insertQueuedPrompt(t1.db, {
      id: deferredPromptId,
      session_id: s2.id,
      tree_root: dir2,
      text: 'Human follow-up while cap-held',
      created_at: now - 500,
    });

    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });

    const snap = env.sigkillSnapshot(t1.db);

    // Boot #2 with `maxSessions = 1`: `s1` takes the single slot in place, so `s2`
    // stays visibly resuming in the boot gate with `deferredPromptId` queued behind it.
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);
    expect(t2.context.sessions.find(s2.id)?.resuming).toBe(true);
    expect(t2.context.sessions.find(s2.id)?.resumingReason).toBe(
      'Resuming — waiting for a free session slot',
    );

    // 1. Visible in `queuedByTree()` and `forSession()` with `waitingForResume: true`
    const treeQueued = t2.context.promptQueue.queuedByTree().get(dir2) ?? [];
    expect(treeQueued).toHaveLength(1);
    expect(treeQueued[0]).toMatchObject({
      id: deferredPromptId,
      kind: 'prompt',
      sessionId: s2.id,
      waitingForResume: true,
    });
    expect(t2.context.promptQueue.forSession(s2.id)).toEqual([
      {
        promptId: deferredPromptId,
        position: 1,
        treeRoot: dir2,
        waitingForResume: true,
      },
    ]);

    // 2. Visible to MCP `waitForTurn(s2.id)` as `queued` ("resuming after a server restart", NEVER `ended`)
    const mcpWait = await t2.context.mcpWork.waitForTurn(s2.id, 1);
    expect(mcpWait.state).toBe('queued');
    expect(mcpWait.sessionId).toBe(s2.id);
    expect(mcpWait.note).toContain('resuming after a server restart');

    // 3. Replayed on WS attach to the resuming session (no `session_ended`), refuses `force`,
    //    allows `cancel`, and accepts a live WS prompt queued behind the resuming session!
    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const messages: ServerMessage[] = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: s2.id }));
      await waitFor(() =>
        messages.some(
          (m) =>
            m.type === 'prompt_queued' &&
            m.sessionId === s2.id &&
            m.promptId === deferredPromptId &&
            m.waitingForResume === true,
        ),
      );
      expect(messages.some((m) => m.type === 'error' && m.code === 'session_ended')).toBe(false);

      // Force MUST be refused while session is in the boot gate
      ws.send(
        JSON.stringify({
          type: 'queued_prompt',
          sessionId: s2.id,
          promptId: deferredPromptId,
          action: 'force',
        }),
      );
      await waitFor(() =>
        messages.some((m) => m.type === 'error' && m.code === 'session_not_running'),
      );
      expect(readQueuedPrompts(t2.db).some((r) => r.id === deferredPromptId)).toBe(true);

      // Cancel MUST remove the human prompt and emit `prompt_released`
      ws.send(
        JSON.stringify({
          type: 'queued_prompt',
          sessionId: s2.id,
          promptId: deferredPromptId,
          action: 'cancel',
        }),
      );
      await waitFor(() =>
        messages.some(
          (m) =>
            m.type === 'prompt_released' &&
            m.sessionId === s2.id &&
            m.promptId === deferredPromptId &&
            m.reason === 'cancelled',
        ),
      );
      expect(readQueuedPrompts(t2.db)).toHaveLength(0);
      expect(t2.context.promptQueue.forSession(s2.id)).toHaveLength(0);
      expect(t2.context.promptQueue.queuedByTree().get(dir2)).toBeUndefined();

      // Sending a new prompt over WS while `s2` is resuming queues it cleanly under `s2.id`!
      ws.send(JSON.stringify({ type: 'prompt', sessionId: s2.id, text: 'Typed while resuming' }));
      await waitFor(() =>
        messages.some(
          (m) =>
            m.type === 'prompt_queued' &&
            m.sessionId === s2.id &&
            m.waitingForResume === true &&
            m.promptId !== deferredPromptId,
        ),
      );

      // Free slot 1 -> `s2` reactivates in place and WS receives a fresh `attached` frame with new epoch!
      t2.context.sessions.terminate(s1.id);
      await waitFor(() =>
        messages.some((m) => m.type === 'attached' && m.session.id === s2.id && m.session.status === 'running'),
      );
    } finally {
      ws.close();
      await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    }
  });

  it('R3-2: browsers.shutdown() runs AFTER shutdown cutoff and BEFORE sessions.shutdown(), preserving turns that error as Chromium closes', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const s = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Browser-using session',
    });
    await waitFor(() => s.agentSessionId !== null);
    (s as { prompt: (text: string) => boolean }).prompt('Drive shared Chromium');
    await waitFor(() => readActiveTurn(t1.db, 'session', s.id) !== null);

    const order: string[] = [];
    let shuttingDownWhenBrowsersClosed = false;
    const origBrowsersShutdown = t1.context.browsers.shutdown.bind(t1.context.browsers);
    const origSessionsShutdown = t1.context.sessions.shutdown.bind(t1.context.sessions);

    vi.spyOn(t1.context.browsers, 'shutdown').mockImplementation(async () => {
      order.push('browsers.shutdown');
      shuttingDownWhenBrowsersClosed = t1.context.sessions.isShuttingDown();
      // Simulate the session's tool failing mid-turn as Chromium closes under it:
      // `turn_complete` fires during `browsers.shutdown()`, BEFORE `sessions.shutdown()`.
      sdkCallRecords[0]!.release({ isError: true, text: 'Target page, context or browser has been closed' });
      await waitFor(() => !s.busy);
      await origBrowsersShutdown();
    });
    vi.spyOn(t1.context.sessions, 'shutdown').mockImplementation(async () => {
      order.push('sessions.shutdown');
      await origSessionsShutdown();
    });

    await t1.app.close();

    // Cutoff ALREADY ran before `browsers.shutdown()`, and `browsers.shutdown()`
    // still ran BEFORE `sessions.shutdown()` (PA-178).
    expect(shuttingDownWhenBrowsersClosed).toBe(true);
    expect(order).toEqual(['browsers.shutdown', 'sessions.shutdown']);

    // Because `beginShutdown` snapshotted `s` BEFORE `browsers.shutdown()`, its
    // `active_turns` row survived the browser-close error and resumes on Boot #2!
    const checkDb = openDatabase(env.dbPath);
    try {
      expect(readActiveTurn(checkDb, 'session', s.id)).not.toBeNull();
    } finally {
      checkDb.close();
    }

    sdkCallRecords = [];
    sdkHangMode = 'complete';
    const t2 = await env.boot();
    await waitFor(() => t2.context.sessions.get(s.id)?.isAlive() === true);
    const resumed = sdkCallRecords.find((r) => r.options.resume === s.agentSessionId);
    expect(resumed).toBeDefined();
    expect(resumed!.prompts[0]).toContain(CODING_SESSION_RESUME_PROMPT);
  });

  it('R3-3: persisted human prompt is adopted on a full RunQueue and delivers to the same session id after resume completes', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const dir2 = path.join(t1.workspaceRoot, 'r3-3-full-queue');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Cap holder',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Session with queued human prompt',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Hold cap');
    (s2 as { prompt: (s: string) => boolean }).prompt('Original turn');
    await waitFor(
      () => readActiveTurn(t1.db, 'session', s1.id) !== null && readActiveTurn(t1.db, 'session', s2.id) !== null,
    );

    const now = Date.now();
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 5000, 'session', s1.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 1000, 'session', s2.id);

    // Fill `dir2`'s RunQueue with `DEFAULT_MAX_QUEUED_PER_KEY` queued webhook deliveries
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Burst hook',
        slug: 'r3-3-burst',
        cwd: dir2,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whRes.statusCode).toBe(201);
    const { webhook: burstWh, secret: burstSecret } = whRes.json() as {
      webhook: { id: string };
      secret: string;
    };
    const burstBody = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: now });
    const seedRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/r3-3-burst',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(burstSecret, burstBody),
      },
      payload: burstBody,
    });
    const seedDeliveryId = seedRes.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(t1.db, seedDeliveryId)?.status === 'queued');
    const seedRow = readWebhookDelivery(t1.db, seedDeliveryId)!;
    for (let i = 1; i < DEFAULT_MAX_QUEUED_PER_KEY; i++) {
      t1.db
        .prepare(
          `INSERT INTO webhook_deliveries
             (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
              signature_state, skip_permissions_enabled, payload_json, payload_bytes,
              payload_truncated, received_at, cwd, queue_key, queued_at, queued_spec_json)
           VALUES (?, ?, 'Burst hook', 'claude', 'queued', 'webhook', ?, 'valid', 1, '{}', 2, 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          `r3-3-wh-${i}`,
          burstWh.id,
          `h-${i}`,
          now + i,
          dir2,
          seedRow.queue_key,
          now + i,
          seedRow.queued_spec_json,
        );
    }

    const humanPromptId = 'r3-3-human-prompt';
    insertQueuedPrompt(t1.db, {
      id: humanPromptId,
      session_id: s2.id,
      tree_root: dir2,
      text: 'Important human follow-up on full queue',
      created_at: now - 100,
    });

    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });

    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);
    expect(t2.context.webhooks.queuedByTree().get(dir2)?.length ?? 0).toBe(
      DEFAULT_MAX_QUEUED_PER_KEY,
    );
    // Persisted human prompt is adopted cleanly alongside the full webhook queue
    expect(t2.context.promptQueue.forSession(s2.id)).toHaveLength(1);

    const released: Array<{ sessionId: string; promptId: string; reason: string }> = [];
    t2.context.promptQueue.subscribe({
      onQueued: () => {},
      onReleased: (sessionId, promptId, reason) => {
        released.push({ sessionId, promptId, reason });
      },
    });

    // Free slot 1 so `s2` reactivates in place and runs its direct resume prompt,
    // then finishes -> `humanPromptId` (oldest in queue) delivers to `s2.id`!
    t2.context.sessions.terminate(s1.id);
    await waitFor(() => t2.context.sessions.get(s2.id)?.isAlive() === true);
    const s2Rec = sdkCallRecords.find((r) => r.options.resume === s2.agentSessionId);
    expect(s2Rec).toBeDefined();
    await waitFor(() => s2Rec!.prompts.length === 1);
    s2Rec!.release({ text: 'resume done' });

    await waitFor(() =>
      released.some((r) => r.promptId === humanPromptId && r.sessionId === s2.id && r.reason === 'sent'),
    );
    expect(readQueuedPrompts(t2.db).some((r) => r.id === humanPromptId)).toBe(false);
    await waitFor(() => s2Rec!.prompts.some((p) => p.includes('Important human follow-up on full queue')));
  });

  it('R3-4: queued human prompt never jumps ahead of direct boot resume prompt or inherits webhook origin (two sessions sharing a tree resume without deadlock)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();

    // Two sessions in the SAME tree (`t1.projectDir`): `sBlocker` (human, older)
    // and `sWh` (webhook, newer), plus a persisted human prompt for `sWh` with
    // an artificially OLDER `created_at` to prove it cannot jump ahead of `sWh`'s resume prompt!
    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Tree blocker',
    });
    const sWh = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Webhook session',
    });
    await waitFor(() => sBlocker.agentSessionId !== null && sWh.agentSessionId !== null);

    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'R3-4 hook',
        slug: 'r3-4-hook',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const whId = (whRes.json() as { webhook: { id: string } }).webhook.id;
    const deliveryId = 'r3-4-delivery';
    const now = Date.now();
    t1.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
            signature_state, skip_permissions_enabled, payload_json, payload_bytes,
            payload_truncated, received_at, started_at, session_id, cwd)
         VALUES (?, ?, 'R3-4 hook', 'claude', 'running', 'webhook', 'h-r3-4', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
      )
      .run(deliveryId, whId, now - 6000, now - 5000, sWh.id, t1.projectDir);

    (sBlocker as { prompt: (s: string) => boolean }).prompt('Blocking turn');
    t1.context.sessions.setPendingTurnContext(sWh.id, {
      origin: 'webhook',
      webhookDeliveryId: deliveryId,
    });
    (sWh as { prompt: (s: string) => boolean }).prompt('Webhook turn');
    await waitFor(
      () =>
        readActiveTurn(t1.db, 'session', sBlocker.id) !== null &&
        readActiveTurn(t1.db, 'session', sWh.id) !== null,
    );

    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 10_000, 'session', sBlocker.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 5_000, 'session', sWh.id);

    const humanPromptId = 'r3-4-human-prompt';
    insertQueuedPrompt(t1.db, {
      id: humanPromptId,
      session_id: sWh.id,
      tree_root: t1.projectDir,
      text: 'Human message that must run SECOND with human origin',
      // Deliberately OLDER than `sWh`'s `started_at`!
      created_at: now - 30_000,
    });

    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });

    // Round 4 §2: BOTH interrupted sessions sharing `t1.projectDir` reactivate
    // in place and receive their resume prompts DIRECTLY (restoring pre-restart
    // occupancy, zero deadlock!), while `humanPromptId` stays queued behind them!
    await waitFor(
      () =>
        t2.context.sessions.get(sBlocker.id)?.isAlive() === true &&
        t2.context.sessions.get(sWh.id)?.isAlive() === true,
    );
    const blockerRec = sdkCallRecords.find((r) => r.options.resume === sBlocker.agentSessionId)!;
    const whRec = sdkCallRecords.find((r) => r.options.resume === sWh.agentSessionId)!;

    await waitFor(() => blockerRec.prompts.length === 1 && whRec.prompts.length === 1);
    expect(whRec.prompts[0]).toContain(CODING_SESSION_RESUME_PROMPT);
    const activeDuringResume = readActiveTurn(t2.db, 'session', sWh.id);
    expect(activeDuringResume?.origin).toBe('webhook');
    expect(activeDuringResume?.webhook_delivery_id).toBe(deliveryId);
    expect(readWebhookDelivery(t2.db, deliveryId)?.status).toBe('running');
    expect(t2.context.promptQueue.forSession(sWh.id).some((q) => q.promptId === humanPromptId)).toBe(true);

    // Release `sBlocker` first: `sWh` still holds the tree for its webhook resume turn!
    blockerRec.release({ text: 'blocker done' });
    await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
    expect(whRec.prompts).toHaveLength(1);

    // Release `sWh`'s resume turn -> webhook settles `'succeeded'`, AND THEN
    // `humanPromptId` delivers SECOND to `sWh.id` with `origin === 'human'` and `webhook_delivery_id === null`!
    whRec.release({ text: 'webhook resumed done' });
    await waitFor(() => readWebhookDelivery(t2.db, deliveryId)?.status === 'succeeded');
    await waitFor(() => whRec.prompts.length === 2);
    expect(whRec.prompts[1]).toBe('Human message that must run SECOND with human origin');
    const activeDuringHuman = readActiveTurn(t2.db, 'session', sWh.id);
    expect(activeDuringHuman?.origin).toBe('human');
    expect(activeDuringHuman?.webhook_delivery_id).toBeNull();

    // Release human turn -> tree ends completely free!
    whRec.release({ text: 'human done' });
    await waitFor(() => readActiveTurn(t2.db, 'session', sWh.id) === null);
    expect(t2.context.sessions.busyTreeRoots()).toHaveLength(0);
    expect(t2.context.sessions.find(sBlocker.id)?.busy).toBe(false);
  });

  it('R3-5: superseded Pocket Agent boot re-activation detaches webhook/cron watchers and settles triggers so a live human turn never settles them', async () => {
    let resolveHumanTurn: ((res: Response) => void) | null = null;
    const t = await env.boot({
      plannerLlmFetch: (async () => {
        return await new Promise<Response>((resolve) => {
          resolveHumanTurn = resolve;
        });
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);

    const chat1 = t.context.plannerChats.create({ title: 'Superseded during appendNotice', modelId: 'gpt-4o-mini' });
    const chat2 = t.context.plannerChats.create({ title: 'Superseded on busy throw', modelId: 'gpt-4o-mini' });
    const wsId = chat1.workspaceId!;

    const cron1Res = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'R3-5 cron 1',
        cwd: wsId,
        agent: 'pocketagent',
        prompt: 'Cron 1',
        cronExpr: '0 3 * * *',
        timeZone: 'UTC',
        overlapPolicy: 'skip',
        skipPermissions: true,
      },
    });
    const cronJob1 = cron1Res.json().id as string;
    const cron2Res = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'R3-5 cron 2',
        cwd: wsId,
        agent: 'pocketagent',
        prompt: 'Cron 2',
        cronExpr: '0 4 * * *',
        timeZone: 'UTC',
        overlapPolicy: 'skip',
        skipPermissions: true,
      },
    });
    const cronJob2 = cron2Res.json().id as string;

    const whRes = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'R3-5 hook',
        slug: 'r3-5-hook',
        cwd: t.projectDir,
        agent: `pocket:${wsId}`,
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const whId = (whRes.json() as { webhook: { id: string } }).webhook.id;
    const now = Date.now();

    const del1 = 'r3-5-del-1';
    const del2 = 'r3-5-del-2';
    const cronRun1 = 'r3-5-cron-1';
    const cronRun2 = 'r3-5-cron-2';
    for (const [delId, cid] of [
      [del1, chat1.id],
      [del2, chat2.id],
    ] as const) {
      t.db
        .prepare(
          `INSERT INTO webhook_deliveries
             (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
              signature_state, skip_permissions_enabled, payload_json, payload_bytes,
              payload_truncated, received_at, started_at, planner_chat_id, cwd)
           VALUES (?, ?, 'R3-5 hook', ?, 'running', 'webhook', ?, 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
        )
        .run(delId, whId, `pocket:${wsId}`, `h-${delId}`, now - 2000, now - 2000, cid, t.projectDir);
    }
    insertCronRun(t.db, {
      id: cronRun1,
      job_id: cronJob1,
      job_name: 'R3-5 cron 1',
      agent: 'pocketagent',
      status: 'running',
      trigger: 'schedule',
      scheduled_for: now - 2000,
      started_at: now - 2000,
      finished_at: null,
      session_id: null,
      agent_session_id: null,
      cwd: wsId,
      error: null,
      planner_chat_id: chat1.id,
    });
    insertCronRun(t.db, {
      id: cronRun2,
      job_id: cronJob2,
      job_name: 'R3-5 cron 2',
      agent: 'pocketagent',
      status: 'running',
      trigger: 'schedule',
      scheduled_for: now - 1500,
      started_at: now - 1500,
      finished_at: null,
      session_id: null,
      agent_session_id: null,
      cwd: wsId,
      error: null,
      planner_chat_id: chat2.id,
    });

    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: chat1.id,
      origin: 'webhook',
      webhook_delivery_id: del1,
      cron_run_id: cronRun1,
      started_at: now - 2000,
    });
    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: chat2.id,
      origin: 'webhook',
      webhook_delivery_id: del2,
      cron_run_id: cronRun2,
      started_at: now - 1500,
    });

    // Case 1: simulate a live turn appearing during `appendNotice` (defensive guard:
    // normally the boot gate makes `isBusy(chat1.id) === true` so live callers queue).
    const origAppendNotice = t.context.plannerChats.appendNotice.bind(t.context.plannerChats);
    let liveTurn1Promise: Promise<void> | null = null;
    vi.spyOn(t.context.plannerChats, 'appendNotice').mockImplementation(async (cid, level, text) => {
      await origAppendNotice(cid, level, text);
      if (cid === chat1.id && level === 'info' && text.includes('Server restarted')) {
        const gen = t.context.plannerChats.sendMessage(chat1.id, 'Human live takeover', {
          origin: 'human',
          fromBootResume: true,
        });
        liveTurn1Promise = (async () => {
          for await (const _e of gen) {
            // drain
          }
        })();
        await waitFor(() => t.context.plannerChats.hasLiveTurn(chat1.id));
      }
    });

    // Case 2: `sendMessage` on `chat2` throws `PlannerChatError('busy')` AFTER
    // boot watchers were attached -> `failReactivation` MUST detach watchers and settle!
    const origSendMessage = t.context.plannerChats.sendMessage.bind(t.context.plannerChats);
    let threwBusyOnce = false;
    vi.spyOn(t.context.plannerChats, 'sendMessage').mockImplementation((cid, text, opts) => {
      if (cid === chat2.id && !threwBusyOnce && text.includes(PLANNER_CHAT_RESUME_PROMPT)) {
        threwBusyOnce = true;
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          next: () => Promise.reject(new PlannerChatError('Chat is already busy.', 'busy', 409)),
          return: () => Promise.resolve({ done: true as const, value: undefined }),
          throw: (err: unknown) => Promise.reject(err),
        } as unknown as ReturnType<typeof origSendMessage>;
      }
      return origSendMessage(cid, text, opts);
    });

    await t.context.durableTurns.prepareBoot();
    await t.context.durableTurns.startBootRecovery();

    // Wait for BOTH superseded triggers to settle as `'failed'` (NOT `'running'`!)
    await waitFor(
      () =>
        readWebhookDelivery(t.db, del1)?.status === 'failed' &&
        readCronRun(t.db, cronRun1)?.status === 'failed' &&
        readWebhookDelivery(t.db, del2)?.status === 'failed' &&
        readCronRun(t.db, cronRun2)?.status === 'failed',
    );
    expect(readWebhookDelivery(t.db, del1)?.error).toContain('Superseded by a live turn');
    expect(readCronRun(t.db, cronRun1)?.error).toContain('Superseded by a live turn');
    expect(readWebhookDelivery(t.db, del2)?.error).toContain('Chat is already busy');
    expect(readCronRun(t.db, cronRun2)?.error).toContain('Chat is already busy');

    // Now finish the live human turn on `chat1` AND run a fresh live human turn on `chat2`:
    // neither may flip any superseded trigger back to `'succeeded'`!
    await waitFor(() => resolveHumanTurn !== null);
    resolveHumanTurn!(textReply('Human reply 1'));
    resolveHumanTurn = null;
    await liveTurn1Promise;
    expect(readWebhookDelivery(t.db, del1)?.status).toBe('failed');
    expect(readCronRun(t.db, cronRun1)?.status).toBe('failed');

    const gen2 = t.context.plannerChats.sendMessage(chat2.id, 'Human live turn 2', { origin: 'human' });
    const p2 = (async () => {
      for await (const _e of gen2) {
        // drain
      }
    })();
    await waitFor(() => resolveHumanTurn !== null);
    resolveHumanTurn!(textReply('Human reply 2'));
    await p2;
    expect(readWebhookDelivery(t.db, del2)?.status).toBe('failed');
    expect(readCronRun(t.db, cronRun2)?.status).toBe('failed');
  });

  it('R3-6 & Round-3 Nit 1: post-create throw releases launchingSessions/deferred prompts with 0 unhandled rejections, and non-gated chats pick up model switches during spacing', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // --- Part A (R3-6): post-create throw inside `reactivateSession` ---
      sdkCallRecords = [];
      sdkHangMode = 'complete';
      const now = Date.now();
      const t3 = await env.boot({ durableTurnSpacingMs: 0 });
      const dir2 = path.join(t3.workspaceRoot, 'r3-6-dir2');
      fs.mkdirSync(dir2, { recursive: true });
      // Seed `sFail3` & `sNext3` directly into `t3.db` and run `prepareBoot` + `startBootRecovery`
      const sFail3 = await t3.context.sessions.create({
        agent: 'claude',
        cwd: t3.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Fail target',
      });
      const sNext3 = await t3.context.sessions.create({
        agent: 'claude',
        cwd: dir2,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Healthy target',
      });
      await waitFor(() => sFail3.agentSessionId !== null && sNext3.agentSessionId !== null);
      const failConv = sFail3.agentSessionId!;
      const nextConv = sNext3.agentSessionId!;
      t3.context.sessions.terminate(sFail3.id);
      t3.context.sessions.terminate(sNext3.id);
      await waitFor(() => !sFail3.isAlive() && !sNext3.isAlive());

      const wh3 = await t3.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: authHeaders(t3.cookie),
        payload: {
          name: 'R3-6 hook 3',
          slug: 'r3-6-hook-3',
          cwd: t3.projectDir,
          agent: 'claude',
          skipPermissions: true,
          config: { type: 'jira', filter: {} },
        },
      });
      const wh3Id = (wh3.json() as { webhook: { id: string } }).webhook.id;
      const failDel3 = 'r3-6-fail-del-3';
      t3.db
        .prepare(
          `INSERT INTO webhook_deliveries
             (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
              signature_state, skip_permissions_enabled, payload_json, payload_bytes,
              payload_truncated, received_at, started_at, session_id, cwd)
           VALUES (?, ?, 'R3-6 hook 3', 'claude', 'running', 'webhook', 'h-r3-6-3', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
        )
        .run(failDel3, wh3Id, now - 5000, now - 5000, sFail3.id, t3.projectDir);
      upsertActiveTurn(t3.db, {
        kind: 'session',
        target_id: sFail3.id,
        origin: 'webhook',
        webhook_delivery_id: failDel3,
        started_at: now - 5000,
      });
      upsertActiveTurn(t3.db, {
        kind: 'session',
        target_id: sNext3.id,
        origin: 'human',
        started_at: now - 1000,
      });
      insertQueuedPrompt(t3.db, {
        id: 'r3-6-deferred-3',
        session_id: sFail3.id,
        tree_root: t3.projectDir,
        text: 'Queued prompt for failing session',
        created_at: now - 200,
      });

      const origReactivate = t3.context.sessions.reactivate.bind(t3.context.sessions);
      vi.spyOn(t3.context.sessions, 'reactivate').mockImplementation(async (row) => {
        const res = await origReactivate(row);
        if (row.agent_session_id === failConv) {
          vi.spyOn(res.session, 'emitNotice').mockImplementation(() => {
            throw new Error('simulated post-reactivate emitNotice failure');
          });
        }
        return res;
      });

      await t3.context.durableTurns.prepareBoot();
      t3.context.webhooks.queue.init();
      await t3.context.durableTurns.startBootRecovery();

      // 1. Reservation MUST be released (`reservedTreeRoots` empty, tree NOT blocked!)
      expect(t3.context.durableTurns.reservedTreeRoots()).toEqual([]);
      // 2. Half-initialized reactivated session MUST be terminated and its active_turns cleared
      expect(t3.context.sessions.get(sFail3.id)?.isAlive() ?? false).toBe(false);
      expect(readActiveTurn(t3.db, 'session', sFail3.id)).toBeNull();
      // 3. Webhook delivery settled `'failed'` via single `failReactivation` path
      expect(readWebhookDelivery(t3.db, failDel3)?.status).toBe('failed');
      expect(readWebhookDelivery(t3.db, failDel3)?.error).toContain(
        'simulated post-reactivate emitNotice failure',
      );
      // 4. `sNext3` STILL reactivated in place (`pump()` did not stall!)
      await waitFor(() => t3.context.sessions.get(sNext3.id)?.isAlive() === true);
      expect(sdkCallRecords.some((r) => r.options.resume === nextConv)).toBe(true);
      // 5. Round 5 B1: queued human prompt for failed `sFail3` is NEVER silently
      //    deleted — it stays persisted & visible with `failedReason` while the
      //    tree itself is freed for `sNext3`!
      expect(readQueuedPrompts(t3.db).map((r) => r.id)).toEqual(['r3-6-deferred-3']);
      const failedParked = t3.context.promptQueue.forSession(sFail3.id);
      expect(failedParked).toHaveLength(1);
      expect(failedParked[0]!.failedReason).toContain(
        'simulated post-reactivate emitNotice failure',
      );

      // --- Part B (Round-3 Nit 1): non-gated Pocket Agent chat uses updated model during spacing ---
      const modelsUsed: Array<{ model: string; text: string }> = [];
      const t4 = await env.boot({
        durableTurnSpacingMs: 180,
        plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
          modelsUsed.push({ model: body.model, text: String(lastUser?.content ?? '') });
          return textReply('ok');
        }) as unknown as typeof fetch,
      });
      await configurePlannerLlm(t4);
      // Add a second model (`gpt-4o`) on the existing default provider
      const defaultProv = t4.db
        .prepare('SELECT id FROM planner_providers LIMIT 1')
        .get() as { id: string };
      insertPlannerModel(t4.db, {
        id: 'nit1-model-gpt4o',
        providerId: defaultProv.id,
        modelId: 'gpt-4o',
        label: 'GPT-4o',
        sortOrder: 10,
        createdAt: Date.now(),
      });

      const pFirst = t4.context.plannerChats.create({ title: 'First human chat', modelId: 'gpt-4o-mini' });
      const pSwitch = t4.context.plannerChats.create({ title: 'Switched human chat', modelId: 'gpt-4o-mini' });
      upsertActiveTurn(t4.db, {
        kind: 'planner_chat',
        target_id: pFirst.id,
        origin: 'human',
        started_at: Date.now() - 5000,
      });
      upsertActiveTurn(t4.db, {
        kind: 'planner_chat',
        target_id: pSwitch.id,
        origin: 'human',
        started_at: Date.now() - 1000,
      });

      await t4.context.durableTurns.prepareBoot();
      await t4.context.durableTurns.startBootRecovery();
      // Wait for `pFirst` to launch; while `pSwitch` sits in the 180 ms spacing window,
      // switch `pSwitch` to `gpt-4o`!
      await waitFor(() => modelsUsed.length === 1);
      t4.context.plannerChats.setModel(pSwitch.id, 'gpt-4o');

      await waitFor(() => modelsUsed.length === 2);
      expect(modelsUsed[0]!.model).toBe('gpt-4o-mini');
      expect(modelsUsed[1]!.model).toBe('gpt-4o');

      await sleep(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // -------------------------------------------------------------------------
  // Code Review Round 4 Tests (R4-1 through R4-7 + Extended Busy-Boot Acceptance)
  // -------------------------------------------------------------------------

  function installStatusWriteAuditTriggers(db: Db): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS _test_status_writes (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        tbl        TEXT NOT NULL,
        row_id     TEXT NOT NULL,
        old_status TEXT,
        new_status TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS _audit_wh_status
      AFTER UPDATE OF status ON webhook_deliveries
      WHEN OLD.status IS NOT NEW.status
      BEGIN
        INSERT INTO _test_status_writes (tbl, row_id, old_status, new_status)
        VALUES ('webhook_deliveries', NEW.id, OLD.status, NEW.status);
      END;
      CREATE TRIGGER IF NOT EXISTS _audit_cron_status
      AFTER UPDATE OF status ON cron_runs
      WHEN OLD.status IS NOT NEW.status
      BEGIN
        INSERT INTO _test_status_writes (tbl, row_id, old_status, new_status)
        VALUES ('cron_runs', NEW.id, OLD.status, NEW.status);
      END;
    `);
  }

  function readTerminalStatusWrites(
    db: Db,
    tbl: 'webhook_deliveries' | 'cron_runs',
    rowId: string,
  ): Array<{ old_status: string | null; new_status: string }> {
    return db
      .prepare(
        `SELECT old_status, new_status FROM _test_status_writes
          WHERE tbl = ? AND row_id = ? AND new_status IN ('succeeded', 'failed')
          ORDER BY seq ASC`,
      )
      .all(tbl, rowId) as Array<{ old_status: string | null; new_status: string }>;
  }

  it('R4-1: a natural error-free completion during browsers.shutdown() leaves the preserved set, settles once, and is NOT re-run on boot (while browser-close errors still resume)', async () => {
    sdkHangMode = 'hang';
    let releaseNaturalPlanner!: () => void;
    let plannerStarted = false;
    const t1 = await env.boot({
      plannerLlmFetch: (async () => {
        plannerStarted = true;
        await new Promise<void>((resolve) => {
          releaseNaturalPlanner = resolve;
        });
        return textReply('Planner finished cleanly during browsers.shutdown().');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t1);
    installStatusWriteAuditTriggers(t1.db);

    const dirErr = path.join(t1.workspaceRoot, 'r4-1-browser-err');
    const dirCut = path.join(t1.workspaceRoot, 'r4-1-cutoff');
    fs.mkdirSync(dirErr, { recursive: true });
    fs.mkdirSync(dirCut, { recursive: true });

    // 1) Webhook coding session that will finish CLEANLY during `browsers.shutdown()`
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'R4-1 natural hook',
        slug: 'r4-1-natural',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/r4-1-natural',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const naturalDelId = delRes.json().deliveryId as string;
    await waitFor(() => {
      const d = readWebhookDelivery(t1.db, naturalDelId);
      return d?.session_id != null && readActiveTurn(t1.db, 'session', d.session_id) !== null;
    });
    const sNaturalId = readWebhookDelivery(t1.db, naturalDelId)!.session_id!;
    await waitFor(() => t1.context.sessions.get(sNaturalId)?.agentSessionId !== null);
    const sNaturalConv = t1.context.sessions.get(sNaturalId)!.agentSessionId!;

    // 2) Coding session that ERRORS during `browsers.shutdown()` (Chromium closed under it) -> MUST resume
    const sBrowserErr = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirErr,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Browser-error session',
    });
    await waitFor(() => sBrowserErr.agentSessionId !== null);
    (sBrowserErr as { prompt: (s: string) => boolean }).prompt('Browser work');
    await waitFor(() => readActiveTurn(t1.db, 'session', sBrowserErr.id) !== null);

    // 3) Coding session still busy at `terminate()` -> MUST resume
    const sCutOff = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirCut,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Cut-off session',
    });
    await waitFor(() => sCutOff.agentSessionId !== null);
    (sCutOff as { prompt: (s: string) => boolean }).prompt('Long work');
    await waitFor(() => readActiveTurn(t1.db, 'session', sCutOff.id) !== null);

    // 4) Pocket Agent chat that ALSO finishes cleanly during `browsers.shutdown()` -> MUST NOT re-run
    const chatNatural = t1.context.plannerChats.create({
      title: 'Natural finish during browser close',
      modelId: 'gpt-4o-mini',
    });
    const chatStream = t1.context.plannerChats.sendMessage(chatNatural.id, 'Finish during close', {
      origin: 'human',
    });
    const chatDone = (async () => {
      for await (const _e of chatStream) {
        // drain
      }
    })();
    await waitFor(() => plannerStarted && readActiveTurn(t1.db, 'planner_chat', chatNatural.id) !== null);

    const origBrowsersShutdown = t1.context.browsers.shutdown.bind(t1.context.browsers);
    vi.spyOn(t1.context.browsers, 'shutdown').mockImplementation(async () => {
      // Cutoff has ALREADY run!
      expect(t1.context.sessions.isShuttingDown()).toBe(true);
      // Natural clean completions (isError: false)
      const naturalRec = sdkCallRecords.find((r) => r.agentSessionId === sNaturalConv)!;
      naturalRec.release({ isError: false, text: 'Completed cleanly during browsers.shutdown()' });
      releaseNaturalPlanner();
      await chatDone;
      // Error completion caused by Chromium closing (isError: true)
      const errRec = sdkCallRecords.find((r) => r.agentSessionId === sBrowserErr.agentSessionId)!;
      errRec.release({ isError: true, text: 'Target page, context or browser has been closed' });

      await waitFor(
        () =>
          readWebhookDelivery(t1.db, naturalDelId)?.status === 'succeeded' &&
          readActiveTurn(t1.db, 'session', sNaturalId) === null &&
          readActiveTurn(t1.db, 'planner_chat', chatNatural.id) === null &&
          !sBrowserErr.busy,
      );
      await origBrowsersShutdown();
    });

    await t1.app.close();

    // Check DB right after shutdown: natural turns settled & cleared, error + cutoff preserved
    const checkDb = openDatabase(env.dbPath);
    try {
      expect(readWebhookDelivery(checkDb, naturalDelId)?.status).toBe('succeeded');
      expect(readTerminalStatusWrites(checkDb, 'webhook_deliveries', naturalDelId)).toEqual([
        { old_status: 'running', new_status: 'succeeded' },
      ]);
      expect(readActiveTurn(checkDb, 'session', sNaturalId)).toBeNull();
      expect(readActiveTurn(checkDb, 'planner_chat', chatNatural.id)).toBeNull();
      expect(readActiveTurn(checkDb, 'session', sBrowserErr.id)).not.toBeNull();
      expect(readActiveTurn(checkDb, 'session', sCutOff.id)).not.toBeNull();
    } finally {
      checkDb.close();
    }

    // Boot #2: ONLY `sBrowserErr` and `sCutOff` resume; natural completions are NOT re-run!
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    let boot2PlannerCalls = 0;
    const t2 = await env.boot({
      plannerLlmFetch: (async () => {
        boot2PlannerCalls++;
        return textReply('unexpected re-run');
      }) as unknown as typeof fetch,
    });
    await waitFor(
      () =>
        t2.context.sessions.get(sBrowserErr.id)?.isAlive() === true &&
        t2.context.sessions.get(sCutOff.id)?.isAlive() === true &&
        readAllActiveTurns(t2.db).length === 0,
    );
    await sleep(50);

    expect(sdkCallRecords).toHaveLength(2);
    expect(sdkCallRecords.some((r) => r.options.resume === sNaturalConv)).toBe(false);
    expect(t2.context.sessions.get(sNaturalId)).toBeUndefined();
    expect(boot2PlannerCalls).toBe(0);
    // Reply from natural Pocket Agent completion persisted in transcript
    const histNatural = await t2.context.plannerChats.history(chatNatural.id);
    expect(
      histNatural.some(
        (e) => e.kind === 'text' && e.text.includes('Planner finished cleanly during browsers.shutdown().'),
      ),
    ).toBe(true);
    // Still exactly ONE terminal status write in SQLite!
    expect(readTerminalStatusWrites(t2.db, 'webhook_deliveries', naturalDelId)).toHaveLength(1);
  });

  it('R4-2: two interrupted sessions sharing one tree both receive their resume prompts directly (no RunQueue deadlock), while queued work runs after both', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Shared tree 1',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Shared tree 2',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Turn 1');
    (s2 as { prompt: (s: string) => boolean }).prompt('Turn 2');
    await waitFor(
      () =>
        readActiveTurn(t1.db, 'session', s1.id) !== null &&
        readActiveTurn(t1.db, 'session', s2.id) !== null,
    );

    // Queue a human prompt and a webhook on the same shared tree
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'Shared tree hook',
        slug: 'r4-2-hook',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const { secret } = whRes.json() as { secret: string };
    const body = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delRes = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/r4-2-hook',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
    const queuedDelId = delRes.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(t1.db, queuedDelId)?.status === 'queued');

    insertQueuedPrompt(t1.db, {
      id: 'r4-2-human',
      session_id: s2.id,
      tree_root: t1.projectDir,
      text: 'Human after shared resume',
      created_at: Date.now() - 5000,
    });

    await t1.app.close();

    // Boot #2: BOTH `s1` and `s2` reactivate in place and receive their resume
    // prompts DIRECTLY (neither waits in RunQueue behind the other — zero deadlock!).
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot();
    await waitFor(
      () =>
        t2.context.sessions.get(s1.id)?.isAlive() === true &&
        t2.context.sessions.get(s2.id)?.isAlive() === true,
    );
    const rec1 = sdkCallRecords.find((r) => r.options.resume === s1.agentSessionId)!;
    const rec2 = sdkCallRecords.find((r) => r.options.resume === s2.agentSessionId)!;
    await waitFor(() => rec1.prompts.length === 1 && rec2.prompts.length === 1);
    expect(rec1.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    expect(rec2.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    // Boot reservation is released and replaced by live occupancy; queued items still wait
    expect(t2.context.durableTurns.reservedTreeRoots()).toEqual([]);
    expect(readQueuedPrompts(t2.db).some((p) => p.id === 'r4-2-human')).toBe(true);
    expect(readWebhookDelivery(t2.db, queuedDelId)?.status).toBe('queued');

    // Finish both resumed turns -> queued human prompt runs first, then queued webhook succeeds!
    rec1.release({ text: 's1 done' });
    rec2.release({ text: 's2 done' });
    await waitFor(() => rec2.prompts.includes('Human after shared resume'));
    expect(readWebhookDelivery(t2.db, queuedDelId)?.status).toBe('queued');

    sdkHangMode = 'complete';
    rec2.release({ text: 'human done' });
    await waitFor(() => readWebhookDelivery(t2.db, queuedDelId)?.status === 'succeeded');
    expect(t2.context.sessions.busyTreeRoots()).toEqual([]);
  });

  it('R4-3: a throw in a Pocket Agent resume (both pre-sendMessage and inside sendMessage) routes through failReactivation and never strands the chat', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const t = await env.boot({
        plannerLlmFetch: (async () => textReply('Subsequent turn succeeded!')) as unknown as typeof fetch,
      });
      await configurePlannerLlm(t);
      installStatusWriteAuditTriggers(t.db);

      const parent = t.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
      const chatPreThrow = t.context.plannerChats.create({
        title: 'Throws in appendNotice',
        modelId: 'gpt-4o-mini',
        parentChatId: parent.id,
      });
      const chatSendThrow = t.context.plannerChats.create({
        title: 'Throws in sendMessage',
        modelId: 'gpt-4o-mini',
      });
      const wsId = chatPreThrow.workspaceId!;

      const whRes = await t.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: authHeaders(t.cookie),
        payload: {
          name: 'R4-3 hook',
          slug: 'r4-3-hook',
          cwd: t.projectDir,
          agent: `pocket:${wsId}`,
          skipPermissions: true,
          config: { type: 'jira', filter: {} },
        },
      });
      const whId = (whRes.json() as { webhook: { id: string } }).webhook.id;
      const now = Date.now();
      for (const [delId, cid] of [
        ['r4-3-del-pre', chatPreThrow.id],
        ['r4-3-del-send', chatSendThrow.id],
      ] as const) {
        t.db
          .prepare(
            `INSERT INTO webhook_deliveries
               (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
                signature_state, skip_permissions_enabled, payload_json, payload_bytes,
                payload_truncated, received_at, started_at, planner_chat_id, cwd)
             VALUES (?, ?, 'R4-3 hook', ?, 'running', 'webhook', ?, 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
          )
          .run(delId, whId, `pocket:${wsId}`, `h-${delId}`, now - 2000, now - 2000, cid, t.projectDir);
      }

      upsertActiveTurn(t.db, {
        kind: 'planner_chat',
        target_id: chatPreThrow.id,
        origin: 'webhook',
        parent_chat_id: parent.id,
        webhook_delivery_id: 'r4-3-del-pre',
        started_at: now - 2000,
      });
      upsertActiveTurn(t.db, {
        kind: 'planner_chat',
        target_id: chatSendThrow.id,
        origin: 'webhook',
        webhook_delivery_id: 'r4-3-del-send',
        started_at: now - 1000,
      });

      const origAppendNotice = t.context.plannerChats.appendNotice.bind(t.context.plannerChats);
      vi.spyOn(t.context.plannerChats, 'appendNotice').mockImplementation(async (cid, level, text) => {
        if (cid === chatPreThrow.id && level === 'info') {
          throw new Error('EIO: simulated appendNotice failure');
        }
        return origAppendNotice(cid, level, text);
      });
      const origSendMessage = t.context.plannerChats.sendMessage.bind(t.context.plannerChats);
      vi.spyOn(t.context.plannerChats, 'sendMessage').mockImplementation((cid, text, opts) => {
        if (cid === chatSendThrow.id && text.includes(PLANNER_CHAT_RESUME_PROMPT)) {
          throw new Error('sync sendMessage failure');
        }
        return origSendMessage(cid, text, opts);
      });

      await t.context.durableTurns.prepareBoot();
      await t.context.durableTurns.startBootRecovery();

      await waitFor(
        () =>
          readWebhookDelivery(t.db, 'r4-3-del-pre')?.status === 'failed' &&
          readWebhookDelivery(t.db, 'r4-3-del-send')?.status === 'failed',
      );
      // Neither chat is stranded in the boot gate or marked busy!
      expect(t.context.durableTurns.isChatResuming(chatPreThrow.id)).toBe(false);
      expect(t.context.durableTurns.isChatResuming(chatSendThrow.id)).toBe(false);
      expect(t.context.plannerChats.isBusy(chatPreThrow.id)).toBe(false);
      expect(t.context.plannerChats.isBusy(chatSendThrow.id)).toBe(false);
      expect(readActiveTurn(t.db, 'planner_chat', chatPreThrow.id)).toBeNull();
      expect(readActiveTurn(t.db, 'planner_chat', chatSendThrow.id)).toBeNull();
      // Triggers each settled ONCE in SQLite
      expect(readTerminalStatusWrites(t.db, 'webhook_deliveries', 'r4-3-del-pre')).toHaveLength(1);
      expect(readTerminalStatusWrites(t.db, 'webhook_deliveries', 'r4-3-del-send')).toHaveLength(1);

      // Both chats immediately accept new turns cleanly!
      for (const cid of [chatPreThrow.id, chatSendThrow.id]) {
        for await (const _e of t.context.plannerChats.sendMessage(cid, 'Fresh turn after failure')) {
          // drain
        }
        const hist = await t.context.plannerChats.history(cid);
        expect(hist.some((e) => e.kind === 'text' && e.text.includes('Subsequent turn succeeded!'))).toBe(
          true,
        );
      }

      // Parent was notified of `chatPreThrow`'s failure
      await waitFor(
        async () =>
          readAllPlannerMailboxForChat(t.db, parent.id).length > 0 ||
          (await t.context.plannerChats.history(parent.id)).some(
            (e) => e.kind === 'user_prompt' && e.text.includes('EIO: simulated appendNotice failure'),
          ),
      );
      await sleep(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('R4-4: the resume prompt is never a queue row and cannot be cancelled, while a human prompt queued during the gate can be cancelled', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const dir2 = path.join(t1.workspaceRoot, 'r4-4-dir2');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Slot 1',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Cap-held resuming session',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Hold slot');
    (s2 as { prompt: (s: string) => boolean }).prompt('Interrupted work');
    await waitFor(
      () =>
        readActiveTurn(t1.db, 'session', s1.id) !== null &&
        readActiveTurn(t1.db, 'session', s2.id) !== null,
    );
    const now = Date.now();
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 5000, 'session', s1.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 1000, 'session', s2.id);

    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    await t1.app.close();

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot();
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);

    // Zero resume prompt row in `session_prompt_queue`!
    expect(readQueuedPrompts(t2.db)).toEqual([]);
    expect(t2.context.promptQueue.forSession(s2.id)).toEqual([]);
    expect(t2.context.promptQueue.resolve(s2.id, 'cancel')).toBe(false);

    // A person sends a message while `s2` is resuming -> ordinary cancellable queue row
    const humanQueued = t2.context.promptQueue.submitForResumingSession(
      s2.id,
      dir2,
      'User message to cancel',
    );
    expect(humanQueued.queued).toBe(true);
    if (!humanQueued.queued) throw new Error('expected queued');
    expect(readQueuedPrompts(t2.db)).toHaveLength(1);
    expect(readQueuedPrompts(t2.db)[0]!.id).toBe(humanQueued.promptId);

    // Cancelling the user's message succeeds, while the resume prompt is STILL untouched!
    expect(t2.context.promptQueue.resolve(humanQueued.promptId, 'cancel')).toBe(true);
    expect(readQueuedPrompts(t2.db)).toEqual([]);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);

    // Free slot 1 -> `s2`'s resume prompt still runs directly!
    t2.context.sessions.terminate(s1.id);
    await waitFor(() => t2.context.sessions.get(s2.id)?.isAlive() === true);
    const s2Rec = sdkCallRecords.find((r) => r.options.resume === s2.agentSessionId)!;
    await waitFor(() => s2Rec.prompts.length === 1);
    expect(s2Rec.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    expect(readQueuedPrompts(t2.db)).toEqual([]);
  });

  it('R4-5: busy-path subagent tracking, webhook/cron watchers, and Telegram relay are NEVER attached before the resume turn actually starts', async () => {
    let releaseLiveTurn: (() => void) | null = null;
    const t = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
        if (String(lastUser?.content ?? '').includes('Already live')) {
          await new Promise<void>((resolve) => {
            releaseLiveTurn = resolve;
          });
          return textReply('Live turn reply');
        }
        return textReply('Parent wake reply');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);
    installStatusWriteAuditTriggers(t.db);

    const parent = t.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const child = t.context.plannerChats.create({
      title: 'Telegram subagent child',
      modelId: 'gpt-4o-mini',
      parentChatId: parent.id,
    });
    const wsId = child.workspaceId!;
    const whRes = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'R4-5 hook',
        slug: 'r4-5-hook',
        cwd: t.projectDir,
        agent: `pocket:${wsId}`,
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const whId = (whRes.json() as { webhook: { id: string } }).webhook.id;
    const now = Date.now();
    t.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
            signature_state, skip_permissions_enabled, payload_json, payload_bytes,
            payload_truncated, received_at, started_at, planner_chat_id, cwd)
         VALUES ('r4-5-del', ?, 'R4-5 hook', ?, 'running', 'webhook', 'h-r4-5', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
      )
      .run(whId, `pocket:${wsId}`, now - 2000, now - 2000, child.id, t.projectDir);

    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: child.id,
      origin: 'telegram',
      parent_chat_id: parent.id,
      webhook_delivery_id: 'r4-5-del',
      started_at: now - 2000,
    });
    upsertSubagentWatch(t.db, {
      kind: 'pocket_agent',
      subagent_id: child.id,
      parent_chat_id: parent.id,
    });

    const trackSpy = vi.spyOn(t.context.plannerChats.getSupervisor(), 'trackPocketSubagent');
    const relaySpy = vi.spyOn(TelegramBridge.prototype, 'reattachRelayForChat');
    const whAttachSpy = vi.spyOn(t.context.webhooks, 'reattachResumedPocketChat');

    // Simulate a live turn already running when `reactivatePlannerChat` checks `hasLiveTurn`
    const origAppendNotice = t.context.plannerChats.appendNotice.bind(t.context.plannerChats);
    let liveDone: Promise<void> | null = null;
    vi.spyOn(t.context.plannerChats, 'appendNotice').mockImplementation(async (cid, level, text) => {
      await origAppendNotice(cid, level, text);
      if (cid === child.id) {
        const gen = t.context.plannerChats.sendMessage(child.id, 'Already live', {
          origin: 'human',
          fromBootResume: true,
        });
        liveDone = (async () => {
          for await (const _e of gen) {
            // drain
          }
        })();
        await waitFor(() => t.context.plannerChats.hasLiveTurn(child.id));
      }
    });

    await t.context.durableTurns.prepareBoot();
    // Even during `prepareBoot` (restoreWatchesAtBoot), NOTHING was attached to resumable `child`!
    expect(trackSpy).not.toHaveBeenCalled();
    expect(relaySpy).not.toHaveBeenCalled();
    expect(whAttachSpy).not.toHaveBeenCalled();

    await t.context.durableTurns.startBootRecovery();
    await waitFor(() => readWebhookDelivery(t.db, 'r4-5-del')?.status === 'failed');

    // Busy-path MUST NEVER have attached subagent tracking, Telegram relay, or webhook watcher!
    expect(trackSpy).not.toHaveBeenCalled();
    expect(relaySpy).not.toHaveBeenCalled();
    expect(whAttachSpy).not.toHaveBeenCalled();
    expect(readTerminalStatusWrites(t.db, 'webhook_deliveries', 'r4-5-del')).toHaveLength(1);

    await waitFor(() => releaseLiveTurn !== null);
    releaseLiveTurn!();
    await liveDone;
    // Live turn finishing does NOT disturb the failed webhook delivery
    expect(readWebhookDelivery(t.db, 'r4-5-del')?.status).toBe('failed');
    expect(readTerminalStatusWrites(t.db, 'webhook_deliveries', 'r4-5-del')).toHaveLength(1);
  });

  it('R4-6: a second restart while a resume is pending in the boot gate or mid-resume never duplicates the resume prompt', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({ plannerLlmFetch: hangingFetch() });
    await configurePlannerLlm(t1);
    const dir2 = path.join(t1.workspaceRoot, 'r4-6-dir2');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Running during restart 2',
    });
    const s2 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Cap-held during restart 2',
    });
    await waitFor(() => s1.agentSessionId !== null && s2.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Work 1');
    (s2 as { prompt: (s: string) => boolean }).prompt('Work 2');

    const chatP = t1.context.plannerChats.create({ title: 'Spaced chat', modelId: 'gpt-4o-mini' });
    const pGen = t1.context.plannerChats.sendMessage(chatP.id, 'Planner work', { origin: 'human' });
    void (async () => {
      for await (const _e of pGen) {
        // drain
      }
    })();

    await waitFor(
      () =>
        readActiveTurn(t1.db, 'session', s1.id) !== null &&
        readActiveTurn(t1.db, 'session', s2.id) !== null &&
        readActiveTurn(t1.db, 'planner_chat', chatP.id) !== null,
    );
    const now = Date.now();
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 5000, 'session', s1.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 3000, 'session', s2.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 1000, 'planner_chat', chatP.id);

    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    // Restart #1
    await t1.app.close();

    // Boot #2 with `maxSessions = 1` and long spacing (5000 ms):
    // - `s1` launches immediately (`attempts = 1`, mid-resume)
    // - `s2` stays waiting in the boot gate (`attempts = 0`)
    // - `chatP` stays waiting on spacing (`attempts = 0`)
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({
      durableTurnSpacingMs: 5_000,
      plannerLlmFetch: hangingFetch(),
    });
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true && sdkCallRecords.length === 1);
    expect(t2.context.durableTurns.isSessionResuming(s2.id)).toBe(true);
    expect(t2.context.durableTurns.isChatResuming(chatP.id)).toBe(true);
    expect(readQueuedPrompts(t2.db)).toEqual([]);

    // Raise maxSessions back to 2 so Boot #3 can launch both, then trigger Restart #2!
    await t2.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t2.cookie),
      payload: { maxSessions: 2 },
    });
    await t2.app.close();

    // Inspect DB right after Restart #2: zero stray resume prompts, exact honest attempts!
    const checkDb = openDatabase(env.dbPath);
    try {
      expect(readQueuedPrompts(checkDb)).toEqual([]);
      expect(readActiveTurn(checkDb, 'session', s1.id)?.attempts).toBe(1);
      expect(readActiveTurn(checkDb, 'session', s2.id)?.attempts).toBe(0);
      expect(readActiveTurn(checkDb, 'planner_chat', chatP.id)?.attempts).toBe(0);
    } finally {
      checkDb.close();
    }

    // Boot #3: EVERY subject resumes cleanly ONCE (zero duplicate resume prompts!)
    sdkCallRecords = [];
    sdkHangMode = 'complete';
    let boot3PlannerCalls = 0;
    const t3 = await env.boot({
      plannerLlmFetch: (async () => {
        boot3PlannerCalls++;
        return textReply('Planner resumed once.');
      }) as unknown as typeof fetch,
    });
    await waitFor(() => readAllActiveTurns(t3.db).length === 0 && boot3PlannerCalls === 1);
    await sleep(40);
    const s1Calls = sdkCallRecords.filter((r) => r.options.resume === s1.agentSessionId);
    const s2Calls = sdkCallRecords.filter((r) => r.options.resume === s2.agentSessionId);
    expect(s1Calls).toHaveLength(1);
    expect(s1Calls[0]!.prompts).toEqual([CODING_SESSION_RESUME_PROMPT]);
    expect(s2Calls).toHaveLength(1);
    expect(s2Calls[0]!.prompts).toEqual([CODING_SESSION_RESUME_PROMPT]);
    expect(boot3PlannerCalls).toBe(1);
    expect(readQueuedPrompts(t3.db)).toEqual([]);
  });

  it('R4-7: MCP wait_for_turn and wait_for_pocket_turn report queued ("resuming after a server restart"), never ended, while resuming', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot({ plannerLlmFetch: hangingFetch() });
    await configurePlannerLlm(t1);
    const dir2 = path.join(t1.workspaceRoot, 'r4-7-dir2');
    fs.mkdirSync(dir2, { recursive: true });

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Cap holder',
    });
    const sResuming = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Resuming coding session (no queued human prompt)',
    });
    await waitFor(() => s1.agentSessionId !== null && sResuming.agentSessionId !== null);
    (s1 as { prompt: (s: string) => boolean }).prompt('Hold slot');
    (sResuming as { prompt: (s: string) => boolean }).prompt('MCP coding task');

    const chatResuming = t1.context.plannerChats.create({
      title: 'Resuming pocket chat',
      modelId: 'gpt-4o-mini',
    });
    const pGen = t1.context.plannerChats.sendMessage(chatResuming.id, 'MCP pocket task', {
      origin: 'mcp',
    });
    void (async () => {
      for await (const _e of pGen) {
        // drain
      }
    })();

    await waitFor(
      () =>
        readActiveTurn(t1.db, 'session', s1.id) !== null &&
        readActiveTurn(t1.db, 'session', sResuming.id) !== null &&
        readActiveTurn(t1.db, 'planner_chat', chatResuming.id) !== null,
    );
    const now = Date.now();
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 5000, 'session', s1.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 3000, 'session', sResuming.id);
    t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 1000, 'planner_chat', chatResuming.id);

    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    await t1.app.close();

    // Boot #2 with `maxSessions = 1` and 3000 ms spacing:
    // - `sResuming` is cap-held with ZERO queued human prompts!
    // - `chatResuming` is spaced in the boot gate!
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({
      durableTurnSpacingMs: 3_000,
      plannerLlmFetch: (async () => textReply('Pocket resumed ok')) as unknown as typeof fetch,
    });
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(sResuming.id)).toBe(true);
    expect(t2.context.durableTurns.isChatResuming(chatResuming.id)).toBe(true);
    expect(readQueuedPrompts(t2.db)).toEqual([]);

    const waitCoding = await t2.context.mcpWork.waitForTurn(sResuming.id, 1);
    expect(waitCoding.state).toBe('queued');
    expect(waitCoding.sessionId).toBe(sResuming.id);
    expect(waitCoding.note).toContain('resuming after a server restart');

    const waitPocket = await t2.context.mcpWork.waitForPocketTurn(chatResuming.id, 1);
    expect(waitPocket.state).toBe('queued');
    expect(waitPocket.chatId).toBe(chatResuming.id);
    expect(waitPocket.note).toContain('resuming after a server restart');

    // Once `s1` frees the slot and `sResuming` finishes, `waitForTurn` resolves `complete` on the same id!
    sdkHangMode = 'complete';
    t2.context.sessions.terminate(s1.id);
    await waitFor(() => t2.context.sessions.get(sResuming.id)?.isAlive() === true);
    const doneCoding = await t2.context.mcpWork.waitForTurn(sResuming.id, 10);
    expect(doneCoding.state).toBe('complete');
    expect(doneCoding.sessionId).toBe(sResuming.id);
  });

  it('Combined end-to-end busy boot acceptance: natural completion in browsers.shutdown() + second restart while cap-held + wait_for_turn + cancel attempt in gate + direct shared-tree resume + queued Pocket message + throwing Pocket cron + SQLite status-write audit', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      sdkHangMode = 'hang';
      const t1 = await env.boot({
        plannerLlmFetch: hangingFetch(),
      });
      await configurePlannerLlm(t1);
      installStatusWriteAuditTriggers(t1.db);

      const treeT = t1.projectDir;
      const dirCap = path.join(t1.workspaceRoot, 'busy-boot-cap');
      const dirNatural = path.join(t1.workspaceRoot, 'busy-boot-natural');
      fs.mkdirSync(dirCap, { recursive: true });
      fs.mkdirSync(dirNatural, { recursive: true });

      // (A) `sNatural`: webhook coding session that finishes CLEANLY during `browsers.shutdown()` on Restart #1
      const whNaturalRes = await t1.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: authHeaders(t1.cookie),
        payload: {
          name: 'Natural shutdown hook',
          slug: 'busy-boot-natural',
          cwd: dirNatural,
          agent: 'claude',
          skipPermissions: true,
          config: { type: 'jira', filter: {} },
        },
      });
      const { secret: natSecret } = whNaturalRes.json() as { secret: string };
      const natBody = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
      const natDelRes = await t1.app.inject({
        method: 'POST',
        url: '/api/hooks/busy-boot-natural',
        headers: { 'content-type': 'application/json', 'x-hub-signature': sign(natSecret, natBody) },
        payload: natBody,
      });
      const naturalDelId = natDelRes.json().deliveryId as string;
      await waitFor(() => {
        const d = readWebhookDelivery(t1.db, naturalDelId);
        return d?.session_id != null && readActiveTurn(t1.db, 'session', d.session_id) !== null;
      });
      const sNaturalId = readWebhookDelivery(t1.db, naturalDelId)!.session_id!;
      await waitFor(() => t1.context.sessions.get(sNaturalId)?.agentSessionId !== null);
      const sNaturalConv = t1.context.sessions.get(sNaturalId)!.agentSessionId!;

      // (B) `sBlocker`: interrupted coding session mid-turn in tree T (launches 1st)
      const sBlocker = await t1.context.sessions.create({
        agent: 'claude',
        cwd: treeT,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Tree T blocker',
      });
      // (C) `sCap`: interrupted coding session in `dirCap` (launches 2nd, filling `MAX_SESSIONS=2`)
      const sCap = await t1.context.sessions.create({
        agent: 'claude',
        cwd: dirCap,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Cap filler',
      });
      // (D) `sWh`: interrupted webhook coding session in tree T (cap-held behind `MAX_SESSIONS=2`)
      const sWh = await t1.context.sessions.create({
        agent: 'claude',
        cwd: treeT,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'Webhook session in T',
      });
      await waitFor(
        () =>
          sBlocker.agentSessionId !== null &&
          sCap.agentSessionId !== null &&
          sWh.agentSessionId !== null,
      );

      const whRes = await t1.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: authHeaders(t1.cookie),
        payload: {
          name: 'Tree T coding hook',
          slug: 'busy-boot-tree-t',
          cwd: treeT,
          agent: 'claude',
          skipPermissions: true,
          maxConcurrent: 4,
          config: { type: 'jira', filter: {} },
        },
      });
      const { webhook: whCoding, secret: whCodingSecret } = whRes.json() as {
        webhook: { id: string };
        secret: string;
      };
      const whCodingId = whCoding.id;
      const now = Date.now();
      const sWhDeliveryId = 'busy-boot-swh-del';

      (sBlocker as { prompt: (s: string) => boolean }).prompt('Blocker work in T');
      (sCap as { prompt: (s: string) => boolean }).prompt('Cap work in dirCap');
      await waitFor(
        () =>
          readActiveTurn(t1.db, 'session', sBlocker.id) !== null &&
          readActiveTurn(t1.db, 'session', sCap.id) !== null,
      );

      // (E) Queued webhook `W_queued` on tree T
      const wqBody = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: now - 2000 });
      const wqRes = await t1.app.inject({
        method: 'POST',
        url: '/api/hooks/busy-boot-tree-t',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature': sign(whCodingSecret, wqBody),
        },
        payload: wqBody,
      });
      const queuedWebhookDeliveryId = wqRes.json().deliveryId as string;
      await waitFor(() => readWebhookDelivery(t1.db, queuedWebhookDeliveryId)?.status === 'queued');
      t1.db
        .prepare('UPDATE webhook_deliveries SET queued_at = ? WHERE id = ?')
        .run(now - 2000, queuedWebhookDeliveryId);

      // Record `sWh`'s running webhook delivery and active turn
      t1.db
        .prepare(
          `INSERT INTO webhook_deliveries
             (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
              signature_state, skip_permissions_enabled, payload_json, payload_bytes,
              payload_truncated, received_at, started_at, session_id, cwd)
           VALUES (?, ?, 'Tree T coding hook', 'claude', 'running', 'webhook', 'h-swh', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
        )
        .run(sWhDeliveryId, whCodingId, now - 8000, now - 8000, sWh.id, treeT);
      t1.context.sessions.setPendingTurnContext(sWh.id, {
        origin: 'webhook',
        webhookDeliveryId: sWhDeliveryId,
      });
      (sWh as { prompt: (s: string) => boolean }).prompt('Webhook work in T');
      await waitFor(() => readActiveTurn(t1.db, 'session', sWh.id) !== null);

      t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 30_000, 'session', sBlocker.id);
      t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 20_000, 'session', sCap.id);
      t1.db.prepare('UPDATE active_turns SET started_at = ? WHERE kind = ? AND target_id = ?').run(now - 10_000, 'session', sWh.id);

      // (F) Two persisted human prompts for `sWh`: one kept (`humanPromptId`, older than `W_queued`)
      //     and one a person will cancel during the boot gate (`cancelMePromptId`).
      const humanPromptId = 'busy-boot-human-prompt';
      const cancelMePromptId = 'busy-boot-cancel-me';
      insertQueuedPrompt(t1.db, {
        id: humanPromptId,
        session_id: sWh.id,
        tree_root: treeT,
        text: 'Busy-boot human follow-up for sWh',
        created_at: now - 15_000,
      });
      insertQueuedPrompt(t1.db, {
        id: cancelMePromptId,
        session_id: sWh.id,
        tree_root: treeT,
        text: 'Human typo to cancel during gate',
        created_at: now - 14_000,
      });

      // (G) Resumable Pocket Agent webhook chat (person queues a message via PA-122 during boot gate)
      const chatPocketWh = t1.context.plannerChats.create({
        title: 'Pocket webhook chat',
        modelId: 'gpt-4o-mini',
      });
      const wsId = chatPocketWh.workspaceId!;
      const whPocketRes = await t1.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: authHeaders(t1.cookie),
        payload: {
          name: 'Busy-boot pocket hook',
          slug: 'busy-boot-pocket-hook',
          cwd: treeT,
          agent: `pocket:${wsId}`,
          skipPermissions: true,
          config: { type: 'jira', filter: {} },
        },
      });
      const whPocketId = (whPocketRes.json() as { webhook: { id: string } }).webhook.id;
      const pocketDeliveryId = 'busy-boot-pocket-del';
      t1.db
        .prepare(
          `INSERT INTO webhook_deliveries
             (id, webhook_id, webhook_name, agent, status, trigger, body_hash,
              signature_state, skip_permissions_enabled, payload_json, payload_bytes,
              payload_truncated, received_at, started_at, planner_chat_id, cwd)
           VALUES (?, ?, 'Busy-boot pocket hook', ?, 'running', 'webhook', 'h-pk', 'valid', 1, '{}', 2, 0, ?, ?, ?, ?)`,
        )
        .run(pocketDeliveryId, whPocketId, `pocket:${wsId}`, now - 6000, now - 6000, chatPocketWh.id, treeT);
      upsertActiveTurn(t1.db, {
        kind: 'planner_chat',
        target_id: chatPocketWh.id,
        origin: 'webhook',
        webhook_delivery_id: pocketDeliveryId,
        started_at: now - 6000,
      });

      // (H) Cron Pocket Agent chat whose resume will throw (ENOSPC -> failReactivation -> chat stays usable!)
      const chatFailingCron = t1.context.plannerChats.create({
        title: 'Failing cron Pocket chat',
        modelId: 'gpt-4o-mini',
      });
      const cronRes = await t1.app.inject({
        method: 'POST',
        url: '/api/cron/jobs',
        headers: authHeaders(t1.cookie),
        payload: {
          name: 'Busy-boot failing cron',
          cwd: wsId,
          agent: 'pocketagent',
          prompt: 'Nightly report',
          cronExpr: '0 3 * * *',
          timeZone: 'UTC',
          overlapPolicy: 'skip',
          skipPermissions: true,
        },
      });
      const cronJobId = cronRes.json().id as string;
      const failingCronRunId = 'busy-boot-failing-cron';
      insertCronRun(t1.db, {
        id: failingCronRunId,
        job_id: cronJobId,
        job_name: 'Busy-boot failing cron',
        agent: 'pocketagent',
        status: 'running',
        trigger: 'schedule',
        scheduled_for: now - 4000,
        started_at: now - 4000,
        finished_at: null,
        session_id: null,
        agent_session_id: null,
        cwd: wsId,
        error: null,
        planner_chat_id: chatFailingCron.id,
      });
      upsertActiveTurn(t1.db, {
        kind: 'planner_chat',
        target_id: chatFailingCron.id,
        origin: 'cron',
        cron_run_id: failingCronRunId,
        started_at: now - 4000,
      });

      await t1.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: authHeaders(t1.cookie),
        payload: { maxSessions: 2 },
      });

      // Restart #1: let `sNatural` finish CLEANLY during `browsers.shutdown()`!
      const origBrowsersShutdown = t1.context.browsers.shutdown.bind(t1.context.browsers);
      vi.spyOn(t1.context.browsers, 'shutdown').mockImplementation(async () => {
        const natRec = sdkCallRecords.find((r) => r.agentSessionId === sNaturalConv)!;
        natRec.release({ isError: false, text: 'Finished cleanly during browser close!' });
        await waitFor(
          () =>
            readWebhookDelivery(t1.db, naturalDelId)?.status === 'succeeded' &&
            readActiveTurn(t1.db, 'session', sNaturalId) === null,
        );
        await origBrowsersShutdown();
      });
      await t1.app.close();

      // =====================================================================
      // Boot #2 (`maxSessions = 2`, `spacing = 120ms`):
      // - `sBlocker` + `sCap` fill slots 1 & 2; `sWh` is cap-held visibly!
      // - `sNatural` is NOT re-run!
      // - Person queues a message on busy/resuming `chatPocketWh`, `chatFailingCron` throws!
      // - Person calls `wait_for_turn(sWh)` -> `queued`; cancels `cancelMePromptId`; cannot cancel resume!
      // - THEN Restart #2 happens WHILE `sWh` is STILL cap-held in the boot gate!
      // =====================================================================
      sdkCallRecords = [];
      sdkHangMode = 'hang';
      const t2 = await env.boot({
        durableTurnSpacingMs: 120,
        plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages: Array<{ role: string; content: string }>;
          };
          const last = [...body.messages].reverse().find((m) => m.role === 'user');
          const txt = String(last?.content ?? '');
          return textReply(
            txt.includes('Human queued behind pocket webhook')
              ? 'Queued follow-up reply'
              : 'Pocket resume reply',
          );
        }) as unknown as typeof fetch,
      });

      // Inject throw on `chatFailingCron`'s resume (4th item in queue, after spacing)
      const origPersist = (
        t2.context.plannerChats as unknown as {
          persist: (wsPath: string, chatId: string, event: { kind: string }) => Promise<void>;
        }
      ).persist.bind(t2.context.plannerChats);
      vi.spyOn(
        t2.context.plannerChats as unknown as {
          persist: (wsPath: string, chatId: string, event: { kind: string }) => Promise<void>;
        },
        'persist',
      ).mockImplementation(async (wsPath, cid, event) => {
        if (cid === chatFailingCron.id && event.kind === 'user_prompt') {
          throw new Error('ENOSPC: busy-boot disk full');
        }
        return origPersist(wsPath, cid, event);
      });

      // While `chatPocketWh` is in the boot gate: `isBusy` is true, direct sendMessage gets 409,
      // and `queuePrompt` queues the person's message behind the resume turn!
      expect(t2.context.plannerChats.isBusy(chatPocketWh.id)).toBe(true);
      await expect(
        (async () => {
          for await (const _e of t2.context.plannerChats.sendMessage(chatPocketWh.id, 'Blocked race')) {
            // must throw busy
          }
        })(),
      ).rejects.toThrow(PlannerChatError);
      await t2.context.plannerChats.queuePrompt(
        chatPocketWh.id,
        'Human queued behind pocket webhook',
      );

      // Wait until `sBlocker`, `sCap`, `chatPocketWh` (+ queued follow-up), and `chatFailingCron` finish
      // while `sWh` stays cap-held behind `MAX_SESSIONS = 2`!
      await waitFor(
        () =>
          t2.context.sessions.get(sBlocker.id)?.isAlive() === true &&
          t2.context.sessions.get(sCap.id)?.isAlive() === true &&
          readWebhookDelivery(t2.db, pocketDeliveryId)?.status === 'succeeded' &&
          !t2.context.plannerChats.isBusy(chatPocketWh.id) &&
          readCronRun(t2.db, failingCronRunId)?.status === 'failed',
      );

      // `chatFailingCron` threw but MUST NOT be stranded: verify it is idle and accepts a new turn!
      expect(t2.context.durableTurns.isChatResuming(chatFailingCron.id)).toBe(false);
      expect(t2.context.plannerChats.isBusy(chatFailingCron.id)).toBe(false);
      // Restore normal persist and verify `chatFailingCron` runs a follow-up turn cleanly
      vi.restoreAllMocks();
      for await (const _e of t2.context.plannerChats.sendMessage(
        chatFailingCron.id,
        'Post-failure recovery check',
      )) {
        // drain
      }
      expect(t2.context.plannerChats.isBusy(chatFailingCron.id)).toBe(false);

      // `sNatural` was NEVER re-run on Boot #2
      expect(sdkCallRecords.some((r) => r.options.resume === sNaturalConv)).toBe(false);

      // Verify `sWh` is visibly resuming waiting for a slot, `wait_for_turn` reports `queued`,
      // and a person can cancel `cancelMePromptId` (but NOT force `humanPromptId` or cancel the resume)!
      expect(t2.context.durableTurns.isSessionResuming(sWh.id)).toBe(true);
      expect(t2.context.sessions.find(sWh.id)?.resuming).toBe(true);
      expect(t2.context.sessions.find(sWh.id)?.resumingReason).toBe(
        'Resuming — waiting for a free session slot',
      );
      const waitWhileCapHeld = await t2.context.mcpWork.waitForTurn(sWh.id, 1);
      expect(waitWhileCapHeld.state).toBe('queued');
      expect(waitWhileCapHeld.sessionId).toBe(sWh.id);
      expect(waitWhileCapHeld.note).toContain('resuming after a server restart');

      expect(t2.context.promptQueue.resolve(cancelMePromptId, 'cancel')).toBe(true);
      expect(t2.context.promptQueue.resolve(humanPromptId, 'force')).toBe(false);
      expect(t2.context.promptQueue.resolve(sWh.id, 'cancel')).toBe(false);
      expect(readQueuedPrompts(t2.db).map((r) => r.id)).toEqual([humanPromptId]);

      // Trigger extra queue pumps while `sWh` is cap-held
      t2.context.webhooks.pumpQueue();
      await sleep(25);
      expect(t2.context.durableTurns.isSessionResuming(sWh.id)).toBe(true);

      // =====================================================================
      // Restart #2 WHILE `sWh` is STILL pending in the boot gate (and `sBlocker` + `sCap` are mid-resume)!
      // =====================================================================
      await t2.app.close();

      // =====================================================================
      // Boot #3: ZERO duplicate resume prompts, `sWh` still resumes cleanly in place!
      // =====================================================================
      sdkCallRecords = [];
      sdkHangMode = 'hang';
      const t3 = await env.boot({
        plannerLlmFetch: (async () => textReply('unexpected boot3 planner')) as unknown as typeof fetch,
      });

      await waitFor(
        () =>
          t3.context.sessions.get(sBlocker.id)?.isAlive() === true &&
          t3.context.sessions.get(sCap.id)?.isAlive() === true,
      );
      // Zero duplicate resume prompts in `session_prompt_queue` — ONLY `humanPromptId`!
      expect(readQueuedPrompts(t3.db).map((r) => r.id)).toEqual([humanPromptId]);
      expect(t3.context.durableTurns.isSessionResuming(sWh.id)).toBe(true);
      expect(sdkCallRecords.some((r) => r.options.resume === sNaturalConv)).toBe(false);

      // Free slot 2 (`sCap`) while `sBlocker` is STILL mid-turn in tree T:
      // `sWh` reactivates in place and receives its resume prompt DIRECTLY (no deadlock!).
      const capRec = sdkCallRecords.find((r) => r.options.resume === sCap.agentSessionId)!;
      capRec.release({ text: 'cap done' });
      await waitFor(() => !t3.context.sessions.get(sCap.id)!.busy);
      t3.context.sessions.terminate(sCap.id);

      await waitFor(() => t3.context.sessions.get(sWh.id)?.isAlive() === true);
      const blockerRec = sdkCallRecords.find((r) => r.options.resume === sBlocker.agentSessionId)!;
      const whRec = sdkCallRecords.find((r) => r.options.resume === sWh.agentSessionId)!;
      await waitFor(() => whRec.prompts.length === 1);
      expect(whRec.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
      const sWhResumeActive = readActiveTurn(t3.db, 'session', sWh.id);
      expect(sWhResumeActive?.origin).toBe('webhook');
      expect(sWhResumeActive?.webhook_delivery_id).toBe(sWhDeliveryId);
      expect(readWebhookDelivery(t3.db, sWhDeliveryId)?.status).toBe('running');

      // Finish `sBlocker` and `sWh`'s resume turn -> `sWhDeliveryId` settles `'succeeded'`!
      blockerRec.release({ text: 'blocker done' });
      await waitFor(() => !t3.context.sessions.get(sBlocker.id)!.busy);
      whRec.release({ text: 'sWh resumed done' });
      await waitFor(() => readWebhookDelivery(t3.db, sWhDeliveryId)?.status === 'succeeded');

      // Next in tree T: `humanPromptId` delivers to `sWh.id` under `origin === 'human'`
      // and `webhook_delivery_id === null`, while `W_queued` waits behind it!
      await waitFor(() => whRec.prompts.length === 2);
      expect(whRec.prompts[1]).toBe('Busy-boot human follow-up for sWh');
      const sWhHumanActive = readActiveTurn(t3.db, 'session', sWh.id);
      expect(sWhHumanActive?.origin).toBe('human');
      expect(sWhHumanActive?.webhook_delivery_id).toBeNull();
      expect(readWebhookDelivery(t3.db, queuedWebhookDeliveryId)?.status).toBe('queued');

      // Free slot (`sBlocker`), finish human turn -> `W_queued` runs and succeeds!
      t3.context.sessions.terminate(sBlocker.id);
      whRec.release({ text: 'human prompt done' });
      await waitFor(() => !t3.context.sessions.get(sWh.id)!.busy);

      await waitFor(() => sdkCallRecords.some((r) => r.prompts.some((p) => p.includes('PA-123'))));
      const wqRec = sdkCallRecords.find((r) => r.prompts.some((p) => p.includes('PA-123')))!;
      expect(readWebhookDelivery(t3.db, queuedWebhookDeliveryId)?.status).toBe('running');
      wqRec.release({ text: 'queued webhook done' });
      await waitFor(() => readWebhookDelivery(t3.db, queuedWebhookDeliveryId)?.status === 'succeeded');

      // =====================================================================
      // Final invariants audited directly from SQLite status-write triggers:
      // 1. Every trigger transitioned to a terminal status EXACTLY ONCE across all 3 boots!
      // =====================================================================
      expect(readWebhookDelivery(t3.db, naturalDelId)?.status).toBe('succeeded');
      expect(readTerminalStatusWrites(t3.db, 'webhook_deliveries', naturalDelId)).toEqual([
        { old_status: 'running', new_status: 'succeeded' },
      ]);
      expect(readWebhookDelivery(t3.db, sWhDeliveryId)?.status).toBe('succeeded');
      expect(readTerminalStatusWrites(t3.db, 'webhook_deliveries', sWhDeliveryId)).toEqual([
        { old_status: 'running', new_status: 'succeeded' },
      ]);
      expect(readWebhookDelivery(t3.db, queuedWebhookDeliveryId)?.status).toBe('succeeded');
      expect(readTerminalStatusWrites(t3.db, 'webhook_deliveries', queuedWebhookDeliveryId)).toEqual([
        { old_status: 'running', new_status: 'succeeded' },
      ]);
      expect(readWebhookDelivery(t3.db, pocketDeliveryId)?.status).toBe('succeeded');
      expect(readTerminalStatusWrites(t3.db, 'webhook_deliveries', pocketDeliveryId)).toEqual([
        { old_status: 'running', new_status: 'succeeded' },
      ]);
      expect(readCronRun(t3.db, failingCronRunId)?.status).toBe('failed');
      expect(readCronRun(t3.db, failingCronRunId)?.error).toContain('ENOSPC');
      expect(readTerminalStatusWrites(t3.db, 'cron_runs', failingCronRunId)).toEqual([
        { old_status: 'running', new_status: 'failed' },
      ]);

      // Verify `chatPocketWh` transcript has resume turn followed by queued human follow-up
      const pocketHist = await t3.context.plannerChats.history(chatPocketWh.id);
      const pResumeIdx = pocketHist.findIndex(
        (e) => e.kind === 'user_prompt' && e.text.includes(PLANNER_CHAT_RESUME_PROMPT),
      );
      const pQueuedIdx = pocketHist.findIndex(
        (e) => e.kind === 'user_prompt' && e.text.includes('Human queued behind pocket webhook'),
      );
      expect(pResumeIdx).toBeGreaterThan(-1);
      expect(pQueuedIdx).toBeGreaterThan(pResumeIdx);

      // 2. Zero webhook deliveries or cron runs left `'running'` or `'queued'`
      const leftDeliveries = t3.db
        .prepare(`SELECT id, status FROM webhook_deliveries WHERE status IN ('running', 'queued')`)
        .all();
      const leftCronRuns = t3.db
        .prepare(`SELECT id, status FROM cron_runs WHERE status = 'running'`)
        .all();
      expect(leftDeliveries).toEqual([]);
      expect(leftCronRuns).toEqual([]);

      // 3. Tree T ends completely free, zero active turns, zero reservations, zero queued prompts
      await waitFor(() => readAllActiveTurns(t3.db).length === 0);
      expect(t3.context.sessions.busyTreeRoots()).toEqual([]);
      expect(t3.context.durableTurns.reservedTreeRoots()).toEqual([]);
      expect(t3.context.promptQueue.queuedByTree().size).toBe(0);
      expect(readQueuedPrompts(t3.db)).toEqual([]);

      // 4. Zero unhandled rejections across the entire multi-restart acceptance test!
      await sleep(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // -------------------------------------------------------------------------
  // Code Review Round 5 Acceptance Tests (R5-1 through R5-11: Rules A & B)
  // -------------------------------------------------------------------------

  it('R5-1 (Rule A / A1 / R7 revised C1): send_instruction on a resuming session AND a sibling refuses with check_back_in without spawning, queueing, or tracking', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r5-1-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    await configurePlannerLlm(t1);

    // Create an earlier finished sibling session (`sOld`) and a resuming session
    // (`s1`) sharing the SAME `agentSessionId`, plus a blocker session (`sBlocker`)
    // that fills `maxSessions = 1` on boot so `s1` sits inside the boot gate.
    const sOld = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Old sibling',
    });
    await waitFor(() => sOld.agentSessionId !== null);
    const sharedConvId = sOld.agentSessionId!;
    t1.context.sessions.terminate(sOld.id);

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Resuming session',
      resumeAgentSessionId: sharedConvId,
      forkSession: false,
    });
    await waitFor(() => s1.agentSessionId === sharedConvId);

    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Slot holder',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: s1.id,
      origin: 'human',
      started_at: now - 1000,
    });

    const planner = t1.context.plannerChats.create({
      title: 'Parent planner',
      modelId: 'gpt-4o-mini',
      skipToolApprovals: true,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    let llmCall = 0;
    const t2 = await env.boot({
      dbPath: snap,
      plannerLlmFetch: (async () => {
        llmCall++;
        if (llmCall === 1) {
          return toolCallReply('send_instruction', {
            sessionId: s1.id,
            prompt: 'Follow-up via resuming id',
          });
        }
        if (llmCall === 2) {
          return textReply('Queued directly.');
        }
        if (llmCall === 3) {
          return toolCallReply('send_instruction', {
            sessionId: sOld.id,
            prompt: 'Follow-up via sibling id',
          });
        }
        return textReply('Queued via sibling.');
      }) as unknown as typeof fetch,
    });

    // `sBlocker` took slot 1; `s1` is held inside the boot gate!
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isResuming('session', s1.id)).toBe(true);
    expect(t2.context.durableTurns.isResuming('session', sOld.id)).toBe(true);
    expect(t2.context.durableTurns.isResuming('session', sharedConvId)).toBe(true);

    const rowsBefore = (
      t2.db
        .prepare('SELECT id FROM sessions WHERE agent_session_id = ?')
        .all(sharedConvId) as { id: string }[]
    ).map((r) => r.id);
    expect(rowsBefore).toHaveLength(2);

    // 1) `send_instruction` targeting `s1.id` directly -> refuses cleanly with `check_back_in`, NO new session, NO queue row!
    const s1ToolResults: string[] = [];
    for await (const ev of t2.context.plannerChats.sendMessage(planner.id, 'Instruct s1', {
      origin: 'human',
    })) {
      if (ev.kind === 'tool_result') s1ToolResults.push(ev.content);
    }
    // 2) `send_instruction` targeting older sibling `sOld.id` -> ALSO refuses cleanly with `check_back_in`, NO new session, NO queue row!
    const sOldToolResults: string[] = [];
    for await (const ev of t2.context.plannerChats.sendMessage(planner.id, 'Instruct sOld', {
      origin: 'human',
    })) {
      if (ev.kind === 'tool_result') sOldToolResults.push(ev.content);
    }

    const expectedRefusal = `Session ${s1.id} is resuming after a server restart; try again shortly (check_back_in).`;
    expect(s1ToolResults).toEqual([expectedRefusal]);
    expect(sOldToolResults).toEqual([expectedRefusal]);

    const rowsAfter = (
      t2.db
        .prepare('SELECT id FROM sessions WHERE agent_session_id = ?')
        .all(sharedConvId) as { id: string }[]
    ).map((r) => r.id);
    expect(rowsAfter).toEqual(rowsBefore);
    expect(sdkCallRecords.filter((r) => r.options.resume === sharedConvId)).toHaveLength(0);
    // Machine prompts NEVER enter `session_prompt_queue` and leave NO subagent tracking behind!
    expect(readQueuedPrompts(t2.db)).toEqual([]);
    expect(readAllSubagentWatches(t2.db)).toEqual([]);

    // Free slot 1 so `s1` resumes in place and runs ONLY its resume prompt.
    const blockerRec = sdkCallRecords.find((r) => r.options.resume === sBlocker.agentSessionId)!;
    blockerRec.release({ text: 'blocker done' });
    await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
    t2.context.sessions.terminate(sBlocker.id);

    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    const s1Rec = sdkCallRecords.find((r) => r.options.resume === sharedConvId)!;
    await waitFor(() => s1Rec.prompts.length === 1);
    expect(s1Rec.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);

    s1Rec.release({ text: 'resume done' });
    await waitFor(() => !t2.context.sessions.get(s1.id)!.busy);
    expect(s1Rec.prompts).toHaveLength(1);
  });

  it('R5-2 (Rule A / A1): POST /api/sessions with resumeAgentSessionId returns 409 session_resuming, POST /api/chats/remove refuses, and MCP sendPrompt on a sibling queues onto the resuming session', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r5-2-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    const sOld = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Old sibling HTTP',
    });
    await waitFor(() => sOld.agentSessionId !== null);
    const sharedConvId = sOld.agentSessionId!;
    t1.context.sessions.terminate(sOld.id);

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Resuming HTTP',
      resumeAgentSessionId: sharedConvId,
      forkSession: false,
    });
    await waitFor(() => s1.agentSessionId === sharedConvId);

    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Slot holder 2',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: s1.id,
      origin: 'human',
      started_at: now - 1000,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isResuming('session', s1.id)).toBe(true);

    // 1) POST /api/sessions with `resumeAgentSessionId` -> 409 `session_resuming`, no second session!
    const createRes = await t2.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t2.cookie),
      payload: {
        agent: 'claude',
        cwd: t2.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        resumeAgentSessionId: sharedConvId,
        forkSession: false,
      },
    });
    expect(createRes.statusCode).toBe(409);
    expect(createRes.json().error.code).toBe('session_resuming');
    expect(
      (
        t2.db
          .prepare('SELECT id FROM sessions WHERE agent_session_id = ?')
          .all(sharedConvId) as { id: string }[]
      ).length,
    ).toBe(2);

    // 2) POST /api/chats/remove on the conversation -> 409 `session_running`, does NOT delete `s1`!
    const removeRes = await t2.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: authHeaders(t2.cookie),
      payload: { conversationId: sharedConvId },
    });
    expect(removeRes.statusCode).toBe(409);
    expect(removeRes.json().error.code).toBe('session_running');
    expect(readSessionRow(t2.db, s1.id)).not.toBeNull();

    // 3) MCP `sendPrompt` on sibling `sOld.id` -> queues onto `s1.id` (no second session!)
    const principal = { id: 'mcp-r5-2', label: 'R5-2 Client', scopes: ['sessions:write'] as const };
    const mcpSent = await t2.context.mcpWork.sendPrompt(
      { ...principal, scopes: ['read', 'write'] },
      0,
      sOld.id,
      'MCP follow-up via sibling',
    );
    expect(mcpSent.state).toBe('queued');
    expect(mcpSent.sessionId).toBe(s1.id);
    expect(readQueuedPrompts(t2.db)).toHaveLength(1);
    expect(readQueuedPrompts(t2.db)[0]!.session_id).toBe(s1.id);

    // 4) `/api/projects` picks `s1.id` (with `resuming: true`) as the representative chat row!
    const projRes = await t2.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: authHeaders(t2.cookie),
    });
    expect(projRes.statusCode).toBe(200);
    const proj = (
      projRes.json().projects as Array<{
        cwd: string;
        chats: Array<{ sessionId: string | null; resuming?: boolean }>;
      }>
    ).find((p) => p.cwd === t2.projectDir);
    const chatRow = proj?.chats.find((c) => c.sessionId === s1.id);
    expect(chatRow?.resuming).toBe(true);
  });

  it('R5-3 (Rule A / A2): Gemini Live refuses token mint, tool calls, and transcript writes while chat is resuming; and planner resume defers while Gemini Live is active and wakes on endLive', async () => {
    const geminiTokenFetch = vi.fn(async () =>
      new Response(JSON.stringify({ name: 'auth_tokens/r5-3-token' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    // --- Part A: Gemini Live routes refuse with 409 `busy` while chat is inside boot gate ---
    const dirBlocker = path.join(env.workspace.root, 'r5-3-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });
    const t1 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      geminiFetch: geminiTokenFetch,
    });
    await configurePlannerLlm(t1);
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/planner/gemini-live',
      headers: authHeaders(t1.cookie),
      payload: { apiKey: 'AIzaTEST-r5-3-key-0123456789' },
    });
    const ws = t1.context.plannerWorkspaces.list()[0]!;
    t1.context.plannerWorkspaces.setLiveProvider(ws.id, 'gemini-live');

    const chatA = t1.context.plannerChats.create({
      workspaceId: ws.id,
      title: 'Live blocked chat',
      modelId: 'gpt-4o-mini',
    });
    const otherParent = t1.context.plannerChats.create({
      workspaceId: ws.id,
      title: 'Other parent (same depth)',
      modelId: 'gpt-4o-mini',
    });
    // Give `sBlocker` the same spawn depth (1) as `sWorker` with an earlier
    // `started_at` so `sBlocker` takes slot 1 first, holding `sWorker` (and
    // therefore its parent `chatA`) parked inside the boot gate!
    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-3 blocker',
      plannerChatId: otherParent.id,
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const sWorker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-3 child worker',
      plannerChatId: chatA.id,
    });
    await waitFor(() => sWorker.agentSessionId !== null);

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'subagent',
      parent_chat_id: otherParent.id,
      started_at: now - 6000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sWorker.id,
      origin: 'subagent',
      parent_chat_id: chatA.id,
      started_at: now - 4000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: chatA.id,
      origin: 'human',
      started_at: now - 2000,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkHangMode = 'hang';
    const t2 = await env.boot({
      dbPath: snap,
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      geminiFetch: geminiTokenFetch,
      plannerLlmFetch: (async () => textReply('resumed ok')) as unknown as typeof fetch,
    });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isResuming('planner_chat', chatA.id)).toBe(true);

    const tokRes = await t2.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chatA.id}/live/token`,
      headers: authHeaders(t2.cookie),
      payload: {},
    });
    expect(tokRes.statusCode).toBe(409);
    expect(tokRes.json().error.code).toBe('busy');

    const toolsRes = await t2.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chatA.id}/live/tool-calls`,
      headers: authHeaders(t2.cookie),
      payload: { calls: [{ id: 'c1', name: 'list_workspaces', args: {} }] },
    });
    expect(toolsRes.statusCode).toBe(409);
    expect(toolsRes.json().error.code).toBe('busy');

    const transcriptRes = await t2.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chatA.id}/live/transcript`,
      headers: authHeaders(t2.cookie),
      payload: { userText: 'hello', modelText: 'hi' },
    });
    expect(transcriptRes.statusCode).toBe(409);
    expect(transcriptRes.json().error.code).toBe('busy');

    // --- Part B: Planner boot resume defers while `isLiveActive(chatId)` and runs once `endLive` fires ---
    let resumeCalls = 0;
    const t3 = await env.boot({
      configOverrides: { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      geminiFetch: geminiTokenFetch,
      plannerLlmFetch: (async () => {
        resumeCalls++;
        return textReply('Resumed cleanly after Gemini Live ended');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t3);
    const ws3 = t3.context.plannerWorkspaces.list()[0]!;
    t3.context.plannerWorkspaces.setLiveProvider(ws3.id, 'gemini-live');
    const chatB = t3.context.plannerChats.create({
      workspaceId: ws3.id,
      title: 'Live active chat',
      modelId: 'gpt-4o-mini',
    });

    // Start Gemini Live on `chatB` so `isLiveActive(chatB.id) === true`.
    await t3.context.plannerChats.liveSetup(chatB.id, { resumed: false });
    expect(t3.context.plannerChats.isLiveActive(chatB.id)).toBe(true);

    // Seed an interrupted active turn for `chatB` and run boot recovery while Live is active.
    upsertActiveTurn(t3.db, {
      kind: 'planner_chat',
      target_id: chatB.id,
      origin: 'human',
      started_at: Date.now() - 1000,
    });
    await t3.context.durableTurns.prepareBoot();
    await t3.context.durableTurns.startBootRecovery();

    // Must stay deferred (0 LLM calls, 0 attempts burned) while Gemini Live owns `chatB`!
    expect(t3.context.durableTurns.isResuming('planner_chat', chatB.id)).toBe(true);
    expect(resumeCalls).toBe(0);
    expect(readActiveTurn(t3.db, 'planner_chat', chatB.id)?.attempts).toBe(0);

    // End Gemini Live via HTTP -> boot resume immediately wakes and completes!
    const endRes = await t3.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chatB.id}/live/end`,
      headers: authHeaders(t3.cookie),
    });
    expect(endRes.statusCode).toBe(204);

    await waitFor(
      () => resumeCalls === 1 && !t3.context.plannerChats.isBusy(chatB.id),
    );
    expect(t3.context.durableTurns.isResuming('planner_chat', chatB.id)).toBe(false);
    expect(readActiveTurn(t3.db, 'planner_chat', chatB.id)).toBeNull();
  });

  it('R5-4 (Rule A / A3): prompt sent after boot resume starts queues behind P1 queued during the gate (exact order: resume, P1, P2)', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r5-4-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-4 blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-4 ordered session',
    });
    await waitFor(() => s1.agentSessionId !== null);
    const s1Conv = s1.agentSessionId!;

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: s1.id,
      origin: 'human',
      started_at: now - 1000,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(s1.id)).toBe(true);

    // Queue P1 while `s1` is inside the boot gate.
    const p1 = t2.context.promptQueue.submitForResumingSession(
      s1.id,
      t2.projectDir,
      'P1 queued during gate',
    );
    expect(p1.queued).toBe(true);

    // Free `sBlocker` -> `s1` reactivates in place and begins its resume turn (hanging mid-turn).
    const blockerRec = sdkCallRecords.find((r) => r.options.resume === sBlocker.agentSessionId)!;
    blockerRec.release({ text: 'blocker done' });
    await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
    t2.context.sessions.terminate(sBlocker.id);

    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    const s1Rec = sdkCallRecords.find((r) => r.options.resume === s1Conv)!;
    await waitFor(() => s1Rec.prompts.length === 1);
    expect(t2.context.durableTurns.isSessionResuming(s1.id)).toBe(false);

    // NOW send P2 via `PromptQueueService.submit` while `s1` is live mid-turn AND P1 is still queued!
    const liveS1 = t2.context.sessions.get(s1.id)!;
    expect(liveS1.transport).toBe('structured');
    const p2 = t2.context.promptQueue.submit(
      liveS1 as Parameters<typeof t2.context.promptQueue.submit>[0],
      'P2 sent after resume started',
    );
    expect(p2.queued).toBe(true);
    expect(s1Rec.prompts).toHaveLength(1); // P2 MUST NOT jump ahead of P1!

    // Release resume -> P1 delivers first -> release P1 -> P2 delivers second!
    s1Rec.release({ text: 'resume finished' });
    await waitFor(() => s1Rec.prompts.length === 2);
    expect(s1Rec.prompts[1]).toBe('P1 queued during gate');

    s1Rec.release({ text: 'P1 finished' });
    await waitFor(() => s1Rec.prompts.length === 3);
    expect(s1Rec.prompts[2]).toBe('P2 sent after resume started');
    s1Rec.release({ text: 'P2 finished' });
    await waitFor(() => !t2.context.sessions.get(s1.id)!.busy);

    expect(s1Rec.prompts).toEqual([
      CODING_SESSION_RESUME_PROMPT,
      'P1 queued during gate',
      'P2 sent after resume started',
    ]);
  });

  it('R5-5 (Rule A / A4): a check_back_in timer firing while its chat is still inside the boot gate lands in planner_mailbox instead of being dropped', async () => {
    const t1 = await env.boot();
    await configurePlannerLlm(t1);
    const lead = t1.context.plannerChats.create({
      title: 'First chat in spacing',
      modelId: 'gpt-4o-mini',
    });
    const target = t1.context.plannerChats.create({
      title: 'Timer target in boot gate',
      modelId: 'gpt-4o-mini',
    });

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: lead.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: target.id,
      origin: 'human',
      started_at: now - 1000,
    });
    // Persisted `check_back_in` timer scheduled ~60 ms in the future (NOT overdue at boot,
    // so `rearmTimersAtBoot` arms a `setTimeout` that fires DURING the 250 ms boot spacing
    // window while `target` is still inside the boot gate!).
    upsertPlannerTimer(t1.db, {
      chat_id: target.id,
      due_at: now + 60,
      delay_seconds: 12,
      created_at: now - 500,
    });
    const snap = env.sigkillSnapshot(t1.db);

    const receivedPrompts: string[] = [];
    const t2 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 250,
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        receivedPrompts.push(String(lastUser?.content ?? ''));
        return textReply('Checked rollout status');
      }) as unknown as typeof fetch,
    });

    // Wait for both `lead` and `target` to complete their boot turns (and any wake drain).
    await waitFor(
      () =>
        !t2.context.durableTurns.isResuming('planner_chat', target.id) &&
        !t2.context.plannerChats.isBusy(target.id) &&
        receivedPrompts.some((p) => p.includes('Timer check_back_in fired after 12s.')),
    );
    // Verify the timer fired into `planner_mailbox` (NOT dropped!) and was delivered to
    // `target`'s transcript, then cleanly committed (deleted from `planner_mailbox` & `planner_timers`).
    const targetHistory = await t2.context.plannerChats.history(target.id);
    expect(
      targetHistory.some(
        (e) => e.kind === 'user_prompt' && e.text.includes('Timer check_back_in fired after 12s.'),
      ),
    ).toBe(true);
    expect(readAllPlannerMailboxForChat(t2.db, target.id)).toEqual([]);
    expect(readAllPlannerTimers(t2.db)).toEqual([]);
  });

  it('R5-6 (Rule A / A5): PromptQueueService.deliver re-keys a stale tree root onto the reservation tree root, and WS clears waitingForResume once the session goes live', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r5-6-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-6 blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-6 session',
    });
    await waitFor(() => s1.agentSessionId !== null);
    const s1Conv = s1.agentSessionId!;

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: s1.id,
      origin: 'human',
      started_at: now - 1000,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(s1.id)).toBe(true);

    // Part A: enqueue a prompt row under a STALE tree root so `RunQueue.pump()` pops it
    // immediately and calls `PromptQueueService.deliver()` while `s1` is STILL in the gate!
    const staleId = 'r5-6-stale-prompt';
    insertQueuedPrompt(t2.db, {
      id: staleId,
      session_id: s1.id,
      tree_root: '/stale/old/symlink/tree',
      text: 'Re-keyed prompt from stale tree',
      created_at: now - 100,
    });
    t2.context.webhooks.runQueue.enqueue(
      {
        id: staleId,
        key: '/stale/old/symlink/tree',
        enqueuedAt: now - 100,
        run: () =>
          (
            t2.context.promptQueue as unknown as {
              deliver: (id: string, key: string) => Promise<void>;
            }
          ).deliver(staleId, '/stale/old/symlink/tree'),
      },
      {
        pending: () => [],
        onQueued: () => {},
        onDequeued: () => {},
      },
    );
    t2.context.webhooks.pumpQueue();

    // Wait for `deliver()` to re-key the row to `treeRootOf(t2.projectDir)` under `RunQueue`!
    const expectedTreeRoot = treeRootOf(t2.projectDir);
    await waitFor(() => {
      const row = readQueuedPrompts(t2.db).find((r) => r.id === staleId);
      return (
        row?.tree_root === expectedTreeRoot &&
        t2.context.webhooks.runQueue.positionOf(staleId) !== null
      );
    });

    // Part B: attach a WS client while `s1` is still resuming -> verify `waitingForResume: true`,
    // then let `s1` go live -> verify WS receives `attached` AND `prompt_queued` with
    // `waitingForResume` absent/falsy (never stuck as "waiting for session to resume")!
    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const frames: ServerMessage[] = [];
    ws.on('message', (data) => {
      frames.push(JSON.parse(data.toString()) as ServerMessage);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: s1.id, afterSeq: 0 }));
      await waitFor(() =>
        frames.some(
          (m) =>
            m.type === 'prompt_queued' &&
            m.promptId === staleId &&
            m.waitingForResume === true,
        ),
      );

      // Free `sBlocker` -> `s1` goes live in place!
      const blockerRec = sdkCallRecords.find((r) => r.options.resume === sBlocker.agentSessionId)!;
      blockerRec.release({ text: 'blocker done' });
      await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
      t2.context.sessions.terminate(sBlocker.id);

      await waitFor(() => frames.some((m) => m.type === 'attached' && m.session.id === s1.id));
      const attachedIdx = frames.findIndex((m) => m.type === 'attached' && m.session.id === s1.id);
      await waitFor(() =>
        frames
          .slice(attachedIdx + 1)
          .some((m) => m.type === 'prompt_queued' && m.promptId === staleId),
      );
      const liveQueuedFrame = frames
        .slice(attachedIdx + 1)
        .find((m) => m.type === 'prompt_queued' && m.promptId === staleId);
      expect(liveQueuedFrame?.type === 'prompt_queued' && liveQueuedFrame.waitingForResume).toBeFalsy();

      // Finish `s1`'s resume turn -> verify the re-keyed prompt delivers cleanly to `s1`!
      const s1Rec = sdkCallRecords.find((r) => r.options.resume === s1Conv)!;
      await waitFor(() => s1Rec.prompts.length === 1);
      s1Rec.release({ text: 'resume done' });
      await waitFor(() => s1Rec.prompts.length === 2);
      expect(s1Rec.prompts[1]).toBe('Re-keyed prompt from stale tree');
      s1Rec.release({ text: 'queued done' });
    } finally {
      ws.close();
    }
  });

  it('R5-7 (Rule A / A6): stop/interrupt on a resuming coding session (DELETE + WS interrupt) AND a resuming Pocket Agent chat cancels via failReactivation and frees everything', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r5-7-blocker');
    const dirDel = path.join(env.workspace.root, 'r5-7-del');
    const dirWs = path.join(env.workspace.root, 'r5-7-ws');
    fs.mkdirSync(dirBlocker, { recursive: true });
    fs.mkdirSync(dirDel, { recursive: true });
    fs.mkdirSync(dirWs, { recursive: true });

    const t1 = await env.boot();
    await configurePlannerLlm(t1);

    const parentCoding = t1.context.plannerChats.create({
      title: 'Parent of coding',
      modelId: 'gpt-4o-mini',
    });
    const parentPocket = t1.context.plannerChats.create({
      title: 'Parent of pocket',
      modelId: 'gpt-4o-mini',
    });
    const childPocket = t1.context.plannerChats.create({
      title: 'Child pocket resuming',
      parentChatId: parentPocket.id,
      modelId: 'gpt-4o-mini',
    });
    const otherParent = t1.context.plannerChats.create({
      title: 'R5-7 blocker parent',
      modelId: 'gpt-4o-mini',
    });
    // Give `sBlocker` depth 2 (matching `sWsInt`, child of `childPocket` at depth 1)
    // so `sBlocker` sorts first and holds `sDel`, `sWsInt`, and `childPocket` in the boot gate!
    const otherChild = t1.context.plannerChats.create({
      title: 'R5-7 blocker child parent',
      parentChatId: otherParent.id,
      modelId: 'gpt-4o-mini',
    });

    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-7 blocker',
      plannerChatId: otherChild.id,
    });
    await waitFor(() => sBlocker.agentSessionId !== null);

    const sDel = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirDel,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-7 stop via DELETE',
      plannerChatId: parentCoding.id,
    });
    await waitFor(() => sDel.agentSessionId !== null);

    const sWsInt = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirWs,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-7 stop via WS interrupt',
      plannerChatId: childPocket.id,
    });
    await waitFor(() => sWsInt.agentSessionId !== null);

    // Create webhook & cron records attached to the resuming subjects.
    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'R5-7 hook',
        slug: 'r5-7-hook',
        cwd: dirDel,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    const whId = whRes.json().id as string;
    const delId = 'r5-7-del-1';
    const delPocketId = 'r5-7-del-pocket';
    const now = Date.now();
    t1.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, webhook_name, agent, status, signature_state, received_at, started_at, session_id)
         VALUES (?, ?, 'R5-7 hook', 'claude', 'running', 'valid', ?, ?, ?)`,
      )
      .run(delId, whId, now - 4000, now - 4000, sDel.id);
    t1.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, webhook_name, agent, status, signature_state, received_at, started_at, planner_chat_id)
         VALUES (?, ?, 'R5-7 hook', 'pocket-agent', 'running', 'valid', ?, ?, ?)`,
      )
      .run(delPocketId, whId, now - 3000, now - 3000, childPocket.id);

    const cronRes = await t1.app.inject({
      method: 'POST',
      url: '/api/cron-jobs',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'R5-7 cron',
        cwd: dirWs,
        agent: 'claude',
        cronExpr: '0 0 1 1 *',
        timeZone: 'UTC',
        prompt: 'test',
        enabled: false,
      },
    });
    const cronJobId = cronRes.json().id as string;
    const cronRunId = 'r5-7-cron-1';
    insertCronRun(t1.db, {
      id: cronRunId,
      job_id: cronJobId,
      job_name: 'R5-7 cron',
      agent: 'claude',
      status: 'running',
      trigger: 'schedule',
      scheduled_for: now - 3500,
      started_at: now - 3500,
      finished_at: null,
      session_id: sWsInt.id,
      agent_session_id: sWsInt.agentSessionId,
      cwd: dirWs,
      planner_chat_id: null,
      error: null,
    });

    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'subagent',
      parent_chat_id: otherChild.id,
      started_at: now - 9000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sDel.id,
      origin: 'webhook',
      parent_chat_id: parentCoding.id,
      webhook_delivery_id: delId,
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sWsInt.id,
      origin: 'cron',
      parent_chat_id: childPocket.id,
      cron_run_id: cronRunId,
      started_at: now - 4000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: childPocket.id,
      origin: 'webhook',
      parent_chat_id: parentPocket.id,
      webhook_delivery_id: delPocketId,
      started_at: now - 2000,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({
      dbPath: snap,
      plannerLlmFetch: (async () => textReply('post-cancel ok')) as unknown as typeof fetch,
    });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);

    expect(t2.context.durableTurns.isResuming('session', sDel.id)).toBe(true);
    expect(t2.context.durableTurns.isResuming('session', sWsInt.id)).toBe(true);
    expect(t2.context.durableTurns.isResuming('planner_chat', childPocket.id)).toBe(true);

    // 1) Stop `sDel` via `DELETE /api/sessions/:id` while it is in the boot gate
    const delRes = await t2.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sDel.id}`,
      headers: authHeaders(t2.cookie),
    });
    expect(delRes.statusCode).toBe(200);
    expect(t2.context.durableTurns.isResuming('session', sDel.id)).toBe(false);
    expect(t2.context.durableTurns.reservedTreeRoots()).not.toContain(treeRootOf(dirDel));
    expect(readActiveTurn(t2.db, 'session', sDel.id)).toBeNull();
    expect(readWebhookDelivery(t2.db, delId)?.status).toBe('failed');
    expect(readWebhookDelivery(t2.db, delId)?.error).toBe('stopped by user while resuming');
    await waitFor(async () => {
      const h = await t2.context.plannerChats.history(parentCoding.id);
      return h.some(
        (e) =>
          e.kind === 'user_prompt' &&
          e.text.includes(sDel.id) &&
          e.text.includes('stopped by user while resuming'),
      );
    });

    // 2) Interrupt `childPocket` via `POST /api/planner/chats/:id/interrupt` while it is in the boot gate
    const intChatRes = await t2.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${childPocket.id}/interrupt`,
      headers: authHeaders(t2.cookie),
    });
    expect(intChatRes.statusCode).toBe(200);
    expect(intChatRes.json()).toEqual({ ok: true, interrupted: true });
    expect(t2.context.durableTurns.isResuming('planner_chat', childPocket.id)).toBe(false);
    expect(t2.context.plannerChats.isBusy(childPocket.id)).toBe(false);
    expect(readActiveTurn(t2.db, 'planner_chat', childPocket.id)).toBeNull();
    expect(readWebhookDelivery(t2.db, delPocketId)?.status).toBe('failed');
    expect(readWebhookDelivery(t2.db, delPocketId)?.error).toBe('stopped by user while resuming');
    await waitFor(async () => {
      const h = await t2.context.plannerChats.history(parentPocket.id);
      return h.some(
        (e) =>
          e.kind === 'user_prompt' &&
          e.text.includes(childPocket.id) &&
          e.text.includes('stopped by user while resuming'),
      );
    });

    // 3) Interrupt `sWsInt` via WS `{ type: 'interrupt' }` while attached to resuming session
    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const frames: ServerMessage[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: sWsInt.id, afterSeq: 0 }));
      await waitFor(() =>
        frames.some((m) => m.type === 'status' && m.sessionId === sWsInt.id && m.session?.resuming === true),
      );
      ws.send(JSON.stringify({ type: 'interrupt', sessionId: sWsInt.id }));

      await waitFor(() =>
        frames.some(
          (m) =>
            m.type === 'status' &&
            m.sessionId === sWsInt.id &&
            m.status === 'error' &&
            m.session?.resuming === undefined,
        ),
      );
      expect(t2.context.durableTurns.isResuming('session', sWsInt.id)).toBe(false);
      expect(t2.context.durableTurns.reservedTreeRoots()).not.toContain(treeRootOf(dirWs));
      expect(readCronRun(t2.db, cronRunId)?.status).toBe('failed');
      expect(readCronRun(t2.db, cronRunId)?.error).toBe('stopped by user while resuming');
    } finally {
      ws.close();
    }

    // `sWsInt` had `parent_chat_id: childPocket.id`, so interrupting it enqueues a
    // failure wake on `childPocket`; wait for that wake turn to complete before
    // starting a fresh turn on `childPocket`.
    await waitFor(async () => {
      if (t2.context.plannerChats.isBusy(childPocket.id)) return false;
      const h = await t2.context.plannerChats.history(childPocket.id);
      return h.some(
        (e) =>
          e.kind === 'user_prompt' &&
          e.text.includes(sWsInt.id) &&
          e.text.includes('stopped by user while resuming'),
      );
    });

    // `childPocket` is completely unblocked and accepts a new turn cleanly.
    for await (const _e of t2.context.plannerChats.sendMessage(childPocket.id, 'New work after cancel')) {
      // drain
    }
    expect(t2.context.plannerChats.isBusy(childPocket.id)).toBe(false);
  });

  it('R5-8 (Rule B / B1 / Round 8 S1): failed boot re-activation NEVER deletes queued human prompts — keeps them persisted & visible with failedReason + text, refuses in-place force, and supports Cancel + Continue in chat hand-off', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sFail = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-8 failed boot session',
    });
    await waitFor(() => sFail.agentSessionId !== null);
    const sFailConv = sFail.agentSessionId!;

    const now = Date.now();
    // Trip crash-loop cap (`attempts = MAX_DURABLE_TURN_ATTEMPTS`) with two queued human prompts!
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sFail.id,
      origin: 'human',
      attempts: MAX_DURABLE_TURN_ATTEMPTS,
      started_at: now - 5000,
    });
    insertQueuedPrompt(t1.db, {
      id: 'r5-8-p1',
      session_id: sFail.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'Important human message P1',
      created_at: now - 300,
    });
    insertQueuedPrompt(t1.db, {
      id: 'r5-8-p2',
      session_id: sFail.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'Human message P2 to cancel',
      created_at: now - 200,
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });

    // Both prompts MUST remain persisted in SQLite (NEVER deleted!) and visible with `failedReason` + `text`!
    expect(readQueuedPrompts(t2.db).map((r) => r.id)).toEqual(['r5-8-p1', 'r5-8-p2']);
    expect(t2.context.durableTurns.reservedTreeRoots()).toEqual([]);

    const forSess = t2.context.promptQueue.forSession(sFail.id);
    expect(forSess).toHaveLength(2);
    expect(forSess[0]!.failedReason).toBe(REPEATED_INTERRUPT_REASON);
    expect(forSess[0]!.text).toBe('Important human message P1');
    expect(forSess[1]!.failedReason).toBe(REPEATED_INTERRUPT_REASON);
    expect(forSess[1]!.text).toBe('Human message P2 to cancel');

    const byTree = t2.context.promptQueue.queuedByTree().get(treeRootOf(t2.projectDir)) ?? [];
    expect(byTree.map((x) => ({ id: x.id, failedReason: x.failedReason }))).toEqual([
      { id: 'r5-8-p1', failedReason: REPEATED_INTERRUPT_REASON },
      { id: 'r5-8-p2', failedReason: REPEATED_INTERRUPT_REASON },
    ]);

    // Attach over WS -> both prompts replay with `failedReason` + `text`.
    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const frames: ServerMessage[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: sFail.id, afterSeq: 0 }));
      await waitFor(
        () =>
          frames.some(
            (m) =>
              m.type === 'prompt_queued' &&
              m.promptId === 'r5-8-p1' &&
              m.failedReason === REPEATED_INTERRUPT_REASON &&
              m.text === 'Important human message P1',
          ) &&
          frames.some(
            (m) =>
              m.type === 'prompt_queued' &&
              m.promptId === 'r5-8-p2' &&
              m.failedReason === REPEATED_INTERRUPT_REASON &&
              m.text === 'Human message P2 to cancel',
          ),
      );

      // 1) Round 8 S1: in-place `force` on a failed-reactivation prompt is REFUSED (no manual in-place reactivation).
      ws.send(
        JSON.stringify({
          type: 'queued_prompt',
          sessionId: sFail.id,
          promptId: 'r5-8-p1',
          action: 'force',
        }),
      );
      await waitFor(() =>
        frames.some(
          (m) =>
            m.type === 'error' &&
            m.code === 'session_not_running' &&
            m.message.includes('Continue in chat'),
        ),
      );
      expect(sdkCallRecords).toHaveLength(0);
      expect(readQueuedPrompts(t2.db).map((r) => r.id)).toEqual(['r5-8-p1', 'r5-8-p2']);

      // 2) Explicit Cancel of P2 over WS
      ws.send(
        JSON.stringify({
          type: 'queued_prompt',
          sessionId: sFail.id,
          promptId: 'r5-8-p2',
          action: 'cancel',
        }),
      );
      await waitFor(() =>
        frames.some(
          (m) => m.type === 'prompt_released' && m.promptId === 'r5-8-p2' && m.reason === 'cancelled',
        ),
      );
      expect(readQueuedPrompts(t2.db).map((r) => r.id)).toEqual(['r5-8-p1']);

      // 3) Round 8 S1 / Round 9 R9-2: server-side "Continue in chat" hand-off on P1:
      //    a) Mismatched session id cannot continue P1 (session-scoped 404)
      const wrongCont = await t2.app.inject({
        method: 'POST',
        url: '/api/sessions/wrong-session-id/queued-prompts/r5-8-p1/continue',
        headers: authHeaders(t2.cookie),
        payload: {},
      });
      expect(wrongCont.statusCode).toBe(404);
      expect(readQueuedPrompts(t2.db).map((r) => r.id)).toEqual(['r5-8-p1']);

      //    b) Server-side hand-off creates the continuation session, re-keys P1 onto it,
      //       notifies tabs attached to `sFail`, and delivers P1 directly under `origin: 'human'`.
      const contRes = await t2.app.inject({
        method: 'POST',
        url: `/api/sessions/${sFail.id}/queued-prompts/r5-8-p1/continue`,
        headers: authHeaders(t2.cookie),
        payload: {},
      });
      expect(contRes.statusCode).toBe(201);
      const contBody = contRes.json() as { session: { id: string }; delivered: string };
      const continuedId = contBody.session.id;
      expect(continuedId).not.toBe(sFail.id);
      expect(contBody.delivered).toBe('sent');

      await waitFor(() =>
        frames.some(
          (m) => m.type === 'prompt_released' && m.promptId === 'r5-8-p1' && m.reason === 'cancelled',
        ),
      );
      expect(readQueuedPrompts(t2.db)).toEqual([]);

      const rec = sdkCallRecords.find((r) => r.options.resume === sFailConv)!;
      await waitFor(() => rec.prompts.length === 1);
      expect(rec.prompts[0]).toBe('Important human message P1');
      expect(readActiveTurn(t2.db, 'session', continuedId)?.origin).toBe('human');
      rec.release({ text: 'continued in chat succeeded' });
    } finally {
      ws.close();
    }
  });

  it('R5-9 (Rule B / B2): open WS tab receives updated status with resuming cleared when failReactivation runs, and its reactivation listener is removed', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r5-9-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-9 blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const sFail = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-9 failing tab',
    });
    await waitFor(() => sFail.agentSessionId !== null);

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sFail.id,
      origin: 'human',
      started_at: now - 1000,
    });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isSessionResuming(sFail.id)).toBe(true);

    // Make `sFail`'s reactivation fail once the slot opens.
    const origReactivate = t2.context.sessions.reactivate.bind(t2.context.sessions);
    vi.spyOn(t2.context.sessions, 'reactivate').mockImplementation(async (row, opts) => {
      if (row.id === sFail.id) {
        throw new Error('simulated agent binary crash on resume');
      }
      return origReactivate(row, opts);
    });

    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const frames: ServerMessage[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: sFail.id, afterSeq: 0 }));
      await waitFor(() =>
        frames.some(
          (m) => m.type === 'status' && m.sessionId === sFail.id && m.session?.resuming === true,
        ),
      );

      // Free slot 1 so `sFail` attempts reactivation and routes through `failReactivation`.
      const blockerRec = sdkCallRecords.find((r) => r.options.resume === sBlocker.agentSessionId)!;
      blockerRec.release({ text: 'blocker done' });
      await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
      t2.context.sessions.terminate(sBlocker.id);

      // Open WS tab MUST receive a fresh `status` push leaving `"Resuming…"` (`status: 'error'`, `resuming: undefined`)!
      await waitFor(() =>
        frames.some(
          (m) =>
            m.type === 'status' &&
            m.sessionId === sFail.id &&
            m.status === 'error' &&
            m.session?.resuming === undefined,
        ),
      );

      // Reactivation listener MUST have been removed: firing `notifyReactivated` sends nothing!
      const countAfterFailure = frames.length;
      t2.context.sessions.notifyReactivated(sFail.id);
      await sleep(60);
      expect(frames.length).toBe(countAfterFailure);
    } finally {
      ws.close();
    }
  });

  it('R5-10 (Rule B / B3): parent is notified EXACTLY ONCE on both crash-loop cap with persisted subagent_watches AND post-reactivate throw + terminate', async () => {
    sdkHangMode = 'hang';
    const dirA = path.join(env.workspace.root, 'r5-10-cap');
    const dirB = path.join(env.workspace.root, 'r5-10-throw');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const t1 = await env.boot();
    await configurePlannerLlm(t1);
    const parentA = t1.context.plannerChats.create({
      title: 'Parent A (cap)',
      modelId: 'gpt-4o-mini',
    });

    const childCap = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirA,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Capped child',
      plannerChatId: parentA.id,
    });
    await waitFor(() => childCap.agentSessionId !== null);

    const now = Date.now();
    // Persisted `subagent_watches` row AND `active_turns` row at crash-loop cap!
    upsertSubagentWatch(t1.db, {
      kind: 'coding_agent',
      subagent_id: childCap.id,
      parent_chat_id: parentA.id,
      created_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: childCap.id,
      origin: 'subagent',
      parent_chat_id: parentA.id,
      attempts: MAX_DURABLE_TURN_ATTEMPTS,
      started_at: now - 5000,
    });
    const snap = env.sigkillSnapshot(t1.db);

    // Sub-case A: crash-loop cap at boot with persisted `subagent_watches` -> EXACTLY 1 mailbox delivery!
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const parentAPrompts: string[] = [];
    const t3 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 0,
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        parentAPrompts.push(String(lastUser?.content ?? ''));
        return textReply('Parent acknowledged');
      }) as unknown as typeof fetch,
    });
    await waitFor(
      () => parentAPrompts.length >= 1 && !t3.context.plannerChats.isBusy(parentA.id),
    );
    await sleep(60);
    // Exact count = 1 wake prompt mentioning `childCap.id` (NOT 2: `restoreWatchesAtBoot` did
    // NOT flush a stale `"exited"` ahead of `failReactivation`!), and only 1 bullet line for it.
    const parentAHistory = (await t3.context.plannerChats.history(parentA.id)).filter(
      (e): e is Extract<typeof e, { kind: 'user_prompt' }> => e.kind === 'user_prompt',
    );
    expect(parentAHistory).toHaveLength(1);
    expect(parentAHistory[0]!.text).toContain(childCap.id);
    expect(parentAHistory[0]!.text).toContain(REPEATED_INTERRUPT_REASON);
    expect(parentAHistory[0]!.text.split(childCap.id).length - 1).toBe(1);
    expect(readAllPlannerMailboxForChat(t3.db, parentA.id)).toEqual([]);

    // Sub-case B: post-reactivate throw + `sessions.terminate()` inside `reactivateSession` catch -> EXACTLY 1 mailbox delivery!
    const parentBPrompts: string[] = [];
    const t4 = await env.boot({
      plannerLlmFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        parentBPrompts.push(String(lastUser?.content ?? ''));
        return textReply('Parent B acknowledged');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t4);
    const parentB2 = t4.context.plannerChats.create({
      title: 'Parent B2',
      modelId: 'gpt-4o-mini',
    });
    const childB2 = await t4.context.sessions.create({
      agent: 'claude',
      cwd: dirB,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Child B2 throw',
      plannerChatId: parentB2.id,
    });
    await waitFor(() => childB2.agentSessionId !== null);
    const b2Conv = childB2.agentSessionId!;
    t4.context.sessions.terminate(childB2.id);
    t4.db.prepare(`UPDATE sessions SET status = 'interrupted' WHERE id = ?`).run(childB2.id);

    upsertSubagentWatch(t4.db, {
      kind: 'coding_agent',
      subagent_id: childB2.id,
      parent_chat_id: parentB2.id,
      created_at: Date.now() - 2000,
    });
    upsertActiveTurn(t4.db, {
      kind: 'session',
      target_id: childB2.id,
      origin: 'subagent',
      parent_chat_id: parentB2.id,
      attempts: 0,
      started_at: Date.now() - 2000,
    });

    const origReactivate4 = t4.context.sessions.reactivate.bind(t4.context.sessions);
    vi.spyOn(t4.context.sessions, 'reactivate').mockImplementation(async (row, opts) => {
      const res = await origReactivate4(row, opts);
      if (row.agent_session_id === b2Conv) {
        vi.spyOn(res.session, 'emitNotice').mockImplementation(() => {
          throw new Error('post-reactivate boom after trackResumedCodingSubagent');
        });
      }
      return res;
    });

    await t4.context.durableTurns.prepareBoot();
    await t4.context.durableTurns.startBootRecovery();
    await waitFor(
      () => parentBPrompts.length >= 1 && !t4.context.plannerChats.isBusy(parentB2.id),
    );
    await sleep(60);

    const parentBHistory = (await t4.context.plannerChats.history(parentB2.id)).filter(
      (e): e is Extract<typeof e, { kind: 'user_prompt' }> => e.kind === 'user_prompt',
    );
    expect(parentBHistory).toHaveLength(1);
    expect(parentBHistory[0]!.text).toContain(childB2.id);
    expect(parentBHistory[0]!.text).toContain('post-reactivate boom after trackResumedCodingSubagent');
    expect(parentBHistory[0]!.text.split(childB2.id).length - 1).toBe(1);
    expect(readAllPlannerMailboxForChat(t4.db, parentB2.id)).toEqual([]);
  });

  it('R5-11 (Rule B / B4): active_turns.attempts is incremented BEFORE SessionManager.reactivate() so spawn crashes trip the cap, while too_many_sessions rolls back the attempt', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sCrash = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-11 spawn-crash session',
    });
    await waitFor(() => sCrash.agentSessionId !== null);
    t1.context.sessions.terminate(sCrash.id);
    t1.db.prepare(`UPDATE sessions SET status = 'interrupted' WHERE id = ?`).run(sCrash.id);

    const startTs = Date.now() - 5000;
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sCrash.id,
      origin: 'human',
      attempts: 0,
      started_at: startTs,
    });

    // --- Part A: Crash INSIDE `SessionManager.reactivate()` before agent spawn finishes ---
    // Simulate Boot #1 crashing mid-`reactivate`: `attempts` MUST already be 1 in SQLite!
    let snapAfterCrash1 = '';
    const spy1 = vi.spyOn(t1.context.sessions, 'reactivate').mockImplementation(async () => {
      const midRow = readActiveTurn(t1.db, 'session', sCrash.id);
      expect(midRow?.attempts).toBe(1);
      // Snapshot SQLite right here — simulating a SIGKILL during agent process startup!
      snapAfterCrash1 = env.sigkillSnapshot(t1.db);
      throw new Error('simulated spawn crash #1');
    });
    await t1.context.durableTurns.prepareBoot();
    await t1.context.durableTurns.startBootRecovery();
    expect(spy1).toHaveBeenCalledTimes(1);
    expect(snapAfterCrash1).not.toBe('');
    spy1.mockRestore();

    // Boot #2 on crash #1 snapshot: `attempts` is already 1, bumped to 2 BEFORE spawn!
    const t2 = await env.boot({ dbPath: snapAfterCrash1, durableTurnSpacingMs: 5000 });
    // Note: `t2` booted with spacing=5000, wait — the first item launches immediately with no spacing!
    // Let's verify using a fresh controlled pass on a clean DB opened from `snapAfterCrash1`:
    await t2.app.close();

    // Re-open `snapAfterCrash1` into a copy where we run `prepareBoot` + `startBootRecovery` with spy #2!
    const db2Copy = path.join(env.tmpDir, 'r5-11-crash2-seed.db');
    fs.copyFileSync(snapAfterCrash1, db2Copy);
    const t2Clean = await env.boot({ dbPath: db2Copy });
    // `t2Clean` actually ran attempt #2 during `buildApp`, which succeeded! So let's test the
    // exact 2-crash -> 3rd-boot cap cleanly on `t1` using `sigkillSnapshot` before `t2Clean` boots:
    // Reset `sCrash` row on `t2Clean` to `attempts = 1` and simulate crash #2 mid-reactivate!
    t2Clean.context.sessions.terminate(sCrash.id);
    t2Clean.db.prepare(`UPDATE sessions SET status = 'interrupted' WHERE id = ?`).run(sCrash.id);
    upsertActiveTurn(t2Clean.db, {
      kind: 'session',
      target_id: sCrash.id,
      origin: 'human',
      attempts: 1,
      started_at: startTs,
    });
    let snapAfterCrash2 = '';
    const spy2 = vi.spyOn(t2Clean.context.sessions, 'reactivate').mockImplementation(async () => {
      const midRow = readActiveTurn(t2Clean.db, 'session', sCrash.id);
      expect(midRow?.attempts).toBe(2);
      snapAfterCrash2 = env.sigkillSnapshot(t2Clean.db);
      throw new Error('simulated spawn crash #2');
    });
    await t2Clean.context.durableTurns.prepareBoot();
    await t2Clean.context.durableTurns.startBootRecovery();
    expect(spy2).toHaveBeenCalledTimes(1);
    spy2.mockRestore();

    // Boot #3 on crash #2 snapshot: `attempts === MAX_DURABLE_TURN_ATTEMPTS (2)` ->
    // MUST trip crash-loop cap and NEVER invoke SDK spawn!
    sdkCallRecords = [];
    const t3 = await env.boot({ dbPath: snapAfterCrash2 });
    expect(sdkCallRecords).toHaveLength(0);
    expect(readActiveTurn(t3.db, 'session', sCrash.id)).toBeNull();
    expect(readSessionRow(t3.db, sCrash.id)?.status).toBe('error');

    // --- Part B: `too_many_sessions` race rolls back attempt so waiting for a slot NEVER trips the cap ---
    const sSlot = await t3.context.sessions.create({
      agent: 'claude',
      cwd: t3.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R5-11 slot retry session',
    });
    await waitFor(() => sSlot.agentSessionId !== null);
    const slotConv = sSlot.agentSessionId!;
    t3.context.sessions.terminate(sSlot.id);
    t3.db.prepare(`UPDATE sessions SET status = 'interrupted' WHERE id = ?`).run(sSlot.id);

    upsertActiveTurn(t3.db, {
      kind: 'session',
      target_id: sSlot.id,
      origin: 'human',
      attempts: 0,
      started_at: Date.now() - 3000,
    });

    const origReactivate3 = t3.context.sessions.reactivate.bind(t3.context.sessions);
    let slotCalls = 0;
    vi.spyOn(t3.context.sessions, 'reactivate').mockImplementation(async (row, opts) => {
      if (row.id === sSlot.id) {
        slotCalls++;
        if (slotCalls <= 3) {
          throw new SessionError('Session limit reached', 'too_many_sessions', 429);
        }
      }
      return origReactivate3(row, opts);
    });

    await t3.context.durableTurns.prepareBoot();
    await t3.context.durableTurns.startBootRecovery();

    await waitFor(() => t3.context.sessions.get(sSlot.id)?.isAlive() === true);
    expect(slotCalls).toBe(4);
    expect(sdkCallRecords.some((r) => r.options.resume === slotConv)).toBe(true);
    // All 3 `too_many_sessions` throws were rolled back, so the real launch was attempt #1!
    expect(readActiveTurn(t3.db, 'session', sSlot.id)?.attempts).toBe(1);
  });

  // =========================================================================
  // Round 6 Acceptance Tests (R6-1 .. R6-6 & Nits 1 .. 3)
  // =========================================================================

  it('R6-1 (R7 revised C1): send_instruction refused while resuming leaves NO tracking behind, and succeeds cleanly once the gate ends', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r6-1-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    await configurePlannerLlm(t1);

    const parent = t1.context.plannerChats.create({
      title: 'R6-1 Parent',
      modelId: 'gpt-4o-mini',
      skipToolApprovals: true,
    });

    // Human session (NO parent watch) that will be held inside the boot gate.
    const sTarget = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-1 Target Session',
    });
    await waitFor(() => sTarget.agentSessionId !== null);
    const convTarget = sTarget.agentSessionId!;

    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-1 Blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const convBlocker = sBlocker.agentSessionId!;

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sTarget.id,
      origin: 'human',
      started_at: now - 1000,
    });

    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const seenUserMessages: Array<{ content: string }> = [];
    const t2 = await env.boot({
      dbPath: snap,
      plannerLlmFetch: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastMsg = body.messages[body.messages.length - 1];
        if (lastMsg?.role === 'user') {
          const text = String(lastMsg.content ?? '');
          seenUserMessages.push({ content: text });
          if (text === 'Try instruct while resuming') {
            return toolCallReply('send_instruction', {
              sessionId: sTarget.id,
              prompt: 'SHOULD_BE_REFUSED',
            });
          }
          if (text === 'Instruct after gate ends') {
            return toolCallReply('send_instruction', {
              sessionId: sTarget.id,
              prompt: 'FOLLOWUP_AFTER_GATE',
            });
          }
        }
        return textReply('Acknowledged.');
      }) as unknown as typeof fetch,
    });

    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isResuming('session', sTarget.id)).toBe(true);

    // 1) Refused while resuming -> exact message, ZERO queue rows, ZERO subagent watches!
    const refusedResults: string[] = [];
    for await (const ev of t2.context.plannerChats.sendMessage(
      parent.id,
      'Try instruct while resuming',
      { origin: 'human' },
    )) {
      if (ev.kind === 'tool_result') refusedResults.push(ev.content);
    }
    expect(refusedResults).toEqual([
      `Session ${sTarget.id} is resuming after a server restart; try again shortly (check_back_in).`,
    ]);
    expect(readQueuedPrompts(t2.db)).toEqual([]);
    expect(readAllSubagentWatches(t2.db)).toEqual([]);

    // 2) Free slot 1 so `sTarget` resumes and completes its resume turn — parent MUST NOT wake!
    const blockerRec = sdkCallRecords.find((r) => r.options.resume === convBlocker)!;
    blockerRec.release({ text: 'blocker finished' });
    await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
    t2.context.sessions.terminate(sBlocker.id);

    await waitFor(() => t2.context.sessions.get(sTarget.id)?.isAlive() === true);
    const recTarget = sdkCallRecords.find((r) => r.options.resume === convTarget)!;
    await waitFor(() => recTarget.prompts.length === 1);
    expect(recTarget.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    recTarget.release({ text: 'RESUME_TURN_ONLY' });
    await waitFor(() => !t2.context.sessions.get(sTarget.id)!.busy);
    await sleep(60);
    expect(seenUserMessages.some((m) => m.content.includes('RESUME_TURN_ONLY'))).toBe(false);
    expect(readAllSubagentWatches(t2.db)).toEqual([]);

    // 3) Now that the gate has ended, a fresh `send_instruction` succeeds and wakes `parent` with ITS result!
    for await (const _e of t2.context.plannerChats.sendMessage(
      parent.id,
      'Instruct after gate ends',
      { origin: 'human' },
    )) {
      // drain
    }
    await waitFor(() => recTarget.prompts.length === 2);
    expect(recTarget.prompts[1]).toBe('FOLLOWUP_AFTER_GATE');
    recTarget.release({ text: 'POST_GATE_INSTRUCTION_RESULT' });
    await waitFor(() =>
      seenUserMessages.some((m) => m.content.includes('POST_GATE_INSTRUCTION_RESULT')),
    );
    expect(seenUserMessages.some((m) => m.content.includes('RESUME_TURN_ONLY'))).toBe(false);
  });

  it('R6-2 (C2): all four entry points respect the boot gate during SessionManager.reactivate()’s spawn window (when sessions.get(id) already exists)', async () => {
    sdkHangMode = 'hang';

    // Helper: create a session, snapshot it with an active turn, boot a fresh
    // server where `sessions.reactivate()` pauses AFTER `origReactivate` has
    // populated `sessions.live` (so `sessions.get(id)` ALREADY exists) and
    // BEFORE `reactivateSession` sends `CODING_SESSION_RESUME_PROMPT`.
    async function setupSpawnWindow(
      label: string,
      opts?: { withWebhook?: boolean; mcpPrincipalId?: string },
    ): Promise<{
      t: TestApp;
      sessionId: string;
      convId: string;
      releaseSpawnWindow: () => void;
      webhookSecret?: string;
      webhookSlug?: string;
    }> {
      const subDir = path.join(env.workspace.root, `r6-2-${label}`);
      fs.mkdirSync(subDir, { recursive: true });
      const tSeed = await env.boot();
      let sessionId: string;
      let convId: string;
      let webhookSecret: string | undefined;
      let webhookSlug: string | undefined;

      if (opts?.withWebhook) {
        webhookSlug = `r6-2-hook-${label}`;
        const whRes = await tSeed.app.inject({
          method: 'POST',
          url: '/api/webhooks',
          headers: authHeaders(tSeed.cookie),
          payload: {
            name: `R6-2 Hook ${label}`,
            slug: webhookSlug,
            cwd: subDir,
            agent: 'claude',
            skipPermissions: true,
            conversationMode: 'per-issue',
            overlapPolicy: 'allow',
            directoryPolicy: 'allow',
            config: { type: 'jira', filter: {} },
          },
        });
        expect(whRes.statusCode).toBe(201);
        webhookSecret = (whRes.json() as { secret: string }).secret;

        const body1 = JSON.stringify({
          ...(JIRA_SAMPLE_PAYLOAD as object),
          timestamp: Date.now(),
        });
        const del1 = await tSeed.app.inject({
          method: 'POST',
          url: `/api/hooks/${webhookSlug}`,
          headers: {
            'content-type': 'application/json',
            'x-hub-signature': sign(webhookSecret, body1),
            'x-request-id': `r6-2-del1-${label}`,
          },
          payload: body1,
        });
        expect(del1.statusCode).toBe(202);
        sessionId = del1.json().sessionId as string;
        await waitFor(() => tSeed.context.sessions.get(sessionId)?.agentSessionId !== null);
        convId = tSeed.context.sessions.get(sessionId)!.agentSessionId!;
      } else {
        const s = await tSeed.context.sessions.create({
          agent: 'claude',
          cwd: subDir,
          cols: 80,
          rows: 24,
          transport: 'structured',
          title: `R6-2 ${label}`,
        });
        await waitFor(() => s.agentSessionId !== null);
        sessionId = s.id;
        convId = s.agentSessionId!;
        upsertActiveTurn(tSeed.db, {
          kind: 'session',
          target_id: sessionId,
          origin: 'human',
          started_at: Date.now() - 2000,
        });
        if (opts?.mcpPrincipalId) {
          tSeed.db
            .prepare(
              'INSERT INTO mcp_owned_work (kind, target_id, client_id, client_label, depth, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run('session', sessionId, opts.mcpPrincipalId, 'R6-2 MCP', 0, Date.now());
        }
      }

      const snap = env.sigkillSnapshot(tSeed.db);
      // Boot a clean server with durableTurns enabled, pause `reactivate()` right after live registration.
      // We start with durableTurns paused on `prepareBoot` by disabling then running manually on a fresh DB?
      // Better: reset `tSeed`? No — use a fresh app with `autoResumeHumanTurns: false` then flip & re-run boot?
      // Even cleaner: open a fresh server on `snap` after temporarily removing `active_turns`, re-insert,
      // install the spy on `t.context.sessions.reactivate`, then run `prepareBoot()` + `startBootRecovery()`!
      const bootDb = openDatabase(snap);
      const savedActive = readActiveTurn(bootDb, 'session', sessionId)!;
      deleteActiveTurn(bootDb, 'session', sessionId);
      bootDb.close();

      sdkCallRecords = [];
      sdkHangMode = 'hang';
      const t = await env.boot({ dbPath: snap });
      // Restore interrupted session state & active_turn, then run boot recovery under our spy!
      t.db.prepare(`UPDATE sessions SET status = 'interrupted' WHERE id = ?`).run(sessionId);
      upsertActiveTurn(t.db, {
        kind: savedActive.kind,
        target_id: savedActive.target_id,
        origin: savedActive.origin,
        parent_chat_id: savedActive.parent_chat_id,
        webhook_delivery_id: savedActive.webhook_delivery_id,
        cron_run_id: savedActive.cron_run_id,
        started_at: savedActive.started_at,
      });

      const origReactivate = t.context.sessions.reactivate.bind(t.context.sessions);
      let releaseFn: (() => void) | null = null;
      let enteredResolve: (() => void) | null = null;
      const entered = new Promise<void>((r) => {
        enteredResolve = r;
      });
      vi.spyOn(t.context.sessions, 'reactivate').mockImplementation(async (row, rOpts) => {
        const result = await origReactivate(row, rOpts);
        enteredResolve?.();
        await new Promise<void>((r) => {
          releaseFn = r;
        });
        return result;
      });

      await t.context.durableTurns.prepareBoot();
      void t.context.durableTurns.startBootRecovery();
      await entered;

      // Confirm we are IN THE EXACT SPAWN WINDOW:
      // 1) `sessions.get(sessionId)` is ALREADY live!
      // 2) `durableTurns.isSessionResuming(sessionId)` is STILL true!
      // 3) Zero prompts delivered to the new SDK session yet!
      expect(t.context.sessions.get(sessionId)?.isAlive()).toBe(true);
      expect(t.context.durableTurns.isSessionResuming(sessionId)).toBe(true);
      const rec = sdkCallRecords.find((r) => r.options.resume === convId)!;
      expect(rec.prompts).toEqual([]);

      return {
        t,
        sessionId,
        convId,
        releaseSpawnWindow: () => releaseFn?.(),
        ...(webhookSecret ? { webhookSecret } : {}),
        ...(webhookSlug ? { webhookSlug } : {}),
      };
    }

    // --- (a) WS prompt during spawn window queues behind resume (never refused) ---
    {
      const { t, sessionId, convId, releaseSpawnWindow } = await setupSpawnWindow('ws-prompt');
      await t.app.listen({ host: '127.0.0.1', port: 0 });
      const addr = t.app.server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: t.cookie },
      });
      const frames: ServerMessage[] = [];
      ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as ServerMessage));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      try {
        ws.send(JSON.stringify({ type: 'attach', sessionId, afterSeq: 0 }));
        await waitFor(() =>
          frames.some((m) => m.type === 'status' && m.sessionId === sessionId && m.session.resuming === true),
        );
        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'WS prompt in spawn window' }));
        await waitFor(() =>
          frames.some((m) => m.type === 'prompt_queued' && m.sessionId === sessionId && m.waitingForResume === true),
        );
        expect(frames.some((m) => m.type === 'error')).toBe(false);

        const rec = sdkCallRecords.find((r) => r.options.resume === convId)!;
        expect(rec.prompts).toEqual([]);

        releaseSpawnWindow();
        await waitFor(() => rec.prompts.length === 1);
        expect(rec.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
        rec.release({ text: 'resume done' });

        await waitFor(() => rec.prompts.length === 2);
        expect(rec.prompts[1]).toBe('WS prompt in spawn window');
        rec.release({ text: 'ws prompt done' });
      } finally {
        ws.close();
      }
    }

    // --- (b) WS Stop / interrupt during spawn window cancels boot resume (NOT not_attached) ---
    {
      const { t, sessionId, convId, releaseSpawnWindow } = await setupSpawnWindow('ws-stop');
      await t.app.listen({ host: '127.0.0.1', port: 0 });
      const addr = t.app.server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: t.cookie },
      });
      const frames: ServerMessage[] = [];
      ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as ServerMessage));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      try {
        ws.send(JSON.stringify({ type: 'attach', sessionId, afterSeq: 0 }));
        await waitFor(() =>
          frames.some((m) => m.type === 'status' && m.sessionId === sessionId && m.session.resuming === true),
        );
        ws.send(JSON.stringify({ type: 'interrupt', sessionId }));
        await waitFor(() => !t.context.durableTurns.isSessionResuming(sessionId));
        expect(frames.some((m) => m.type === 'error' && m.code === 'not_attached')).toBe(false);
        expect(readActiveTurn(t.db, 'session', sessionId)).toBeNull();

        releaseSpawnWindow();
        await sleep(50);
        const rec = sdkCallRecords.find((r) => r.options.resume === convId)!;
        expect(rec.prompts).toEqual([]);
        expect(t.context.sessions.get(sessionId)?.isAlive() ?? false).toBe(false);
      } finally {
        ws.close();
      }
    }

    // --- (c) MCP interruptSession during spawn window cancels boot resume ---
    {
      const principalId = 'mcp-r6-2-owner';
      const { t, sessionId, convId, releaseSpawnWindow } = await setupSpawnWindow('mcp-int', {
        mcpPrincipalId: principalId,
      });
      const interrupted = await t.context.mcpWork.interruptSession(
        { id: principalId, label: 'R6-2 MCP', scopes: ['read', 'write'] },
        sessionId,
      );
      expect(interrupted).toBe(true);
      expect(t.context.durableTurns.isSessionResuming(sessionId)).toBe(false);
      expect(readActiveTurn(t.db, 'session', sessionId)).toBeNull();

      releaseSpawnWindow();
      await sleep(50);
      const rec = sdkCallRecords.find((r) => r.options.resume === convId)!;
      expect(rec.prompts).toEqual([]);
      expect(t.context.sessions.get(sessionId)?.isAlive() ?? false).toBe(false);
    }

    // --- (d) Webhook per-issue follow-up (directoryPolicy: 'allow') stays a queued webhook delivery (NEVER in session_prompt_queue) ---
    {
      const { t, convId, releaseSpawnWindow, webhookSecret, webhookSlug } =
        await setupSpawnWindow('wh-followup', { withWebhook: true });

      const body2 = JSON.stringify({
        ...(JIRA_SAMPLE_PAYLOAD as object),
        timestamp: Date.now() + 1000,
        comment: { body: 'R6-2 webhook follow-up during spawn window' },
      });
      const del2 = await t.app.inject({
        method: 'POST',
        url: `/api/hooks/${webhookSlug}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature': sign(webhookSecret!, body2),
          'x-request-id': 'r6-2-del2',
        },
        payload: body2,
      });
      expect(del2.statusCode).toBe(202);
      const del2Id = del2.json().deliveryId as string;

      // Must be parked in `webhook_deliveries` (`status: 'queued'`, `queued_spec_json` set)
      // and NEVER written into the human `session_prompt_queue`!
      const rec = sdkCallRecords.find((r) => r.options.resume === convId)!;
      expect(rec.prompts).toEqual([]);
      expect(readQueuedPrompts(t.db)).toEqual([]);
      const queuedRow = readWebhookDelivery(t.db, del2Id);
      expect(queuedRow?.status).toBe('queued');
      expect(queuedRow?.queued_spec_json).toBeTruthy();

      releaseSpawnWindow();
      await waitFor(() => rec.prompts.length === 1);
      expect(rec.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
      rec.release({ text: 'resume finished' });

      await waitFor(() => rec.prompts.length === 2);
      expect(rec.prompts[1]).toContain('R6-2 webhook follow-up during spawn window');
      rec.release({ text: 'webhook follow-up finished' });

      await waitFor(() => readWebhookDelivery(t.db, del2Id)?.status === 'succeeded');
      expect(readQueuedPrompts(t.db)).toEqual([]);
    }
  });

  it('R6-3: MCP wait_for_turn reports ended with failure reason (NOT queued forever) after failed boot re-activation', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sFail = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-3 failed boot session',
    });
    await waitFor(() => sFail.agentSessionId !== null);

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sFail.id,
      origin: 'mcp',
      attempts: MAX_DURABLE_TURN_ATTEMPTS,
      started_at: now - 5000,
    });
    insertQueuedPrompt(t1.db, {
      id: 'r6-3-kept-prompt',
      session_id: sFail.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'Queued MCP prompt kept after failure',
      created_at: now - 200,
    });
    const snap = env.sigkillSnapshot(t1.db);

    const t2 = await env.boot({ dbPath: snap });
    // Kept row has persisted `failed_reason`
    const kept = t2.context.promptQueue.forSession(sFail.id);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.failedReason).toBe(REPEATED_INTERRUPT_REASON);

    // `wait_for_turn` MUST return `state: 'ended'` with the failure reason in `note` — NEVER `'queued'`!
    const waited = await t2.context.mcpWork.waitForTurn(sFail.id, 1);
    expect(waited.state).toBe('ended');
    expect(waited.note).toContain(REPEATED_INTERRUPT_REASON);
  });

  it('R6-4: deleting or clearing a resuming Pocket Agent chat with pending queue/mailbox cancels boot resume with drain=false and starts zero stray turns', async () => {
    const t1 = await env.boot();
    await configurePlannerLlm(t1);

    const chatDel = t1.context.plannerChats.create({
      title: 'R6-4 Delete while resuming',
      modelId: 'gpt-4o-mini',
    });
    const chatClr = t1.context.plannerChats.create({
      title: 'R6-4 Clear while resuming',
      modelId: 'gpt-4o-mini',
    });

    const now = Date.now();
    // Seed a third chat to take the immediate boot launch so `chatDel` and `chatClr` wait on spacing!
    const chatFirst = t1.context.plannerChats.create({
      title: 'R6-4 First chat',
      modelId: 'gpt-4o-mini',
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: chatFirst.id,
      origin: 'human',
      started_at: now - 5000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: chatDel.id,
      origin: 'human',
      started_at: now - 2000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'planner_chat',
      target_id: chatClr.id,
      origin: 'human',
      started_at: now - 1000,
    });

    // Seed BOTH a queued human prompt AND a mailbox message on BOTH `chatDel` and `chatClr`!
    insertPlannerQueuedPrompt(t1.db, {
      id: 'r6-4-q-del',
      chatId: chatDel.id,
      content: 'Should NEVER run on deleted chat',
      image: null,
      attachments: [],
      createdAt: now - 500,
    });
    insertPlannerMailboxMessage(t1.db, {
      id: 'r6-4-m-del',
      chat_id: chatDel.id,
      subagent_id: 'sub-del',
      kind: 'coding_agent',
      status: 'done',
      summary: 'Should NEVER wake deleted chat',
      created_at: now - 400,
    });
    insertPlannerQueuedPrompt(t1.db, {
      id: 'r6-4-q-clr',
      chatId: chatClr.id,
      content: 'Should NEVER run on cleared chat',
      image: null,
      attachments: [],
      createdAt: now - 500,
    });
    insertPlannerMailboxMessage(t1.db, {
      id: 'r6-4-m-clr',
      chat_id: chatClr.id,
      subagent_id: 'sub-clr',
      kind: 'coding_agent',
      status: 'done',
      summary: 'Should NEVER wake cleared chat',
      created_at: now - 400,
    });

    const snap = env.sigkillSnapshot(t1.db);

    const llmPrompts: string[] = [];
    const t2 = await env.boot({
      dbPath: snap,
      durableTurnSpacingMs: 5_000,
      plannerLlmFetch: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
        llmPrompts.push(String(lastUser?.content ?? ''));
        return textReply('ok');
      }) as unknown as typeof fetch,
    });

    expect(t2.context.durableTurns.isResuming('planner_chat', chatDel.id)).toBe(true);
    expect(t2.context.durableTurns.isResuming('planner_chat', chatClr.id)).toBe(true);

    // 1) Delete `chatDel` while resuming -> MUST NOT kick off a stray queued/mailbox turn!
    expect(t2.context.plannerChats.remove(chatDel.id)).toBe(true);
    expect(t2.context.durableTurns.isResuming('planner_chat', chatDel.id)).toBe(false);

    // 2) Clear history on `chatClr` while resuming -> MUST NOT kick off a stray queued/mailbox turn!
    await t2.context.plannerChats.clearHistory(chatClr.id);
    expect(t2.context.durableTurns.isResuming('planner_chat', chatClr.id)).toBe(false);

    await sleep(100);
    // Zero LLM calls for either `chatDel` or `chatClr`'s queued/mailbox items!
    expect(llmPrompts.some((p) => p.includes('Should NEVER'))).toBe(false);
    expect(readPlannerQueuedPrompts(t2.db, chatClr.id)).toEqual([]);
    expect(readAllPlannerMailboxForChat(t2.db, chatClr.id)).toEqual([]);
    expect(await t2.context.plannerChats.history(chatClr.id)).toEqual([]);
    expect(t2.context.plannerChats.hasLiveTurn(chatClr.id)).toBe(false);
  });

  it('R7-1 (revised C1 normal operation): with NO boot gate active, webhook follow-ups (directoryPolicy=allow and skip-queue label) and live send_instruction go direct immediately even when another session holds the tree', async () => {
    sdkHangMode = 'hang';
    sdkCallRecords = [];
    let llmCall = 0;
    const t = await env.boot({
      plannerLlmFetch: (async () => {
        llmCall++;
        if (llmCall === 1) {
          return toolCallReply('send_instruction', {
            sessionId: targetSessionId,
            prompt: 'DIRECT_LIVE_SEND_INSTRUCTION',
          });
        }
        return textReply('Sent directly.');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);

    // Another unrelated session is mid-turn holding `t.projectDir`!
    const otherBusy = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R7-1 Foreign busy occupant',
    });
    await waitFor(() => otherBusy.agentSessionId !== null);
    t.context.promptQueue.submit(otherBusy as never, 'Busy in tree');
    expect(t.context.sessions.busyTreeRoots()).toContain(treeRootOf(t.projectDir));

    // Hook A: `directoryPolicy: 'allow'`, `conversationMode: 'per-issue'`, `overlapPolicy: 'allow'`
    const whAllow = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'R7-1 Allow Hook',
        slug: 'r7-1-allow',
        cwd: t.projectDir,
        agent: 'claude',
        skipPermissions: true,
        conversationMode: 'per-issue',
        overlapPolicy: 'allow',
        directoryPolicy: 'allow',
        maxConcurrent: 5,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whAllow.statusCode).toBe(201);
    const { secret: secretAllow } = whAllow.json() as { secret: string };

    // Hook B: `directoryPolicy: 'queue'`, `skipQueueLabelEnabled: true`
    const whSkipLabel = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'R7-1 Skip-Queue Label Hook',
        slug: 'r7-1-skiplabel',
        cwd: t.projectDir,
        agent: 'claude',
        skipPermissions: true,
        conversationMode: 'per-issue',
        overlapPolicy: 'allow',
        directoryPolicy: 'queue',
        skipQueueLabelEnabled: true,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whSkipLabel.statusCode).toBe(201);
    const { secret: secretSkip } = whSkipLabel.json() as { secret: string };

    // 1) Start Hook A's issue session, finish its first turn, then send a follow-up while `otherBusy` holds the tree!
    const bodyA1 = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const delA1 = await t.app.inject({
      method: 'POST',
      url: '/api/hooks/r7-1-allow',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secretAllow, bodyA1),
        'x-request-id': 'r7-1-a1',
      },
      payload: bodyA1,
    });
    expect(delA1.statusCode).toBe(202);
    const targetSessionId = delA1.json().sessionId as string;
    await waitFor(() => t.context.sessions.get(targetSessionId)?.agentSessionId !== null);
    const recA = sdkCallRecords.find(
      (r) => r.agentSessionId === t.context.sessions.get(targetSessionId)!.agentSessionId,
    )!;
    await waitFor(() => recA.prompts.length === 1);
    recA.release({ text: 'initial A1 done' });
    await waitFor(() => !t.context.sessions.get(targetSessionId)!.busy);

    // Follow-up A2 under `directoryPolicy: 'allow'` MUST go straight in while `otherBusy` is still mid-turn!
    const bodyA2 = JSON.stringify({
      ...(JIRA_SAMPLE_PAYLOAD as object),
      timestamp: Date.now() + 1000,
      comment: { body: 'DIRECT_ALLOW_FOLLOWUP' },
    });
    const delA2 = await t.app.inject({
      method: 'POST',
      url: '/api/hooks/r7-1-allow',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secretAllow, bodyA2),
        'x-request-id': 'r7-1-a2',
      },
      payload: bodyA2,
    });
    expect(delA2.statusCode).toBe(202);
    expect(delA2.json().status).toBe('running');
    await waitFor(() => recA.prompts.length === 2);
    expect(recA.prompts[1]).toContain('DIRECT_ALLOW_FOLLOWUP');
    expect(readQueuedPrompts(t.db)).toEqual([]);
    recA.release({ text: 'A2 done' });
    await waitFor(() => !t.context.sessions.get(targetSessionId)!.busy);

    // 2) Live `send_instruction` while `otherBusy` STILL holds the tree MUST go straight in!
    const planner = t.context.plannerChats.create({
      title: 'R7-1 Planner',
      modelId: 'gpt-4o-mini',
      skipToolApprovals: true,
    });
    for await (const _e of t.context.plannerChats.sendMessage(planner.id, 'Steer live session', {
      origin: 'human',
    })) {
      // drain
    }
    await waitFor(() => recA.prompts.length === 3);
    expect(recA.prompts[2]).toBe('DIRECT_LIVE_SEND_INSTRUCTION');
    expect(readQueuedPrompts(t.db)).toEqual([]);
    recA.release({ text: 'send_instruction done' });
    await waitFor(() => !t.context.sessions.get(targetSessionId)!.busy);

    // 3) Hook B with `directoryPolicy: 'queue'` + `skip-queue` label MUST ALSO go straight in while `otherBusy` holds the tree!
    const sample = JIRA_SAMPLE_PAYLOAD as { issue: { fields: Record<string, unknown> } };
    const skipPayload = (commentText: string, ts: number) =>
      JSON.stringify({
        ...sample,
        timestamp: ts,
        issue: {
          ...sample.issue,
          fields: { ...sample.issue.fields, labels: ['skip-queue'] },
        },
        comment: { body: commentText },
      });
    const bodyB1 = skipPayload('SKIP_QUEUE_INIT', Date.now() + 2000);
    const delB1 = await t.app.inject({
      method: 'POST',
      url: '/api/hooks/r7-1-skiplabel',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secretSkip, bodyB1),
        'x-request-id': 'r7-1-b1',
      },
      payload: bodyB1,
    });
    expect(delB1.statusCode).toBe(202);
    const sBId = delB1.json().sessionId as string;
    await waitFor(() => t.context.sessions.get(sBId)?.agentSessionId !== null);
    const recB = sdkCallRecords.find(
      (r) => r.agentSessionId === t.context.sessions.get(sBId)!.agentSessionId,
    )!;
    await waitFor(() => recB.prompts.length === 1);
    recB.release({ text: 'B1 done' });
    await waitFor(() => !t.context.sessions.get(sBId)!.busy);

    const bodyB2 = skipPayload('DIRECT_SKIP_QUEUE_FOLLOWUP', Date.now() + 3000);
    const delB2 = await t.app.inject({
      method: 'POST',
      url: '/api/hooks/r7-1-skiplabel',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secretSkip, bodyB2),
        'x-request-id': 'r7-1-b2',
      },
      payload: bodyB2,
    });
    expect(delB2.statusCode).toBe(202);
    expect(delB2.json().status).toBe('running');
    await waitFor(() => recB.prompts.length === 2);
    expect(recB.prompts[1]).toContain('DIRECT_SKIP_QUEUE_FOLLOWUP');
    expect(readQueuedPrompts(t.db)).toEqual([]);
    recB.release({ text: 'B2 done' });
    await waitFor(() => readWebhookDelivery(t.db, delB2.json().deliveryId as string)?.status === 'succeeded');
  });

  it('R7-2 & R7-3: machine prompts never enter session_prompt_queue; a queued webhook follow-up survives a restart and runs once after the boot gate ends', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r7-2-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    await configurePlannerLlm(t1);

    const whRes = await t1.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t1.cookie),
      payload: {
        name: 'R7-2 Durable Follow-up Hook',
        slug: 'r7-2-hook',
        cwd: t1.projectDir,
        agent: 'claude',
        skipPermissions: true,
        conversationMode: 'per-issue',
        overlapPolicy: 'allow',
        directoryPolicy: 'allow',
        maxConcurrent: 5,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(whRes.statusCode).toBe(201);
    const { secret } = whRes.json() as { secret: string };

    const body1 = JSON.stringify({ ...(JIRA_SAMPLE_PAYLOAD as object), timestamp: Date.now() });
    const del1 = await t1.app.inject({
      method: 'POST',
      url: '/api/hooks/r7-2-hook',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secret, body1),
        'x-request-id': 'r7-2-del1',
      },
      payload: body1,
    });
    expect(del1.statusCode).toBe(202);
    const s1Id = del1.json().sessionId as string;
    await waitFor(() => t1.context.sessions.get(s1Id)?.agentSessionId !== null);
    const conv1 = t1.context.sessions.get(s1Id)!.agentSessionId!;

    // Blocker fills `maxSessions = 1` so `s1` waits in the boot gate!
    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R7-2 Blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const convBlocker = sBlocker.agentSessionId!;

    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: Date.now() - 10_000,
    });
    const snap1 = env.sigkillSnapshot(t1.db);

    // Boot #2: `sBlocker` launches immediately while `s1` waits inside the boot
    // gate on `durableTurnSpacingMs: 5_000` (with plenty of concurrency headroom).
    // Send a webhook `per-issue` follow-up (`directoryPolicy: 'allow'`).
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap1, durableTurnSpacingMs: 5_000 });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isResuming('session', s1Id)).toBe(true);

    // Runtime guard (R7-2 / R7-3): PromptQueueService refuses machine origins!
    expect(() =>
      t2.context.promptQueue.submitForResumingSession(s1Id, t2.projectDir, 'illegal', {
        turnContext: { origin: 'webhook' as never },
      }),
    ).toThrow(/human\/mcp origins/i);
    expect(() =>
      t2.context.promptQueue.submitForResumingSession(s1Id, t2.projectDir, 'illegal', {
        turnContext: { origin: 'subagent' as never },
      }),
    ).toThrow(/human\/mcp origins/i);

    const body2 = JSON.stringify({
      ...(JIRA_SAMPLE_PAYLOAD as object),
      timestamp: Date.now() + 1000,
      comment: { body: 'R7-2_DURABLE_WEBHOOK_FOLLOWUP_SURVIVES_RESTART' },
    });
    const del2 = await t2.app.inject({
      method: 'POST',
      url: '/api/hooks/r7-2-hook',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secret, body2),
        'x-request-id': 'r7-2-del2',
      },
      payload: body2,
    });
    expect(del2.statusCode).toBe(202);
    expect(del2.json().status).toBe('queued');
    const del2Id = del2.json().deliveryId as string;

    // Persisted in `webhook_deliveries` (`status = 'queued'`), ZERO rows in `session_prompt_queue`!
    expect(readWebhookDelivery(t2.db, del2Id)?.status).toBe('queued');
    expect(readWebhookDelivery(t2.db, del2Id)?.queued_spec_json).toBeTruthy();
    expect(readQueuedPrompts(t2.db)).toEqual([]);

    // SIGKILL #2 while `del2` is parked as a queued webhook delivery AND `s1` is still resuming!
    const snap2 = env.sigkillSnapshot(t2.db);

    // Boot #3: `s1` resumes immediately (no spacing), finishes its resume turn,
    // and THEN `del2` survives the restart and runs ONCE with full webhook provenance!
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t3 = await env.boot({ dbPath: snap2 });

    await waitFor(() => t3.context.sessions.get(s1Id)?.isAlive() === true);
    const rec1 = sdkCallRecords.find((r) => r.options.resume === conv1)!;
    await waitFor(() => rec1.prompts.length === 1);
    expect(rec1.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    // `del2` is STILL queued in `webhook_deliveries` (NOT failed by boot, NOT in `session_prompt_queue`)!
    expect(readWebhookDelivery(t3.db, del2Id)?.status).toBe('queued');
    expect(readQueuedPrompts(t3.db)).toEqual([]);

    rec1.release({ text: 'boot 3 resume done' });
    await waitFor(() => rec1.prompts.length === 2);
    expect(rec1.prompts[1]).toContain('R7-2_DURABLE_WEBHOOK_FOLLOWUP_SURVIVES_RESTART');
    // Provenance preserved: `active_turns` records `origin: 'webhook'` and `webhook_delivery_id: del2Id`!
    expect(readActiveTurn(t3.db, 'session', s1Id)?.origin).toBe('webhook');
    expect(readActiveTurn(t3.db, 'session', s1Id)?.webhook_delivery_id).toBe(del2Id);

    rec1.release({ text: 'follow-up done' });
    await waitFor(() => readWebhookDelivery(t3.db, del2Id)?.status === 'succeeded');
    expect(rec1.prompts).toHaveLength(2);
    expect(readQueuedPrompts(t3.db)).toEqual([]);

    const bRec = sdkCallRecords.find((r) => r.options.resume === convBlocker);
    bRec?.release({ text: 'done' });
  });

  it('R7-4: stamping pendingTurnContext on an already-busy session is ignored AND clearCompletedSessionTurn clears pendingTurnContext so a later self-woken turn never inherits stale provenance', async () => {
    sdkHangMode = 'hang';
    sdkCallRecords = [];
    const t = await env.boot();

    const s = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R7-4 stale pendingTurnContext check',
    });
    await waitFor(() => s.agentSessionId !== null);
    const rec = sdkCallRecords.find((r) => r.agentSessionId === s.agentSessionId)!;

    // 1) Start an ordinary human turn so `s.busy === true`.
    t.context.promptQueue.submit(s as never, 'Initial human turn');
    await waitFor(() => rec.prompts.length === 1);
    expect(s.busy).toBe(true);
    expect(readActiveTurn(t.db, 'session', s.id)?.origin).toBe('human');

    // 2) While `s.busy === true`, stamp a webhook context (simulating a follow-up
    //    joining an already-busy session) — MUST BE IGNORED so it cannot linger!
    t.context.sessions.setPendingTurnContext(s.id, {
      origin: 'webhook',
      webhookDeliveryId: 'settled-del-should-never-leak',
    });

    // Complete Turn 1.
    rec.release({ text: 'turn 1 done' });
    await waitFor(() => !s.busy);
    expect(readActiveTurn(t.db, 'session', s.id)).toBeNull();

    // 3) Simulate a self-woken turn (e.g. Claude background task / agy reactive
    //    wakeup firing `busy: false -> true` WITHOUT calling `setPendingTurnContext`).
    s.emit('busy', true);
    const selfWokenRow = readActiveTurn(t.db, 'session', s.id);
    expect(selfWokenRow).not.toBeNull();
    expect(selfWokenRow?.origin).toBe('human');
    expect(selfWokenRow?.webhook_delivery_id).toBeNull();

    // 4) Also verify `clearCompletedSessionTurn` explicitly clears any unconsumed
    //    `pendingTurnContext` (even if set right before turn end).
    s.emit('busy', false);
    expect(readActiveTurn(t.db, 'session', s.id)).toBeNull();
    t.context.sessions.setPendingTurnContext(s.id, {
      origin: 'cron',
      cronRunId: 'stale-cron-run',
    });
    // Ending a turn clears any leftover pending context:
    s.emit('busy', false);
    s.emit('busy', true);
    const afterClearRow = readActiveTurn(t.db, 'session', s.id);
    expect(afterClearRow?.origin).toBe('human');
    expect(afterClearRow?.cron_run_id).toBeNull();
    s.emit('busy', false);
  });

  it('R7-5: queued prompt behind a resume turn starts AFTER turn_complete finishes dispatching — WS sees turn_complete before next user_prompt AND MCP wait_for_turn returns the NEW prompt’s result', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R7-5 ordering & wait_for_turn',
    });
    await waitFor(() => s1.agentSessionId !== null);
    const convId = s1.agentSessionId!;

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: s1.id,
      origin: 'human',
      started_at: now - 5000,
    });
    // Park P1 behind the boot resume turn!
    insertQueuedPrompt(t1.db, {
      id: 'r7-5-p1',
      session_id: s1.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'QUEUED_P1_PROMPT',
      created_at: now - 200,
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });

    // Wait for `s1` to be live and running its resume prompt with P1 still queued.
    await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
    const rec = sdkCallRecords.find((r) => r.options.resume === convId)!;
    await waitFor(() => rec.prompts.length === 1);
    expect(rec.prompts[0]).toBe(CODING_SESSION_RESUME_PROMPT);
    expect(t2.context.promptQueue.forSession(s1.id)).toHaveLength(1);

    // Attach BOTH a live WS tab AND MCP `wait_for_turn` BEFORE the resume turn finishes!
    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const liveAgentEvents: Array<{ seq: number; kind: string; text?: string }> = [];
    let attachedSeen = false;
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString()) as ServerMessage;
      if (msg.type === 'attached' && msg.session.id === s1.id) {
        attachedSeen = true;
      }
      if (msg.type === 'agent_event' && msg.sessionId === s1.id) {
        liveAgentEvents.push({
          seq: msg.seq,
          kind: msg.event.kind,
          ...('text' in msg.event ? { text: msg.event.text } : {}),
        });
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: s1.id, afterSeq: 0 }));
      await waitFor(() => attachedSeen);

      const waitPromise = t2.context.mcpWork.waitForTurn(s1.id, 5);

      // Finish Turn 1 (resume turn): MUST dispatch `turn_complete` to WS & `waitForTurn`
      // BEFORE `RunQueue.pump()` delivers `QUEUED_P1_PROMPT`!
      rec.release({ text: 'RESUME_TURN_ONLY_TEXT' });
      await waitFor(() => rec.prompts.length === 2);
      expect(rec.prompts[1]).toBe('QUEUED_P1_PROMPT');

      // Finish Turn 2 (the queued prompt P1)!
      rec.release({ text: 'QUEUED_P1_FINAL_RESULT' });

      const waited = await waitPromise;
      expect(waited.state).toBe('complete');
      expect(waited.finalText).toBe('QUEUED_P1_FINAL_RESULT');

      // Verify exact WS event order: Turn 1's `turn_complete` arrived STRICTLY BEFORE
      // Turn 2's `user_prompt` (`QUEUED_P1_PROMPT`)!
      await waitFor(() => liveAgentEvents.filter((e) => e.kind === 'turn_complete').length >= 2);
      const firstTurnCompleteIdx = liveAgentEvents.findIndex((e) => e.kind === 'turn_complete');
      const p1UserPromptIdx = liveAgentEvents.findIndex(
        (e) => e.kind === 'user_prompt' && e.text === 'QUEUED_P1_PROMPT',
      );
      expect(firstTurnCompleteIdx).toBeGreaterThanOrEqual(0);
      expect(p1UserPromptIdx).toBeGreaterThan(firstTurnCompleteIdx);
    } finally {
      ws.close();
    }
  });

  it('R6-Nit1: sibling WS tab receives prompt_queued/prompt_released under its own sessionId AND can cancel boot resume via interrupt/signal', async () => {
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r6-nit1-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });

    const t1 = await env.boot();
    const sOld = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-Nit1 old sibling',
    });
    await waitFor(() => sOld.agentSessionId !== null);
    const sharedConv = sOld.agentSessionId!;
    t1.context.sessions.terminate(sOld.id);

    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-Nit1 resuming session',
      resumeAgentSessionId: sharedConv,
      forkSession: false,
    });
    await waitFor(() => s1.agentSessionId === sharedConv);

    const sBlocker = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-Nit1 blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const blockerConv = sBlocker.agentSessionId!;

    const now = Date.now();
    upsertActiveTurn(t1.db, { kind: 'session', target_id: sBlocker.id, origin: 'human', started_at: now - 5000 });
    upsertActiveTurn(t1.db, { kind: 'session', target_id: s1.id, origin: 'human', started_at: now - 1000 });
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(t1.cookie),
      payload: { maxSessions: 1 },
    });
    const snap = env.sigkillSnapshot(t1.db);

    // Part A: sibling tab sends `prompt` -> gets `prompt_queued` & `prompt_released` under `sOld.id`!
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await waitFor(() => t2.context.sessions.get(sBlocker.id)?.isAlive() === true);
    expect(t2.context.durableTurns.isResuming('session', s1.id)).toBe(true);

    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr2 = t2.app.server.address() as AddressInfo;
    const wsA = new WebSocket(`ws://127.0.0.1:${addr2.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const framesA: ServerMessage[] = [];
    wsA.on('message', (d) => framesA.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise<void>((resolve, reject) => {
      wsA.once('open', () => resolve());
      wsA.once('error', reject);
    });
    try {
      wsA.send(JSON.stringify({ type: 'attach', sessionId: sOld.id, afterSeq: 0 }));
      await waitFor(() => framesA.some((m) => m.type === 'status' && m.sessionId === sOld.id));

      wsA.send(JSON.stringify({ type: 'prompt', sessionId: sOld.id, text: 'Prompt from sibling tab' }));
      await waitFor(() =>
        framesA.some(
          (m) => m.type === 'prompt_queued' && m.sessionId === sOld.id && m.waitingForResume === true,
        ),
      );

      // Release blocker so s1 resumes and delivers the sibling-queued prompt -> sibling gets `prompt_released`!
      const blockerRec = sdkCallRecords.find((r) => r.options.resume === blockerConv)!;
      blockerRec.release({ text: 'blocker done' });
      await waitFor(() => !t2.context.sessions.get(sBlocker.id)!.busy);
      t2.context.sessions.terminate(sBlocker.id);

      await waitFor(() => t2.context.sessions.get(s1.id)?.isAlive() === true);
      const s1Rec = sdkCallRecords.find((r) => r.options.resume === sharedConv)!;
      await waitFor(() => s1Rec.prompts.length === 1);
      s1Rec.release({ text: 'resume done' });
      await waitFor(() => s1Rec.prompts.length === 2);
      expect(s1Rec.prompts[1]).toBe('Prompt from sibling tab');
      await waitFor(() =>
        framesA.some(
          (m) => m.type === 'prompt_released' && m.sessionId === sOld.id && m.reason === 'sent',
        ),
      );
      s1Rec.release({ text: 'done' });
    } finally {
      wsA.close();
    }

    // Part B: sibling tab sends `interrupt` (and `signal` on another boot) -> cancels `s1`'s boot resume!
    for (const msgType of ['interrupt', 'signal'] as const) {
      const snapCopy = path.join(env.tmpDir, `r6-nit1-${msgType}.db`);
      fs.copyFileSync(snap, snapCopy);
      sdkCallRecords = [];
      sdkHangMode = 'hang';
      const t3 = await env.boot({ dbPath: snapCopy });
      await waitFor(() => t3.context.sessions.get(sBlocker.id)?.isAlive() === true);
      expect(t3.context.durableTurns.isResuming('session', s1.id)).toBe(true);

      await t3.app.listen({ host: '127.0.0.1', port: 0 });
      const addr3 = t3.app.server.address() as AddressInfo;
      const wsB = new WebSocket(`ws://127.0.0.1:${addr3.port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: t3.cookie },
      });
      const framesB: ServerMessage[] = [];
      wsB.on('message', (d) => framesB.push(JSON.parse(d.toString()) as ServerMessage));
      await new Promise<void>((resolve, reject) => {
        wsB.once('open', () => resolve());
        wsB.once('error', reject);
      });
      try {
        wsB.send(
          JSON.stringify(
            msgType === 'interrupt'
              ? { type: 'interrupt', sessionId: sOld.id }
              : { type: 'signal', sessionId: sOld.id, signal: 'SIGINT' },
          ),
        );
        await waitFor(() => !t3.context.durableTurns.isResuming('session', s1.id));
        expect(readActiveTurn(t3.db, 'session', s1.id)).toBeNull();
        expect(readSessionRow(t3.db, s1.id)?.status).toBe('error');
        expect(framesB.some((m) => m.type === 'error' && m.code === 'not_attached')).toBe(false);
      } finally {
        wsB.close();
      }
    }
  });

  it('R6-Nit2: failed_reason is persisted on session_prompt_queue (not inferred from sessions.status=error)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sNormalError = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-Nit2 ordinary error session',
    });
    await waitFor(() => sNormalError.agentSessionId !== null);
    t1.context.sessions.terminate(sNormalError.id);
    // Ordinary ended session with `status = 'error'` (NO failed boot re-activation!)
    t1.db.prepare(`UPDATE sessions SET status = 'error' WHERE id = ?`).run(sNormalError.id);
    insertQueuedPrompt(t1.db, {
      id: 'r6-nit2-orphan',
      session_id: sNormalError.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'Orphaned prompt on ordinary error session',
      created_at: Date.now() - 200,
    });

    // And a second session whose boot re-activation genuinely fails via crash-loop cap!
    const dir2 = path.join(env.workspace.root, 'r6-nit2-failed');
    fs.mkdirSync(dir2, { recursive: true });
    const sBootFail = await t1.context.sessions.create({
      agent: 'claude',
      cwd: dir2,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R6-Nit2 boot-failed session',
    });
    await waitFor(() => sBootFail.agentSessionId !== null);
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sBootFail.id,
      origin: 'human',
      attempts: MAX_DURABLE_TURN_ATTEMPTS,
      started_at: Date.now() - 5000,
    });
    insertQueuedPrompt(t1.db, {
      id: 'r6-nit2-kept',
      session_id: sBootFail.id,
      tree_root: treeRootOf(dir2),
      text: 'Kept prompt with persisted failed_reason',
      created_at: Date.now() - 200,
    });
    const snap1 = env.sigkillSnapshot(t1.db);

    const t2 = await env.boot({ dbPath: snap1 });
    // 1) Ordinary `status = 'error'` session's orphaned prompt MUST NOT be mislabelled —
    //    `RunQueue` cleans it up as orphaned!
    await waitFor(() => !readQueuedPrompts(t2.db).some((r) => r.id === 'r6-nit2-orphan'));
    expect(t2.context.promptQueue.forSession(sNormalError.id)).toEqual([]);

    // 2) Boot-failed session's prompt has its real `failed_reason` persisted in SQLite!
    const keptRow2 = readQueuedPrompts(t2.db).find((r) => r.id === 'r6-nit2-kept');
    expect(keptRow2?.failed_reason).toBe(REPEATED_INTERRUPT_REASON);

    // 3) Restart a SECOND time: the persisted `failed_reason` survives verbatim!
    const snap2 = env.sigkillSnapshot(t2.db);
    const t3 = await env.boot({ dbPath: snap2 });
    const keptForSession3 = t3.context.promptQueue.forSession(sBootFail.id);
    expect(keptForSession3).toHaveLength(1);
    expect(keptForSession3[0]!.failedReason).toBe(REPEATED_INTERRUPT_REASON);
  });

  it('R8-3: SessionManager.reactivate() refuses when another live session already holds the same agent_session_id (both direct call and boot recovery)', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const s1 = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R8-3 original session',
    });
    await waitFor(() => s1.agentSessionId !== null);
    const convId = s1.agentSessionId!;

    const now = Date.now();
    const snapStopped = env.sigkillSnapshot(t1.db);

    // 1) Direct call: `s1` is persisted & stopped (no active turn), spawn a live
    //    sibling `s2` holding `convId`, then attempt `sessions.reactivate(s1Row)`.
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snapStopped });
    const s2 = await t2.context.sessions.create({
      agent: 'claude',
      cwd: t2.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      resumeAgentSessionId: convId,
      forkSession: false,
      title: 'R8-3 live sibling',
    });
    await waitFor(() => s2.agentSessionId === convId);
    const callsBefore = sdkCallRecords.length;

    const s1Row = readSessionRow(t2.db, s1.id)!;
    let caught: unknown = null;
    try {
      await t2.context.sessions.reactivate(s1Row);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionError);
    expect((caught as SessionError).code).toBe('session_running');
    expect((caught as SessionError).statusCode).toBe(409);
    // No second process spawned on `convId`!
    expect(sdkCallRecords).toHaveLength(callsBefore);
    expect(t2.context.sessions.get(s1.id)).toBeUndefined();

    // 2) Boot recovery path: two interrupted rows sharing the same `agent_session_id`
    //    (e.g. a sibling row left with a stale active_turns record). The first reactivates,
    //    and the second MUST be refused by `reactivate()` and routed through `failReactivation`
    //    without spawning a second agent on `convId`!
    const t3Start = await env.boot({ dbPath: snapStopped });
    const sSibling = await t3Start.context.sessions.create({
      agent: 'claude',
      cwd: t3Start.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      resumeAgentSessionId: convId,
      forkSession: false,
      title: 'R8-3 sibling interrupted row',
    });
    await waitFor(() => sSibling.agentSessionId === convId);
    upsertActiveTurn(t3Start.db, {
      kind: 'session',
      target_id: s1.id,
      origin: 'human',
      started_at: now - 4000,
    });
    upsertActiveTurn(t3Start.db, {
      kind: 'session',
      target_id: sSibling.id,
      origin: 'human',
      started_at: now - 3000,
    });
    const snapDup = env.sigkillSnapshot(t3Start.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t3 = await env.boot({ dbPath: snapDup });
    await t3.context.durableTurns.waitForBootPass();

    // Exactly ONE live session on `convId`! The second failed cleanly via `failReactivation`.
    const liveOnConv = t3.context.sessions
      .list()
      .filter((s) => s.agentSessionId === convId && (s.status === 'running' || s.status === 'starting'));
    expect(liveOnConv).toHaveLength(1);
    expect(sdkCallRecords.filter((r) => r.options.resume === convId)).toHaveLength(1);
    expect(t3.context.durableTurns.pendingCount()).toBe(0);
    sdkCallRecords[0]?.release({ text: 'done' });
  });

  it('R8-N1: full queue on a resuming session returns full=true from submit() and surfaces queue-full errors on both WS and MCP (never session_not_running / session_ended)', async () => {
    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const dirBlocker = path.join(env.workspace.root, 'r8-n1-blocker');
    fs.mkdirSync(dirBlocker, { recursive: true });
    const t1b = await env.boot();
    const sBlocker = await t1b.context.sessions.create({
      agent: 'claude',
      cwd: dirBlocker,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R8-N1 blocker',
    });
    await waitFor(() => sBlocker.agentSessionId !== null);
    const blockerConv = sBlocker.agentSessionId!;
    const sTarget = await t1b.context.sessions.create({
      agent: 'claude',
      cwd: t1b.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R8-N1 resuming target',
    });
    await waitFor(() => sTarget.agentSessionId !== null);
    const targetId = sTarget.id;
    const convId = sTarget.agentSessionId!;
    // Give `sBlocker` earlier `started_at` so `sTarget` waits in the boot gate under spacing!
    upsertActiveTurn(t1b.db, {
      kind: 'session',
      target_id: sBlocker.id,
      origin: 'human',
      started_at: Date.now() - 9000,
    });
    upsertActiveTurn(t1b.db, {
      kind: 'session',
      target_id: targetId,
      origin: 'human',
      started_at: Date.now() - 5000,
    });
    const snap2 = env.sigkillSnapshot(t1b.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap2, durableTurnSpacingMs: 5_000 });
    await waitFor(() => t2.context.durableTurns.isSessionResuming(targetId));

    // Fill `targetId`'s tree queue to its cap (`DEFAULT_MAX_QUEUED_PER_KEY`).
    for (let i = 0; i < DEFAULT_MAX_QUEUED_PER_KEY; i++) {
      const r = t2.context.promptQueue.submitForResumingSession(
        targetId,
        t2.projectDir,
        `filler-${i}`,
        { turnContext: { origin: 'human' } },
      );
      expect(r.queued).toBe(true);
    }

    // 1) Direct `PromptQueueService.submit()` with a live-shaped session while resuming -> `{ queued: false, sent: false, full: true }`!
    const fakeLiveSession = {
      id: targetId,
      transport: 'structured' as const,
      spec: { cwd: t2.projectDir },
      busy: false,
      isAlive: () => true,
      prompt: () => true,
    };
    const submitOutcome = t2.context.promptQueue.submit(
      fakeLiveSession as never,
      'overflow-direct',
      { turnContext: { origin: 'human' } },
    );
    expect(submitOutcome).toEqual({ queued: false, sent: false, full: true });

    // 2) MCP `sendPrompt()` while resuming -> throws `queue_full` (NOT `session_ended`)!
    const principal = { id: 'r8-n1-client', label: 'R8-N1 Client', scope: 'work' as const };
    await expect(
      t2.context.mcpWork.sendPrompt(principal, 0, targetId, 'overflow-mcp-resuming'),
    ).rejects.toMatchObject({ code: 'queue_full' });

    // Also verify `McpWorkService.deliverPrompt` (when `submit()` itself returns `full: true` on a live+resuming session) throws `queue_full` (NOT `session_ended`)!
    vi.spyOn(t2.context.sessions, 'get').mockImplementationOnce(() => fakeLiveSession as never);
    const origFind = t2.context.sessions.find.bind(t2.context.sessions);
    vi.spyOn(t2.context.sessions, 'find').mockImplementationOnce((id) => {
      const info = origFind(id);
      return info ? { ...info, status: 'running' } : null;
    });
    vi.spyOn(t2.context.durableTurns, 'resumingSessionFor').mockImplementationOnce(() => null);
    vi.spyOn(t2.context.durableTurns, 'isResuming').mockImplementationOnce(() => false);
    await expect(
      t2.context.mcpWork.sendPrompt(principal, 0, targetId, 'overflow-mcp-submit'),
    ).rejects.toMatchObject({ code: 'queue_full' });

    // 3) WS `prompt` while resuming -> sends `error` `bad_message` mentioning full queue (NOT `session_not_running`)!
    await t2.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = t2.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t2.cookie },
    });
    const frames: ServerMessage[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    try {
      ws.send(JSON.stringify({ type: 'attach', sessionId: targetId, afterSeq: 0 }));
      await waitFor(() => frames.some((m) => m.type === 'status' && m.sessionId === targetId));

      ws.send(JSON.stringify({ type: 'prompt', sessionId: targetId, text: 'overflow-ws-resuming' }));
      await waitFor(() =>
        frames.some(
          (m) =>
            m.type === 'error' &&
            m.code === 'bad_message' &&
            m.message.toLowerCase().includes('full'),
        ),
      );
      expect(frames.some((m) => m.type === 'error' && m.code === 'session_not_running')).toBe(
        false,
      );
    } finally {
      ws.close();
      t2.context.durableTurns.cancelResuming('session', targetId, 'test cleanup');
      sdkCallRecords.find((r) => r.options.resume === blockerConv)?.release({ text: 'done' });
      void convId;
    }
  });

  it('R8-N2: Claude StructuredSession busy only with background work records origin=human and clears webhook trigger IDs when a person prompts', async () => {
    sdkCallRecords = [];
    // Prompt 0 (webhook turn) spawns a `run_in_background` task and ends its SDK turn while keeping `busy === true`.
    // Prompt 1 (human follow-up) hangs so we can inspect `active_turns` mid-turn.
    sdkModeForCall = (_callIdx, _opts, promptIdx) =>
      promptIdx === 0 ? 'hold-bg-command' : 'hang';
    const t = await env.boot();

    const s = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R8-N2 background-busy turn context',
    });
    await waitFor(() => s.agentSessionId !== null);
    const rec = sdkCallRecords.find((r) => r.agentSessionId === s.agentSessionId)!;

    // 1) Run a webhook turn that spawns a background task and completes its SDK turn.
    t.context.sessions.setPendingTurnContext(s.id, {
      origin: 'webhook',
      webhookDeliveryId: 'r8-n2-del-1',
    });
    s.prompt('Webhook turn that launches background task');
    await waitFor(() => rec.prompts.length === 1);
    // Wait for Turn 1's SDK `result` to finish while the background task holds `busy === true`.
    await waitFor(() => 'isTurnActive' in s && !s.isTurnActive && s.backgroundCommands.length === 1);
    expect(s.busy).toBe(true);

    const afterWebhookTurn = readActiveTurn(t.db, 'session', s.id);
    expect(afterWebhookTurn?.origin).toBe('webhook');
    expect(afterWebhookTurn?.webhook_delivery_id).toBe('r8-n2-del-1');
    expect(JSON.parse(afterWebhookTurn?.background_commands_json ?? '[]')).toEqual(['npm run dev']);

    // 2) Now a human sends a prompt while `busy === true` (from background work) and `isTurnActive === false`!
    const outcome = t.context.promptQueue.submit(s as never, 'Human follow-up during background work', {
      turnContext: { origin: 'human' },
    });
    expect(outcome).toEqual({ queued: false, sent: true });
    await waitFor(() => rec.prompts.length === 2);

    // `active_turns` MUST immediately record `origin: 'human'` and clear `webhook_delivery_id`!
    const duringHumanTurn = readActiveTurn(t.db, 'session', s.id);
    expect(duringHumanTurn?.origin).toBe('human');
    expect(duringHumanTurn?.webhook_delivery_id).toBeNull();
    expect(duringHumanTurn?.cron_run_id).toBeNull();

    // 3) While the human SDK turn IS actively running (`isTurnActive === true`), R7-4 still
    //    ignores `setPendingTurnContext` so stale provenance can never linger.
    t.context.sessions.setPendingTurnContext(s.id, {
      origin: 'cron',
      cronRunId: 'r8-n2-should-ignore',
    });
    rec.release({ text: 'human turn done' });
    await waitFor(() => 'isTurnActive' in s && !s.isTurnActive);
    // Still human (cron context was ignored), and background commands re-surface on `active_turns`!
    const afterHumanTurn = readActiveTurn(t.db, 'session', s.id);
    expect(afterHumanTurn?.origin).toBe('human');
    expect(afterHumanTurn?.webhook_delivery_id).toBeNull();
    expect(afterHumanTurn?.cron_run_id).toBeNull();
    expect(JSON.parse(afterHumanTurn?.background_commands_json ?? '[]')).toEqual(['npm run dev']);
  });

  it('R9-1: Continue in chat routes kept prompt to live conversation holder (no 3rd session), and direct POST /api/sessions resume while live is refused with 409', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sA = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R9-1 row A',
    });
    await waitFor(() => sA.agentSessionId !== null);
    const convX = sA.agentSessionId!;
    t1.context.sessions.terminate(sA.id);

    const sB = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      resumeAgentSessionId: convX,
      forkSession: false,
      title: 'R9-1 row B',
    });
    await waitFor(() => sB.agentSessionId === convX);

    const now = Date.now();
    // Row B has an earlier `started_at` so boot reactivates B first; A is refused by R8-3!
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sB.id,
      origin: 'human',
      started_at: now - 6000,
    });
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sA.id,
      origin: 'human',
      started_at: now - 4000,
    });
    insertQueuedPrompt(t1.db, {
      id: 'r9-1-pA',
      session_id: sA.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'Kept prompt on A routed to live B',
      created_at: now - 200,
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });
    await t2.context.durableTurns.waitForBootPass();

    // B is live on conversation X, and A was refused with `r9-1-pA` kept!
    expect(t2.context.sessions.get(sB.id)?.isAlive()).toBe(true);
    expect(t2.context.sessions.get(sA.id)).toBeUndefined();
    const keptOnA = t2.context.promptQueue.forSession(sA.id);
    expect(keptOnA).toHaveLength(1);
    expect(keptOnA[0]!.failedReason).toContain(sB.id);
    expect(sdkCallRecords.filter((r) => r.options.resume === convX)).toHaveLength(1);

    // 1) Direct `POST /api/sessions` resume of conversation X while B is live -> 409 `session_running`!
    const dupRes = await t2.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t2.cookie),
      payload: {
        agent: 'claude',
        cwd: t2.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        resumeAgentSessionId: convX,
        forkSession: false,
        title: 'Should be refused',
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error.code).toBe('session_running');
    expect(dupRes.json().error.message).toContain(sB.id);
    expect(sdkCallRecords.filter((r) => r.options.resume === convX)).toHaveLength(1);

    // 2) Continue in chat on A's kept prompt -> routes to B, NO third session created!
    const contRes = await t2.app.inject({
      method: 'POST',
      url: `/api/sessions/${sA.id}/queued-prompts/r9-1-pA/continue`,
      headers: authHeaders(t2.cookie),
      payload: {},
    });
    expect(contRes.statusCode).toBe(200);
    expect(contRes.json().session.id).toBe(sB.id);
    expect(contRes.json().delivered).toBe('queued');
    // Still ONLY 1 live session on conversation X — no 3rd session exists!
    expect(sdkCallRecords.filter((r) => r.options.resume === convX)).toHaveLength(1);
    expect(
      t2.context.sessions
        .list()
        .filter((s) => s.agentSessionId === convX && (s.status === 'running' || s.status === 'starting'))
        .map((s) => s.id),
    ).toEqual([sB.id]);
    // Kept row is now durably re-keyed onto B with `failed_reason = null`!
    const queuedOnB = readQueuedPrompts(t2.db);
    expect(queuedOnB).toHaveLength(1);
    expect(queuedOnB[0]!.session_id).toBe(sB.id);
    expect(queuedOnB[0]!.failed_reason).toBeNull();

    // 3) Finish B's resume turn -> RunQueue delivers A's kept prompt to B!
    const recB = sdkCallRecords.find((r) => r.options.resume === convX)!;
    await waitFor(() => recB.prompts.length === 1);
    recB.release({ text: 'B resume turn done' });
    await waitFor(() => recB.prompts.length === 2);
    expect(recB.prompts[1]).toBe('Kept prompt on A routed to live B');
    expect(readActiveTurn(t2.db, 'session', sB.id)?.origin).toBe('human');
    expect(readQueuedPrompts(t2.db)).toEqual([]);
    recB.release({ text: 'routed prompt done' });
  });

  it('R9-2: Continue in chat hands off on the server — prompt stays visible in SQLite and is delivered even if the client never mounts the new pane', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sFail = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R9-2 failed session',
    });
    await waitFor(() => sFail.agentSessionId !== null);
    const convId = sFail.agentSessionId!;

    const now = Date.now();
    upsertActiveTurn(t1.db, {
      kind: 'session',
      target_id: sFail.id,
      origin: 'human',
      attempts: MAX_DURABLE_TURN_ATTEMPTS,
      started_at: now - 5000,
    });
    insertQueuedPrompt(t1.db, {
      id: 'r9-2-p1',
      session_id: sFail.id,
      tree_root: treeRootOf(t1.projectDir),
      text: 'Must survive without client mounting new pane',
      created_at: now - 200,
    });
    const snap = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snap });

    // Occupy `t2.projectDir` with a live busy blocker so the re-keyed prompt
    // must remain visibly queued until the tree frees (even with ZERO clients mounted!).
    const blocker = await t2.context.sessions.create({
      agent: 'claude',
      cwd: t2.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R9-2 tree blocker',
    });
    await waitFor(() => blocker.agentSessionId !== null);
    const blockerRec = sdkCallRecords.find((r) => r.agentSessionId === blocker.agentSessionId)!;
    t2.context.promptQueue.submit(blocker as never, 'Blocker work');
    await waitFor(() => blockerRec.prompts.length === 1);

    // Call Continue in chat — simulate client closing/reloading immediately (NEVER mounts or attaches WS!).
    const contRes = await t2.app.inject({
      method: 'POST',
      url: `/api/sessions/${sFail.id}/queued-prompts/r9-2-p1/continue`,
      headers: authHeaders(t2.cookie),
      payload: {},
    });
    expect(contRes.statusCode).toBe(201);
    const continuedId = contRes.json().session.id as string;
    expect(contRes.json().delivered).toBe('queued');

    // Prompt row is STILL durably persisted in SQLite under `continuedId` (with `failed_reason = null`)
    // and visible via `forSession` & `queuedByTree`!
    const rows = readQueuedPrompts(t2.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe('r9-2-p1');
    expect(rows[0]!.session_id).toBe(continuedId);
    expect(rows[0]!.failed_reason).toBeNull();
    expect(t2.context.promptQueue.forSession(sFail.id)).toEqual([]);
    expect(t2.context.promptQueue.forSession(continuedId)).toHaveLength(1);
    expect(
      (t2.context.promptQueue.queuedByTree().get(treeRootOf(t2.projectDir)) ?? []).some(
        (q) => q.id === 'r9-2-p1' && q.sessionId === continuedId && !q.failedReason,
      ),
    ).toBe(true);

    // Release the blocker — with STILL zero client connections, the new session receives the prompt!
    blockerRec.release({ text: 'blocker finished' });
    const contRec = sdkCallRecords.find((r) => r.options.resume === convId)!;
    await waitFor(() => contRec.prompts.length === 1);
    expect(contRec.prompts[0]).toBe('Must survive without client mounting new pane');
    expect(readActiveTurn(t2.db, 'session', continuedId)?.origin).toBe('human');
    expect(readQueuedPrompts(t2.db)).toEqual([]);
    contRec.release({ text: 'delivered without client mount' });
  });

  it('R9-3: agy webhook turn ending with background run_command still running records origin=human and clears webhook_delivery_id when a person prompts', async () => {
    const taskFile = path.join(env.tmpDir, 'r9-3-agy-bg.done');
    const origBgFile = process.env.AGY_FIXTURE_BACKGROUND_TASK_FILE;
    process.env.AGY_FIXTURE_BACKGROUND_TASK_FILE = taskFile;

    try {
      const t = await env.boot({
        configOverrides: {
          POCKETAGENT_AGY_BIN: AGY_FIXTURE,
        },
      });
      const s = await t.context.sessions.create({
        agent: 'agy',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        title: 'R9-3 agy background-busy turn context',
      });
      await waitFor(() => s.agentSessionId !== null);

      // 1) Start a webhook turn on agy that launches a background `run_command` and resolves `end_turn`
      //    while the background task stays running (`awaiting_background`, `busy === true`).
      t.context.sessions.setPendingTurnContext(s.id, {
        origin: 'webhook',
        webhookDeliveryId: 'r9-3-agy-del',
      });
      s.prompt('BACKGROUND_TASK');
      await waitFor(() => 'backgroundCommands' in s && s.backgroundCommands.length > 0);
      expect(s.busy).toBe(true);
      expect('startsNewTurnOnPrompt' in s && s.startsNewTurnOnPrompt()).toBe(true);

      const duringBg = readActiveTurn(t.db, 'session', s.id);
      expect(duringBg?.origin).toBe('webhook');
      expect(duringBg?.webhook_delivery_id).toBe('r9-3-agy-del');

      // 2) Now a person prompts while agy is busy only with the background `run_command`!
      const outcome = t.context.promptQueue.submit(s as never, 'SLOW_CANCEL', {
        turnContext: { origin: 'human' },
      });
      expect(outcome).toEqual({ queued: false, sent: true });

      const afterHumanPrompt = readActiveTurn(t.db, 'session', s.id);
      expect(afterHumanPrompt?.origin).toBe('human');
      expect(afterHumanPrompt?.webhook_delivery_id).toBeNull();
      expect(afterHumanPrompt?.cron_run_id).toBeNull();

      await s.interrupt();
    } finally {
      if (origBgFile === undefined) delete process.env.AGY_FIXTURE_BACKGROUND_TASK_FILE;
      else process.env.AGY_FIXTURE_BACKGROUND_TASK_FILE = origBgFile;
    }
  });

  it('R9-4: unstamped new turn on a background-busy session falls back to defaultTurnContext and clears prior trigger IDs', async () => {
    sdkCallRecords = [];
    sdkModeForCall = (_callIdx, _opts, promptIdx) =>
      promptIdx === 0 ? 'hold-bg-command' : 'hang';
    const t = await env.boot();

    const s = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R9-4 unstamped background-busy turn',
    });
    await waitFor(() => s.agentSessionId !== null);
    const rec = sdkCallRecords.find((r) => r.agentSessionId === s.agentSessionId)!;

    // 1) Webhook turn finishes SDK turn with background task keeping `busy === true`.
    t.context.sessions.setPendingTurnContext(s.id, {
      origin: 'webhook',
      webhookDeliveryId: 'r9-4-del-stale',
    });
    s.prompt('Webhook turn launching bg');
    await waitFor(() => 'isTurnActive' in s && !s.isTurnActive && s.backgroundCommands.length === 1);
    expect(readActiveTurn(t.db, 'session', s.id)?.origin).toBe('webhook');
    expect(readActiveTurn(t.db, 'session', s.id)?.webhook_delivery_id).toBe('r9-4-del-stale');

    // 2) Start a new turn WITHOUT calling `setPendingTurnContext` -> MUST fall back to
    //    `defaultTurnContext(s)` (`origin: 'human'`) and clear `webhook_delivery_id`!
    s.prompt('Unstamped turn while busy with background');
    await waitFor(() => rec.prompts.length === 2);

    const newTurnRow = readActiveTurn(t.db, 'session', s.id);
    expect(newTurnRow?.origin).toBe('human');
    expect(newTurnRow?.webhook_delivery_id).toBeNull();
    expect(newTurnRow?.cron_run_id).toBeNull();
    rec.release({ text: 'done' });
  });

  it('R9-N2: a live forked sibling (forkSession=true) does NOT block reactivate() or non-fork create() for the original conversation owner', async () => {
    sdkHangMode = 'hang';
    const t1 = await env.boot();
    const sOwner = await t1.context.sessions.create({
      agent: 'claude',
      cwd: t1.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'R9-N2 real conversation owner',
    });
    await waitFor(() => sOwner.agentSessionId !== null);
    const convId = sOwner.agentSessionId!;
    const snapStopped = env.sigkillSnapshot(t1.db);

    sdkCallRecords = [];
    sdkHangMode = 'hang';
    const t2 = await env.boot({ dbPath: snapStopped });

    // Start a live forked sibling (`forkSession: true`) branching from `convId`.
    const sFork = await t2.context.sessions.create({
      agent: 'claude',
      cwd: t2.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      resumeAgentSessionId: convId,
      forkSession: true,
      title: 'R9-N2 forked sibling',
    });
    expect(sFork.isAlive()).toBe(true);

    // 1) `reactivate()` for the real owner of `convId` MUST SUCCEED despite live `sFork`!
    const ownerRow = readSessionRow(t2.db, sOwner.id)!;
    const reactivated = await t2.context.sessions.reactivate(ownerRow);
    expect(reactivated.session.id).toBe(sOwner.id);
    expect(reactivated.session.isAlive()).toBe(true);

    // 2) Terminate the reactivated owner; now ONLY `sFork` is live — non-fork `create()`
    //    resuming `convId` MUST ALSO SUCCEED!
    t2.context.sessions.terminate(sOwner.id);
    const sContinued = await t2.context.sessions.create({
      agent: 'claude',
      cwd: t2.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      resumeAgentSessionId: convId,
      forkSession: false,
      title: 'R9-N2 non-fork resume alongside fork',
    });
    expect(sContinued.isAlive()).toBe(true);
    expect(sContinued.id).not.toBe(sFork.id);
  });

  it('measures boot re-activation spacing from actual turn launch so slow session spawn does not shrink the gap', async () => {
    const launchOrder: Array<{ who: string; at: number }> = [];
    sdkHangMode = 'complete';
    sdkModeForCall = (_idx, opts) => {
      if (opts.resume) launchOrder.push({ who: 'worker', at: Date.now() });
      return 'complete';
    };

    const t = await env.boot({
      durableTurnSpacingMs: 140,
      plannerLlmFetch: (async () => {
        launchOrder.push({ who: 'parent', at: Date.now() });
        return textReply('parent resumed');
      }) as unknown as typeof fetch,
    });
    await configurePlannerLlm(t);

    const parent = t.context.plannerChats.create({ title: 'Parent', modelId: 'gpt-4o-mini' });
    const worker = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Slow-spawning worker',
      plannerChatId: parent.id,
    });
    await waitFor(() => worker.agentSessionId !== null);
    t.context.sessions.terminate(worker.id);
    await waitFor(() => !t.context.sessions.get(worker.id)?.isAlive());

    // Simulate interrupted worker + parent rows at boot.
    upsertActiveTurn(t.db, {
      kind: 'session',
      target_id: worker.id,
      origin: 'subagent',
      parent_chat_id: parent.id,
    });
    upsertActiveTurn(t.db, {
      kind: 'planner_chat',
      target_id: parent.id,
      origin: 'human',
    });

    // Inject a spawn delay LONGER than `durableTurnSpacingMs` (200ms > 140ms).
    // Before stamping `lastLaunchAt` after `session.prompt()`, the parent launched
    // with ~0ms gap right after the worker's prompt fired.
    const origReactivate = t.context.sessions.reactivate.bind(t.context.sessions);
    vi.spyOn(t.context.sessions, 'reactivate').mockImplementation(async (row, opts) => {
      await sleep(200);
      return origReactivate(row, opts);
    });

    await t.context.durableTurns.prepareBoot();
    await t.context.durableTurns.startBootRecovery();

    await waitFor(() => launchOrder.length >= 2);
    expect(launchOrder[0]!.who).toBe('worker');
    expect(launchOrder[1]!.who).toBe('parent');
    expect(launchOrder[1]!.at - launchOrder[0]!.at).toBeGreaterThanOrEqual(100);
  });
});
