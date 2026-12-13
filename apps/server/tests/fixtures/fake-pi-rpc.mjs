#!/usr/bin/env node
// A stand-in for `pi --mode rpc` used by pi-session.test.ts and
// sessions.test.ts. No provider in this environment has working credentials
// for pi — this fixture implements just enough of the documented RPC
// contract (docs/rpc.md and the shipped @earendil-works/pi-ai TypeScript
// declarations, read directly since no live run was possible) to exercise
// PiSession end to end. pi has no approval concept in any mode, so unlike
// the other three fixtures there is nothing to gate here — every prompt just
// runs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function respond(id, success, extra = {}) {
  write({ id, type: 'response', success, ...extra });
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Parse `--session-id <id>` if passed so `get_state` / `new_session` reflect it.
function initialSessionId() {
  const idx = process.argv.indexOf('--session-id');
  if (idx >= 0 && typeof process.argv[idx + 1] === 'string' && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return 'test';
}

const DEEPSEEK_MODEL = {
  id: 'deepseek-v4-flash',
  name: 'DeepSeek V4 Flash',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  provider: 'deepseek',
  reasoning: true,
  input: ['text'],
  cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
  contextWindow: 1000000,
  maxTokens: 384000,
  compat: { thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' } },
};
const OTHER_MODEL = {
  id: 'claude-sonnet-4',
  name: 'Claude Sonnet 4',
  api: 'anthropic-messages',
  provider: 'anthropic',
  reasoning: true,
  input: ['text'],
};

let currentModel = DEEPSEEK_MODEL;
let currentThinkingLevel = 'high';
let currentSessionId = initialSessionId();
let userMessages = 1;
let assistantMessages = 1;
let lastAssistantText =
  process.env.FAKE_PI_LAST_ASSISTANT_TEXT !== undefined
    ? process.env.FAKE_PI_LAST_ASSISTANT_TEXT || null
    : 'Default synthetic assistant reply.';
let aborted = false;
let streaming = false;

async function runTurn(text) {
  aborted = false;
  streaming = true;
  try {
    write({ type: 'agent_start' });
    write({ type: 'turn_start' });
    write({ type: 'message_start', message: { role: 'assistant', content: [] } });

    if (text === 'FAIL') {
      await sleep(10);
      write({
        type: 'message_end',
        message: { role: 'assistant', content: [], usage: { input: 5, output: 1, cost: { total: 0.001 } }, stopReason: 'error' },
      });
      write({ type: 'agent_end', messages: [] });
      write({ type: 'agent_settled' });
      return;
    }

    const toolCallId = `call_${crypto.randomUUID()}`;
    write({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { id: toolCallId, name: 'bash', arguments: { command: 'echo hi' } } },
    });
    write({ type: 'tool_execution_start', toolCallId, toolName: 'bash', args: { command: 'echo hi' } });
    await sleep(10);
    if (aborted) return;

    if (text === 'DELAYED_TOOL') {
      await sleep(350);
      if (aborted) return;
    }

    if (text === 'SLOW') {
      await sleep(5000);
      if (aborted) return;
    }

    write({
      type: 'tool_execution_end',
      toolCallId,
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi\n' }] },
      isError: false,
    });

    write({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 1 } });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: `echo: ${text}` } });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: `echo: ${text}` } });

    userMessages++;
    assistantMessages++;
    lastAssistantText = `echo: ${text}`;

    write({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `echo: ${text}` }],
        usage: { input: 10, output: 5, cost: { total: 0.002 } },
        stopReason: 'stop',
      },
    });
    write({ type: 'turn_end', message: {}, toolResults: [] });
    write({ type: 'agent_end', messages: [] });
    write({ type: 'agent_settled' });
  } finally {
    streaming = false;
  }
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
  }
});

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (process.env.FAKE_PI_RPC_LOG) {
    fs.appendFileSync(
      process.env.FAKE_PI_RPC_LOG,
      JSON.stringify({ id: msg.id, type: msg.type }) + '\n',
      'utf8',
    );
  }

  if (msg.type === 'prompt') {
    if (process.env.FAKE_PI_PROMPT_LOG) {
      fs.appendFileSync(process.env.FAKE_PI_PROMPT_LOG, `${msg.message}\n`, 'utf8');
    }
    respond(msg.id, true, { command: 'prompt' });
    void runTurn(msg.message);
    return;
  }
  if (msg.type === 'abort') {
    aborted = true;
    respond(msg.id, true, { command: 'abort' });
    return;
  }
  if (msg.type === 'get_commands') {
    // Shape captured live against the real, installed CLI (v0.84.1) — note
    // the real server nests `sourceInfo: {path, source, scope, origin}`
    // rather than the flat `location`/`path` docs/rpc.md documents; this
    // fixture matches what was actually observed on the wire.
    respond(msg.id, true, {
      command: 'get_commands',
      data: {
        commands: [
          {
            name: 'session-name',
            description: 'Set or clear session name',
            source: 'extension',
            sourceInfo: { path: '/home/user/.pi/agent/extensions/session.ts', source: 'file', scope: 'user', origin: 'top-level' },
          },
          { name: 'skill:brave-search', description: 'Web search via Brave API', source: 'skill' },
        ],
      },
    });
    return;
  }
  // Shapes below match live probes against the real, installed CLI
  // (v0.84.1 and v1.8.0): `get_available_models`/`get_state`/`get_session_stats`/
  // `get_available_thinking_levels`/`set_model`/`set_thinking_level`/`compact`/
  // `new_session`/`export_html`/`get_last_assistant_text`.
  if (msg.type === 'get_available_models') {
    respond(msg.id, true, { command: 'get_available_models', data: { models: [DEEPSEEK_MODEL, OTHER_MODEL] } });
    return;
  }
  if (msg.type === 'get_state') {
    respond(msg.id, true, {
      command: 'get_state',
      data: {
        model: currentModel,
        thinkingLevel: currentThinkingLevel,
        isStreaming: streaming,
        isCompacting: false,
        steeringMode: 'one-at-a-time',
        followUpMode: 'one-at-a-time',
        sessionFile: `/tmp/fake-pi/${currentSessionId}.jsonl`,
        sessionId: currentSessionId,
        autoCompactionEnabled: true,
        messageCount: userMessages + assistantMessages,
        pendingMessageCount: 0,
      },
    });
    return;
  }
  if (msg.type === 'get_session_stats') {
    respond(msg.id, true, {
      command: 'get_session_stats',
      data: {
        sessionFile: `/tmp/fake-pi/${currentSessionId}.jsonl`,
        sessionId: currentSessionId,
        userMessages,
        assistantMessages,
        toolCalls: 2,
        toolResults: 2,
        totalMessages: userMessages + assistantMessages,
        tokens: {
          input: 1200,
          output: 350,
          cacheRead: 400,
          cacheWrite: 50,
          total: 2000,
        },
        cost: 0.0125,
        contextUsage: {
          tokens: 2000,
          contextWindow: 1000000,
          percent: 0.2,
        },
      },
    });
    return;
  }
  if (msg.type === 'get_available_thinking_levels') {
    respond(msg.id, true, {
      command: 'get_available_thinking_levels',
      data: {
        levels: currentModel.reasoning ? ['off', 'minimal', 'low', 'medium', 'high', 'max'] : ['off'],
      },
    });
    return;
  }
  if (msg.type === 'get_messages') {
    // A canned prior conversation for `PiSession.fetchHistory` — one full
    // turn (user prompt, a tool call and its result, a final answer) — so a
    // resumed session's own history-reconstruction can be exercised end to
    // end without a real provider. Shapes match docs/rpc.md's `AgentMessage`.
    respond(msg.id, true, {
      command: 'get_messages',
      data: {
        messages: [
          { role: 'user', content: 'what is in this dir?' },
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call_hist_1', name: 'bash', arguments: { command: 'ls' } }],
          },
          { role: 'toolResult', toolCallId: 'call_hist_1', toolName: 'bash', content: [{ type: 'text', text: 'file.txt\n' }], isError: false },
          { role: 'assistant', content: [{ type: 'text', text: 'Just file.txt.' }] },
        ],
      },
    });
    return;
  }
  if (msg.type === 'set_model') {
    if (msg.provider === 'FAIL') {
      respond(msg.id, false, { command: 'set_model', error: `Model not found: ${msg.provider}/${msg.modelId}` });
      return;
    }
    if (msg.provider === DEEPSEEK_MODEL.provider && msg.modelId === DEEPSEEK_MODEL.id) {
      currentModel = DEEPSEEK_MODEL;
    } else if (msg.provider === OTHER_MODEL.provider && msg.modelId === OTHER_MODEL.id) {
      currentModel = OTHER_MODEL;
    } else {
      currentModel = { ...OTHER_MODEL, provider: msg.provider, id: msg.modelId, name: msg.modelId };
    }
    respond(msg.id, true, { command: 'set_model', data: currentModel });
    return;
  }
  if (msg.type === 'set_thinking_level') {
    if (msg.level === 'FAIL') {
      respond(msg.id, false, { command: 'set_thinking_level', error: 'Unsupported thinking level' });
      return;
    }
    currentThinkingLevel = msg.level;
    respond(msg.id, true, { command: 'set_thinking_level' });
    return;
  }
  if (msg.type === 'compact') {
    write({ type: 'compaction_start', reason: 'manual' });
    if (msg.customInstructions === 'FAIL') {
      write({
        type: 'compaction_end',
        reason: 'manual',
        aborted: false,
        willRetry: false,
        errorMessage: 'Compaction failed: Nothing to compact (session too small)',
      });
      respond(msg.id, false, { command: 'compact', error: 'Nothing to compact (session too small)' });
      return;
    }
    const summary = msg.customInstructions
      ? `Compacted summary (${msg.customInstructions}).`
      : 'Compacted conversation summary.';
    write({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false });
    respond(msg.id, true, {
      command: 'compact',
      data: {
        summary,
        firstKeptEntryId: 'entry_1',
        tokensBefore: 42000,
        estimatedTokensAfter: 9500,
      },
    });
    return;
  }
  if (msg.type === 'new_session') {
    if (process.env.FAKE_PI_CANCEL_NEW_SESSION === '1') {
      respond(msg.id, true, { command: 'new_session', data: { cancelled: true } });
      return;
    }
    currentSessionId = crypto.randomUUID();
    userMessages = 0;
    assistantMessages = 0;
    lastAssistantText = null;
    respond(msg.id, true, { command: 'new_session', data: { cancelled: false } });
    return;
  }
  if (msg.type === 'export_html') {
    if (process.env.FAKE_PI_EXPORT_EMPTY === '1') {
      respond(msg.id, false, {
        command: 'export_html',
        error: 'Nothing to export yet - start a conversation first',
      });
      return;
    }
    const outPath = msg.outputPath || path.join(process.cwd(), 'pi-export.html');
    fs.writeFileSync(
      outPath,
      `<!DOCTYPE html><html><head><title>pi session ${currentSessionId}</title></head><body><h1>Exported pi session</h1></body></html>\n`,
      'utf8',
    );
    respond(msg.id, true, { command: 'export_html', data: { path: outPath } });
    return;
  }
  if (msg.type === 'get_last_assistant_text') {
    respond(msg.id, true, {
      command: 'get_last_assistant_text',
      data: { text: lastAssistantText },
    });
    return;
  }

  respond(msg.id, true, { command: msg.type, data: {} });
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
