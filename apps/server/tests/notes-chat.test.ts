import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DocVersionCompareResponse,
  NoteVaultChatsResponse,
  NoteVaultEvent,
  NoteVaultInfo,
  PlannerChat,
  ProjectListResponse,
  SessionInfo,
} from '@pocketagent/protocol';
import { authHeaders, createTestApp, TEST_AGENT_ID, type TestApp } from './helpers.js';

let fakeStructuredSeq = 0;
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => {
    fakeStructuredSeq += 1;
    const sid = `sess-vault-panel-${fakeStructuredSeq}`;
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: sid };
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function sseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function fakeCompletionResponse(content: string): Response {
  return sseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
}

function fakeToolCallResponse(name: string, args: Record<string, unknown>, id = 'call_1'): Response {
  return sseResponse([
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    }),
  ]);
}

function parseSsePayload(body: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const chunk of body.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    const line = trimmed
      .split('\n')
      .find((l) => l.startsWith('data:'));
    if (!line) continue;
    try {
      events.push(JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
    } catch {
      // Ignore non-JSON frames
    }
  }
  return events;
}

interface SseClient {
  events: NoteVaultEvent[];
  waitFor: <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => void;
}

async function openVaultSse(baseUrl: string, cookie: string, vaultId: string): Promise<SseClient> {
  const ac = new AbortController();
  const events: NoteVaultEvent[] = [];
  const waiters: Array<() => void> = [];
  const notify = (): void => {
    for (const fn of [...waiters]) fn();
  };

  const response = await fetch(`${baseUrl}/api/notes/vaults/${encodeURIComponent(vaultId)}/events`, {
    method: 'GET',
    headers: { cookie, accept: 'text/event-stream' },
    signal: ac.signal,
  });
  expect(response.status).toBe(200);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary).trim();
          buffer = buffer.slice(boundary + 2);
          if (frame.length > 0 && !frame.startsWith(':')) {
            const payload = frame.startsWith('data:') ? frame.slice(5).trim() : frame;
            try {
              events.push(JSON.parse(payload) as NoteVaultEvent);
              notify();
            } catch {
              // ignore
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // closed
    }
  })();

  const waitFor = <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs = 5_000,
  ): Promise<T> => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for vault SSE event (received ${events.length})`));
      }, timeoutMs);
      const check = (): void => {
        const match = events.find(predicate);
        if (match) {
          clearTimeout(timer);
          const idx = waiters.indexOf(check);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(match);
        }
      };
      waiters.push(check);
    });
  };

  return { events, waitFor, close: () => ac.abort() };
}

describe('PA-191 (Notes 4): vault side-panel chat listing, approvals & live-reload', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('lists structured coding-agent chats (including worktrees) and Pocket Agent chats while excluding terminal, shell, and hidden sessions', async () => {
    const t: TestApp = await createTestApp();
    cleanups.push(() => t.cleanup());

    // Create a vault via API
    const createVaultRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'new',
        name: 'Research Vault',
        parentDir: t.workspaceRoot,
        folderName: 'research-vault',
      },
    });
    expect(createVaultRes.statusCode).toBe(201);
    const vault = createVaultRes.json() as NoteVaultInfo;

    // Seed an initial commit so we can create a linked reorganization worktree.
    fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nInitial note.\n');
    git(vault.path, ['add', '-A']);
    git(vault.path, ['commit', '-m', 'Initial note']);

    const wtRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/worktrees`,
      headers: authHeaders(t.cookie),
      payload: { branchName: 'reorg/topics' },
    });
    expect(wtRes.statusCode).toBe(201);
    const wtCwd = (wtRes.json() as { cwd: string }).cwd;

    // Seed coding sessions directly in DB:
    // 1. Structured coding chat in main vault
    // 2. Duplicate earlier row sharing the same agent_session_id (must collapse to 1 chat)
    // 3. Structured coding chat in linked worktree (must appear with worktreeBranch = 'reorg/topics')
    // 4. Hidden finished structured chat (must be excluded)
    // 5. Terminal-transport coding session (must be excluded because panel is structured-only)
    // 6. Shell session (must be excluded)
    // 7. Structured chat in unrelated projectDir (must be excluded)
    const insertSession = t.db.prepare(
      `INSERT INTO sessions
         (id, title, agent, command, args_json, cwd, env_keys_json, status, pid,
          cols, rows, created_at, started_at, ended_at, transport, agent_session_id, skip_permissions)
       VALUES (?, ?, ?, '', '[]', ?, '[]', ?, NULL, 0, 0, ?, ?, ?, ?, ?, 0)`,
    );
    insertSession.run('s-older-dup', 'Old run', 'claude', vault.path, 'exited', 1000, 1000, 1500, 'structured', 'conv-shared');
    insertSession.run('s-newer-dup', 'Main vault structured chat', 'claude', vault.path, 'exited', 2000, 2000, 2500, 'structured', 'conv-shared');
    insertSession.run('s-worktree', 'Reorg worktree chat', 'claude', wtCwd, 'exited', 3000, 3000, 3500, 'structured', 'conv-wt');
    insertSession.run('s-hidden', 'Hidden chat', 'claude', vault.path, 'exited', 4000, 4000, 4500, 'structured', 'conv-hidden');
    insertSession.run('s-terminal', 'Terminal chat', TEST_AGENT_ID, vault.path, 'exited', 5000, 5000, 5500, 'terminal', null);
    insertSession.run('s-shell', 'Shell', 'shell', vault.path, 'exited', 6000, 6000, 6500, 'terminal', null);
    insertSession.run('s-other-proj', 'Other project chat', 'claude', t.projectDir, 'exited', 7000, 7000, 7500, 'structured', 'conv-other');

    // Hide `s-hidden`
    const hideRes = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: authHeaders(t.cookie),
      payload: { sessionId: 's-hidden', conversationId: 'conv-hidden' },
    });
    expect(hideRes.statusCode).toBe(200);

    // Create two Pocket Agent chats: one attached to this vault, one unattached.
    const vaultPlannerRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: authHeaders(t.cookie),
      payload: { title: 'Vault Pocket Chat', docWorkspaceId: vault.id },
    });
    expect(vaultPlannerRes.statusCode).toBe(201);
    const vaultPlanner = vaultPlannerRes.json() as PlannerChat;

    const otherPlannerRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: authHeaders(t.cookie),
      payload: { title: 'General Pocket Chat' },
    });
    expect(otherPlannerRes.statusCode).toBe(201);

    // Fetch GET /api/notes/vaults/:id/chats
    const chatsRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/chats`,
      headers: authHeaders(t.cookie),
    });
    expect(chatsRes.statusCode).toBe(200);
    const body = chatsRes.json() as NoteVaultChatsResponse;

    expect(body.vaultId).toBe(vault.id);
    expect(body.codingChats.map((c) => c.id)).toEqual(['s-worktree', 's-newer-dup']);
    expect(body.codingChats[0]!.worktreeBranch).toBe('reorg/topics');
    expect(body.codingChats[1]!.worktreeBranch).toBeNull();
    expect(body.codingChats.every((c) => c.transport !== 'terminal')).toBe(true);

    expect(body.plannerChats.map((c) => c.id)).toEqual([vaultPlanner.id]);
    expect(body.plannerChats[0]!.docWorkspaceId).toBe(vault.id);

    // Vault still remains excluded from /api/projects (PA-188 invariant preserved)
    const projectsRes = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: authHeaders(t.cookie),
    });
    expect(projectsRes.statusCode).toBe(200);
    const projects = (projectsRes.json() as ProjectListResponse).projects;
    expect(projects.some((p) => p.cwd === vault.path || p.cwd === wtCwd)).toBe(false);

    // Unknown vault returns 404; regular non-notes doc workspace also returns 404
    const missingRes = await t.app.inject({
      method: 'GET',
      url: '/api/notes/vaults/nonexistent-vault/chats',
      headers: authHeaders(t.cookie),
    });
    expect(missingRes.statusCode).toBe(404);

    const regularDocDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa191-docws-')));
    cleanups.push(() => fs.rmSync(regularDocDir, { recursive: true, force: true }));
    const docWs = t.context.docWorkspaces.create({ path: regularDocDir, kind: 'documents' });
    const nonVaultRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(docWs.id)}/chats`,
      headers: authHeaders(t.cookie),
    });
    expect(nonVaultRes.statusCode).toBe(404);
  });

  it('preserves approval invariants and delivers edits from both Pocket Agent and disk/coding-agent to live SSE + version diff', async () => {
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let callCounter = 0;
    const llmFetch = vi.fn().mockImplementation(async () => {
      const next = toolCalls.shift();
      if (next) {
        callCounter += 1;
        return fakeToolCallResponse(next.name, next.args, `call_${callCounter}`);
      }
      return fakeCompletionResponse('Updated the note.');
    });

    const t: TestApp = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      llmFetch as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        enableDocWorkspaceWatchers: true,
        docWorkspaceWatcherOptions: { debounceMs: 50, rescanIntervalMs: 500 },
      },
    );
    cleanups.push(() => t.cleanup());

    // Configure fake LLM endpoint for Pocket Agent
    const settingsRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://api.example.com' },
    });
    expect(settingsRes.statusCode).toBe(200);

    // Create notes vault (autoApproveEdits defaults to false)
    const createVaultRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'new',
        name: 'Live Notes Vault',
        parentDir: t.workspaceRoot,
        folderName: 'live-notes-vault',
      },
    });
    expect(createVaultRes.statusCode).toBe(201);
    const vault = createVaultRes.json() as NoteVaultInfo;
    expect(vault.autoApproveEdits).toBe(false);

    // Seed a note via the notes API so baseline version exists
    const createNoteRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/note`,
      headers: authHeaders(t.cookie),
      payload: { path: 'Roadmap.md', content: '# Roadmap\n\n- Phase 1\n- Phase 2\n' },
    });
    expect(createNoteRes.statusCode).toBe(201);

    // Listen on real TCP port so we can open a live SSE stream for Notes 2 live reload
    const address = await t.app.listen({ host: '127.0.0.1', port: 0 });
    const sse = await openVaultSse(address, t.cookie, vault.id);
    cleanups.push(() => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // Create Pocket Agent chat attached to vault — skipToolApprovalsEnabled cannot be smuggled via API
    const chatRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: authHeaders(t.cookie),
      payload: {
        title: 'Vault Editor',
        docWorkspaceId: vault.id,
        modelId: 'gpt-4o',
        skipToolApprovalsEnabled: true,
      },
    });
    expect(chatRes.statusCode).toBe(201);
    const chat = chatRes.json() as PlannerChat;
    expect(chat.skipToolApprovalsEnabled).toBe(false);
    expect(chat.docWorkspaceAutoApproveEdits).toBe(false);

    // 1. Default autoApproveEdits=false -> Pocket Agent edit_file parks on permission_request
    toolCalls.push({
      name: 'edit_file',
      args: {
        path: 'Roadmap.md',
        edits: [{ oldText: '- Phase 2', newText: '- Phase 2 (blocked)' }],
      },
    });
    const parkedTurn = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Update Phase 2\n\n[Current note: Roadmap.md]' },
    });
    const parkedEvents = parseSsePayload(parkedTurn.body);
    const approvalReq = parkedEvents.find((e) => e.kind === 'permission_request');
    expect(approvalReq).toBeTruthy();

    // Deny the parked approval so chat returns to idle
    const denyRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/approvals/${encodeURIComponent(String(approvalReq!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'deny' },
    });
    expect(denyRes.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(vault.path, 'Roadmap.md'), 'utf8')).toContain('- Phase 2\n');

    // 2. Enable vault autoApproveEdits (seventh override) via PATCH /api/notes/vaults/:id
    const enableRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
      headers: authHeaders(t.cookie),
      payload: { autoApproveEdits: true },
    });
    expect(enableRes.statusCode).toBe(200);
    expect((enableRes.json() as NoteVaultInfo).autoApproveEdits).toBe(true);

    // Pocket Agent reads Roadmap.md and then calls edit_file — runs without asking,
    // emits file_changed over Notes 2 SSE, records changedFiles + turnId, supports
    // versions/compare diff, and supports Undo this turn!
    toolCalls.push(
      { name: 'read_file', args: { path: 'Roadmap.md' } },
      {
        name: 'edit_file',
        args: {
          path: 'Roadmap.md',
          edits: [{ oldText: '- Phase 2', newText: '- Phase 2 (shipped)' }],
        },
      },
    );
    const autoTurn = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/messages`,
      headers: authHeaders(t.cookie),
      payload: {
        content:
          'Mark Phase 2 shipped\n\n[Current note: Roadmap.md]\n[Selected text: Roadmap.md (line 4)]\n```text\n- Phase 2\n```',
      },
    });
    const autoEvents = parseSsePayload(autoTurn.body);
    expect(autoEvents.find((e) => e.kind === 'permission_request')).toBeUndefined();
    const autoToolResults = autoEvents.filter((e) => e.kind === 'tool_result');
    expect(autoToolResults).toHaveLength(2);
    expect(autoToolResults.every((r) => r.isError === false)).toBe(true);
    const turnComplete = autoEvents.find((e) => e.kind === 'turn_complete') as
      | { turnId?: string; changedFiles?: Array<{ relPath: string; versionId: string }> }
      | undefined;
    expect(turnComplete?.turnId).toBeTruthy();
    expect(turnComplete?.changedFiles).toHaveLength(1);
    expect(turnComplete?.changedFiles?.[0]?.relPath).toBe('Roadmap.md');

    const agentFileChanged = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'Roadmap.md' && e.actor.startsWith('agent:'),
    );
    expect(agentFileChanged.path).toBe('Roadmap.md');

    // Verify version compare returns the before -> after line diff for NoteDiffDialog
    const versionId = turnComplete!.changedFiles![0]!.versionId;
    const compareRes = await t.app.inject({
      method: 'GET',
      url: `/api/doc-workspaces/${encodeURIComponent(vault.id)}/versions/compare?before=${encodeURIComponent(versionId)}&after=${encodeURIComponent(versionId)}`,
      headers: authHeaders(t.cookie),
    });
    expect(compareRes.statusCode).toBe(200);
    const compare = compareRes.json() as DocVersionCompareResponse;
    expect(compare.diffLines?.some((l) => l.type === 'del' && l.text.includes('Phase 2'))).toBe(true);
    expect(compare.diffLines?.some((l) => l.type === 'add' && l.text.includes('Phase 2 (shipped)'))).toBe(true);

    // Even with autoApproveEdits=true, bash STILL pauses for approval
    toolCalls.push({ name: 'bash', args: { command: 'echo should-ask' } });
    const bashTurn = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Run bash' },
    });
    const bashEvents = parseSsePayload(bashTurn.body);
    const bashApproval = bashEvents.find((e) => e.kind === 'permission_request');
    expect(bashApproval).toBeTruthy();
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/approvals/${encodeURIComponent(String(bashApproval!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'deny' },
    });

    // Undo this turn restores Roadmap.md to its pre-turn state
    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/turns/${encodeURIComponent(turnComplete!.turnId!)}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(undoRes.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(vault.path, 'Roadmap.md'), 'utf8')).toContain('- Phase 2\n');

    // 3. Coding-agent / external disk edit to Roadmap.md triggers Notes 2 live reload SSE
    //    AND captures an 'external' version diff for NoteDiffDialog
    fs.writeFileSync(
      path.join(vault.path, 'Roadmap.md'),
      '# Roadmap\n\n- Phase 1\n- Phase 2\n- Phase 3 (added by coding agent)\n',
    );
    const externalChanged = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'Roadmap.md' && e.actor === 'external',
    );
    expect(externalChanged.actor).toBe('external');

    const versionsRes = await t.app.inject({
      method: 'GET',
      url: `/api/doc-workspaces/${encodeURIComponent(vault.id)}/files/versions?path=${encodeURIComponent('Roadmap.md')}`,
      headers: authHeaders(t.cookie),
    });
    expect(versionsRes.statusCode).toBe(200);
    const latestExt = (versionsRes.json() as { versions: Array<{ id: string; actor: string }> }).versions[0];
    expect(latestExt?.actor).toBe('external');

    const extCompareRes = await t.app.inject({
      method: 'GET',
      url: `/api/doc-workspaces/${encodeURIComponent(vault.id)}/versions/compare?before=${encodeURIComponent(latestExt!.id)}&after=${encodeURIComponent(latestExt!.id)}`,
      headers: authHeaders(t.cookie),
    });
    expect(extCompareRes.statusCode).toBe(200);
    const extCompare = extCompareRes.json() as DocVersionCompareResponse;
    expect(
      extCompare.diffLines?.some((l) => l.type === 'add' && l.text.includes('Phase 3 (added by coding agent)')),
    ).toBe(true);
  });

  it('creates real structured coding sessions in a vault and worktree via POST /api/sessions with default approval gate while excluding terminal sessions from /chats', async () => {
    const t: TestApp = await createTestApp({ MAX_SESSIONS: '10' });
    cleanups.push(() => t.cleanup());

    const createVaultRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'new',
        name: 'Coding Panel Vault',
        parentDir: t.workspaceRoot,
        folderName: 'coding-panel-vault',
      },
    });
    expect(createVaultRes.statusCode).toBe(201);
    const vault = createVaultRes.json() as NoteVaultInfo;

    fs.writeFileSync(path.join(vault.path, 'Index.md'), '# Index\n');
    git(vault.path, ['add', '-A']);
    git(vault.path, ['commit', '-m', 'Initial vault commit']);

    const wtRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/worktrees`,
      headers: authHeaders(t.cookie),
      payload: { branchName: 'reorg/panel-test' },
    });
    expect(wtRes.statusCode).toBe(201);
    const wtCwd = (wtRes.json() as { cwd: string }).cwd;

    // 1. Start a structured coding session from the vault panel (exact payload VaultChatPanel sends).
    const startMainRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: {
        agent: 'claude',
        cwd: vault.path,
        cols: 80,
        rows: 24,
        transport: 'structured',
      },
    });
    expect(startMainRes.statusCode, startMainRes.body).toBe(201);
    const mainSession = startMainRes.json() as SessionInfo;
    expect(mainSession.transport).toBe('structured');
    expect(mainSession.cwd).toBe(vault.path);
    // Invariant: skipPermissions defaults strictly to false.
    expect(mainSession.skipPermissionsEnabled).toBe(false);

    // 2. Start a second structured coding session in the vault's reorganization worktree.
    const startWtRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: {
        agent: 'claude',
        cwd: wtCwd,
        cols: 80,
        rows: 24,
        transport: 'structured',
      },
    });
    expect(startWtRes.statusCode, startWtRes.body).toBe(201);
    const wtSession = startWtRes.json() as SessionInfo;
    expect(wtSession.skipPermissionsEnabled).toBe(false);

    // 3. Start a real terminal-transport session in the same vault (must NOT appear in panel /chats).
    const startTermRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: {
        agent: TEST_AGENT_ID,
        cwd: vault.path,
        cols: 80,
        rows: 24,
        transport: 'terminal',
      },
    });
    expect(startTermRes.statusCode, startTermRes.body).toBe(201);
    const termSession = startTermRes.json() as SessionInfo;
    expect(termSession.transport).toBe('terminal');

    // 4. Verify GET /api/notes/vaults/:id/chats lists both structured sessions and excludes the terminal session.
    const chatsRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/chats`,
      headers: authHeaders(t.cookie),
    });
    expect(chatsRes.statusCode).toBe(200);
    const chats = chatsRes.json() as NoteVaultChatsResponse;

    const sessionIds = chats.codingChats.map((c) => c.sessionId);
    expect(sessionIds).toContain(mainSession.id);
    expect(sessionIds).toContain(wtSession.id);
    expect(sessionIds).not.toContain(termSession.id);
    expect(chats.codingChats.every((c) => c.transport === 'structured')).toBe(true);

    const wtRow = chats.codingChats.find((c) => c.sessionId === wtSession.id);
    expect(wtRow?.worktreeBranch).toBe('reorg/panel-test');
    const mainRow = chats.codingChats.find((c) => c.sessionId === mainSession.id);
    expect(mainRow?.worktreeBranch).toBeNull();
  });
});
