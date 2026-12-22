import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client';
import {
  MCP_DEPTH_HEADER,
  MCP_MAX_LIVE_SESSIONS_PER_CLIENT,
  MCP_MODERN_PROTOCOL_VERSIONS,
  MCP_SESSION_RESOURCE_PREFIX,
  MCP_TOKEN_PREFIX_LENGTH,
  MCP_TOKEN_SCHEME_PREFIX,
  NOTES_MCP_TOOL_NAMES,
  type AgentEvent,
  type McpScope,
  type PermissionRequestEvent,
} from '@pocketagent/protocol';
import type { StructuredLikeSession } from '../src/sessions/manager.js';
import { isAllowedProvisionRoute, MCP_TOOLS } from '../src/mcp-server/tools.js';
import { INTERNAL_CALL_HEADER } from '../src/mcp-server/internal-api.js';
import { authHeaders, createTestApp, TEST_TOKEN, waitFor, type TestApp } from './helpers.js';

/**
 * PA-118: PocketAgent as an MCP server.
 *
 * The suite is shaped like `hub-credentials.test.ts` because the riskiest part
 * is the same: a new credential, and a new path outside `/api/` that the gate
 * has to name explicitly. After that come the properties the ticket's review
 * settled — an MCP caller can see an approval and can never answer one; a wait
 * times out but a turn never does; work is owned, capped and depth-limited.
 *
 * Everything goes through the SDKs' real clients over a real socket, because
 * Streamable HTTP's session header and SSE responses cannot be exercised
 * through `app.inject()`. The endpoint is dual-era, so every behavioural block
 * runs twice: once as a **legacy** client (the v1 SDK, `initialize` handshake,
 * a session) and once as a **modern** one (the v2 SDK pinned to 2026-07-28 —
 * no handshake, per-request `_meta`). A tool that worked in one era and not
 * the other is exactly the regression this shape exists to catch.
 */

type Era = 'legacy' | 'modern';
const ERAS: readonly Era[] = ['legacy', 'modern'];
/** The era `connect()` uses unless told otherwise; set per describe block below. */
let ERA: Era = 'legacy';

/** The surface both SDKs' clients share, as far as these tests use it. */
interface AnyClient {
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{ isError?: boolean; content: unknown }>;
  listTools(): Promise<{ tools: { name: string }[] }>;
  listResources(): Promise<{ resources: { uri: string }[] }>;
  listResourceTemplates(): Promise<{ resourceTemplates: unknown[] }>;
  readResource(params: { uri: string }): Promise<{ contents: unknown[] }>;
  listPrompts(): Promise<{ prompts: { name: string }[] }>;
  getPrompt(params: { name: string; arguments?: Record<string, string> }): Promise<{ messages: { content: unknown }[] }>;
  close(): Promise<void>;
}

const prompts: unknown[] = [];

// A Claude SDK that starts, reports a session id, and then stays open — so a
// session exists and is "running", and a test drives its turns by hand.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: unknown }) => {
    prompts.push(prompt);
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: `conv-${prompts.length}` };
        await new Promise(() => {});
      },
      interrupt: async () => {},
      setPermissionMode: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setModel: async () => {},
      applyFlagSettings: async () => {},
    };
  },
}));

let t: TestApp;
let baseUrl: string;
let logLines: string[];
const clients: AnyClient[] = [];

function sseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const llm = vi.fn(async (_input?: string | URL | Request) =>
  sseResponse([JSON.stringify({ choices: [{ delta: { content: 'Pocket reply.' } }] })]),
);

beforeEach(async () => {
  logLines = [];
  const loggerStream = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  t = await createTestApp(
    { LOG_LEVEL: 'info', MAX_SESSIONS: '20' },
    undefined,
    undefined,
    undefined,
    llm as unknown as typeof fetch,
    undefined,
    undefined,
    loggerStream,
  );
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  await t.cleanup();
  ERA = 'legacy';
});

/** Run a block once per protocol era. */
function describeEachEra(name: string, body: (era: Era) => void): void {
  for (const era of ERAS) {
    describe(`${name} [${era}]`, () => {
      beforeEach(() => {
        ERA = era;
      });
      body(era);
    });
  }
}

async function mint(scopes: McpScope[] = ['read', 'sessions', 'planner'], label = 'ci-agent') {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/mcp/tokens',
    headers: authHeaders(t.cookie),
    payload: { label, scopes },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { client: { id: string; tokenPrefix: string; scopes: McpScope[] }; token: string };
}

async function connect(
  token: string,
  opts: { path?: string; headers?: Record<string, string>; era?: Era } = {},
): Promise<AnyClient> {
  const url = new URL(`${baseUrl}${opts.path ?? '/mcp'}`);
  const requestInit = { headers: { authorization: `Bearer ${token}`, ...(opts.headers ?? {}) } };
  if ((opts.era ?? ERA) === 'modern') {
    const client = new ModernClient(
      { name: 'test-client', version: '2.0.0' },
      { versionNegotiation: { mode: { pin: MCP_MODERN_PROTOCOL_VERSIONS[0]! } } },
    );
    await client.connect(new ModernTransport(url, { requestInit }));
    expect(client.getProtocolEra()).toBe('modern');
    clients.push(client as unknown as AnyClient);
    return client as unknown as AnyClient;
  }
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
  clients.push(client);
  return client as unknown as AnyClient;
}

async function call(client: AnyClient, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
  return { isError: result.isError === true, text, data: result.isError ? null : JSON.parse(text) };
}

function liveSession(id: string): StructuredLikeSession {
  const session = t.context.sessions.get(id);
  if (!session || session.transport !== 'structured') throw new Error(`no live structured session ${id}`);
  return session as StructuredLikeSession;
}

/** Put an event in the session's replay buffer and emit it, as a backend does. */
function emitEvent(session: StructuredLikeSession, event: AgentEvent): void {
  const { seq } = session.buffer.append(event);
  session.emit('event', seq, event);
}

function completeTurn(session: StructuredLikeSession, text: string): void {
  emitEvent(session, { kind: 'text', id: `t-${Date.now()}`, text });
  emitEvent(session, {
    kind: 'turn_complete',
    stopReason: 'end_turn',
    isError: false,
    numTurns: 1,
    durationMs: 1200,
    costUsd: 0.01,
    inputTokens: 10,
    outputTokens: 20,
  } as AgentEvent);
}

const initializeBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } },
};

describe('MCP endpoint authentication', () => {
  it('refuses /mcp with no credential, and never serves the SPA shell there', async () => {
    for (const url of ['/mcp', '/api/mcp']) {
      const res = await t.app.inject({ method: 'POST', url, payload: initializeBody });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toContain('Bearer');
      expect(res.json().error.code).toBe('unauthorized');
    }
  });

  it('gates /mcp by exact match: neighbouring paths are still the public shell', async () => {
    for (const url of ['/mcpx', '/mcp/x']) {
      const res = await t.app.inject({ method: 'GET', url });
      expect(res.statusCode).not.toBe(401);
    }
  });

  it('accepts neither the master token, nor a cookie session, on /mcp', async () => {
    const master = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      payload: initializeBody,
    });
    expect(master.statusCode).toBe(401);
    const cookie = await t.app.inject({ method: 'POST', url: '/mcp', headers: authHeaders(t.cookie), payload: initializeBody });
    expect(cookie.statusCode).toBe(401);
  });

  it('accepts an MCP token on the MCP endpoint only — never on the REST API', async () => {
    const { token } = await mint();
    const client = await connect(token);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);

    const rest = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(rest.statusCode).toBe(401);
  });

  it('reaches the /api/mcp alias the same way', async () => {
    const { token } = await mint();
    const client = await connect(token, { path: '/api/mcp' });
    expect((await call(client, 'get_host_info')).data.client.label).toBe('ci-agent');
  });

  it('shows a minted token once, and only its prefix afterwards', async () => {
    const { token, client } = await mint();
    expect(token.startsWith(MCP_TOKEN_SCHEME_PREFIX)).toBe(true);
    expect(client.tokenPrefix).toBe(token.slice(0, MCP_TOKEN_PREFIX_LENGTH));
    const list = await t.app.inject({ method: 'GET', url: '/api/mcp/tokens', headers: authHeaders(t.cookie) });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(token);
    expect(list.json().path).toBe('/mcp');
    // And the stored form is a digest: nothing in the table is the token.
    const rows = t.db.prepare('SELECT * FROM mcp_client_tokens').all();
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it('cannot mint tokens without a session', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/mcp/tokens', payload: { label: 'x', scopes: ['read'] } });
    expect(res.statusCode).toBe(401);
  });

  it('ignores the internal-call header on a real network request', async () => {
    // Only `app.inject()` may use it; from a socket it is just a header.
    const res = await fetch(`${baseUrl}/api/projects`, { headers: { [INTERNAL_CALL_HEADER]: 'anything-at-all' } });
    expect(res.status).toBe(401);
  });

  it('revokes immediately: the open MCP session stops working on its next call', async () => {
    const { token, client: summary } = await mint();
    const client = await connect(token);
    expect((await call(client, 'list_workspaces')).isError).toBe(false);

    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/mcp/tokens/${summary.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(del.statusCode).toBe(204);
    await expect(client.callTool({ name: 'list_workspaces', arguments: {} })).rejects.toThrow();

    const fresh = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}` },
      payload: initializeBody,
    });
    expect(fresh.statusCode).toBe(401);
  });

  it('will not hand another principal’s MCP session to a different token', async () => {
    const a = await mint(['read'], 'a');
    const b = await mint(['read'], 'b');
    const client = await connect(a.token);
    await client.listTools();
    const sessionId = (client.transport as StreamableHTTPClientTransport).sessionId!;
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${b.token}`,
        'mcp-session-id': sessionId,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(404);
  });
});

describeEachEra('MCP scopes', () => {
  it('lists only the tools a token’s scopes allow', async () => {
    const { token } = await mint(['read']);
    const names = (await (await connect(token)).listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('list_sessions');
    expect(names).not.toContain('start_session');
    expect(names).not.toContain('create_pocket_chat');
    expect(names).not.toContain('add_workspace');
    expect(names).not.toContain('create_webhook');
    expect(names).not.toContain('update_webhook');
  });

  it('offers admin tools only to an admin token, and those go through the route (and its audit line)', async () => {
    const { token } = await mint(['read', 'admin'], 'admin-bot');
    const client = await connect(token);
    const res = await call(client, 'create_worktree', { cwd: '/definitely/not/a/project', branchMode: 'current' });
    expect(res.isError).toBe(true);
    const add = await call(client, 'list_workspaces');
    expect(add.isError).toBe(false);

    // PA-227: create_webhook creates via POST /api/webhooks, returns the one-time secret (and token for bearer),
    // and refuses skipPermissions or client-supplied secret inputs.
    const created = await call(client, 'create_webhook', {
      webhook: {
        name: 'MCP Jira Hook',
        slug: 'mcp-jira-hook',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'jira', filter: { projectKeys: ['PA'] } },
      },
    });
    expect(created.isError, created.text).toBe(false);
    expect(created.data.webhook).toMatchObject({
      name: 'MCP Jira Hook',
      slug: 'mcp-jira-hook',
      type: 'jira',
      skipPermissionsEnabled: false,
    });
    expect(typeof created.data.secret).toBe('string');
    expect((created.data.secret as string).length).toBeGreaterThanOrEqual(32);
    expect(created.data.token).toBeUndefined();
    const auditLogs = logLines
      .map((line) => {
        try {
          return JSON.parse(line) as { level?: number; by?: string; msg?: string; slug?: string };
        } catch {
          return {};
        }
      })
      .filter((entry) => entry.level === 40 && entry.by === 'mcp:admin-bot');
    expect(auditLogs).toContainEqual(expect.objectContaining({ msg: 'webhook created', slug: 'mcp-jira-hook' }));

    const bamboo = await call(client, 'create_webhook', {
      webhook: {
        name: 'MCP Bamboo Hook',
        slug: 'mcp-bamboo-hook',
        authMode: 'bearer',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'bamboo', filter: {} },
      },
    });
    expect(bamboo.isError, bamboo.text).toBe(false);
    expect(typeof bamboo.data.secret).toBe('string');
    expect(typeof bamboo.data.token).toBe('string');

    const badSkip = await call(client, 'create_webhook', {
      webhook: {
        name: 'Bad Skip',
        cwd: t.projectDir,
        agent: 'claude',
        skipPermissions: true,
        config: { type: 'jira', filter: {} },
      },
    });
    expect(badSkip.isError).toBe(true);
    expect(badSkip.text).toContain('skipPermissions');

    const badSecret = await call(client, 'create_webhook', {
      webhook: {
        name: 'Bad Secret',
        cwd: t.projectDir,
        agent: 'claude',
        secret: 'whsec_client',
        config: { type: 'jira', filter: {} },
      },
    });
    expect(badSecret.isError).toBe(true);
    expect(badSecret.text).toContain('secret');
  });
});

describe('the tool catalog', () => {
  it('never offers to answer an approval, skip permissions, force a queue, run a command, or write notes', () => {
    const bannedToolNames =
      /write|edit|save|delete_note|create_note|update_note|rename_note|move_note|append_note|patch_note|put_note|create_.*annotation|update_.*annotation|delete_.*annotation|remove_.*annotation|patch_.*annotation|put_.*annotation|delete_file|rmdir|mkdir|approve|deny|decision|resolve_permission|exec|bash|shell|install|restart/i;
    const bannedFieldNames = /write|approve|skipPermissions|skipToolApprovals|argv/i;
    const bannedExactFields = new Set([
      'skipPermissions',
      'skipPermissionsEnabled',
      'force',
      'decision',
      'argv',
      'args',
      'command',
      'executable',
      'skipToolApprovals',
      'skipToolApprovalsEnabled',
      'baseVersion',
    ]);
    const allowedNotesTools = new Set<string>(NOTES_MCP_TOOL_NAMES);

    for (const tool of MCP_TOOLS) {
      if (tool.name !== 'edit_image') {
        expect(tool.name).not.toMatch(bannedToolNames);
      }
      // PA-192 / PA-193 / PA-284 / PA-329: every note/vault/backlink/annotation/learning tool on `/mcp` must stay strictly read-only under scope `read`.
      if (/note|vault|backlink|annotation|learning/i.test(tool.name)) {
        expect(allowedNotesTools.has(tool.name)).toBe(true);
        expect(tool.scope).toBe('read');
        expect(tool.readOnly).toBe(true);
        expect(tool.destructive).not.toBe(true);
      }
      for (const key of Object.keys(tool.input)) {
        expect(bannedExactFields.has(key), `banned field ${key} on ${tool.name}`).toBe(false);
        expect(key, `banned field pattern ${key} on ${tool.name}`).not.toMatch(bannedFieldNames);
      }
    }

    // PA-329: both Knowledge Studio MCP tools exist in NOTES_MCP_TOOL_NAMES and are strictly read-only.
    for (const name of ['get_vault_health', 'get_learning_progress'] as const) {
      expect(NOTES_MCP_TOOL_NAMES).toContain(name);
      const tool = MCP_TOOLS.find((item) => item.name === name);
      expect(tool, `expected MCP tool ${name}`).toBeDefined();
      expect(tool!.scope).toBe('read');
      expect(tool!.readOnly).toBe(true);
      expect(tool!.destructive).not.toBe(true);
    }

    // PA-331: `fetch_vault_feeds` performs outbound HTTP fetches and MUST stay off `/mcp`.
    expect(NOTES_MCP_TOOL_NAMES).not.toContain('fetch_vault_feeds');
    expect(MCP_TOOLS.some((item) => item.name === 'fetch_vault_feeds')).toBe(false);

    // PA-192 / PA-193 / PA-284 / PA-329 / PA-331: `provision_request` must never allow mutating notes, annotations, learning mastery, feed scout routes, or doc-workspaces either.
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const m = method === 'PUT' ? 'POST' : method;
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/note')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/annotations')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/annotations/01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/rename')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/rename/preview')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/changes/c1/undo')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/capture')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/clip')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/feeds/fetch')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/feeds/test')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/knowledge/scaffold')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/learning/mastery')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/voice/transcribe')).toBe(false);
      expect(isAllowedProvisionRoute(m, '/api/doc-workspaces/v1')).toBe(false);
    }
  });
});

describeEachEra('driving coding agents', () => {
  it('refuses an agent without a structured transport', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const res = await call(client, 'start_session', { cwd: t.projectDir, agent: 'test-agent', prompt: 'hi' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/structured/);
  });

  it('refuses a directory outside every project folder', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const res = await call(client, 'start_session', { cwd: '/', agent: 'claude', prompt: 'hi' });
    expect(res.isError).toBe(true);
  });

  it('starts a session, records who started it, and returns the final answer once the turn completes', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const started = await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'Write tests.' });
    expect(started.isError, started.text).toBe(false);
    expect(started.data.state).toBe('running');
    const id = started.data.sessionId as string;

    const got = await call(client, 'get_session', { sessionId: id });
    expect(got.data.session.startedByMcpClient).toBe('ci-agent');

    const waiting = call(client, 'wait_for_turn', { sessionId: id, timeoutSeconds: 30 });
    await new Promise((r) => setTimeout(r, 100));
    completeTurn(liveSession(id), 'All tests pass.');
    const result = await waiting;
    expect(result.data.state).toBe('complete');
    expect(result.data.finalText).toBe('All tests pass.');
    expect(result.data.durationMs).toBe(1200);

    // The home screen badges it.
    const projects = (await t.app.inject({ method: 'GET', url: '/api/projects', headers: authHeaders(t.cookie) })).json();
    const chats = projects.projects.flatMap((p: { chats: { sessionId: string; mcpClient?: string }[] }) => p.chats);
    expect(chats.find((c: { sessionId: string }) => c.sessionId === id)?.mcpClient).toBe('ci-agent');
  });

  it('reports a pending approval, cannot answer it, and leaves it pending after the wait times out', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const id = (await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'rm things' })).data
      .sessionId as string;
    const session = liveSession(id);
    const pending: PermissionRequestEvent = {
      kind: 'permission_request',
      id: 'perm-1',
      toolName: 'Bash',
      input: { command: 'rm -rf build' },
      title: 'Run rm -rf build',
      displayName: null,
      filePath: null,
      reason: null,
      canAllowForSession: true,
      questions: null,
    } as PermissionRequestEvent;
    vi.spyOn(session, 'pendingPermissions').mockReturnValue([pending]);
    const resolve = vi.spyOn(session, 'resolvePermission');

    const result = await call(client, 'wait_for_turn', { sessionId: id, timeoutSeconds: 1 });
    expect(result.data.state).toBe('awaiting_approval');
    expect(result.data.pendingApprovals[0].toolName).toBe('Bash');
    expect(result.data.note).toMatch(/cannot approve/);
    // No decay: nothing answered it, and it is still there.
    expect(resolve).not.toHaveBeenCalled();
    expect(session.pendingPermissions()).toHaveLength(1);
  });

  it('times out the wait, never the turn', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const id = (await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'long task' })).data
      .sessionId as string;
    const result = await call(client, 'wait_for_turn', { sessionId: id, timeoutSeconds: 0 });
    expect(result.data.state).toBe('still_running');
    expect(t.context.sessions.find(id)?.status).toBe('running');
  });

  it('lets only the starting client stop or interrupt a session', async () => {
    const a = await mint(['read', 'sessions'], 'a');
    const b = await mint(['read', 'sessions'], 'b');
    const clientA = await connect(a.token);
    const clientB = await connect(b.token);
    const id = (await call(clientA, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'x' })).data
      .sessionId as string;

    const denied = await call(clientB, 'stop_session', { sessionId: id });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/not started by this MCP client/);
    expect((await call(clientB, 'interrupt_session', { sessionId: id })).isError).toBe(true);

    // But prompting a session someone else is using is allowed (decided on PA-118).
    expect((await call(clientB, 'send_prompt', { sessionId: id, prompt: 'and this' })).isError).toBe(false);

    expect((await call(clientA, 'stop_session', { sessionId: id })).isError).toBe(false);
  });

  it('caps the live sessions one client may hold', async () => {
    const { token } = await mint();
    const client = await connect(token);
    for (let i = 0; i < MCP_MAX_LIVE_SESSIONS_PER_CLIENT; i++) {
      const dir = `${t.workspaceRoot}/p${i}`;
      (await import('node:fs')).mkdirSync(dir);
      expect((await call(client, 'start_session', { cwd: dir, agent: 'claude', prompt: 'x' })).isError).toBe(false);
    }
    const over = await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'one more' });
    expect(over.isError).toBe(true);
    expect(over.text).toMatch(/live sessions/);
  });

  it('refuses to start work too many PocketAgent hops deep', async () => {
    const { token } = await mint();
    const client = await connect(token, { headers: { [MCP_DEPTH_HEADER]: '3' } });
    const res = await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'loop' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/hops deep/);
  });

  it('queues a prompt behind another session mid-turn in the same tree', async () => {
    const human = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'human',
    });
    expect((human as StructuredLikeSession).prompt('busy work')).toBe(true);
    const { token } = await mint();
    const client = await connect(token);
    const started = await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'mine' });
    expect(started.data.state).toBe('queued');
    expect(started.data.queuePosition).toBe(1);
  });

  it('creates and reuses an explicit branchName worktree (and still mints when only branchBase is given)', async () => {
    const repoDir = path.join(t.workspaceRoot, `git-repo-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const { token } = await mint();
    const client = await connect(token);

    // Explicit branchName creates the exact branch & worktree path.
    const first = await call(client, 'start_session', {
      cwd: repoDir,
      agent: 'claude',
      prompt: 'first ticket',
      worktree: 'new-branch',
      branchName: 'feature/model-support',
    });
    expect(first.isError, first.text).toBe(false);
    const expectedCwd = path.join(fs.realpathSync(repoDir), '.worktrees', 'feature-model-support');
    expect(first.data.cwd).toBe(expectedCwd);
    expect(first.data.state).toBe('running');
    expect(
      execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: expectedCwd, encoding: 'utf8' }).trim(),
    ).toBe('feature/model-support');

    // A second session with the same branchName reuses that worktree and queues behind the active turn.
    const second = await call(client, 'start_session', {
      cwd: repoDir,
      agent: 'claude',
      prompt: 'second ticket in same component',
      worktree: 'new-branch',
      branchName: 'feature/model-support',
    });
    expect(second.isError, second.text).toBe(false);
    expect(second.data.cwd).toBe(expectedCwd);
    expect(second.data.state).toBe('queued');
    expect(second.data.queuePosition).toBe(1);

    // Without branchName, branchBase still mints a fresh unique worktree.
    const minted = await call(client, 'start_session', {
      cwd: repoDir,
      agent: 'claude',
      prompt: 'independent ticket',
      worktree: 'new-branch',
      branchBase: 'triage-xy-1',
    });
    expect(minted.isError, minted.text).toBe(false);
    expect(String(minted.data.cwd)).toMatch(/\.worktrees\/triage-xy-1-\d{8}-\d{4}-[0-9a-f]{6}$/);

    // Invalid branch names are refused without creating a worktree (use a fresh
    // client so the per-client live-session cap cannot mask the branch check).
    const validationClient = await connect((await mint(['read', 'sessions'], 'branch-validator')).token);
    for (const bad of ['-flag', '@', 'feature/..', 'bad branch', '   ']) {
      const res = await call(validationClient, 'start_session', {
        cwd: repoDir,
        agent: 'claude',
        prompt: 'nope',
        worktree: 'new-branch',
        branchName: bad,
      });
      expect(res.isError, `expected ${JSON.stringify(bad)} to be rejected`).toBe(true);
      expect(res.text, `expected invalid branch error for ${JSON.stringify(bad)}`).toMatch(/not a valid branch name/i);
    }
  });
});

describeEachEra('driving Pocket Agents', () => {
  it('runs a Pocket Agent task and returns its reply, without pre-approving its tools', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://api.example.com' },
    });
    const workspace = t.context.plannerWorkspaces.list()[0]!;
    const { token } = await mint();
    const client = await connect(token);
    const created = await call(client, 'create_pocket_chat', { workspaceId: workspace.id, modelId: 'gpt-4o-mini' });
    expect(created.isError, created.text).toBe(false);
    const chatId = created.data.chatId as string;
    expect(t.context.plannerChats.get(chatId)?.skipToolApprovalsEnabled).toBe(false);
    expect(t.context.plannerChats.get(chatId)?.mcpClient).toBe('ci-agent');

    const reply = await call(client, 'send_pocket_message', { chatId, message: 'Summarise.', timeoutSeconds: 20 });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.data.state).toBe('complete');
    expect(reply.data.finalText).toBe('Pocket reply.');
  });
});

describeEachEra('attachments (PA-137)', () => {
  const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

  it('offers upload_attachment to a sessions-only and a planner-only token, and not to read-only', async () => {
    for (const [scopes, offered] of [
      [['read'], false],
      [['sessions'], true],
      [['planner'], true],
    ] as const) {
      const { token } = await mint([...scopes], `scoped-${scopes.join('-')}`);
      const client = await connect(token);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names.includes('upload_attachment')).toBe(offered);
    }
  });

  it('attaches an uploaded file to run_coding_task: it lands in the cwd and the prompt names it', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const up = await call(client, 'upload_attachment', { name: '../spec.md', mediaType: 'text/markdown', dataBase64: b64('# spec') });
    expect(up.isError, up.text).toBe(false);
    expect(up.data).toMatchObject({ name: 'spec.md', size: 6, mediaType: 'text/markdown', expiresInSeconds: 3600 });
    // Staged only: nothing in the project yet.
    expect(fs.existsSync(path.join(t.projectDir, '.pocketagent'))).toBe(false);

    const started = await call(client, 'start_session', {
      cwd: t.projectDir,
      agent: 'claude',
      prompt: 'Implement the spec.',
      attachments: [up.data.attachmentId],
    });
    expect(started.isError, started.text).toBe(false);
    const sent = await waitForPromptText(started.data.sessionId as string);
    expect(sent).toMatch(/^Implement the spec\.\n\n\[Attached file saved to: \.pocketagent\/attachments\/spec_\d{8}-\d{6}_[0-9a-f]{4}\.md\]$/);
    const rel = sent.split('[Attached file saved to: ')[1]!.slice(0, -1);
    expect(fs.readFileSync(path.join(t.projectDir, rel), 'utf8')).toBe('# spec');

    // Single-use: the same id again refuses the whole call and starts nothing.
    const again = await call(client, 'run_coding_task', {
      cwd: t.projectDir,
      agent: 'claude',
      prompt: 'Again.',
      attachments: [up.data.attachmentId],
      timeoutSeconds: 0,
    });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/no longer available/);
  });

  it('a token cannot use another client\'s attachment id', async () => {
    const a = await connect((await mint(undefined, 'client-a')).token);
    const b = await connect((await mint(undefined, 'client-b')).token);
    const up = await call(a, 'upload_attachment', { name: 'secret.txt', dataBase64: b64('mine') });
    expect(up.isError, up.text).toBe(false);
    const stolen = await call(b, 'start_session', {
      cwd: t.projectDir,
      agent: 'claude',
      prompt: 'Read it.',
      attachments: [up.data.attachmentId],
    });
    expect(stolen.isError).toBe(true);
    expect(stolen.text).toMatch(/no longer available/);
    expect(t.context.sessions.list().length).toBe(0);
    // Still there for its owner.
    expect(t.context.attachmentStaging.size()).toBe(1);
  });

  it('attaches a file to run_pocket_task: it lands in the agent\'s uploads and the model is shown it', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://api.example.com' },
    });
    // run_pocket_task takes no model: the chat starts on the last one used.
    const { writePlannerLastModelId } = await import('../src/planner/store.js');
    writePlannerLastModelId(t.db, 'gpt-4o-mini');
    const workspace = t.context.plannerWorkspaces.list()[0]!;
    const client = await connect((await mint()).token);
    const up = await call(client, 'upload_attachment', { name: 'data.csv', mediaType: 'text/csv', dataBase64: b64('a,b\n1,2\n') });
    const before = llm.mock.calls.length;
    const reply = await call(client, 'run_pocket_task', {
      workspaceId: workspace.id,
      message: 'Total column b.',
      attachments: [up.data.attachmentId],
      timeoutSeconds: 20,
    });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.data.state).toBe('complete');
    const body = JSON.parse(String((llm.mock.calls[before] as unknown as [string, RequestInit])[1].body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const user = String(body.messages.filter((m) => m.role === 'user').pop()!.content);
    expect(user).toContain('[Attached file saved to: artifacts/uploads/data_');
    // Small text is inlined, fenced as data.
    expect(user).toMatch(/<<<FILE data\.csv [0-9a-f]{16}>>>\na,b\n1,2\n<<<END [0-9a-f]{16}>>>/);
    expect(fs.readdirSync(path.join(workspace.path, 'artifacts', 'uploads')).some((n) => n.startsWith('data_'))).toBe(true);
  });

  it('refuses a file over the MCP cap, and logs sizes, never names or bytes', async () => {
    const client = await connect((await mint()).token);
    const big = await call(client, 'upload_attachment', {
      name: 'big.bin',
      dataBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64'),
    });
    expect(big.isError).toBe(true);
    const ok = await call(client, 'upload_attachment', { name: 'private-name.txt', dataBase64: b64('the bytes') });
    expect(ok.isError).toBe(false);
    const logs = logLines.join('');
    expect(logs).toContain('mcp client staged an attachment');
    expect(logs).not.toContain('private-name');
    expect(logs).not.toContain(b64('the bytes'));
  });
});

/** The text of the user prompt a session's own event stream recorded. */
async function waitForPromptText(sessionId: string): Promise<string> {
  let text = '';
  await waitFor(() => {
    const replay = liveSession(sessionId).buffer.replayAfter(0);
    const prompt = replay.events.map((e) => e.event).find((e) => e.kind === 'user_prompt');
    text = prompt && prompt.kind === 'user_prompt' ? prompt.text : '';
    return text.length > 0;
  });
  return text;
}

describeEachEra('resources and prompts', (era) => {
  it('exposes session transcripts as subscribable resources', async () => {
    const { token } = await mint();
    const client = await connect(token);
    const id = (await call(client, 'start_session', { cwd: t.projectDir, agent: 'claude', prompt: 'x' })).data
      .sessionId as string;
    const uri = `${MCP_SESSION_RESOURCE_PREFIX}${id}`;

    const listed = await client.listResources();
    expect(listed.resources.some((r) => r.uri === uri)).toBe(true);

    const updates: string[] = [];
    if (era === 'legacy') {
      // 2025-era: `resources/subscribe` on the session, notified on its GET stream.
      const legacy = client as unknown as Client;
      legacy.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => {
        updates.push(n.params.uri);
      });
      await legacy.subscribeResource({ uri });
    } else {
      // 2026-07-28: no subscribe method — a `subscriptions/listen` stream that
      // opted in to this URI.
      const modern = client as unknown as ModernClient;
      modern.setNotificationHandler('notifications/resources/updated', (n) => {
        updates.push(n.params.uri);
      });
      await modern.listen({ resourceSubscriptions: [uri] });
    }
    completeTurn(liveSession(id), 'Done here.');
    await waitFor(() => updates.includes(uri));

    const read = await client.readResource({ uri });
    expect((read.contents[0] as { text: string }).text).toContain('Done here.');
  });

  it('offers global skills as prompts', async () => {
    const { token } = await mint(['read']);
    const client = await connect(token);
    const listed = await client.listPrompts();
    const skills = t.context.skills.listGlobalSkills();
    expect(listed.prompts.length).toBe(skills.filter((s) => !t.context.skills.disabledGlobally(s.id)).length);
    const first = listed.prompts[0];
    if (first) {
      const prompt = await client.getPrompt({ name: first.name, arguments: { task: 'the README' } });
      expect((prompt.messages[0]!.content as { text: string }).text).toContain('Task: the README');
    }
  });
});

describeEachEra('auditing', (era) => {
  it('logs each tool call by name and principal, never its arguments', async () => {
    const { token } = await mint();
    const client = await connect(token);
    await call(client, 'list_sessions', { agent: 'very-secret-argument-value' });
    const lines = logLines.filter((l) => l.includes('"mcp tool call"'));
    expect(
      lines.some(
        (l) => l.includes('"tool":"list_sessions"') && l.includes('"mcpClient":"ci-agent"') && l.includes(`"era":"${era}"`),
      ),
    ).toBe(true);
    expect(logLines.join('')).not.toContain('very-secret-argument-value');
  });
});

/**
 * Protocol negotiation. The endpoint is dual-era: a modern client declares its
 * revision on every request and is answered statelessly; a legacy client
 * negotiates once, in `initialize`. These are pinned at the wire level rather
 * than through a client, so a client SDK quietly papering over a server bug
 * cannot make them pass.
 */
describe('protocol negotiation', () => {
  const MODERN = MCP_MODERN_PROTOCOL_VERSIONS[0]!;

  function modernRequest(token: string, method: string, version = MODERN, extraHeaders: Record<string, string> = {}) {
    return fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        'mcp-method': method,
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
          },
        },
      }),
    });
  }

  async function initialize(token: string, protocolVersion: string): Promise<string | undefined> {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion, capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
      }),
    });
    expect(res.status).toBe(200);
    return /"protocolVersion":"([^"]+)"/.exec(await res.text())?.[1];
  }

  it('answers server/discover with the modern revisions it speaks', async () => {
    const { token } = await mint(['read']);
    const res = await modernRequest(token, 'server/discover');
    expect(res.status).toBe(200);
    const body = JSON.parse((await res.text()).replace(/^[\s\S]*?data: /, '').split('\n')[0] ?? '{}');
    const result = body.result ?? body;
    expect(result.supportedVersions).toContain(MODERN);
    expect(result.resultType).toBe('complete');
    expect(result._meta?.['io.modelcontextprotocol/serverInfo']?.name).toBe('pocketagent');
  });

  it('rejects an unknown revision with -32022 naming the supported ones, so a client can retry', async () => {
    const { token } = await mint(['read']);
    const res = await modernRequest(token, 'tools/list', '2099-01-01');
    const body = await res.json();
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.requested).toBe('2099-01-01');
    expect(body.error.data.supported).toContain(MODERN);
  });

  it('enforces the 2026-07-28 request headers (Mcp-Method must match the body)', async () => {
    const { token } = await mint(['read']);
    const res = await modernRequest(token, 'tools/list', MODERN, { 'mcp-method': 'prompts/list' });
    expect(res.status).toBe(400);
  });

  it('negotiates every legacy revision in initialize, and counter-offers the newest for an unknown one', async () => {
    const { token } = await mint(['read']);
    for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      expect(await initialize(token, version)).toBe(version);
    }
    expect(await initialize(token, '1999-01-01')).toBe('2025-11-25');
  });

  it('lets a dual-era client pick: auto-negotiation lands on the modern era, a legacy-only client on 2025', async () => {
    const { token } = await mint(['read']);
    const auto = new ModernClient({ name: 'auto', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await auto.connect(new ModernTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(auto as unknown as AnyClient);
    expect(auto.getProtocolEra()).toBe('modern');
    expect(auto.getNegotiatedProtocolVersion()).toBe(MODERN);
    const hostInfo = await call(auto as unknown as AnyClient, 'get_host_info');
    expect(hostInfo.data.protocol).toEqual({ era: 'modern', version: MODERN });

    const legacy = await connect(token, { era: 'legacy' });
    expect((await call(legacy, 'get_host_info')).data.protocol).toEqual({ era: 'legacy', version: null });
  });

  it('authenticates a modern request in the gate, before the SDK ever sees it', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-protocol-version': MODERN, 'mcp-method': 'server/discover' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it('revokes a modern client immediately too — the next stateless request is refused', async () => {
    const { token, client: summary } = await mint(['read']);
    const client = await connect(token, { era: 'modern' });
    expect((await call(client, 'list_workspaces')).isError).toBe(false);
    await t.app.inject({ method: 'DELETE', url: `/api/mcp/tokens/${summary.id}`, headers: authHeaders(t.cookie) });
    await expect(client.callTool({ name: 'list_workspaces', arguments: {} })).rejects.toThrow();
  });
});

describeEachEra('generate_image MCP tool', () => {
  const samplePng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);

  async function configureImageModel() {
    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        label: 'Local Image Server',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
      },
    });
    expect(provRes.statusCode, provRes.body).toBe(201);
    const prov = provRes.json() as { id: string };

    const modelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: {
        providerId: prov.id,
        modelId: 'z-image-turbo',
        label: 'Z-Image Turbo',
        capabilities: ['image'],
      },
    });
    expect(modelRes.statusCode, modelRes.body).toBe(201);
    const model = modelRes.json() as { id: string };

    const setRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: model.id },
    });
    expect(setRes.statusCode, setRes.body).toBe(200);
  }

  it('requires sessions or planner scope, returns inline MCP image block, saves inside workspace, and refuses outside paths before calling provider', async () => {
    await configureImageModel();

    // Read-only token must not see generate_image.
    const readOnly = await mint(['read'], 'read-only-agent');
    const readClient = await connect(readOnly.token);
    const readTools = (await readClient.listTools()).tools.map((tool) => tool.name);
    expect(readTools).not.toContain('generate_image');

    // Sessions-scoped token sees generate_image.
    const { token } = await mint(['read', 'sessions'], 'coding-agent');
    const client = await connect(token);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain('generate_image');

    let imageApiCalls = 0;
    llm.mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/images/generations')) {
        imageApiCalls += 1;
        return new Response(JSON.stringify({ data: [{ b64_json: samplePng.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: 'Pocket reply.' } }] })]);
    });

    try {
      // 1. Path outside workspace must be refused BEFORE invoking the image API.
      const outsidePath = path.join(os.tmpdir(), `pa-outside-${Date.now()}.png`);
      const badRes = await client.callTool({
        name: 'generate_image',
        arguments: { prompt: 'A red square', outputPath: outsidePath },
      });
      expect(badRes.isError).toBe(true);
      expect(imageApiCalls).toBe(0);

      // 2. Inline image generation (no outputPath) returns text metadata + MCP image block.
      const inlineRes = await client.callTool({
        name: 'generate_image',
        arguments: { prompt: 'Clean dark dashboard UI mockup', aspectRatio: '16:9' },
      });
      expect(inlineRes.isError).toBeFalsy();
      expect(imageApiCalls).toBe(1);
      const inlineBlocks = inlineRes.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
      expect(inlineBlocks).toHaveLength(2);
      expect(inlineBlocks[0]?.type).toBe('text');
      const inlineMeta = JSON.parse(inlineBlocks[0]?.text ?? '{}') as Record<string, unknown>;
      expect(inlineMeta).toMatchObject({
        ok: true,
        modelLabel: 'Z-Image Turbo',
        providerLabel: 'Local Image Server',
        mimeType: 'image/png',
        aspectRatio: '16:9',
      });
      expect(inlineMeta.savedPath).toBeUndefined();
      expect(inlineBlocks[1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: samplePng.toString('base64'),
      });

      // 3. Saving inside the project workspace creates nested dir and writes exact bytes.
      const outPath = path.join(t.projectDir, 'mockups', 'dashboard');
      const savedRes = await client.callTool({
        name: 'generate_image',
        arguments: { prompt: 'Dashboard wireframe', outputPath: outPath },
      });
      expect(savedRes.isError).toBeFalsy();
      expect(imageApiCalls).toBe(2);
      const savedBlocks = savedRes.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
      const savedMeta = JSON.parse(savedBlocks[0]?.text ?? '{}') as Record<string, unknown>;
      const expectedFile = path.join(fs.realpathSync(t.projectDir), 'mockups', 'dashboard.png');
      expect(savedMeta.savedPath).toBe(expectedFile);
      expect(fs.readFileSync(expectedFile).equals(samplePng)).toBe(true);

      // 4. edit_image MCP tool: refuses outside-workspace source BEFORE calling image API,
      //    then edits a workspace image and writes edited bytes to outputPath.
      expect(readTools).not.toContain('edit_image');
      expect(tools).toContain('edit_image');

      let editApiCalls = 0;
      const editedPng = Buffer.from([...samplePng, 0x01, 0x02]);
      llm.mockImplementation(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/images/edits')) {
          editApiCalls += 1;
          return new Response(JSON.stringify({ data: [{ b64_json: editedPng.toString('base64') }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return sseResponse([JSON.stringify({ choices: [{ delta: { content: 'Pocket reply.' } }] })]);
      });

      const badEdit = await client.callTool({
        name: 'edit_image',
        arguments: { imagePath: outsidePath, prompt: 'Change color' },
      });
      expect(badEdit.isError).toBe(true);
      expect(editApiCalls).toBe(0);

      const editOutPath = path.join(t.projectDir, 'mockups', 'dashboard-edited.png');
      const editRes = await client.callTool({
        name: 'edit_image',
        arguments: {
          imagePath: expectedFile,
          prompt: 'Change background to dark slate',
          outputPath: editOutPath,
        },
      });
      expect(editRes.isError).toBeFalsy();
      expect(editApiCalls).toBe(1);
      const editBlocks = editRes.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
      expect(editBlocks).toHaveLength(2);
      const editMeta = JSON.parse(editBlocks[0]?.text ?? '{}') as Record<string, unknown>;
      expect(editMeta.savedPath).toBe(path.join(fs.realpathSync(t.projectDir), 'mockups', 'dashboard-edited.png'));
      expect(editBlocks[1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: editedPng.toString('base64'),
      });
      expect(fs.readFileSync(String(editMeta.savedPath)).equals(editedPng)).toBe(true);
    } finally {
      llm.mockImplementation(async () =>
        sseResponse([JSON.stringify({ choices: [{ delta: { content: 'Pocket reply.' } }] })]),
      );
    }
  });
});
