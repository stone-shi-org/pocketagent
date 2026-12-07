import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { PlannerChatListResponse, ProjectListResponse } from '@pocketagent/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, TEST_AGENT_ID, type TestApp } from './helpers.js';

function insertFinishedSession(
  t: TestApp,
  opts: { id: string; agent: string; cwd: string; title: string; agentSessionId?: string | null },
): void {
  const now = Date.now();
  t.db
    .prepare(
      `INSERT INTO sessions (
        id, title, agent, command, args_json, cwd, env_keys_json,
        status, pid, cols, rows, exit_code, exit_signal,
        created_at, started_at, ended_at, last_activity_at,
        backend, external_id, transport, agent_session_id, skip_permissions
      ) VALUES (
        ?, ?, ?, '/bin/bash', '[]', ?, '[]',
        'exited', NULL, 80, 24, 0, NULL,
        ?, ?, ?, ?,
        'direct', NULL, 'terminal', ?, 0
      )`,
    )
    .run(
      opts.id,
      opts.title,
      opts.agent,
      opts.cwd,
      now - 1000,
      now - 900,
      now - 100,
      now - 100,
      opts.agentSessionId ?? null,
    );
}

describe('Pinned items persistence, clear-finished protection, and delete guards', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await createTestApp();
    execFileSync('git', ['init', '-q'], { cwd: t.projectDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: t.projectDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: t.projectDir });
    fs.writeFileSync(path.join(t.projectDir, 'README.md'), '# test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: t.projectDir });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: t.projectDir });
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const headers = () => ({ cookie: t.cookie });

  it('pins coding chats, skips them on project clear-finished, blocks project hide/remove, and allows explicit remove', async () => {
    insertFinishedSession(t, {
      id: 'sess-pinned',
      agent: TEST_AGENT_ID,
      cwd: t.projectDir,
      title: 'Pinned coding chat',
    });
    insertFinishedSession(t, {
      id: 'sess-normal',
      agent: TEST_AGENT_ID,
      cwd: t.projectDir,
      title: 'Normal coding chat',
    });

    const pinRes = await t.app.inject({
      method: 'POST',
      url: '/api/chats/pin',
      headers: headers(),
      payload: { kind: 'session', id: 'sess-pinned', pinned: true },
    });
    expect(pinRes.statusCode).toBe(200);
    expect(pinRes.json()).toEqual({ ok: true, pinned: true });

    // GET /api/projects exposes `pinned: true` on the pinned chat only
    const listBefore = (
      await t.app.inject({ method: 'GET', url: '/api/projects', headers: headers() })
    ).json<ProjectListResponse>();
    const projBefore = listBefore.projects.find((p) => p.cwd === t.projectDir);
    expect(projBefore?.chats.find((c) => c.sessionId === 'sess-pinned')?.pinned).toBe(true);
    expect(projBefore?.chats.find((c) => c.sessionId === 'sess-normal')?.pinned).toBeUndefined();

    // Clear finished removes unpinned chat and leaves pinned chat intact
    const clearRes = await t.app.inject({
      method: 'POST',
      url: '/api/projects/clear-finished',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(clearRes.statusCode).toBe(200);

    const listAfterClear = (
      await t.app.inject({ method: 'GET', url: '/api/projects', headers: headers() })
    ).json<ProjectListResponse>();
    const projAfterClear = listAfterClear.projects.find((p) => p.cwd === t.projectDir);
    expect(projAfterClear?.chats.map((c) => c.sessionId)).toEqual(['sess-pinned']);

    // Project cannot be hidden or removed while it has a pinned chat
    const hideRes = await t.app.inject({
      method: 'POST',
      url: '/api/projects/hide',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(hideRes.statusCode).toBe(409);
    expect(hideRes.json().error.code).toBe('project_has_pinned');

    const removeWsRes = await t.app.inject({
      method: 'POST',
      url: '/api/workspaces/remove',
      headers: headers(),
      payload: { path: t.projectDir },
    });
    expect(removeWsRes.statusCode).toBe(409);
    expect(removeWsRes.json().error.code).toBe('project_has_pinned');

    // Explicit remove deletes the pinned chat and clears its pin so the project can be removed
    const removeChatRes = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { sessionId: 'sess-pinned' },
    });
    expect(removeChatRes.statusCode).toBe(200);

    const removeWsAfter = await t.app.inject({
      method: 'POST',
      url: '/api/workspaces/remove',
      headers: headers(),
      payload: { path: t.projectDir },
    });
    expect(removeWsAfter.statusCode).toBe(200);
  });

  it('skips pinned shells on /api/shells/clear-finished', async () => {
    insertFinishedSession(t, {
      id: 'shell-pinned',
      agent: 'shell',
      cwd: t.projectDir,
      title: 'Pinned shell',
    });
    insertFinishedSession(t, {
      id: 'shell-normal',
      agent: 'shell',
      cwd: t.projectDir,
      title: 'Normal shell',
    });

    await t.app.inject({
      method: 'POST',
      url: '/api/chats/pin',
      headers: headers(),
      payload: { kind: 'session', id: 'shell-pinned', pinned: true },
    });

    const clearRes = await t.app.inject({
      method: 'POST',
      url: '/api/shells/clear-finished',
      headers: headers(),
    });
    expect(clearRes.statusCode).toBe(200);

    const list = (
      await t.app.inject({ method: 'GET', url: '/api/projects', headers: headers() })
    ).json<ProjectListResponse>();
    expect(list.shells.map((s) => s.sessionId)).toEqual(['shell-pinned']);
    expect(list.shells[0]?.pinned).toBe(true);
  });

  it('skips pinned Pocket Agent chats on workspace delete-all', async () => {
    const workspaces = t.context.plannerWorkspaces.list();
    const wsId = workspaces[0]!.id;
    const pinnedChat = t.context.plannerChats.create({ workspaceId: wsId, title: 'Keep me' });
    const unpinnedChat = t.context.plannerChats.create({ workspaceId: wsId, title: 'Clear me' });

    const pinRes = await t.app.inject({
      method: 'POST',
      url: '/api/chats/pin',
      headers: headers(),
      payload: { kind: 'planner', id: pinnedChat.id, pinned: true },
    });
    expect(pinRes.statusCode).toBe(200);

    const clearRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/workspaces/${encodeURIComponent(wsId)}/chats`,
      headers: headers(),
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toEqual({ removed: 1 });

    const chatsRes = (
      await t.app.inject({
        method: 'GET',
        url: `/api/planner/chats?workspaceId=${encodeURIComponent(wsId)}`,
        headers: headers(),
      })
    ).json<PlannerChatListResponse>();
    expect(chatsRes.chats.map((c) => c.id)).toEqual([pinnedChat.id]);
    expect(chatsRes.chats[0]?.pinned).toBe(true);
    expect(chatsRes.chats.some((c) => c.id === unpinnedChat.id)).toBe(false);
  });

  it('refuses to delete a worktree (or its parent project) while a pinned item exists in that worktree', async () => {
    const wtRes = await t.app.inject({
      method: 'POST',
      url: '/api/projects/worktree',
      headers: headers(),
      payload: { cwd: t.projectDir, branchMode: 'new', branchName: 'feature/pinned-wt' },
    });
    expect(wtRes.statusCode).toBe(201);
    const wtCwd = wtRes.json().cwd as string;

    insertFinishedSession(t, {
      id: 'wt-pinned-session',
      agent: TEST_AGENT_ID,
      cwd: wtCwd,
      title: 'Pinned in worktree',
    });

    await t.app.inject({
      method: 'POST',
      url: '/api/chats/pin',
      headers: headers(),
      payload: { kind: 'session', id: 'wt-pinned-session', pinned: true },
    });

    // Worktree delete refused
    const delWtRes = await t.app.inject({
      method: 'POST',
      url: '/api/projects/worktree/delete',
      headers: headers(),
      payload: { cwd: wtCwd },
    });
    expect(delWtRes.statusCode).toBe(409);
    expect(delWtRes.json().error.code).toBe('worktree_has_pinned');
    expect(fs.existsSync(wtCwd)).toBe(true);

    // Parent project remove also refused because a child worktree has a pinned chat
    const delProjRes = await t.app.inject({
      method: 'POST',
      url: '/api/workspaces/remove',
      headers: headers(),
      payload: { path: t.projectDir },
    });
    expect(delProjRes.statusCode).toBe(409);
    expect(delProjRes.json().error.code).toBe('project_has_pinned');

    // Unpin -> worktree delete succeeds
    await t.app.inject({
      method: 'POST',
      url: '/api/chats/pin',
      headers: headers(),
      payload: { kind: 'session', id: 'wt-pinned-session', pinned: false },
    });

    const delWtAfter = await t.app.inject({
      method: 'POST',
      url: '/api/projects/worktree/delete',
      headers: headers(),
      payload: { cwd: wtCwd },
    });
    expect(delWtAfter.statusCode).toBe(200);
    expect(fs.existsSync(wtCwd)).toBe(false);
  });
});
