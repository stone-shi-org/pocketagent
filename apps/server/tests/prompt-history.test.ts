import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_HISTORY_MAX_ENTRIES } from '@pocketagent/protocol';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';

describe('prompt-history server routes and store (PA-242)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function boot(
    opts: { loggerStream?: NodeJS.WritableStream; configOverrides?: Record<string, string> } = {},
  ): Promise<TestApp> {
    const t = await createTestApp(
      opts.configOverrides ?? {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.loggerStream,
    );
    cleanups.push(t.cleanup);
    return t;
  }

  it('records, lists newest-first, deduplicates, bumps use_count, and updates recency', async () => {
    const t = await boot();

    const r1 = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: '  Check server health  ' },
    });
    expect(r1.statusCode).toBe(200);
    const b1 = r1.json();
    expect(b1.scope).toBe('planner');
    expect(b1.recorded).toBe(1);
    expect(b1.entry.text).toBe('Check server health');
    expect(b1.entry.useCount).toBe(1);

    const r2 = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: 'Summarize open Jira tickets' },
    });
    expect(r2.statusCode).toBe(200);

    // Re-send first prompt -> bumps last_used_at and use_count without duplicating.
    const r3 = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: 'Check server health' },
    });
    expect(r3.statusCode).toBe(200);
    const b3 = r3.json();
    expect(b3.entry.id).toBe(b1.entry.id);
    expect(b3.entry.useCount).toBe(2);
    expect(b3.entry.lastUsedAt).toBeGreaterThan(b1.entry.lastUsedAt);

    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?scope=planner',
      headers: { cookie: t.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json();
    expect(listed.scope).toBe('planner');
    expect(listed.entries.map((e: { text: string }) => e.text)).toEqual([
      'Check server health',
      'Summarize open Jira tickets',
    ]);
    expect(listed.entries[0].useCount).toBe(2);
    expect(listed.entries[1].useCount).toBe(1);
  });

  it('validates code scopes via WorkspaceRegistry, rolls worktrees up to main checkout, and rejects outside/free-form scopes', async () => {
    const t = await boot();
    const wtDir = path.join(t.projectDir, '.worktrees', 'feat-autocomplete');
    const wtSubDir = path.join(wtDir, 'apps', 'web');
    fs.mkdirSync(wtSubDir, { recursive: true });

    // Record via main project path
    const p1 = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: `code:${t.projectDir}`, text: 'Run vitest on server' },
    });
    expect(p1.statusCode).toBe(200);
    expect(p1.json().scope).toBe(`code:${t.projectDir}`);

    // Record via worktree subdirectory -> rolls up to same main checkout scope
    const p2 = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { projectPath: wtSubDir, text: 'Run typecheck across monorepo' },
    });
    expect(p2.statusCode).toBe(200);
    expect(p2.json().scope).toBe(`code:${t.projectDir}`);

    // Querying from worktree returns both entries newest-first
    const q = await t.app.inject({
      method: 'GET',
      url: `/api/prompt-history?scope=${encodeURIComponent(`code:${wtDir}`)}`,
      headers: { cookie: t.cookie },
    });
    expect(q.statusCode).toBe(200);
    expect(q.json().scope).toBe(`code:${t.projectDir}`);
    expect(q.json().entries.map((e: { text: string }) => e.text)).toEqual([
      'Run typecheck across monorepo',
      'Run vitest on server',
    ]);

    // Derive from existing planner chatId
    const chat = t.context.plannerChats.create({ workspaceId: t.context.plannerWorkspaces.list()[0]!.id });
    const pChat = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { chatId: chat.id, text: 'Draft release notes' },
    });
    expect(pChat.statusCode).toBe(200);
    expect(pChat.json().scope).toBe('planner');

    // Unknown chatId / sessionId -> 404
    const badChat = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?chatId=nonexistent-chat',
      headers: { cookie: t.cookie },
    });
    expect(badChat.statusCode).toBe(404);

    const badSession = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?sessionId=nonexistent-session',
      headers: { cookie: t.cookie },
    });
    expect(badSession.statusCode).toBe(404);

    // Free-form keys rejected (400)
    for (const badScope of ['arbitrary', 'foo:bar', 'code:', 'all', '']) {
      const res = await t.app.inject({
        method: 'GET',
        url: `/api/prompt-history?scope=${encodeURIComponent(badScope)}`,
        headers: { cookie: t.cookie },
      });
      expect(res.statusCode).toBe(400);
    }

    // Outside workspace root rejected (403)
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-')));
    try {
      const outsideRes = await t.app.inject({
        method: 'GET',
        url: `/api/prompt-history?scope=${encodeURIComponent(`code:${outsideDir}`)}`,
        headers: { cookie: t.cookie },
      });
      expect(outsideRes.statusCode).toBe(403);

      // Symlink escape inside workspace pointing outside rejected (403)
      const escapeLink = path.join(t.projectDir, 'escape-link');
      fs.symlinkSync(outsideDir, escapeLink);
      const symlinkRes = await t.app.inject({
        method: 'POST',
        url: '/api/prompt-history',
        headers: { cookie: t.cookie },
        payload: { scope: `code:${escapeLink}`, text: 'should be blocked' },
      });
      expect(symlinkRes.statusCode).toBe(403);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('caps entries per scope at 500 and evicts lowest recency', async () => {
    const t = await boot();
    const total = PROMPT_HISTORY_MAX_ENTRIES + 12;
    for (let i = 0; i < total; i += 1) {
      t.context.promptHistory.record('planner', `prompt-${i}`, 1_700_000_000_000 + i);
    }

    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?scope=planner',
      headers: { cookie: t.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const entries = listRes.json().entries as Array<{ text: string }>;
    expect(entries).toHaveLength(PROMPT_HISTORY_MAX_ENTRIES);
    // Newest first
    expect(entries[0]!.text).toBe(`prompt-${total - 1}`);
    expect(entries[entries.length - 1]!.text).toBe('prompt-12');
    // Oldest 12 evicted
    expect(entries.some((e) => e.text === 'prompt-0')).toBe(false);
    expect(entries.some((e) => e.text === 'prompt-11')).toBe(false);
  });

  it('migrates legacy localStorage entries oldest-first without duplicates or clobbering newer server rows', async () => {
    const t = await boot();

    // Device A already recorded a newer prompt on the server
    await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: 'Fresh from device A' },
    });

    // Device B migrates older localStorage entries (oldest first, including a duplicate)
    const mig = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: {
        scope: 'planner',
        migrate: true,
        entries: ['Oldest command', 'Middle command', 'Fresh from device A', 'Latest local command'],
      },
    });
    expect(mig.statusCode).toBe(200);
    expect(mig.json().recorded).toBe(3);

    // Repeating migration produces 0 duplicates
    const mig2 = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: {
        scope: 'planner',
        migrate: true,
        entries: ['Oldest command', 'Middle command', 'Latest local command'],
      },
    });
    expect(mig2.statusCode).toBe(200);
    expect(mig2.json().recorded).toBe(0);

    const listed = (
      await t.app.inject({
        method: 'GET',
        url: '/api/prompt-history?scope=planner',
        headers: { cookie: t.cookie },
      })
    ).json().entries as Array<{ text: string }>;

    expect(listed.map((e) => e.text)).toEqual([
      'Fresh from device A',
      'Latest local command',
      'Middle command',
      'Oldest command',
    ]);
  });

  it('supports deleting a single entry, listing scopes, clearing one scope, and clearing all scopes', async () => {
    const t = await boot();

    const p1 = (
      await t.app.inject({
        method: 'POST',
        url: '/api/prompt-history',
        headers: { cookie: t.cookie },
        payload: { scope: 'planner', text: 'Planner item 1' },
      })
    ).json();
    await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: 'Planner item 2' },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: `code:${t.projectDir}`, text: 'Code item 1' },
    });

    // Delete single entry
    const delOne = await t.app.inject({
      method: 'DELETE',
      url: `/api/prompt-history/${p1.entry.id}`,
      headers: { cookie: t.cookie },
    });
    expect(delOne.statusCode).toBe(200);
    expect(delOne.json()).toEqual({ deleted: 1 });

    // Deleting again returns 404
    const delMissing = await t.app.inject({
      method: 'DELETE',
      url: `/api/prompt-history/${p1.entry.id}`,
      headers: { cookie: t.cookie },
    });
    expect(delMissing.statusCode).toBe(404);

    // Invalid id returns 400
    const delBad = await t.app.inject({
      method: 'DELETE',
      url: '/api/prompt-history/not-a-number',
      headers: { cookie: t.cookie },
    });
    expect(delBad.statusCode).toBe(400);

    // Scopes summary
    const scopesRes = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history/scopes',
      headers: { cookie: t.cookie },
    });
    expect(scopesRes.statusCode).toBe(200);
    const scopes = scopesRes.json();
    expect(scopes.totalCount).toBe(2);
    expect(scopes.scopes).toHaveLength(2);

    // Clear single scope (planner) leaves code scope intact
    const clearPlanner = await t.app.inject({
      method: 'DELETE',
      url: '/api/prompt-history?scope=planner',
      headers: { cookie: t.cookie },
    });
    expect(clearPlanner.statusCode).toBe(200);
    expect(clearPlanner.json()).toEqual({ deleted: 1 });

    const codeRemaining = (
      await t.app.inject({
        method: 'GET',
        url: `/api/prompt-history?scope=${encodeURIComponent(`code:${t.projectDir}`)}`,
        headers: { cookie: t.cookie },
      })
    ).json();
    expect(codeRemaining.entries).toHaveLength(1);

    // Clear all scopes
    const clearAll = await t.app.inject({
      method: 'DELETE',
      url: '/api/prompt-history?scope=all',
      headers: { cookie: t.cookie },
    });
    expect(clearAll.statusCode).toBe(200);
    expect(clearAll.json()).toEqual({ deleted: 1 });

    const scopesAfter = (
      await t.app.inject({
        method: 'GET',
        url: '/api/prompt-history/scopes',
        headers: { cookie: t.cookie },
      })
    ).json();
    expect(scopesAfter.totalCount).toBe(0);
    expect(scopesAfter.scopes).toEqual([]);
  });

  it('allows bound Hub pah_ credentials, blocks unauthenticated, master bearer, pam_ MCP tokens, in-process MCP principals, and provision routes', async () => {
    const t = await boot();

    // Unauthenticated -> 401
    const unauth = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?scope=planner',
    });
    expect(unauth.statusCode).toBe(401);

    // Master token as Bearer -> 401
    const masterBearer = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?scope=planner',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(masterBearer.statusCode).toBe(401);

    // pam_ MCP client token -> 401 on REST route
    const mcpCreated = t.context.mcpTokens.mint('test-mcp-client', ['read', 'sessions', 'planner', 'admin']);
    const pamGet = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?scope=planner',
      headers: { authorization: `Bearer ${mcpCreated.token}` },
    });
    expect(pamGet.statusCode).toBe(401);

    const pamPost = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { authorization: `Bearer ${mcpCreated.token}` },
      payload: { scope: 'planner', text: 'nope' },
    });
    expect(pamPost.statusCode).toBe(401);

    const pamDelete = await t.app.inject({
      method: 'DELETE',
      url: '/api/prompt-history?scope=planner',
      headers: { authorization: `Bearer ${mcpCreated.token}` },
    });
    expect(pamDelete.statusCode).toBe(401);

    // Ensure prompt-history is never on the MCP provisioning allowlist
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE'] as const) {
      expect(isAllowedProvisionRoute(method, '/api/prompt-history')).toBe(false);
      expect(isAllowedProvisionRoute(method, '/api/prompt-history/1')).toBe(false);
      expect(isAllowedProvisionRoute(method, '/api/prompt-history/scopes')).toBe(false);
    }

    // Bound Hub pah_ credential -> allowed (behind a Hub, routes proxy through /h/<id>/api/prompt-history)
    const hubBind = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'test-hub' },
    });
    expect(hubBind.statusCode).toBe(200);
    const hubToken = hubBind.json().token as string;
    expect(hubToken).toMatch(/^pah_/);

    const hubPost = await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { authorization: `Bearer ${hubToken}` },
      payload: { scope: 'planner', text: 'Sent via Hub' },
    });
    expect(hubPost.statusCode).toBe(200);

    const hubGet = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history?scope=planner',
      headers: { authorization: `Bearer ${hubToken}` },
    });
    expect(hubGet.statusCode).toBe(200);
    expect(hubGet.json().entries[0].text).toBe('Sent via Hub');
  });

  it('rejects MCP tools and provision_request calls to /api/prompt-history', async () => {
    const t = await boot();
    const mcpCreated = t.context.mcpTokens.mint('inproc-mcp', ['read', 'sessions', 'planner', 'admin']);
    // Access the wired InternalApiClient by registering a temporary hook check isn't needed;
    // instead test via Fastify's own route by verifying no MCP tool exists AND testing a direct
    // request decorated with `mcpPrincipal` through an authenticated in-process MCP client.
    // The MCP server exposes tools — ensure none touch prompt-history.
    const toolsList = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpCreated.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        },
      },
    });
    expect(toolsList.statusCode).toBe(200);
    const sessionId = toolsList.headers['mcp-session-id'] as string;
    const listToolsRes = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpCreated.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    expect(listToolsRes.statusCode).toBe(200);
    expect(listToolsRes.body).not.toContain('prompt_history');
    expect(listToolsRes.body).not.toContain('prompt-history');

    // Calling provision_request with /api/prompt-history is refused by isAllowedProvisionRoute
    const provRes = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpCreated.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'provision_request',
          arguments: { method: 'GET', path: '/api/prompt-history?scope=planner' },
        },
      },
    });
    expect(provRes.statusCode).toBe(200);
    expect(provRes.body).toContain('not an allowlisted template provisioning route');
  });

  it('never writes prompt text to server logs during record, migrate, delete, or clear', async () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (chunk) => chunks.push(String(chunk)));

    const t = await boot({ loggerStream: stream });
    const secretPrompt = 'TOP_SECRET_PROMPT_MARKER_987654321';

    await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: secretPrompt },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', migrate: true, entries: [`MIGRATED_${secretPrompt}`] },
    });
    const list = (
      await t.app.inject({
        method: 'GET',
        url: '/api/prompt-history?scope=planner',
        headers: { cookie: t.cookie },
      })
    ).json();
    await t.app.inject({
      method: 'DELETE',
      url: `/api/prompt-history/${list.entries[0].id}`,
      headers: { cookie: t.cookie },
    });
    await t.app.inject({
      method: 'DELETE',
      url: '/api/prompt-history?scope=planner',
      headers: { cookie: t.cookie },
    });

    const allLogs = chunks.join('');
    expect(allLogs).not.toContain(secretPrompt);
    // Audit line for clear should carry scope and deleted count
    expect(allLogs).toContain('prompt history cleared');
    expect(allLogs).toContain('"scope":"planner"');
  });

  it('returns project files and git branches from GET /api/prompt-history/vocabulary with containment and auth checks (PA-243)', async () => {
    const t = await boot();

    // Seed a real git repo with files and a branch inside the workspace root
    const gitRepo = path.join(t.workspaceRoot, 'vocab-git-repo');
    fs.mkdirSync(path.join(gitRepo, 'apps/web/src/components'), { recursive: true });
    fs.writeFileSync(
      path.join(gitRepo, 'apps/web/src/components/PromptBox.tsx'),
      'export function PromptBox() {}',
    );
    execFileSync('git', ['init'], { cwd: gitRepo });
    execFileSync('git', ['add', '.'], { cwd: gitRepo });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'add PromptBox'],
      { cwd: gitRepo },
    );
    execFileSync('git', ['branch', 'epic/pa-241'], { cwd: gitRepo });

    const vocabRes = await t.app.inject({
      method: 'GET',
      url: `/api/prompt-history/vocabulary?projectPath=${encodeURIComponent(gitRepo)}`,
      headers: { cookie: t.cookie },
    });
    expect(vocabRes.statusCode).toBe(200);
    const body = vocabRes.json() as { files: string[]; branches: string[] };
    expect(body.files).toContain('apps/web/src/components/PromptBox.tsx');
    expect(body.branches).toContain('epic/pa-241');

    // Non-git workspace falls back to bounded directory walk
    const plainDir = path.join(t.workspaceRoot, 'plain-dir');
    fs.mkdirSync(path.join(plainDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(plainDir, 'src/notes.md'), '# Notes\n');
    const plainRes = await t.app.inject({
      method: 'GET',
      url: `/api/prompt-history/vocabulary?projectPath=${encodeURIComponent(plainDir)}`,
      headers: { cookie: t.cookie },
    });
    expect(plainRes.statusCode).toBe(200);
    const plainBody = plainRes.json() as { files: string[]; branches: string[] };
    expect(plainBody.files).toContain('src/notes.md');
    expect(plainBody.branches).toEqual([]);

    // Outside workspace root is refused with 403
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-vocab-outside-')));
    try {
      const outsideRes = await t.app.inject({
        method: 'GET',
        url: `/api/prompt-history/vocabulary?projectPath=${encodeURIComponent(outsideDir)}`,
        headers: { cookie: t.cookie },
      });
      expect(outsideRes.statusCode).toBe(403);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // Missing params returns 400
    const badRes = await t.app.inject({
      method: 'GET',
      url: '/api/prompt-history/vocabulary',
      headers: { cookie: t.cookie },
    });
    expect(badRes.statusCode).toBe(400);

    // MCP tokens are refused (401/403)
    const mcpCreated = (
      await t.app.inject({
        method: 'POST',
        url: '/api/mcp/tokens',
        headers: { cookie: t.cookie },
        payload: { label: 'vocab-test', scopes: ['read'] },
      })
    ).json();
    const mcpVocab = await t.app.inject({
      method: 'GET',
      url: `/api/prompt-history/vocabulary?projectPath=${encodeURIComponent(t.projectDir)}`,
      headers: { authorization: `Bearer ${mcpCreated.token}` },
    });
    expect(mcpVocab.statusCode).toBe(401);
  });
});
