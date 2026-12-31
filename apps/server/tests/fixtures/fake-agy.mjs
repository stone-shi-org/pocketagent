#!/usr/bin/env node
// A stand-in for the `agy` CLI used by agy-session.test.ts (ACP mode) and
// agent-probe tests (`models` subcommand).
//
// In `acp` mode, speaks newline-delimited JSON-RPC 2.0 over stdin/stdout,
// mirroring the exact shapes captured against real `agy acp` v1.5.14:
//   - `initialize` -> capabilities
//   - `session/new` / `session/resume` -> sessionId, models, modes, + available_commands_update
//   - `session/set_model` -> updates current model live
//   - `session/prompt` -> streams session/update notifications, optionally sends
//     server-initiated `session/request_permission` (when NOT started with
//     --dangerously-skip-permissions), and resolves with per-turn usage
//   - `session/cancel` -> cancels an in-flight turn
//   - `session/close` -> acknowledges close
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const skipPermissions = args.includes('--dangerously-skip-permissions');

if (process.env.AGY_FIXTURE_ARGV_FILE) {
  fs.appendFileSync(process.env.AGY_FIXTURE_ARGV_FILE, JSON.stringify(args) + '\n');
}
if (process.env.AGY_FIXTURE_PID_FILE) {
  fs.writeFileSync(process.env.AGY_FIXTURE_PID_FILE, String(process.pid));
}

// Keep `agy models` working for any tests that probe the model catalog directly.
if (args[0] === 'models') {
  process.stdin.resume();
  process.stdin.on('end', () => {
    process.stderr.write('Fetching available models...\n');
    process.stdout.write('gemini-3.6-flash-high\tGemini 3.6 Flash (High)\n');
    process.stdout.write('claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n');
    process.exit(0);
  });
} else if (args[0] === 'acp') {
  runAcpServer();
} else {
  process.stderr.write(`unexpected agy mode: ${args.join(' ')}\n`);
  process.exit(2);
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function runAcpServer() {
  let sessionId = null;
  let currentModel = 'auto';
  let currentMode = 'default';
  let systemPromptAppend = null;
  let serverReqId = 1;
  let turnCounter = 0;
  /** An `ask_question` call left pending; the next prompt is its answer (real agy acp 1.5.20). */
  let pendingQuestion = null;

  /** Map of server-initiated request id -> resolve(result) */
  const pendingClientReplies = new Map();
  /** Active in-flight prompt state, for `session/cancel`. */
  let activeCancel = null;
  /** In-flight background task timers, cleared by `session/close` to mirror real agy acp. */
  const activeBgTimers = new Set();

  const AVAILABLE_MODELS = [
    { modelId: 'auto', name: 'Gemini Pro Next' },
    { modelId: 'gemini-flash-next', name: 'Gemini Flash Next' },
    { modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  ];

  const AVAILABLE_MODES = [
    { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
    { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits.' },
    { id: 'auto', name: 'Auto', description: 'Approve safe commands.' },
    { id: 'plan', name: 'Plan', description: 'Plan before executing.' },
  ];

  function notifyUpdate(update) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    });
  }

  function requestPermission(toolCall) {
    const id = String(serverReqId++);
    return new Promise((resolve) => {
      pendingClientReplies.set(id, resolve);
      send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall,
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    });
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

    // Reply from client to our server-initiated request (e.g. session/request_permission)
    if (msg.id !== undefined && msg.method === undefined) {
      const resolver = pendingClientReplies.get(String(msg.id));
      if (resolver) {
        pendingClientReplies.delete(String(msg.id));
        resolver(msg.result ?? null);
      }
      return;
    }

    // Notification from client
    if (msg.method === 'session/cancel') {
      if (activeCancel) activeCancel();
      return;
    }

    const { id, method, params = {} } = msg;

    if (method === 'initialize') {
      if (process.env.AGY_FIXTURE_RPC_LOG && process.env.AGY_FIXTURE_LOG_INIT === '1') {
        fs.appendFileSync(process.env.AGY_FIXTURE_RPC_LOG, JSON.stringify({ method }) + '\n');
      }
      if (process.env.AGY_FIXTURE_HANG_INIT === '1') {
        return; // Simulate a wedged CLI that never responds to initialize.
      }
      const supportsSystemPromptAppend = process.env.AGY_FIXTURE_NO_SYSTEM_PROMPT_APPEND !== '1';
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
            ...(supportsSystemPromptAppend
              ? { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } }
              : {}),
          },
          agentInfo: { name: 'Fake Antigravity ACP Server', version: '1.5.14' },
        },
      });
      return;
    }

    if (method === 'session/new' || method === 'session/resume') {
      if (process.env.AGY_FIXTURE_FAIL_SESSION_NEW === '1') {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'simulated session/new failure' },
        });
        return;
      }
      sessionId = method === 'session/resume' && params.sessionId ? params.sessionId : crypto.randomUUID();
      const nextAppend = params?._meta?.antigravity?.systemPrompt?.append;
      // Mirror real `agy acp` v1.5.14 semantics (PA-185 spike):
      // - `session/new` starts fresh with `nextAppend` (or null).
      // - `session/resume` updates `systemPromptAppend` when a non-empty string
      //   is passed, but omitting `_meta` or passing `""` without a prior
      //   `session/close` leaves the previous append intact.
      if (method === 'session/new') {
        systemPromptAppend = typeof nextAppend === 'string' && nextAppend.length > 0 ? nextAppend : null;
      } else if (typeof nextAppend === 'string' && nextAppend.length > 0) {
        systemPromptAppend = nextAppend;
      }
      if (process.env.AGY_FIXTURE_RPC_LOG) {
        const logEntry = { method, sessionId };
        if (typeof nextAppend === 'string') {
          logEntry.systemPromptAppend = nextAppend;
        }
        fs.appendFileSync(process.env.AGY_FIXTURE_RPC_LOG, JSON.stringify(logEntry) + '\n');
      }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId,
          models: { availableModels: AVAILABLE_MODELS, currentModelId: currentModel },
          modes: { currentModeId: currentMode, availableModes: AVAILABLE_MODES },
        },
      });
      // Push available_commands_update right after session/new|resume, just like real agy acp.
      notifyUpdate({
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'goal', description: 'Run until the specified goal is completely finished.' },
          { name: 'compact', description: 'Compact the conversation now.' },
          { name: 'plan', description: 'Plan carefully before executing a task.' },
        ],
      });
      return;
    }

    if (method === 'session/set_model') {
      currentModel = params.modelId ?? currentModel;
      if (process.env.AGY_FIXTURE_RPC_LOG) {
        fs.appendFileSync(
          process.env.AGY_FIXTURE_RPC_LOG,
          JSON.stringify({ method, modelId: currentModel }) + '\n',
        );
      }
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'session/set_mode') {
      const modeId = typeof params.modeId === 'string' ? params.modeId : '';
      if (!AVAILABLE_MODES.some((m) => m.id === modeId)) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid mode: ${modeId}` } });
        return;
      }
      currentMode = modeId;
      if (process.env.AGY_FIXTURE_RPC_LOG) {
        fs.appendFileSync(
          process.env.AGY_FIXTURE_RPC_LOG,
          JSON.stringify({ method, modeId: currentMode }) + '\n',
        );
      }
      notifyUpdate({ sessionUpdate: 'current_mode_update', currentModeId: currentMode });
      notifyUpdate({ sessionUpdate: 'usage_update', used: 0, size: 1048576 });
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'session/close') {
      // Closing the session handle clears any session-level system prompt
      // append and terminates in-flight background tasks (mirroring real agy acp).
      systemPromptAppend = null;
      for (const timer of activeBgTimers) clearTimeout(timer);
      activeBgTimers.clear();
      if (process.env.AGY_FIXTURE_RPC_LOG) {
        fs.appendFileSync(process.env.AGY_FIXTURE_RPC_LOG, JSON.stringify({ method, sessionId }) + '\n');
      }
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'session/prompt') {
      const blocks = Array.isArray(params.prompt) ? params.prompt : [];
      const text = blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
      if (process.env.AGY_FIXTURE_PROMPT_LOG) {
        fs.appendFileSync(
          process.env.AGY_FIXTURE_PROMPT_LOG,
          JSON.stringify({ sessionId, text, systemPromptAppend }) + '\n',
        );
      }
      void handlePrompt(id, text);
      return;
    }

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  });

  rl.on('close', () => process.exit(0));

  async function handlePrompt(rpcId, text) {
    turnCounter++;

    if (pendingQuestion) {
      // Mirrors agy acp 1.5.20: the prompt after an `ask_question` is its
      // answer — the pending call flips to completed and the model carries on.
      const q = pendingQuestion;
      pendingQuestion = null;
      notifyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: q.toolCallId, name: 'ask_question', status: 'in_progress', kind: 'other', rawInput: q.rawInput });
      notifyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: q.toolCallId, name: 'ask_question', status: 'completed', kind: 'other', rawInput: q.rawInput });
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Got: ${text}` } });
      notifyUpdate({ sessionUpdate: 'usage_update', used: 11000, size: 1048576 });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
      return;
    }

    if (text === 'ASK_QUESTION') {
      // The exact frames real agy acp 1.5.20 sends for `ask_question`.
      const toolCallId = `call_ask_${turnCounter}`;
      const rawInput = {
        questions: [
          { is_multi_select: false, options: ['Red', 'Blue'], question: 'Which color?' },
          { is_multi_select: true, options: ['Small', 'Large'], question: 'Which sizes?' },
        ],
      };
      notifyUpdate({ sessionUpdate: 'tool_call', toolCallId, name: 'ask_question', args: rawInput, status: 'in_progress', kind: 'other', title: 'Run ask_question', rawInput });
      notifyUpdate({ sessionUpdate: 'tool_call_update', toolCallId, name: 'ask_question', args: rawInput, status: 'pending', kind: 'other', title: 'Run ask_question', rawInput });
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\nWhich color?\n- [1] Red\n- [2] Blue\n' } });
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\nWhich sizes?\n- [1] Small\n- [2] Large\n' } });
      pendingQuestion = { toolCallId, rawInput };
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
      return;
    }

    if (text === 'CRASH') {
      process.stderr.write('simulated crash\n');
      process.exit(1);
    }

    if (text === 'CRASH_BETWEEN_TURNS') {
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } },
      });
      setTimeout(() => process.exit(1), 50);
      return;
    }

    if (text === 'DANGLING_TOOL_ERROR') {
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: `call_dangle_err_${turnCounter}`,
        name: 'run_command',
        rawInput: { CommandLine: 'echo fail' },
        status: 'in_progress',
        kind: 'execute',
        title: 'echo fail',
      });
      // No terminal tool_call_update — turn fails outright.
      send({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32000, message: 'tool execution aborted' },
      });
      return;
    }

    if (text === 'DANGLING_READ_END_TURN') {
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: `call_dangle_read_${turnCounter}`,
        name: 'read_file',
        rawInput: { Path: '/tmp/foo.txt' },
        status: 'in_progress',
        kind: 'read',
        title: 'File foo.txt',
      });
      // Non-execute tool with no terminal update, followed by normal end_turn.
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done reading' },
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
      });
      return;
    }

    if (text === 'DANGLING_MCP_EXECUTE_END_TURN') {
      // Mirrors prod incident tTWdjQUTXMvX (2026-12-31): agy acp tags MCP tools
      // with kind: "execute" and title: "MCP Tool <name>" (either with or without
      // `name`). Even if a terminal tool_call_update is never received, synchronous
      // MCP tools cannot outlive end_turn and must be pruned so busy never strands.
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: `call_dangle_mcp_named_${turnCounter}`,
        name: 'call_mcp_tool',
        rawInput: { ServerName: 'x86sim', ToolName: 'swipe' },
        status: 'in_progress',
        kind: 'execute',
        title: 'MCP Tool swipe',
      });
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: `call_dangle_mcp_unnamed_${turnCounter}`,
        status: 'in_progress',
        kind: 'execute',
        title: 'MCP Tool swipe',
      });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done mcp' },
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 6 } },
      });
      return;
    }

    if (text === 'QUOTA') {
      send({
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code: -32000,
          message: 'Eligibility check failed: RESOURCE_EXHAUSTED (code 429): quota exceeded',
        },
      });
      return;
    }

    if (text === 'TIMEOUT_ONCE') {
      const stateFile = process.env.AGY_FIXTURE_TIMEOUT_ONCE_FILE;
      if (stateFile && !fs.existsSync(stateFile)) {
        fs.writeFileSync(stateFile, 'seen');
        send({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32000, message: 'timeout waiting for response' },
        });
        return;
      }
    }

    if (text === 'SLOW_CANCEL') {
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          activeCancel = null;
          send({
            jsonrpc: '2.0',
            id: rpcId,
            result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } },
          });
          resolve();
        }, 10_000);
        activeCancel = () => {
          clearTimeout(t);
          activeCancel = null;
          send({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32800, message: 'request cancelled' },
          });
          resolve();
        };
      });
      return;
    }

    // Emit live session title on the first turn, just like real agy acp.
    if (turnCounter === 1) {
      notifyUpdate({
        sessionUpdate: 'session_info_update',
        title: `Title for ${text.slice(0, 24)}`,
      });
    }

    if (text === 'DELAYED_TOOL') {
      const toolCallId = `call_delayed_${turnCounter}`;
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        rawInput: { CommandLine: 'sleep 0.35 && echo done' },
        status: 'in_progress',
        kind: 'execute',
        title: 'sleep 0.35 && echo done',
      });
      await new Promise((r) => setTimeout(r, 350));
      notifyUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        name: 'run_command',
        status: 'completed',
        kind: 'execute',
        rawOutput: { output: 'done\n' },
      });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'delayed tool finished' },
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 25, outputTokens: 12 } },
      });
      return;
    }

    if (text === 'BG_SURVIVE') {
      const toolCallId = `call_bg_survive_${turnCounter}`;
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        rawInput: { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500 },
        status: 'in_progress',
        kind: 'execute',
        title: 'npm run dev',
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8 } },
      });
      const t = setTimeout(() => {
        activeBgTimers.delete(t);
        notifyUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          name: 'run_command',
          status: 'completed',
          kind: 'execute',
          rawOutput: { output: 'server ready\n' },
        });
        notifyUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'background dev server finished' },
        });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 12000, size: 1048576 });
      }, 450);
      activeBgTimers.add(t);
      return;
    }

    if (text === 'NEED_APPROVAL') {
      const toolCallId = `call_perm_${turnCounter}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        args: { CommandLine: 'echo approved', WaitMsBeforeAsync: 5000 },
        rawInput: { CommandLine: 'echo approved', WaitMsBeforeAsync: 5000 },
        status: 'in_progress',
        kind: 'execute',
        title: 'echo approved',
      };
      notifyUpdate(toolCall);

      let allowed = skipPermissions;
      if (!skipPermissions) {
        notifyUpdate({ ...toolCall, sessionUpdate: 'tool_call_update', status: 'pending' });
        const reply = await requestPermission({ ...toolCall, status: 'pending' });
        const outcome = reply?.outcome;
        allowed = outcome?.outcome === 'selected' && outcome?.optionId === 'allow';
      }

      if (allowed) {
        notifyUpdate({ ...toolCall, sessionUpdate: 'tool_call_update', status: 'in_progress' });
        notifyUpdate({
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          status: 'completed',
          rawOutput: { output: 'approved\n' },
        });
        notifyUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ran echo approved' },
        });
      } else {
        notifyUpdate({
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          status: 'failed',
          rawOutput: { error: 'User denied permission' },
        });
        notifyUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'command denied' },
        });
      }

      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } },
      });
      return;
    }

    if (text === 'BACKGROUND_TASK_STALE_STEP') {
      // Mirrors prod session nL1vy9VTsPJP (2026-11-30, agy acp v1.5.14): a
      // background task finishes WHILE the model is still generating a step.
      // agy then sends the completion, flushes the stale step's text and
      // `usage_update`, consumes the wake from its mailbox, and only after a
      // silent gap longer than the settle window starts the reacting step.
      // The mailbox (`messages/` + `read.json`) and per-step transcript records
      // are written the way the real binary writes them (see agy-wake-state.ts).
      const gapMs = Number(process.env.AGY_FIXTURE_STALE_GAP_MS ?? '1200');
      const brain = path.join(
        process.env.HOME || os.homedir(),
        '.gemini',
        'antigravity-cli',
        'brain',
        sessionId,
        '.system_generated',
      );
      const msgDir = path.join(brain, 'messages');
      const logFile = path.join(brain, 'logs', 'transcript.jsonl');
      fs.mkdirSync(msgDir, { recursive: true });
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      let step = 0;
      const record = (rec) =>
        fs.appendFileSync(logFile, JSON.stringify({ step_index: step++, ...rec }) + '\n');
      const toolCallId = `call_stale_${turnCounter}`;
      record({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' });
      record({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] });
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        rawInput: { CommandLine: 'pnpm vitest run', WaitMsBeforeAsync: 100 },
        status: 'in_progress',
        kind: 'execute',
        title: 'pnpm vitest run',
      });
      record({ source: 'MODEL', type: 'GENERIC', status: 'RUNNING' });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } });

      const timers = [];
      const later = (ms, fn) => {
        const t = setTimeout(() => {
          activeBgTimers.delete(t);
          fn();
        }, ms);
        activeBgTimers.add(t);
        timers.push(t);
      };
      const msgId = crypto.randomUUID();
      later(100, () => {
        // Task finished: its wake lands in the mailbox, unread.
        fs.writeFileSync(
          path.join(msgDir, `${msgId}.json`),
          JSON.stringify({ id: msgId, recipient: sessionId, sender: `${sessionId}/task-1`, content: 'Task finished' }),
        );
        notifyUpdate({ sessionUpdate: 'tool_call_update', toolCallId, name: 'run_command', status: 'completed', kind: 'execute', rawOutput: { output: 'ok\n' } });
        // The stale step that was generating when the task finished.
        notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for results...' } });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 11000, size: 1048576 });
        record({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' });
      });
      // Mid-gap: agy consumes the wake into the conversation (still silent on ACP).
      later(100 + gapMs / 2, () => {
        fs.writeFileSync(path.join(msgDir, 'read.json'), JSON.stringify({ [msgId]: true }));
        record({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' });
      });
      // The reacting step finally emits a tool call, then its final reply.
      later(100 + gapMs, () => {
        const reactId = `call_react_${turnCounter}`;
        record({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'write_file' }] });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 11300, size: 1048576 });
        notifyUpdate({ sessionUpdate: 'tool_call', toolCallId: reactId, name: 'write_file', status: 'in_progress', kind: 'edit', title: 'notes.md' });
        notifyUpdate({ sessionUpdate: 'tool_call_update', toolCallId: reactId, name: 'write_file', status: 'completed', kind: 'edit' });
        record({ source: 'MODEL', type: 'GENERIC', status: 'DONE' });
      });
      later(100 + gapMs + 150, () => {
        notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reacted to the finished task.' } });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 11600, size: 1048576 });
        // Written ~10ms after the final usage_update, as measured on the real binary.
        later(10, () => record({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' }));
      });
      return;
    }

    if (text === 'WAKE_OWED_AT_END_TURN') {
      // A background task finished during the turn; agy resolves `session/prompt`
      // with nothing in flight but an unread wake in its mailbox, then reacts.
      const gapMs = Number(process.env.AGY_FIXTURE_STALE_GAP_MS ?? '1200');
      const brain = path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated');
      const msgDir = path.join(brain, 'messages');
      fs.mkdirSync(msgDir, { recursive: true });
      const msgId = crypto.randomUUID();
      fs.writeFileSync(path.join(msgDir, `${msgId}.json`), JSON.stringify({ id: msgId, recipient: sessionId, content: 'Task finished' }));
      notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started it.' } });
      notifyUpdate({ sessionUpdate: 'usage_update', used: 11000, size: 1048576 });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } });
      const t = setTimeout(() => {
        activeBgTimers.delete(t);
        fs.writeFileSync(path.join(msgDir, 'read.json'), JSON.stringify({ [msgId]: true }));
        notifyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reacted at end of turn.' } });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 11300, size: 1048576 });
      }, gapMs);
      activeBgTimers.add(t);
      return;
    }

    if (text === 'BACKGROUND_TASK') {
      const taskFile = process.env.AGY_FIXTURE_BACKGROUND_TASK_FILE;
      const toolCallId = `call_bg_${turnCounter}`;
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        rawInput: { CommandLine: 'sleep 1 && echo bg', WaitMsBeforeAsync: 100 },
        status: 'in_progress',
        kind: 'execute',
        title: 'sleep 1 && echo bg',
      });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'started' },
      });
      notifyUpdate({ sessionUpdate: 'usage_update', used: 11000, size: 1048576 });
      // Resolve turn BEFORE background task completes — matching real agy acp v1.5.14.
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } },
      });
      // Complete background task asynchronously while process stays alive between turns.
      const bgTimer = setTimeout(() => {
        activeBgTimers.delete(bgTimer);
        if (taskFile) fs.writeFileSync(taskFile, 'FINISHED');
        notifyUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          name: 'run_command',
          status: 'completed',
          rawOutput: { output: 'bg\n' },
        });
        notifyUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Background task finished.' },
        });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 11300, size: 1048576 });
      }, 250);
      activeBgTimers.add(bgTimer);
      return;
    }

    if (text === 'BACKGROUND_TASK_MULTI_STEP') {
      // Mirrors the real agy acp v1.5.14 reactive wakeup captured on PA-184:
      // 1) session/prompt resolves while background command is still running
      // 2) background command finishes -> long silent LLM gap (>500ms) ->
      //    usage_update + follow-up tool_call + tool_call_update(completed)
      // 3) second silent LLM gap (>500ms) -> agent_message_chunk + usage_update
      const gapMs = Number(process.env.AGY_FIXTURE_REACTIVE_GAP_MS ?? '650');
      const bgCallId = `call_bg_multi_${turnCounter}`;
      const step2CallId = `call_step2_multi_${turnCounter}`;
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: bgCallId,
        name: 'run_command',
        rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 500 },
        status: 'in_progress',
        kind: 'execute',
        title: 'pnpm test',
      });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'waiting for tests' },
      });
      notifyUpdate({ sessionUpdate: 'usage_update', used: 20000, size: 1048576 });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15 } },
      });
      const scheduleBg = (fn, delay) => {
        const timer = setTimeout(() => {
          activeBgTimers.delete(timer);
          fn();
        }, delay);
        activeBgTimers.add(timer);
      };
      scheduleBg(() => {
        notifyUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: bgCallId,
          name: 'run_command',
          status: 'completed',
          rawOutput: { output: 'ok\n' },
        });
        // Silent LLM inference gap #1 (exceeds old 500ms idleFlushTimer).
        scheduleBg(() => {
          notifyUpdate({ sessionUpdate: 'usage_update', used: 21000, size: 1048576 });
          scheduleBg(() => {
            notifyUpdate({
              sessionUpdate: 'tool_call',
              toolCallId: step2CallId,
              name: 'run_command',
              rawInput: { CommandLine: 'git commit' },
              status: 'in_progress',
              kind: 'execute',
              title: 'git commit',
            });
            scheduleBg(() => {
              notifyUpdate({
                sessionUpdate: 'tool_call_update',
                toolCallId: step2CallId,
                name: 'run_command',
                status: 'completed',
                rawOutput: { output: 'committed\n' },
              });
              // Silent LLM inference gap #2.
              scheduleBg(() => {
                notifyUpdate({
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'All reactive steps done.' },
                });
                notifyUpdate({ sessionUpdate: 'usage_update', used: 22000, size: 1048576 });
              }, gapMs);
            }, 30);
          }, 15);
        }, gapMs);
      }, 150);
      return;
    }

    if (text === 'BACKGROUND_TASK_LEGACY') {
      // Simulates an older agy build that emits agent_message_chunk without usage_update.
      const toolCallId = `call_bg_legacy_${turnCounter}`;
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        rawInput: { CommandLine: 'echo legacy' },
        status: 'in_progress',
        kind: 'execute',
        title: 'echo legacy',
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 5 } },
      });
      const bgTimer = setTimeout(() => {
        activeBgTimers.delete(bgTimer);
        notifyUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          name: 'run_command',
          status: 'completed',
          rawOutput: { output: 'legacy\n' },
        });
        notifyUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Legacy reactive reply.' },
        });
      }, 120);
      activeBgTimers.add(bgTimer);
      return;
    }

    if (text === 'BACKGROUND_SCHEDULE') {
      // Non-execute background tool (`schedule` has ACP kind: "other").
      const toolCallId = `call_sched_${turnCounter}`;
      notifyUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'schedule',
        rawInput: { DurationSeconds: 1, Prompt: 'timer fired' },
        status: 'in_progress',
        kind: 'other',
        title: 'Run schedule',
      });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'waiting on timer' },
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
      });
      const bgTimer = setTimeout(() => {
        activeBgTimers.delete(bgTimer);
        notifyUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          name: 'schedule',
          status: 'completed',
          rawOutput: { output: 'timer fired' },
        });
        notifyUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Timer completed.' },
        });
        notifyUpdate({ sessionUpdate: 'usage_update', used: 12000, size: 1048576 });
      }, 180);
      activeBgTimers.add(bgTimer);
      return;
    }

    if (text === 'REPORT_MODE') {
      notifyUpdate({ sessionUpdate: 'usage_update', used: 650117, size: 1048576 });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `mode=${currentMode}` },
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } },
      });
      return;
    }

    if (text === 'SERVER_MODE_CHANGE') {
      currentMode = 'accept-edits';
      notifyUpdate({ sessionUpdate: 'current_mode_update', currentModeId: currentMode });
      notifyUpdate({ sessionUpdate: 'usage_update', used: 120000, size: 1048576 });
      notifyUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'switched mode' },
      });
      send({
        jsonrpc: '2.0',
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 5 } },
      });
      return;
    }

    // Default turn: thought + tool_call + tool_call_update + usage_update + text chunks + per-turn usage.
    notifyUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking about it' },
    });
    notifyUpdate({
      sessionUpdate: 'usage_update',
      used: 50000 * turnCounter,
      size: 1048576,
    });
    const callId = `call_${turnCounter}`;
    notifyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      name: 'run_command',
      rawInput: { CommandLine: 'echo hi' },
      status: 'in_progress',
      kind: 'execute',
      title: 'echo hi',
    });
    notifyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      name: 'run_command',
      status: 'completed',
      rawOutput: { output: 'hi\n' },
    });
    const replyText = `echo: ${text} model=${currentModel}`;
    notifyUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: replyText },
    });
    send({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 100 + turnCounter,
          outputTokens: 25,
          cachedReadTokens: 40,
          cachedWriteTokens: 0,
        },
      },
    });
  }
}
