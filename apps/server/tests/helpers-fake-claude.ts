import fs from 'node:fs';
import path from 'node:path';

/**
 * PA-290: Generates an executable fake `claude` CLI speaking the exact
 * `@anthropic-ai/claude-agent-sdk` NDJSON stream-json protocol.
 *
 * Used by CI tests (SDK handshake pin, real `pa-holder` reattach, mixed mode,
 * replay/dedupe, re-raised approvals, background tasks, MCP token survival,
 * exit-while-detached, interrupt/model/mode/slash commands) and by
 * `pnpm demo:session-holder` when `PA_DEMO_REAL_CLAUDE` is not set.
 */
export function writeFakeClaudeCli(dir: string, filename = 'fake-claude.mjs'): string {
  const scriptPath = path.join(dir, filename);
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const recordFile = process.env.FAKE_CLAUDE_RECORD_FILE || null;

let sessionId = crypto.randomUUID();
let currentModel = 'claude-sonnet-4-6';
let currentMode = 'default';
let mcpServers = {};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--resume=')) sessionId = a.slice('--resume='.length) || sessionId;
  else if (a === '--resume' && argv[i + 1]) sessionId = argv[++i];
  else if (a === '--model' && argv[i + 1]) currentModel = argv[++i];
  else if (a === '--permission-mode' && argv[i + 1]) currentMode = argv[++i];
  else if (a === '--mcp-config' && argv[i + 1]) {
    try {
      const parsed = JSON.parse(argv[++i]);
      if (parsed && typeof parsed === 'object' && parsed.mcpServers) {
        mcpServers = parsed.mcpServers;
      }
    } catch {}
  }
}

const startupRequests = [];
let seenFirstUserPrompt = false;
let initEmitted = false;
let remembered = '';
let activeTimer = null;
let bgTimer = null;
let pendingApproval = null;

function record(event) {
  if (!recordFile) return;
  try {
    fs.appendFileSync(recordFile, JSON.stringify({ ...event, pid: process.pid, ts: Date.now() }) + '\\n');
  } catch {}
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function ensureSystemInit() {
  if (initEmitted) return;
  initEmitted = true;
  send({
    type: 'system',
    subtype: 'init',
    uuid: crypto.randomUUID(),
    session_id: sessionId,
    cwd: process.cwd(),
    model: currentModel,
    permissionMode: currentMode,
    tools: ['Bash', 'Read', 'Write'],
  });
}

function emitTextTurn(text, opts = {}) {
  const msgUuid = opts.uuid || crypto.randomUUID();
  const msgId = 'msg_' + crypto.randomBytes(6).toString('hex');
  send({
    type: 'system',
    subtype: 'session_state_changed',
    state: 'running',
    uuid: crypto.randomUUID(),
    session_id: sessionId,
  });

  // Emit partial stream_events (includePartialMessages: true)
  const half = Math.max(1, Math.floor(text.length / 2));
  const chunks = text.length > 1 ? [text.slice(0, half), text.slice(half)] : [text];
  for (const chunk of chunks) {
    send({
      type: 'stream_event',
      uuid: crypto.randomUUID(),
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: chunk },
      },
    });
  }

  const assistantMsg = {
    type: 'assistant',
    uuid: msgUuid,
    session_id: sessionId,
    message: {
      id: msgId,
      role: 'assistant',
      model: currentModel,
      content: [{ type: 'text', text }],
    },
  };
  send(assistantMsg);
  if (opts.duplicateUuid) {
    // Emit the exact same message uuid twice to exercise uuid deduplication.
    send(assistantMsg);
  }

  if (!opts.skipResult) {
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 12,
      total_cost_usd: 0.001,
      usage: { input_tokens: 10, output_tokens: 10 },
      stop_reason: opts.stopReason || 'end_turn',
      uuid: crypto.randomUUID(),
      session_id: sessionId,
    });
    send({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
      uuid: crypto.randomUUID(),
      session_id: sessionId,
    });
  }
}

function extractUserText(msg) {
  const content = msg?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\\n');
  }
  return '';
}

async function handleMcpCall(serverName) {
  const cfg = mcpServers[serverName];
  if (!cfg || !cfg.url) {
    emitTextTurn('MCP_ERROR:not_configured:' + serverName);
    return;
  }
  try {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(cfg.headers || {}),
    };
    const initRes = await fetch(cfg.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fake-claude', version: '1.0.0' },
        },
      }),
    });
    if (!initRes.ok) {
      emitTextTurn('MCP_STATUS:' + initRes.status + ':0');
      return;
    }
    const mcpSessionId = initRes.headers.get('mcp-session-id');
    const listHeaders = { ...headers, ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}) };
    const listRes = await fetch(cfg.url, {
      method: 'POST',
      headers: listHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const bodyText = await listRes.text();
    let toolCount = 0;
    const jsonLines = bodyText
      .split('\\n')
      .map((l) => (l.startsWith('data: ') ? l.slice(6) : l))
      .filter((l) => l.trim().startsWith('{'));
    for (const jl of jsonLines) {
      try {
        const parsed = JSON.parse(jl);
        if (Array.isArray(parsed?.result?.tools)) {
          toolCount = parsed.result.tools.length;
        }
      } catch {}
    }
    emitTextTurn('MCP_STATUS:' + listRes.status + ':' + toolCount);
  } catch (err) {
    emitTextTurn('MCP_ERROR:' + (err instanceof Error ? err.message : String(err)));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.type === 'control_request') {
    const reqId = msg.request_id;
    const req = msg.request || {};
    const subtype = req.subtype;
    if (!seenFirstUserPrompt) {
      startupRequests.push(subtype);
      record({ kind: 'startup_control_request', subtype, request_id: reqId });
    } else {
      record({ kind: 'control_request', subtype, request_id: reqId });
    }

    if (subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            commands: [
              { name: 'status', description: 'Show session status', argumentHint: '' },
              { name: 'mcp', description: 'Show MCP servers', argumentHint: '' },
            ],
            models: [
              { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Sonnet' },
              { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: 'Haiku' },
            ],
            account: { email: 'holder-test@example.com' },
            output_style: 'default',
            available_output_styles: ['default'],
            pid: process.pid,
          },
        },
      });
      return;
    }

    if (subtype === 'interrupt') {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: {} },
      });
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        duration_ms: 5,
        stop_reason: 'interrupted',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      send({
        type: 'system',
        subtype: 'session_state_changed',
        state: 'idle',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      return;
    }

    if (subtype === 'set_permission_mode') {
      currentMode = typeof req.mode === 'string' ? req.mode : currentMode;
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: {} },
      });
      return;
    }

    if (subtype === 'set_model') {
      currentModel = typeof req.model === 'string' ? req.model : currentModel;
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: {} },
      });
      return;
    }

    if (subtype === 'mcp_status') {
      const list = Object.keys(mcpServers).map((name) => ({ name, status: 'connected' }));
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: { mcpServers: list } },
      });
      return;
    }

    if (subtype === 'stop_task') {
      if (bgTimer) {
        clearTimeout(bgTimer);
        bgTimer = null;
      }
      send({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: {} },
      });
      return;
    }

    // Default ack for apply_flag_settings / other controls
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: reqId, response: {} },
    });
    return;
  }

  if (msg.type === 'control_response' && pendingApproval) {
    const resp = msg.response || {};
    if (resp.request_id === pendingApproval.requestId) {
      const approval = pendingApproval;
      pendingApproval = null;
      const behavior = resp.response?.behavior;
      if (behavior === 'allow') {
        try {
          fs.writeFileSync(approval.filePath, approval.content, 'utf8');
        } catch {}
        send({
          type: 'user',
          uuid: crypto.randomUUID(),
          session_id: sessionId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: approval.toolUseId, content: 'Wrote ' + approval.filePath }],
          },
        });
        emitTextTurn('WRITE_APPROVED:' + path.basename(approval.filePath) + ':PID=' + process.pid);
      } else {
        send({
          type: 'user',
          uuid: crypto.randomUUID(),
          session_id: sessionId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: approval.toolUseId, content: 'Denied', is_error: true }],
          },
        });
        emitTextTurn('WRITE_DENIED:PID=' + process.pid);
      }
    }
    return;
  }

  if (msg.type === 'user') {
    seenFirstUserPrompt = true;
    const text = extractUserText(msg).trim();
    record({ kind: 'user_prompt', text });
    ensureSystemInit();

    if (text.startsWith('remember:')) {
      remembered = text.slice('remember:'.length).trim();
      emitTextTurn('REMEMBERED:' + remembered + ':PID=' + process.pid);
      return;
    }

    if (text === 'recall') {
      emitTextTurn(
        'RECALLED:' + remembered + ':PID=' + process.pid + ':MODEL=' + currentModel + ':MODE=' + currentMode,
      );
      return;
    }

    if (text === 'duplicate-uuid') {
      emitTextTurn('DEDUPED_ONCE', { duplicateUuid: true });
      return;
    }

    if (text.startsWith('slow-tool:')) {
      const parts = text.split(':');
      const delayMs = Number(parts[1] || '400');
      const marker = parts[2] || 'DONE';
      const toolUseId = 'tu_' + crypto.randomBytes(4).toString('hex');
      send({
        type: 'system',
        subtype: 'session_state_changed',
        state: 'running',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      send({
        type: 'assistant',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
        message: {
          id: 'msg_' + crypto.randomBytes(4).toString('hex'),
          role: 'assistant',
          model: currentModel,
          content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'sleep ' + delayMs } }],
        },
      });
      activeTimer = setTimeout(() => {
        activeTimer = null;
        send({
          type: 'user',
          uuid: crypto.randomUUID(),
          session_id: sessionId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'TOOL_OUTPUT:' + marker }],
          },
        });
        emitTextTurn('TOOL_DONE:' + marker + ':PID=' + process.pid);
      }, delayMs);
      return;
    }

    if (text.startsWith('need-approval:')) {
      const relFile = text.slice('need-approval:'.length).trim() || 'approved.txt';
      const filePath = path.isAbsolute(relFile) ? relFile : path.join(process.cwd(), relFile);
      const toolUseId = 'tu_' + crypto.randomBytes(4).toString('hex');
      const requestId = 'cli_perm_' + crypto.randomBytes(4).toString('hex');
      send({
        type: 'system',
        subtype: 'session_state_changed',
        state: 'requires_action',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      send({
        type: 'assistant',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
        message: {
          id: 'msg_' + crypto.randomBytes(4).toString('hex'),
          role: 'assistant',
          model: currentModel,
          content: [
            {
              type: 'tool_use',
              id: toolUseId,
              name: 'Write',
              input: { file_path: filePath, content: 'APPROVED_BY_HUMAN' },
            },
          ],
        },
      });
      pendingApproval = { requestId, toolUseId, filePath, content: 'APPROVED_BY_HUMAN' };
      send({
        type: 'control_request',
        request_id: requestId,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Write',
          input: { file_path: filePath, content: 'APPROVED_BY_HUMAN' },
          tool_use_id: toolUseId,
          decision_reason: 'Write file inside workspace',
        },
      });
      return;
    }

    if (text.startsWith('bg-task:')) {
      const delayMs = Number(text.slice('bg-task:'.length) || '400');
      send({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'bg1', task_type: 'bash', description: 'npm run dev' }],
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      emitTextTurn('BG_STARTED:PID=' + process.pid);
      bgTimer = setTimeout(() => {
        bgTimer = null;
        send({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [],
          uuid: crypto.randomUUID(),
          session_id: sessionId,
        });
      }, delayMs);
      return;
    }

    if (text.startsWith('exit-after:')) {
      const parts = text.split(':');
      const delayMs = Number(parts[1] || '150');
      const code = Number(parts[2] || '0');
      setTimeout(() => {
        emitTextTurn('EXITING_WHILE_DETACHED:CODE=' + code, { skipResult: code !== 0 });
        setTimeout(() => process.exit(code), 30);
      }, delayMs);
      return;
    }

    if (text.startsWith('call-mcp:')) {
      const serverName = text.slice('call-mcp:'.length).trim();
      void handleMcpCall(serverName);
      return;
    }

    emitTextTurn('ECHO:' + text + ':PID=' + process.pid);
  }
});

rl.on('close', () => {
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}
