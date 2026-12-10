import childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentStatusSummary,
  MCP_SCOPES,
  type PlannerChat,
  type QueuedRunSummary,
  type SessionInfo,
} from '@pocketagent/protocol';
import { markChatRead } from '../src/chats/read-marks.js';
import { CHAT_READ_MARKS_EPOCH_KEY, writeSetting } from '../src/db/index.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { authHeaders, createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

function makeSessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'sess-1',
    title: 'Secret coding session title',
    agent: 'claude',
    agentDisplayName: 'Claude Code',
    cwd: '/secret/workspace/path',
    workspaceLabel: 'secret-workspace',
    status: 'running',
    busy: false,
    busySince: null,
    rateLimit: null,
    cols: 0,
    rows: 0,
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: null,
    lastActivityAt: 1_500,
    lastTurnEndedAt: 1_500,
    attachedClients: 0,
    epoch: 'e1',
    backend: 'direct',
    transport: 'structured',
    agentSessionId: 'conv-1',
    durable: false,
    adopted: false,
    adoptTargetId: null,
    skipPermissionsEnabled: false,
    pendingApprovalsCount: 0,
    voiceModeEnabled: false,
    ...overrides,
  } as SessionInfo;
}

describe('PA-250: GET /api/agents/summary', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('returns zero counts on a clean server and matches AgentStatusSummary schema', async () => {
    t = await createTestApp();
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const parsed = AgentStatusSummary.parse(res.json());
    expect(parsed).toMatchObject({
      needYou: 0,
      running: 0,
      unread: 0,
      idle: 0,
      queued: 0,
      byKind: {
        coding: { needYou: 0, running: 0, unread: 0, idle: 0 },
        pocket: { needYou: 0, running: 0, unread: 0 },
      },
    });
    expect(parsed.computedAt).toBeGreaterThan(0);
  });

  it('accepts cookie session and bound Hub pah_ credential, and refuses unauth / pam_ / pan_ / pax_ / master / in-process MCP', async () => {
    t = await createTestApp();

    // Unauthenticated -> 401
    const unauth = await t.app.inject({ method: 'GET', url: '/api/agents/summary' });
    expect(unauth.statusCode).toBe(401);

    // Cookie session -> 200
    const viaCookie = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(viaCookie.statusCode).toBe(200);

    // Bound Hub credential (pah_) -> 200
    const hubCred = t.context.hubCredentials.mint('Test Hub');
    const viaHub = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: { authorization: `Bearer ${hubCred.token}` },
    });
    expect(viaHub.statusCode).toBe(200);

    // Revoked Hub credential -> 401
    t.context.hubCredentials.revoke(hubCred.id);
    const viaRevokedHub = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: { authorization: `Bearer ${hubCred.token}` },
    });
    expect(viaRevokedHub.statusCode).toBe(401);

    // pam_, pan_, pax_, master token -> 401
    const pam = t.context.mcpTokens.mint('MCP Client', ['read', 'sessions', 'planner']);
    const pan = t.context.notesMcpAttach.issue('sess-notes', 'Vault');
    const pax = t.context.pageWatchTokens.mint('Extension');
    for (const [label, token] of [
      ['pam_', pam.token],
      ['pan_', pan.token],
      ['pax_', pax.token],
      ['master', TEST_TOKEN],
    ] as const) {
      const res = await t.app.inject({
        method: 'GET',
        url: '/api/agents/summary',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode, label).toBe(401);
    }

    // pax_ alongside a valid cookie is still refused with 401
    const paxWithCookie = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: { cookie: t.cookie, authorization: `Bearer ${pax.token}` },
    });
    expect(paxWithCookie.statusCode).toBe(401);

    // In-process MCP principal via InternalApiClient -> 403
    const internalApi = (
      t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpRes = await internalApi.request<{ error: { code: string } }>(
      { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
      'GET',
      '/api/agents/summary',
    );
    expect(mcpRes.status).toBe(403);
    expect(mcpRes.body.error.code).toBe('forbidden');
  });

  it('spawns zero subprocesses when serving GET /api/agents/summary', async () => {
    t = await createTestApp();
    const spawnSpy = vi.spyOn(childProcess, 'spawn');
    const spawnSyncSpy = vi.spyOn(childProcess, 'spawnSync');
    const execSpy = vi.spyOn(childProcess, 'exec');
    const execFileSpy = vi.spyOn(childProcess, 'execFile');
    const execSyncSpy = vi.spyOn(childProcess, 'execSync');
    const execFileSyncSpy = vi.spyOn(childProcess, 'execFileSync');

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(execSyncSpy).not.toHaveBeenCalled();
    expect(execFileSyncSpy).not.toHaveBeenCalled();
  });

  it('counts coding sessions (excluding terminals/shells), Pocket Agent chats, PA-199 resuming, and queued runs separately, with no metadata leaked', async () => {
    t = await createTestApp();
    writeSetting(t.db, CHAT_READ_MARKS_EPOCH_KEY, '1000');

    // Mark s-idle as read after its lastTurnEndedAt (5000); leave s-unread unread (lastTurnEndedAt 5000 > epoch 1000).
    markChatRead(t.db, 'session', 's-idle', 6_000);

    // Coding sessions fixture:
    // - 1 approval (needYou)
    // - 1 running (busy)
    // - 1 unread (finished turn after read mark)
    // - 1 idle (read)
    // - 1 raw terminal (EXCLUDED)
    // - 1 shell session (EXCLUDED)
    // - 1 exited session (EXCLUDED)
    // Plus 1 PA-199 resuming session in durableTurns (counts as running!)
    const liveSessions: SessionInfo[] = [
      makeSessionInfo({
        id: 's-approval',
        title: 'LEAK_CHECK_APPROVAL_TITLE',
        cwd: '/leak/check/path/approval',
        busy: true,
        busySince: 4_000,
        pendingApprovalsCount: 1,
      }),
      makeSessionInfo({
        id: 's-running',
        title: 'LEAK_CHECK_RUNNING_TITLE',
        busy: true,
        busySince: 4_500,
      }),
      makeSessionInfo({
        id: 's-unread',
        busy: false,
        busySince: null,
        lastTurnEndedAt: 5_000,
      }),
      makeSessionInfo({
        id: 's-idle',
        busy: false,
        busySince: null,
        lastTurnEndedAt: 5_000,
      }),
      makeSessionInfo({
        id: 't-terminal',
        agent: 'claude',
        transport: 'terminal',
        busy: true,
        busySince: 3_000,
      }),
      makeSessionInfo({
        id: 't-shell',
        agent: 'shell',
        transport: 'terminal',
        busy: false,
      }),
      makeSessionInfo({
        id: 's-exited',
        status: 'exited',
        busy: false,
      }),
    ];

    vi.spyOn(t.context.sessions, 'listLive').mockReturnValue(liveSessions);
    vi.spyOn(t.context.durableTurns, 'resumingSessionIds').mockReturnValue(['s-resuming']);
    vi.spyOn(t.context.sessions, 'find').mockImplementation((id) =>
      id === 's-resuming'
        ? makeSessionInfo({
            id: 's-resuming',
            status: 'interrupted',
            busy: false,
            busySince: null,
            resuming: true,
            resumingReason: 'Resuming after restart',
          })
        : null,
    );

    // Pocket Agent fixture:
    // - 1 awaitingApproval (needYou)
    // - 1 busy (running)
    // - 1 waiting on subagent / timer (running)
    // - 1 unread regular chat (unread)
    // - 1 read idle chat (EXCLUDED)
    // - 1 unread cron chat + its unread subagent (EXCLUDED, matching Kanban)
    // - 1 running cron chat (running)
    const plannerFixture: PlannerChat[] = [
      {
        id: 'p-approval',
        workspaceId: 'pw-1',
        workspaceName: 'LEAK_CHECK_PLANNER_WS',
        title: 'LEAK_CHECK_PLANNER_TITLE',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: false,
        busy: true,
        awaitingApproval: true,
        unread: false,
      },
      {
        id: 'p-running',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Running PA',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: false,
        busy: true,
        awaitingApproval: false,
        unread: false,
      },
      {
        id: 'p-waiting',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Waiting on subagent',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: false,
        busy: false,
        awaitingApproval: false,
        unread: false,
        pendingSubagentsCount: 2,
      },
      {
        id: 'p-unread',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Unread PA',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: false,
        busy: false,
        awaitingApproval: false,
        unread: true,
      },
      {
        id: 'p-idle',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Read PA',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 2_000,
        skipToolApprovalsEnabled: false,
        busy: false,
        awaitingApproval: false,
        unread: false,
      },
      {
        id: 'p-cron-unread',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Scheduled unread',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: true,
        cronJobId: 'cron-1',
        busy: false,
        awaitingApproval: false,
        unread: true,
      },
      {
        id: 'p-cron-sub-unread',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Scheduled subagent unread',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: true,
        parentChatId: 'p-cron-unread',
        busy: false,
        awaitingApproval: false,
        unread: true,
      },
      {
        id: 'p-cron-running',
        workspaceId: 'pw-1',
        workspaceName: 'Default',
        title: 'Scheduled running',
        lastModelId: 'gpt-4o',
        createdAt: 1_000,
        lastActivityAt: 5_000,
        skipToolApprovalsEnabled: true,
        cronJobId: 'cron-2',
        busy: true,
        awaitingApproval: false,
        unread: false,
      },
    ];
    vi.spyOn(t.context.plannerChats, 'list').mockReturnValue(plannerFixture);

    // Queued runs: 2 webhook deliveries + 1 queued prompt = 3 queued (never folded into needYou)
    const makeQueued = (id: string, kind: 'webhook' | 'prompt'): QueuedRunSummary => ({
      id,
      kind,
      title: `LEAK_CHECK_QUEUED_${id}`,
      webhookId: kind === 'webhook' ? 'wh-1' : null,
      webhookName: kind === 'webhook' ? 'Jira' : null,
      sessionId: kind === 'prompt' ? 's-running' : null,
      agent: 'claude',
      agentDisplayName: 'Claude Code',
      position: 1,
      queuedAt: 5_000,
      skipPermissionsEnabled: false,
      resumesConversationId: null,
    });
    vi.spyOn(t.context.webhooks, 'queuedByTree').mockReturnValue(
      new Map([['/repo/a', [makeQueued('q-wh-1', 'webhook'), makeQueued('q-wh-2', 'webhook')]]]),
    );
    vi.spyOn(t.context.promptQueue, 'queuedByTree').mockReturnValue(
      new Map([['/repo/b', [makeQueued('q-pr-1', 'prompt')]]]),
    );

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    const body = AgentStatusSummary.parse(res.json());

    // Expected:
    // coding: needYou=1 (s-approval), running=2 (s-running + s-resuming), unread=1 (s-unread), idle=1 (s-idle)
    // pocket: needYou=1 (p-approval), running=3 (p-running + p-waiting + p-cron-running), unread=1 (p-unread)
    // totals: needYou=2, running=5, unread=2, idle=1, queued=3
    expect(body.byKind).toEqual({
      coding: { needYou: 1, running: 2, unread: 1, idle: 1 },
      pocket: { needYou: 1, running: 3, unread: 1 },
    });
    expect(body.needYou).toBe(2);
    expect(body.running).toBe(5);
    expect(body.unread).toBe(2);
    expect(body.idle).toBe(1);
    expect(body.queued).toBe(3);

    // Strict counts-only check: exact key set and zero leaked titles/paths/ids.
    expect(Object.keys(body).sort()).toEqual([
      'byKind',
      'computedAt',
      'idle',
      'needYou',
      'queued',
      'running',
      'unread',
    ]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('LEAK_CHECK');
    expect(serialized).not.toContain('s-approval');
    expect(serialized).not.toContain('p-approval');
    expect(serialized).not.toContain('/leak/check');
  });

  it('computes real Pocket Agent unread counts from chat_read_marks', async () => {
    t = await createTestApp();
    writeSetting(t.db, CHAT_READ_MARKS_EPOCH_KEY, '1000');

    const chat = t.context.plannerChats.create({ title: 'Test planner chat' });
    // Newly created chat is stamped read at creation -> unread is false.
    let res = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(res.json().byKind.pocket.unread).toBe(0);

    // Advance last_activity_at past the read mark (simulating a finished turn).
    const later = Date.now() + 10_000;
    t.db.prepare('UPDATE planner_chats SET last_activity_at = ? WHERE id = ?').run(later, chat.id);

    res = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(res.json().byKind.pocket.unread).toBe(1);
    expect(res.json().unread).toBe(1);

    // Marking the chat read clears unread immediately.
    markChatRead(t.db, 'planner', chat.id, later + 1);
    res = await t.app.inject({
      method: 'GET',
      url: '/api/agents/summary',
      headers: authHeaders(t.cookie),
    });
    expect(res.json().byKind.pocket.unread).toBe(0);
    expect(res.json().unread).toBe(0);
  });
});
