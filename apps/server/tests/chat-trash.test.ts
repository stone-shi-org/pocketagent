import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  PlannerChat,
  PlannerChatHistoryResponse,
  PlannerChatListResponse,
  RestoreTrashedChatResponse,
  TrashedChatListResponse,
} from '@pocketagent/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeProjectDir } from '../src/conversations/index.js';
import {
  deliverSubagentWatchToMailbox,
  hasHiddenChat,
  insertTrashedSession,
  readAllPlannerMailboxForChat,
  readPlannerChatConversationIds,
  readPlannerChatSessionIds,
  readSessionRow,
  upsertSubagentWatch,
} from '../src/db/index.js';
import { appendTranscriptEvent } from '../src/planner/transcript.js';
import { createTestApp, type TestApp } from './helpers.js';

function insertFinishedSession(
  t: TestApp,
  opts: {
    id: string;
    agent: string;
    cwd: string;
    title: string;
    transport?: 'structured' | 'terminal';
    agentSessionId?: string | null;
    adoptTargetId?: string | null;
    plannerChatId?: string | null;
    status?: string;
    createdAt?: number;
    lastActivityAt?: number;
  },
): void {
  const now = Date.now();
  const createdAt = opts.createdAt ?? now - 10_000;
  const lastActivityAt = opts.lastActivityAt ?? now - 1_000;
  t.db
    .prepare(
      `INSERT INTO sessions (
        id, title, agent, command, args_json, cwd, env_keys_json,
        status, pid, cols, rows, exit_code, exit_signal,
        created_at, started_at, ended_at, last_activity_at,
        backend, external_id, transport, agent_session_id, skip_permissions,
        adopt_target_id, planner_chat_id
      ) VALUES (
        ?, ?, ?, '/bin/bash', '[]', ?, '[]',
        ?, NULL, 80, 24, 0, NULL,
        ?, ?, ?, ?,
        'direct', NULL, ?, ?, 0,
        ?, ?
      )`,
    )
    .run(
      opts.id,
      opts.title,
      opts.agent,
      opts.cwd,
      opts.status ?? 'exited',
      createdAt,
      createdAt + 100,
      lastActivityAt,
      lastActivityAt,
      opts.transport ?? 'structured',
      opts.agentSessionId ?? null,
      opts.adoptTargetId ?? null,
      opts.plannerChatId ?? null,
    );
}

describe('Chat recycle bin (/api/chats/trash)', () => {
  let t: TestApp;
  let claudeDir: string;

  beforeEach(async () => {
    claudeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-claude-trash-')));
    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { conversationsProjectsDir: claudeDir },
    );
  });

  afterEach(async () => {
    await t.cleanup();
    fs.rmSync(claudeDir, { recursive: true, force: true });
  });

  const headers = () => ({ cookie: t.cookie });

  const writeClaudeTranscript = (cwd: string, id: string, title: string): void => {
    const dir = path.join(claudeDir, encodeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${id}.jsonl`),
      [
        { type: 'user', sessionId: id, cwd, message: { content: 'hello' } },
        { type: 'ai-title', aiTitle: title, sessionId: id },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
    );
  };

  it('soft-deletes and restores Pocket Agent chats with transcript history intact', async () => {
    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: headers(),
      payload: { title: 'Weekly planning' },
    });
    expect(createRes.statusCode).toBe(201);
    const chat = createRes.json<PlannerChat>();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    await appendTranscriptEvent(ws.path, chat.id, {
      kind: 'user_message',
      id: 'ev-1',
      text: 'Remember the release checklist',
    } as never);

    // Delete moves it to recycle bin
    const delRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/chats/${chat.id}`,
      headers: headers(),
    });
    expect(delRes.statusCode).toBe(204);

    // Double delete returns 404
    const delAgain = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/chats/${chat.id}`,
      headers: headers(),
    });
    expect(delAgain.statusCode).toBe(404);

    // Hidden from normal planner chat list and GET
    expect(
      (await t.app.inject({ method: 'GET', url: `/api/planner/chats/${chat.id}`, headers: headers() }))
        .statusCode,
    ).toBe(404);
    const activeList = (
      await t.app.inject({ method: 'GET', url: '/api/planner/chats', headers: headers() })
    ).json<PlannerChatListResponse>();
    expect(activeList.chats.some((c) => c.id === chat.id)).toBe(false);

    // Appears in recycle bin with no-store header
    const trashRes = await t.app.inject({
      method: 'GET',
      url: '/api/chats/trash',
      headers: headers(),
    });
    expect(trashRes.statusCode).toBe(200);
    expect(trashRes.headers['cache-control']).toBe('no-store');
    const trash = trashRes.json<TrashedChatListResponse>();
    expect(trash.items).toHaveLength(1);
    expect(trash.items[0]).toMatchObject({
      kind: 'planner',
      id: chat.id,
      title: 'Weekly planning',
      agentDisplayName: 'Pocket Agent',
      locationLabel: ws.name,
      workspaceId: ws.id,
    });
    expect(typeof trash.items[0]!.deletedAt).toBe('number');

    // Restore brings it back with transcript intact and removes it from recycle bin
    const restoreRes = await t.app.inject({
      method: 'POST',
      url: '/api/chats/trash/restore',
      headers: headers(),
      payload: { kind: 'planner', id: chat.id },
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(restoreRes.headers['cache-control']).toBe('no-store');
    expect(restoreRes.json<RestoreTrashedChatResponse>()).toEqual({
      ok: true,
      kind: 'planner',
      id: chat.id,
    });

    const restoredChat = (
      await t.app.inject({ method: 'GET', url: `/api/planner/chats/${chat.id}`, headers: headers() })
    ).json<PlannerChat>();
    expect(restoredChat.id).toBe(chat.id);
    expect(restoredChat.title).toBe('Weekly planning');
    expect(restoredChat.unread).toBe(false);

    const history = (
      await t.app.inject({
        method: 'GET',
        url: `/api/planner/chats/${chat.id}/history`,
        headers: headers(),
      })
    ).json<PlannerChatHistoryResponse>();
    expect(history.events).toHaveLength(1);

    const trashAfter = (
      await t.app.inject({ method: 'GET', url: '/api/chats/trash', headers: headers() })
    ).json<TrashedChatListResponse>();
    expect(trashAfter.items).toHaveLength(0);

    // Restoring again returns 404
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/chats/trash/restore',
          headers: headers(),
          payload: { kind: 'planner', id: chat.id },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('keeps permanent removal out of recycle bin and skips soft-deleted parents in watches and links', () => {
    const perm = t.context.plannerChats.create({ title: 'Expired cron run' });
    expect(t.context.plannerChats.remove(perm.id, { permanent: true })).toBe(true);
    expect(t.context.plannerChats.listDeleted()).toHaveLength(0);
    expect(
      t.db.prepare('SELECT 1 FROM planner_chats WHERE id = ?').get(perm.id),
    ).toBeUndefined();

    const soft = t.context.plannerChats.create({ title: 'Parent planner chat' });
    insertFinishedSession(t, {
      id: 'sub-sess-1',
      agent: 'codex',
      cwd: t.projectDir,
      title: 'Subagent task',
      agentSessionId: 'codex-thread-1',
      plannerChatId: soft.id,
    });
    expect(readPlannerChatSessionIds(t.db).get('sub-sess-1')).toBe(soft.id);
    expect(readPlannerChatConversationIds(t.db).get('codex-thread-1')).toBe(soft.id);

    upsertSubagentWatch(t.db, {
      kind: 'coding_agent',
      subagent_id: 'sub-sess-1',
      parent_chat_id: soft.id,
    });
    expect(t.context.plannerChats.remove(soft.id)).toBe(true);

    // Re-insert a late watch and verify delivery refuses soft-deleted parent
    upsertSubagentWatch(t.db, {
      kind: 'coding_agent',
      subagent_id: 'sub-sess-1',
      parent_chat_id: soft.id,
    });
    const delivered = deliverSubagentWatchToMailbox(t.db, {
      kind: 'coding_agent',
      subagentId: 'sub-sess-1',
      parentChatId: soft.id,
      status: 'completed',
      summary: 'done',
      messageId: 'msg-1',
    });
    expect(delivered).toBe(false);
    expect(readAllPlannerMailboxForChat(t.db, soft.id)).toHaveLength(0);
    expect(readPlannerChatSessionIds(t.db).has('sub-sess-1')).toBe(false);
    expect(readPlannerChatConversationIds(t.db).has('codex-thread-1')).toBe(false);
  });

  it('archives and restores non-Claude coding sessions while ignoring shells and transcript-less terminals', async () => {
    insertFinishedSession(t, {
      id: 'sess-codex',
      agent: 'codex',
      cwd: t.projectDir,
      title: 'Refactor auth middleware',
      agentSessionId: 'thread-codex-123',
      status: 'exited',
    });
    insertFinishedSession(t, {
      id: 'sess-shell',
      agent: 'shell',
      cwd: t.projectDir,
      title: 'bash shell',
      transport: 'terminal',
      agentSessionId: null,
    });
    insertFinishedSession(t, {
      id: 'sess-pty-no-conv',
      agent: 'claude',
      cwd: t.projectDir,
      title: 'Bare terminal',
      transport: 'terminal',
      agentSessionId: null,
    });

    for (const payload of [
      { sessionId: 'sess-codex', conversationId: 'thread-codex-123' },
      { sessionId: 'sess-shell' },
      { sessionId: 'sess-pty-no-conv' },
    ]) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/chats/remove',
        headers: headers(),
        payload,
      });
      expect(res.statusCode).toBe(200);
    }

    expect(readSessionRow(t.db, 'sess-codex')).toBeNull();
    expect(hasHiddenChat(t.db, 'thread-codex-123')).toBe(true);

    const trash = (
      await t.app.inject({ method: 'GET', url: '/api/chats/trash', headers: headers() })
    ).json<TrashedChatListResponse>();
    expect(trash.items).toHaveLength(1);
    expect(trash.items[0]).toMatchObject({
      kind: 'session',
      id: 'sess-codex',
      title: 'Refactor auth middleware',
      agent: 'codex',
      conversationId: 'thread-codex-123',
      cwd: t.projectDir,
    });

    const restoreRes = await t.app.inject({
      method: 'POST',
      url: '/api/chats/trash/restore',
      headers: headers(),
      payload: { kind: 'session', id: 'sess-codex' },
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(restoreRes.json<RestoreTrashedChatResponse>()).toEqual({
      ok: true,
      kind: 'session',
      id: 'sess-codex',
      conversationId: 'thread-codex-123',
    });

    const restoredRow = readSessionRow(t.db, 'sess-codex');
    expect(restoredRow).not.toBeNull();
    expect(restoredRow?.agent_session_id).toBe('thread-codex-123');
    expect(restoredRow?.pid).toBeNull();
    expect(hasHiddenChat(t.db, 'thread-codex-123')).toBe(false);
  });

  it('lists and restores disk-only hidden Claude conversations and deduplicates against trashed sessions', async () => {
    writeClaudeTranscript(t.projectDir, 'conv-disk-only', 'Investigate memory leak');
    writeClaudeTranscript(t.projectDir, 'conv-both', 'Fix CI flake');

    insertFinishedSession(t, {
      id: 'sess-claude-old',
      agent: 'claude',
      cwd: t.projectDir,
      title: 'Older session title',
      agentSessionId: 'conv-both',
      createdAt: 1_000,
      lastActivityAt: 2_000,
    });
    insertFinishedSession(t, {
      id: 'sess-claude-new',
      agent: 'claude',
      cwd: t.projectDir,
      title: 'Fix CI flake',
      agentSessionId: 'conv-both',
      createdAt: 3_000,
      lastActivityAt: 4_000,
    });

    await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { conversationId: 'conv-disk-only' },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { sessionId: 'sess-claude-new', conversationId: 'conv-both' },
    });

    const trash = (
      await t.app.inject({ method: 'GET', url: '/api/chats/trash', headers: headers() })
    ).json<TrashedChatListResponse>();
    expect(trash.items).toHaveLength(2);
    const byConv = new Map(trash.items.map((item) => [item.conversationId, item]));
    expect(byConv.get('conv-both')).toMatchObject({
      kind: 'session',
      id: 'sess-claude-new',
      title: 'Fix CI flake',
    });
    expect(byConv.get('conv-disk-only')).toMatchObject({
      kind: 'conversation',
      id: 'conv-disk-only',
      title: 'Investigate memory leak',
      agent: 'claude',
    });

    const restoreConv = await t.app.inject({
      method: 'POST',
      url: '/api/chats/trash/restore',
      headers: headers(),
      payload: { kind: 'conversation', id: 'conv-disk-only' },
    });
    expect(restoreConv.statusCode).toBe(200);
    expect(hasHiddenChat(t.db, 'conv-disk-only')).toBe(false);
  });

  it('archives finished coding chats on clear-finished', async () => {
    insertFinishedSession(t, {
      id: 'sess-clear-1',
      agent: 'agy',
      cwd: t.projectDir,
      title: 'Cleared agy session',
      agentSessionId: 'agy-conv-1',
    });

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects/clear-finished',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(res.statusCode).toBe(200);

    const trash = (
      await t.app.inject({ method: 'GET', url: '/api/chats/trash', headers: headers() })
    ).json<TrashedChatListResponse>();
    expect(trash.items.map((i) => i.id)).toEqual(['sess-clear-1']);
  });

  it('enforces workspace containment and authentication', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-')));
    try {
      insertFinishedSession(t, {
        id: 'sess-outside',
        agent: 'codex',
        cwd: outside,
        title: 'Outside root',
        agentSessionId: 'outside-conv',
      });
      const row = readSessionRow(t.db, 'sess-outside')!;
      insertTrashedSession(t.db, row);
      t.db.prepare('DELETE FROM sessions WHERE id = ?').run('sess-outside');

      // Unauthenticated requests are rejected with 401
      expect((await t.app.inject({ method: 'GET', url: '/api/chats/trash' })).statusCode).toBe(401);
      expect(
        (
          await t.app.inject({
            method: 'POST',
            url: '/api/chats/trash/restore',
            payload: { kind: 'session', id: 'sess-outside' },
          })
        ).statusCode,
      ).toBe(401);

      // Outside-root entry is hidden from listing and forbidden to restore
      const trash = (
        await t.app.inject({ method: 'GET', url: '/api/chats/trash', headers: headers() })
      ).json<TrashedChatListResponse>();
      expect(trash.items).toHaveLength(0);

      const restoreRes = await t.app.inject({
        method: 'POST',
        url: '/api/chats/trash/restore',
        headers: headers(),
        payload: { kind: 'session', id: 'sess-outside' },
      });
      expect(restoreRes.statusCode).toBe(403);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
