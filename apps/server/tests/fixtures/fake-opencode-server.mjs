#!/usr/bin/env node
// A stand-in for `opencode serve` used by opencode-session.test.ts and
// sessions.test.ts. Real opencode needs a working model provider — network
// access this sandbox doesn't reliably have — so this fixture implements just
// enough of the documented HTTP + SSE contract (both v1 and v2) to exercise
// OpencodeServerManager/OpencodeSession end to end:
// session create, prompt + SSE-delivered response, a real permission
// round trip (gated on an actual reply, not just echoed back), interrupt/abort, and
// session.error / session.execution.failed.
import http from 'node:http';
import crypto from 'node:crypto';

const isV2 = process.env.OPENCODE_FIXTURE_VERSION === 'v2';
const FAKE_PASSWORD = 'fake-token';

let nextId = 1;
let nextMsgId = 1;
const sessions = new Map(); // id -> { directory, title, messages: Array<{id, role, text}>, revert: { messageID, files } | null, share: { url } | null }
const recordedRequests = []; // { method, path, query, body }
const sseClients = new Set();
const pendingAborts = new Map(); // sessionID -> AbortController-ish flag object
const activeTurns = new Map(); // sessionID -> boolean
const pendingPermissions = new Map(); // permissionID -> { sessionID, payload }
const repliedWaiters = new Map(); // permissionID -> resolve()

function ensureSessionRecord(sessionID) {
  let rec = sessions.get(sessionID);
  if (!rec) {
    rec = { directory: '', title: '', messages: [], revert: null, share: null };
    sessions.set(sessionID, rec);
  }
  return rec;
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}

function broadcast(type, payloadData) {
  const id = `evt_${crypto.randomUUID()}`;
  const msg = isV2
    ? { id, type, data: payloadData }
    : { id, type, properties: payloadData };
  const payload = `data: ${JSON.stringify(msg)}\n\n`;
  for (const client of sseClients) client.write(payload);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/** Simulates one assistant turn: a tool call, optionally gated on a real permission reply, then text + idle. */
async function runTurn(sessionID, text) {
  const flag = { aborted: false };
  pendingAborts.set(sessionID, flag);
  activeTurns.set(sessionID, true);

  try {
    if (text === 'FAIL') {
      await new Promise((r) => setTimeout(r, 20));
      if (flag.aborted) return;
      if (isV2) {
        broadcast('session.execution.failed', { sessionID, error: { message: 'simulated failure' } });
      } else {
        broadcast('session.error', { sessionID, error: { name: 'UnknownError', data: { message: 'simulated failure' } } });
      }
      return;
    }

    const toolPartId = `prt_tool_${crypto.randomUUID()}`;
    if (isV2) {
      broadcast('session.tool.called', {
        id: toolPartId,
        sessionID,
        name: 'bash',
        input: { command: 'echo hi' },
      });
    } else {
      broadcast('message.part.updated', {
        sessionID,
        part: { id: toolPartId, sessionID, messageID: 'msg_a', type: 'tool', callID: toolPartId, tool: 'bash', state: { status: 'running', input: { command: 'echo hi' } } },
      });
    }
    await new Promise((r) => setTimeout(r, 10));
    if (flag.aborted) return;

    if (text === 'NEEDS_PERMISSION') {
      const permissionId = `per_${crypto.randomUUID()}`;
      const payload = isV2
        ? {
            id: permissionId,
            sessionID,
            action: 'bash',
            title: 'Allow running echo hi?',
            message: 'Allow running echo hi?',
            metadata: { command: 'echo hi' },
          }
        : {
            id: permissionId,
            type: 'bash',
            sessionID,
            messageID: 'msg_a',
            callID: toolPartId,
            title: 'Allow running echo hi?',
            metadata: { command: 'echo hi' },
            time: { created: Date.now() },
          };
      pendingPermissions.set(permissionId, { sessionID, payload });
      broadcast(isV2 ? 'permission.asked' : 'permission.updated', payload);
      // Real gating: wait for an actual reply, not a timer.
      await new Promise((resolve) => repliedWaiters.set(permissionId, resolve));
      pendingPermissions.delete(permissionId);
      if (flag.aborted) return;
    }

    if (text === 'DELAYED_TOOL') {
      await new Promise((r) => setTimeout(r, 350));
      if (flag.aborted) return;
    }

    if (text === 'SLOW') {
      await new Promise((r) => setTimeout(r, 5000));
      if (flag.aborted) return;
    }

    const rec = ensureSessionRecord(sessionID);
    if (text === 'DELAYED_TOOL' || text === 'NEEDS_PERMISSION') {
      rec.messages.push({ id: `msg_a_${nextMsgId++}`, role: 'assistant', text: `echo: ${text}` });
    }

    if (isV2) {
      broadcast('session.tool.success', {
        id: toolPartId,
        sessionID,
        content: 'hi\n',
      });

      const textPartId = `prt_text_${crypto.randomUUID()}`;
      broadcast('session.text.ended', {
        id: textPartId,
        sessionID,
        text: `echo: ${text}`,
      });

      broadcast('session.usage.updated', {
        sessionID,
        cost: 0.01,
        tokens: { input: 10, output: 5 },
      });

      broadcast('session.execution.succeeded', {
        sessionID,
      });
    } else {
      broadcast('message.part.updated', {
        sessionID,
        part: { id: toolPartId, sessionID, messageID: 'msg_a', type: 'tool', callID: toolPartId, tool: 'bash', state: { status: 'completed', input: { command: 'echo hi' }, output: 'hi\n', title: 'echo hi', metadata: {}, time: { start: 0, end: 1 } } },
      });

      const textPartId = `prt_text_${crypto.randomUUID()}`;
      broadcast('message.part.updated', {
        sessionID,
        part: { id: textPartId, sessionID, messageID: 'msg_a', type: 'text', text: `echo: ${text}`, time: { start: 0, end: 1 } },
      });

      broadcast('message.updated', {
        sessionID,
        info: {
          id: 'msg_a', sessionID, role: 'assistant', parentID: 'msg_u', modelID: 'test', providerID: 'test', mode: 'build',
          path: { cwd: sessions.get(sessionID)?.directory ?? '', root: '' },
          cost: 0.01, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: Date.now(), completed: Date.now() },
        },
      });

      broadcast('session.idle', { sessionID });
    }
  } finally {
    activeTurns.set(sessionID, false);
    pendingAborts.delete(sessionID);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (isV2) {
    const auth = req.headers['authorization'];
    const expected = 'Basic ' + Buffer.from(`opencode:${FAKE_PASSWORD}`).toString('base64');
    if (auth !== expected) {
      return send(res, 401, { error: 'Unauthorized' });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { healthy: true });
  }

  // Test inspection hook (records every non-SSE, non-test HTTP call)
  if (req.method === 'GET' && url.pathname === '/__test/requests') {
    return send(res, 200, { requests: recordedRequests });
  }

  // Commands
  if (req.method === 'GET' && (url.pathname === '/command' || url.pathname === '/api/command')) {
    const list = [
      {
        name: 'init',
        description: 'guided AGENTS.md setup',
        source: 'command',
        template: 'Create or update `AGENTS.md` for this repository...',
        hints: ['$ARGUMENTS'],
      },
      {
        name: 'review',
        description: 'review changes [commit|branch|pr], defaults to uncommitted',
        source: 'command',
        template: 'You are a code reviewer...',
        subtask: true,
        hints: ['$ARGUMENTS'],
      },
    ];
    if (url.pathname === '/api/command') {
      return send(res, 200, { data: list });
    }
    return send(res, 200, list);
  }

  // Events SSE
  if (req.method === 'GET' && (url.pathname === '/event' || url.pathname === '/api/event')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    if (url.pathname === '/event') {
      res.write(`data: ${JSON.stringify({ id: 'evt_init', type: 'server.connected', properties: {} })}\n\n`);
    }
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // Create session
  if (req.method === 'POST' && url.pathname === '/session') {
    const body = await readBody(req);
    const id = `ses_test${nextId++}`;
    const directory = url.searchParams.get('directory') ?? '';
    sessions.set(id, { directory, title: body.title ?? '', messages: [], revert: null, share: null });
    const info = { id, projectID: 'global', directory, title: body.title ?? '', version: 'test', time: { created: Date.now(), updated: Date.now() } };
    broadcast('session.created', { sessionID: id, info });
    return send(res, 200, info);
  }
  if (req.method === 'POST' && url.pathname === '/api/session') {
    const body = await readBody(req);
    const id = `ses_test${nextId++}`;
    const directory = body.location?.directory ?? '';
    sessions.set(id, { directory, title: body.title ?? '', messages: [], revert: null, share: null });
    const info = { id, projectID: 'global', directory, title: body.title ?? '', version: 'test', time: { created: Date.now(), updated: Date.now() } };
    broadcast('session.created', { sessionID: id, info });
    return send(res, 200, { data: info });
  }

  // Active sessions & pending permissions (PA-291 reattach state reconciliation, v1 & v2)
  if (req.method === 'GET' && url.pathname === '/api/session/active') {
    const data = {};
    for (const [sid, active] of activeTurns) {
      if (active) data[sid] = { running: true };
    }
    return send(res, 200, { data });
  }
  if (req.method === 'GET' && url.pathname === '/session/status') {
    const data = {};
    for (const [sid, active] of activeTurns) {
      data[sid] = { type: active ? 'busy' : 'idle' };
    }
    return send(res, 200, data);
  }
  if (req.method === 'GET' && url.pathname === '/permission') {
    return send(
      res,
      200,
      [...pendingPermissions.values()].map((p) => p.payload),
    );
  }
  const listPermsV2Match = /^\/api\/session\/([^/]+)\/permission$/.exec(url.pathname);
  if (req.method === 'GET' && listPermsV2Match) {
    const sessionID = listPermsV2Match[1];
    return send(res, 200, {
      data: [...pendingPermissions.values()]
        .filter((p) => p.sessionID === sessionID)
        .map((p) => p.payload),
    });
  }

  // Get session info (used by /undo and /redo to check staged revert state)
  const getSessionV1Match = /^\/session\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'GET' && getSessionV1Match) {
    const sessionID = getSessionV1Match[1];
    const rec = ensureSessionRecord(sessionID);
    recordedRequests.push({ method: 'GET', path: url.pathname, query: url.search, body: null });
    return send(res, 200, {
      id: sessionID,
      directory: rec.directory,
      title: rec.title,
      ...(rec.revert ? { revert: rec.revert } : {}),
      ...(rec.share ? { share: rec.share } : {}),
    });
  }
  const getSessionV2Match = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'GET' && getSessionV2Match) {
    const sessionID = getSessionV2Match[1];
    const rec = ensureSessionRecord(sessionID);
    recordedRequests.push({ method: 'GET', path: url.pathname, query: url.search, body: null });
    return send(res, 200, {
      data: {
        id: sessionID,
        location: { directory: rec.directory },
        title: rec.title,
        ...(rec.revert ? { revert: rec.revert } : {}),
      },
    });
  }

  // Prompt (async / v2 prompt)
  const promptV1Match = /^\/session\/([^/]+)\/prompt_async$/.exec(url.pathname);
  if (req.method === 'POST' && promptV1Match) {
    const sessionID = promptV1Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    const text = body.parts?.find((p) => p.type === 'text')?.text ?? '';
    const rec = ensureSessionRecord(sessionID);
    rec.messages.push({ id: `msg_u_${nextMsgId++}`, role: 'user', text });
    if (text !== 'DELAYED_TOOL' && text !== 'NEEDS_PERMISSION') {
      rec.messages.push({ id: `msg_a_${nextMsgId++}`, role: 'assistant', text: `echo: ${text}` });
    }
    res.writeHead(204);
    res.end();
    void runTurn(sessionID, text);
    return;
  }
  const promptV2Match = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
  if (req.method === 'POST' && promptV2Match) {
    const sessionID = promptV2Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    const text = body.text ?? '';
    const rec = ensureSessionRecord(sessionID);
    rec.messages.push({ id: `msg_u_${nextMsgId++}`, role: 'user', text });
    if (text !== 'DELAYED_TOOL' && text !== 'NEEDS_PERMISSION') {
      rec.messages.push({ id: `msg_a_${nextMsgId++}`, role: 'assistant', text: `echo: ${text}` });
    }
    res.writeHead(204);
    res.end();
    void runTurn(sessionID, text);
    return;
  }

  // Command
  const commandV1Match = /^\/session\/([^/]+)\/command$/.exec(url.pathname);
  if (req.method === 'POST' && commandV1Match) {
    const sessionID = commandV1Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    await runTurn(sessionID, `/${body.command} ${body.arguments ?? ''}`.trim());
    return send(res, 200, { info: { id: 'msg_a', sessionID, role: 'assistant' }, parts: [] });
  }
  const commandV2Match = /^\/api\/session\/([^/]+)\/command$/.exec(url.pathname);
  if (req.method === 'POST' && commandV2Match) {
    const sessionID = commandV2Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    await runTurn(sessionID, `/${body.name} ${body.text ?? ''}`.trim());
    return send(res, 200, { data: { info: { id: 'msg_a', sessionID, role: 'assistant' }, parts: [] } });
  }

  // PA-235 Built-in routes (v1)
  const initV1Match = /^\/session\/([^/]+)\/init$/.exec(url.pathname);
  if (req.method === 'POST' && initV1Match) {
    const sessionID = initV1Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    void runTurn(sessionID, '[v1 init]');
    return send(res, 200, true);
  }
  const summarizeV1Match = /^\/session\/([^/]+)\/summarize$/.exec(url.pathname);
  if (req.method === 'POST' && summarizeV1Match) {
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    return send(res, 200, true);
  }
  const revertV1Match = /^\/session\/([^/]+)\/revert$/.exec(url.pathname);
  if (req.method === 'POST' && revertV1Match) {
    const sessionID = revertV1Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    if (!body.messageID) {
      return send(res, 400, { error: 'messageID required' });
    }
    const rec = ensureSessionRecord(sessionID);
    rec.revert = { messageID: body.messageID };
    return send(res, 200, { id: sessionID, revert: rec.revert });
  }
  const unrevertV1Match = /^\/session\/([^/]+)\/unrevert$/.exec(url.pathname);
  if (req.method === 'POST' && unrevertV1Match) {
    const sessionID = unrevertV1Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    const rec = ensureSessionRecord(sessionID);
    rec.revert = null;
    return send(res, 200, { id: sessionID });
  }
  const shareV1Match = /^\/session\/([^/]+)\/share$/.exec(url.pathname);
  if (req.method === 'POST' && shareV1Match) {
    const sessionID = shareV1Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    const rec = ensureSessionRecord(sessionID);
    rec.share = { url: `https://opencode.example/s/${sessionID}` };
    return send(res, 200, { id: sessionID, share: rec.share });
  }

  // PA-235 Built-in routes (v2 — verified against opencode v2.4.4 /openapi.json)
  const compactV2Match = /^\/api\/session\/([^/]+)\/compact$/.exec(url.pathname);
  if (req.method === 'POST' && compactV2Match) {
    const sessionID = compactV2Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    return send(res, 200, {
      data: {
        id: `msg_compact_${nextMsgId++}`,
        sessionID,
        time: { created: Date.now() },
        type: 'compaction',
        payload: {},
        delivery: 'steer',
      },
    });
  }
  const revertStageV2Match = /^\/api\/session\/([^/]+)\/revert\/stage$/.exec(url.pathname);
  if (req.method === 'POST' && revertStageV2Match) {
    const sessionID = revertStageV2Match[1];
    const body = await readBody(req);
    recordedRequests.push({ method: 'POST', path: url.pathname, query: url.search, body });
    if (!body.messageID) {
      return send(res, 400, { error: 'messageID required' });
    }
    const rec = ensureSessionRecord(sessionID);
    rec.revert = { messageID: body.messageID, files: [{ path: 'README.md' }] };
    return send(res, 200, { data: rec.revert });
  }
  const revertClearV2Match = /^\/api\/session\/([^/]+)\/revert$/.exec(url.pathname);
  if (req.method === 'DELETE' && revertClearV2Match) {
    const sessionID = revertClearV2Match[1];
    recordedRequests.push({ method: 'DELETE', path: url.pathname, query: url.search, body: null });
    const rec = ensureSessionRecord(sessionID);
    rec.revert = null;
    res.writeHead(204);
    res.end();
    return;
  }

  // Messages (History)
  const messageV1Match = /^\/session\/([^/]+)\/message$/.exec(url.pathname);
  if (req.method === 'GET' && messageV1Match) {
    const sessionID = messageV1Match[1];
    const rec = sessions.get(sessionID);
    if (rec && rec.messages.length > 0) {
      return send(
        res,
        200,
        rec.messages.map((m) => ({
          info: { id: m.id, sessionID, role: m.role, time: { created: 0 } },
          parts: [{ id: `prt_${m.id}`, sessionID, messageID: m.id, type: 'text', text: m.text }],
        })),
      );
    }
    if (sessionID === 'ses_existing') {
      return send(res, 200, [
        {
          info: { id: 'msg_hist_u', sessionID, role: 'user', time: { created: 0 } },
          parts: [{ id: 'prt_hist_u', sessionID, messageID: 'msg_hist_u', type: 'text', text: 'what is in this dir?' }],
        },
        {
          info: { id: 'msg_hist_a', sessionID, role: 'assistant', modelID: 'test', providerID: 'test', time: { created: 0, completed: 1 } },
          parts: [
            {
              id: 'prt_hist_tool',
              sessionID,
              messageID: 'msg_hist_a',
              type: 'tool',
              callID: 'prt_hist_tool',
              tool: 'bash',
              state: { status: 'completed', input: { command: 'ls' }, output: 'file.txt\n', title: 'ls', metadata: {}, time: { start: 0, end: 1 } },
            },
            { id: 'prt_hist_text', sessionID, messageID: 'msg_hist_a', type: 'text', text: 'Just file.txt.', time: { start: 1, end: 2 } },
          ],
        },
      ]);
    }
    return send(res, 200, []);
  }
  const messageV2Match = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
  if (req.method === 'GET' && messageV2Match) {
    const sessionID = messageV2Match[1];
    const rec = sessions.get(sessionID);
    if (rec && rec.messages.length > 0) {
      return send(res, 200, {
        data: rec.messages.map((m) =>
          m.role === 'user'
            ? { id: m.id, type: 'user', text: m.text }
            : { id: m.id, type: 'assistant', content: [{ id: `prt_${m.id}`, type: 'text', text: m.text }] },
        ),
      });
    }
    if (sessionID === 'ses_existing') {
      return send(res, 200, {
        data: [
          {
            id: 'msg_hist_u',
            type: 'user',
            text: 'what is in this dir?',
          },
          {
            id: 'msg_hist_a',
            type: 'assistant',
            content: [
              {
                id: 'prt_hist_tool',
                type: 'tool',
                name: 'bash',
                state: {
                  status: 'completed',
                  input: { command: 'ls' },
                  content: 'file.txt\n',
                },
              },
              {
                id: 'prt_hist_text',
                type: 'text',
                text: 'Just file.txt.',
              },
            ],
          },
          {
            id: 'msg_hist_idle',
            type: 'idle',
          },
        ],
      });
    }
    return send(res, 200, { data: [] });
  }

  // Interrupt / abort
  const abortMatch = /^\/session\/([^/]+)\/abort$/.exec(url.pathname);
  if (req.method === 'POST' && abortMatch) {
    const flag = pendingAborts.get(abortMatch[1]);
    if (flag) flag.aborted = true;
    return send(res, 200, true);
  }
  const interruptMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname);
  if (req.method === 'POST' && interruptMatch) {
    const flag = pendingAborts.get(interruptMatch[1]);
    if (flag) flag.aborted = true;
    return send(res, 200, { data: true });
  }

  // Delete
  const deleteV1Match = /^\/session\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'DELETE' && deleteV1Match) {
    sessions.delete(deleteV1Match[1]);
    return send(res, 200, true);
  }
  const deleteV2Match = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'DELETE' && deleteV2Match) {
    sessions.delete(deleteV2Match[1]);
    return send(res, 200, { data: true });
  }

  // Models
  if (req.method === 'GET' && url.pathname === '/api/model') {
    return send(res, 200, {
      location: { directory: url.searchParams.get('location[directory]') ?? '' },
      data: [
        { id: 'deepseek-v4-flash', providerID: 'omniroute', family: 'deepseek', name: 'Deepseek v4 Flash' },
        { id: 'deepseek-v4-pro', providerID: 'omniroute', family: 'deepseek', name: 'Deepseek v4 Pro' },
      ],
    });
  }

  const modelMatch = /^\/api\/session\/([^/]+)\/model$/.exec(url.pathname);
  if (req.method === 'POST' && modelMatch) {
    const body = await readBody(req);
    if (body.model?.providerID === 'FAIL') {
      return send(res, 400, { error: 'InvalidRequestError', message: 'simulated switch failure' });
    }
    res.writeHead(204);
    res.end();
    return;
  }

  // Permissions reply
  const replyV1Match = /^\/permission\/([^/]+)\/reply$/.exec(url.pathname);
  if (req.method === 'POST' && replyV1Match) {
    const permissionID = replyV1Match[1];
    const body = await readBody(req);
    broadcast('permission.replied', { sessionID: '', permissionID, id: permissionID, response: body.reply });
    const waiter = repliedWaiters.get(permissionID);
    if (waiter) {
      repliedWaiters.delete(permissionID);
      waiter();
    }
    return send(res, 200, true);
  }
  const replyV2Match = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(url.pathname);
  if (req.method === 'POST' && replyV2Match) {
    const sessionID = replyV2Match[1];
    const permissionID = replyV2Match[2];
    const body = await readBody(req);
    broadcast('permission.replied', { sessionID, id: permissionID, decision: body.decision, response: body.decision });
    const waiter = repliedWaiters.get(permissionID);
    if (waiter) {
      repliedWaiters.delete(permissionID);
      waiter();
    }
    return send(res, 200, { data: true });
  }

  send(res, 404, { error: 'not_found' });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  /* eslint-disable no-console -- these exact lines are what OpencodeServerManager parses */
  if (isV2) {
    console.log(`server listening on http://127.0.0.1:${port}`);
    console.log(`server password ${FAKE_PASSWORD}`);
  } else {
    console.log(`opencode server listening on http://127.0.0.1:${port}`);
  }
  /* eslint-enable no-console */
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
