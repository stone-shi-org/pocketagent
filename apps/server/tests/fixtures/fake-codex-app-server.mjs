#!/usr/bin/env node
// A stand-in for `codex app-server --stdio` used by codex-session.test.ts and
// sessions.test.ts. Real codex needs a live ChatGPT/API login and burns real
// usage — this fixture implements just enough of the documented JSON-RPC
// contract (captured live against the real, installed CLI v0.147.0,
// including a genuine approval round trip that blocked a command until
// replied to) to exercise CodexServerManager/CodexSession end to end.
import readline from 'node:readline';
import crypto from 'node:crypto';
import fs from 'node:fs';

function logRpc(entry) {
  if (process.env.FAKE_CODEX_RPC_LOG) {
    fs.appendFileSync(process.env.FAKE_CODEX_RPC_LOG, JSON.stringify(entry) + '\n', 'utf8');
  }
}

const threads = new Map(); // threadId -> { cwd }
const pendingAborts = new Map(); // threadId -> flag object
let nextServerRequestId = 0;
const approvalWaiters = new Map(); // requestId -> resolve(decision)

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function respond(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function notify(method, params) {
  write({ jsonrpc: '2.0', method, params });
}

/** A server->client request (an approval). Resolves once the client replies with the matching id. */
function requestApproval(method, params) {
  const id = nextServerRequestId++;
  write({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve) => approvalWaiters.set(id, resolve));
}

async function runTurn(threadId, text) {
  const flag = { aborted: false };
  pendingAborts.set(threadId, flag);

  notify('item/started', {
    threadId,
    item: { type: 'userMessage', id: `msg_u_${crypto.randomUUID()}`, content: [{ type: 'text', text }] },
  });
  notify('item/completed', {
    threadId,
    item: { type: 'userMessage', id: `msg_u_${crypto.randomUUID()}`, content: [{ type: 'text', text }] },
  });

  if (text === 'FAIL') {
    await sleep(10);
    if (flag.aborted) return;
    notify('error', { threadId, error: { message: 'simulated failure' } });
    finishTurn(threadId, flag);
    return;
  }

  const commandId = `exec-${crypto.randomUUID()}`;
  notify('item/started', {
    threadId,
    item: { type: 'commandExecution', id: commandId, command: 'echo hi', cwd: threads.get(threadId)?.cwd ?? '', status: 'inProgress' },
  });
  await sleep(10);
  if (flag.aborted) return;

  if (text === 'NEEDS_PERMISSION' || text === 'DELAYED_APPROVAL') {
    if (text === 'DELAYED_APPROVAL') {
      await sleep(250);
      if (flag.aborted) return;
    }
    const decision = await requestApproval('item/commandExecution/requestApproval', {
      threadId,
      turnId: 'turn_1',
      itemId: commandId,
      reason: 'Allow running echo hi?',
      command: 'echo hi',
      cwd: threads.get(threadId)?.cwd ?? '',
    });
    if (flag.aborted) return;
    if (decision !== 'accept' && decision !== 'acceptForSession') {
      notify('item/completed', {
        threadId,
        item: { type: 'commandExecution', id: commandId, command: 'echo hi', status: 'failed', aggregatedOutput: 'declined' },
      });
      finishTurn(threadId, flag);
      return;
    }
  }

  if (text === 'DELAYED_TOOL') {
    await sleep(350);
    if (flag.aborted) return;
  }

  if (text === 'SLOW') {
    await sleep(5000);
    if (flag.aborted) return;
  }

  notify('item/completed', {
    threadId,
    item: { type: 'commandExecution', id: commandId, command: 'echo hi', status: 'completed', aggregatedOutput: 'hi\n' },
  });

  const agentMsgId = `msg_a_${crypto.randomUUID()}`;
  notify('item/started', { threadId, item: { type: 'agentMessage', id: agentMsgId, text: '', phase: 'final_answer' } });
  notify('item/agentMessage/delta', { threadId, itemId: agentMsgId, delta: `echo: ${text}` });
  notify('item/completed', { threadId, item: { type: 'agentMessage', id: agentMsgId, text: `echo: ${text}`, phase: 'final_answer' } });

  notify('thread/tokenUsage/updated', { threadId, turnId: 'turn_1', tokenUsage: { last: { inputTokens: 10, outputTokens: 5 } } });
  finishTurn(threadId, flag);
}

function finishTurn(threadId, flag) {
  if (flag.aborted) return;
  notify('turn/completed', { threadId, turn: { id: 'turn_1', items: [], status: 'completed', error: null, durationMs: 5 } });
  pendingAborts.delete(threadId);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // A reply to one of our own server->client requests (an approval decision).
  if (typeof msg.id === 'number' && msg.method === undefined) {
    const waiter = approvalWaiters.get(msg.id);
    if (waiter) {
      approvalWaiters.delete(msg.id);
      waiter(msg.result?.decision);
    }
    return;
  }

  // A client->server request (has both id and method).
  if (msg.method && msg.id !== undefined) {
    const { id, method, params } = msg;
    logRpc({ id, method, threadId: params?.threadId ?? null });
    if (method === 'initialize') {
      return respond(id, {
        userAgent: 'fake-codex/0.174.0',
        codexHome: process.env.FAKE_CODEX_HOME || '/tmp/fake-codex-home-nonexistent',
        platformFamily: 'unix',
        platformOs: 'linux',
      });
    }
    if (method === 'thread/start') {
      const threadId = `thread_test${threads.size + 1}`;
      threads.set(threadId, { cwd: params.cwd ?? '' });
      // `model` lives directly on the result, not nested under `thread` —
      // confirmed live (v0.147.0) — since `CodexSession.start()` reads it to
      // report the real starting model instead of a hardcoded null.
      return respond(id, { thread: { id: threadId, sessionId: threadId, status: { type: 'idle' } }, model: 'gpt-5.6-terra' });
    }
    if (method === 'thread/resume') {
      const threadId = params.threadId;
      if (!threads.has(threadId)) threads.set(threadId, { cwd: '' });
      // `thread/resume`'s real response carries `thread.turns` unconditionally
      // (confirmed against the real, installed app-server's own generated
      // schema — `Thread.turns`'s doc string: "Only populated on
      // `thread/resume`, ... responses") — one canned turn here, with a
      // `userMessage` item (never mapped by the live `item/*` normalizer,
      // only by history reconstruction) plus an `agentMessage`, so
      // `CodexSession.start()`'s history backfill has something real to
      // exercise end to end.
      return respond(id, {
        thread: {
          id: threadId,
          sessionId: threadId,
          status: { type: 'idle' },
          turns: [
            {
              id: 'turn_hist_1',
              status: 'completed',
              items: [
                { id: 'item_hist_1', type: 'userMessage', content: [{ type: 'text', text: 'what does this repo do?' }] },
                { id: 'item_hist_2', type: 'agentMessage', text: 'It is a remote-control server for coding agents.' },
              ],
            },
          ],
        },
        model: 'gpt-5.6-terra',
      });
    }
    if (method === 'thread/fork') {
      const forkedId = `thread_fork_${threads.size + 1}`;
      threads.set(forkedId, { cwd: params.cwd ?? '' });
      return respond(id, {
        thread: {
          id: forkedId,
          sessionId: forkedId,
          status: { type: 'idle' },
          turns: [
            {
              id: 'turn_fork_hist_1',
              status: 'completed',
              items: [
                { id: 'item_fork_1', type: 'userMessage', content: [{ type: 'text', text: 'original turn before fork' }] },
                { id: 'item_fork_2', type: 'agentMessage', text: 'Original assistant reply.' },
              ],
            },
          ],
        },
        model: 'gpt-5.6-terra',
      });
    }
    if (method === 'collaborationMode/list') {
      if (process.env.FAKE_CODEX_NO_PLAN_MODE === '1') {
        return write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
      }
      return respond(id, {
        data: [
          { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' },
          { name: 'Default', mode: 'default', model: null, reasoning_effort: null },
        ],
      });
    }
    if (method === 'thread/settings/update') {
      // A sentinel value, not a real model/effort, lets a test exercise
      // `CodexSession.setModel`/`setEffort`'s failure path without needing a
      // way to make the *transport* itself fail.
      if (params.model === 'FAIL' || params.effort === 'FAIL') {
        return write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'simulated settings-update failure' } });
      }
      // Real response is just `{}` — the actual new settings arrive
      // separately as a `thread/settings/updated` notification, which
      // `CodexSession` does not currently listen for (it trusts its own
      // request instead — see `setModel`/`setEffort`).
      return respond(id, {});
    }
    if (method === 'turn/start') {
      respond(id, { turn: { id: 'turn_1', items: [], status: 'inProgress' } });
      const rawText = params.input?.find((p) => p.type === 'text')?.text ?? '';
      const skillInputs = (params.input ?? [])
        .filter((p) => p.type === 'skill')
        .map((p) => `${p.name}@${p.path}`);
      const modeTag = params.collaborationMode?.mode ? ` [mode:${params.collaborationMode.mode}]` : '';
      const skillTag = skillInputs.length > 0 ? ` [skills:${skillInputs.join(',')}]` : '';
      void runTurn(params.threadId, `${rawText}${modeTag}${skillTag}`);
      return;
    }
    if (method === 'turn/interrupt') {
      // The real app-server's `TurnInterruptParams` requires BOTH `threadId` and
      // `turnId` — a request with only `{ threadId }` is rejected at the protocol
      // level before any turn is touched. Mirror that exactly so a regression in
      // `CodexSession.interrupt()` (which used to send just the thread id) fails
      // here instead of silently no-op'ing.
      if (!params.threadId || !params.turnId) {
        return write({ jsonrpc: '2.0', id, error: { code: -32602, message: "missing field `turnId`" } });
      }
      const flag = pendingAborts.get(params.threadId);
      if (flag) flag.aborted = true;
      return respond(id, {});
    }

    // Below: just enough canned data for each slash-command RPC in
    // `CodexSession.dispatchSlashCommand` to exercise its real formatting
    // logic in codex-session.test.ts, rather than falling through to the
    // catch-all `respond(id, {})` (which would still be a valid response for
    // methods this fixture does not need to shape data for).
    if (method === 'thread/read') {
      const t = threads.get(params.threadId) ?? { cwd: '' };
      // `status` is a tagged object in the real protocol (`{ type: 'idle' |
      // 'active' | ... }`), not a plain string — matching that shape here on
      // purpose after a live `/status` surfaced `CodexSession` assuming the
      // wrong one and silently printing "unknown".
      return respond(id, {
        thread: {
          id: params.threadId,
          name: 'Test thread',
          cwd: t.cwd,
          status: { type: 'active', activeFlags: [] },
          cliVersion: '0.147.0-test',
          gitInfo: { branch: 'main' },
        },
      });
    }
    if (method === 'model/list') {
      return respond(id, {
        data: [
          {
            id: 'gpt-5.6-terra',
            displayName: 'GPT-5.6 Terra',
            description: 'General purpose',
            isDefault: true,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast responses' },
              { reasoningEffort: 'high', description: 'Deeper reasoning' },
            ],
          },
          { id: 'gpt-5.6-fast', displayName: 'GPT-5.6 Fast', description: 'Faster, less thorough', isDefault: false },
        ],
      });
    }
    if (method === 'skills/list') {
      return respond(id, {
        data: [
          {
            cwd: '',
            errors: [],
            skills: [
              {
                name: 'commit-helper',
                description: 'Writes commit messages',
                path: '/tmp/skills/commit-helper/SKILL.md',
                enabled: true,
              },
              {
                name: 'disabled-skill',
                description: 'Should not appear in picker',
                path: '/tmp/skills/disabled-skill/SKILL.md',
                enabled: false,
              },
            ],
          },
        ],
      });
    }
    if (method === 'experimentalFeature/list') {
      return respond(id, {
        data: [
          {
            name: 'multi_agent_v2',
            displayName: 'Multi-Agent v2',
            description: 'Parallel subagents',
            stage: 'beta',
            enabled: true,
            defaultEnabled: false,
          },
        ],
      });
    }
    if (method === 'memory/status') {
      return respond(id, { v2Ready: true, v2ConsolidatedThreads: 4 });
    }
    if (method === 'thread/memory/read') {
      return respond(id, { summary: 'Remembered repo architecture.' });
    }
    if (method === 'hooks/list') {
      return respond(id, { data: [{ cwd: '', errors: [], warnings: [], hooks: [{ key: 'pre-commit', eventName: 'beforeCommit', enabled: true }] }] });
    }
    if (method === 'mcpServerStatus/list') {
      return respond(id, { data: [{ name: 'filesystem', authStatus: 'unsupported', tools: { read_file: {}, write_file: {} } }] });
    }
    if (method === 'permissionProfile/list') {
      return respond(id, { data: [{ id: 'default', description: 'Default sandbox profile', allowed: true }] });
    }
    if (method === 'thread/backgroundTerminals/list') {
      return respond(id, { data: [{ command: 'npm run dev', cwd: '/tmp/project', itemId: 'term_1', processId: 'p1', osPid: 4242 }] });
    }
    if (method === 'account/usage/read') {
      return respond(id, { summary: { lifetimeTokens: 123456, currentStreakDays: 3, longestStreakDays: 10, peakDailyTokens: 5000 } });
    }
    if (method === 'plugin/list') {
      return respond(id, { marketplaces: [{ name: 'official', plugins: [{}, {}] }] });
    }
    if (method === 'review/start') {
      respond(id, { reviewThreadId: params.threadId, turn: { id: 'turn_review', items: [], status: 'inProgress' } });
      void (async () => {
        await sleep(10);
        notify('item/started', { threadId: params.threadId, item: { type: 'agentMessage', id: 'msg_review', text: '', phase: 'final_answer' } });
        notify('item/completed', { threadId: params.threadId, item: { type: 'agentMessage', id: 'msg_review', text: 'Looks fine.', phase: 'final_answer' } });
        notify('turn/completed', { threadId: params.threadId, turn: { id: 'turn_review', items: [], status: 'completed', error: null, durationMs: 5 } });
      })();
      return;
    }
    if (method === 'thread/prediction/request') {
      const mode = process.env.FAKE_CODEX_PREDICTION;
      if (mode === 'unsupported') {
        return write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
      }
      respond(id, {});
      if (mode === 'failed') {
        void (async () => {
          await sleep(10);
          notify('thread/prediction/updated', {
            threadId: params.threadId,
            sourceTurnId: params.sourceTurnId,
            result: { type: 'failed' },
          });
        })();
      } else if (mode === 'null') {
        void (async () => {
          await sleep(10);
          notify('thread/prediction/updated', {
            threadId: params.threadId,
            sourceTurnId: params.sourceTurnId,
            result: { type: 'completed', text: null },
          });
        })();
      } else if (mode && mode.length > 0) {
        void (async () => {
          await sleep(10);
          notify('thread/prediction/updated', {
            threadId: params.threadId,
            sourceTurnId: params.sourceTurnId,
            result: { type: 'completed', text: mode },
          });
        })();
      }
      return;
    }

    return respond(id, {});
  }
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
