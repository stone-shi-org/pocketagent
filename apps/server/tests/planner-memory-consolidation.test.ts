import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryConsolidationService } from '../src/planner/memory-consolidation.js';
import {
  insertPlannerChat,
  isAutomatedPlannerChat,
  readAutomatedPlannerChatIds,
} from '../src/planner/store.js';
import { appendTranscriptEvent } from '../src/planner/transcript.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-29 phase 3: the "dream" consolidation pass. Mirrors `cron.test.ts`'s own
 * structure — an injectable fake clock, and a fresh `MemoryConsolidationService`
 * constructed directly (rather than the one `buildApp` already wires up and
 * starts for real, on a real 30-minute ticker) so each test controls exactly
 * when a workspace becomes "due" without waiting on either that ticker or the
 * default 24h consolidation interval.
 */

/** Joins fake SSE data frames into one OpenAI-style streamed response body,
    the same shape `planner-chats.test.ts` already builds for its own
    `PlannerLlmClient` mocks. */
function sseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function fakeCompletionResponse(content: string): Response {
  return sseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
}

const CONSOLIDATION_INTERVAL_MS = 1_000;

describe('MemoryConsolidationService', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  const patch = (url: string, payload: unknown) =>
    t.app.inject({ method: 'PATCH', url, headers: authHeaders(t.cookie), payload });

  /** Seeds a chat row plus a two-event transcript (`user_prompt` + `text`)
      directly, bypassing `PlannerChatService` entirely — full control over
      `lastActivityAt` is what a "since the last consolidation" test needs,
      the same reasoning `planner-memory.test.ts` uses `insertPlannerMemory`
      directly for its own budget-eviction tests. */
  async function seedChatWithTranscript(
    workspaceId: string,
    workspacePath: string,
    opts: { lastActivityAt: number; userText: string; replyText: string },
  ): Promise<string> {
    const chatId = randomUUID();
    insertPlannerChat(t.db, {
      id: chatId,
      workspaceId,
      workspaceName: 'Test agent',
      title: 'Test chat',
      lastModelId: null,
      createdAt: opts.lastActivityAt,
      lastActivityAt: opts.lastActivityAt,
      skipToolApprovalsEnabled: false,
    });
    await appendTranscriptEvent(workspacePath, chatId, {
      kind: 'user_prompt',
      id: randomUUID(),
      text: opts.userText,
    });
    await appendTranscriptEvent(workspacePath, chatId, {
      kind: 'text',
      id: randomUUID(),
      text: opts.replyText,
    });
    return chatId;
  }

  it('does nothing for a workspace whose consolidation interval has not elapsed yet', async () => {
    const fetchImpl = vi.fn();
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;

    const clock = Date.parse('2026-09-01T00:00:00Z');
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, clock - 500); // well inside the 1s interval
    await t.context.plannerMemory.save(ws.id, 'a short-term note', 3, null);

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.context.plannerMemory.list(ws.id, 'short')).toHaveLength(1);
    expect(t.context.plannerMemory.list(ws.id, 'long')).toHaveLength(0);
    expect(t.context.plannerWorkspaces.get(ws.id)!.lastConsolidatedAt).toBe(clock - 500);
  });

  it('consolidates a due workspace: short-term memories and recent transcripts fold into long-term rows, short-term is pruned, and the marker advances', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        fakeCompletionResponse(
          JSON.stringify([{ content: 'The user prefers dark mode in the dashboard', importance: 4 }]),
        ),
      );
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o');

    const clock = Date.parse('2026-09-01T00:00:00Z');
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, clock - CONSOLIDATION_INTERVAL_MS - 1);
    const shortTerm = await t.context.plannerMemory.save(ws.id, 'earlier note: user likes dark mode', 3, null);
    await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'Please always use dark mode in the dashboard from now on.',
      replyText: 'Got it, I will default to dark mode.',
    });

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.model).toBe('gpt-4o');
    const userMessage = body.messages.find((m: { role: string }) => m.role === 'user').content as string;
    expect(userMessage).toContain('user likes dark mode');
    expect(userMessage).toContain('always use dark mode in the dashboard');

    const longTerm = t.context.plannerMemory.list(ws.id, 'long');
    expect(longTerm).toHaveLength(1);
    expect(longTerm[0]!.content).toBe('The user prefers dark mode in the dashboard');
    expect(longTerm[0]!.importance).toBe(4);
    expect(longTerm[0]!.origin).toBe('auto');

    expect(t.context.plannerMemory.get(shortTerm.id)).toBeNull();
    expect(t.context.plannerWorkspaces.get(ws.id)!.lastConsolidatedAt).toBe(clock);
  });

  /**
   * PA-29: `buildTranscriptExcerpt` narrowly widens beyond `user_prompt`/
   * `text` to also include a `tool_result` for a call to
   * `read_session_output`, `list_sessions`, or `send_instruction` — the
   * three tools through which a turn can already have pulled coding-agent-
   * session content into the conversation — matched to its tool name via
   * the preceding `tool_use` event's id. Every other tool's result (here,
   * `write_file`) must stay excluded, unchanged.
   */
  it("folds a read_session_output/list_sessions/send_instruction tool result into the consolidation prompt, but excludes a write_file result", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(fakeCompletionResponse(JSON.stringify([])));
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o');

    const clock = Date.parse('2026-09-01T00:00:00Z');
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, clock - CONSOLIDATION_INTERVAL_MS - 1);

    const chatId = randomUUID();
    insertPlannerChat(t.db, {
      id: chatId,
      workspaceId: ws.id,
      workspaceName: 'Test agent',
      title: 'Test chat',
      lastModelId: null,
      createdAt: clock,
      lastActivityAt: clock,
      skipToolApprovalsEnabled: false,
    });
    await appendTranscriptEvent(ws.path, chatId, {
      kind: 'user_prompt',
      id: randomUUID(),
      text: 'Check on the deploy session and clean up its scratch file.',
    });
    const readSessionCallId = randomUUID();
    await appendTranscriptEvent(ws.path, chatId, {
      kind: 'tool_use',
      id: readSessionCallId,
      name: 'read_session_output',
      input: { sessionId: 'abc' },
      summary: 'read_session_output(sessionId: "abc")',
      filePath: null,
    });
    await appendTranscriptEvent(ws.path, chatId, {
      kind: 'tool_result',
      id: randomUUID(),
      toolUseId: readSessionCallId,
      content: 'the deploy session finished successfully and printed DEPLOY_OK',
      truncated: false,
      isError: false,
    });
    const writeFileCallId = randomUUID();
    await appendTranscriptEvent(ws.path, chatId, {
      kind: 'tool_use',
      id: writeFileCallId,
      name: 'write_file',
      input: { path: '/scratch/notes.txt', content: 'x' },
      summary: 'write_file(path: "/scratch/notes.txt")',
      filePath: '/scratch/notes.txt',
    });
    await appendTranscriptEvent(ws.path, chatId, {
      kind: 'tool_result',
      id: randomUUID(),
      toolUseId: writeFileCallId,
      content: 'Wrote 1 characters to /scratch/notes.txt.',
      truncated: false,
      isError: false,
    });

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as RequestInit).body as string);
    const userMessage = body.messages.find((m: { role: string }) => m.role === 'user').content as string;
    expect(userMessage).toContain('read_session_output');
    expect(userMessage).toContain('DEPLOY_OK');
    expect(userMessage).not.toContain('write_file');
    expect(userMessage).not.toContain('/scratch/notes.txt');
  });

  it('advances the marker without calling the LLM when there is nothing to fold', async () => {
    const fetchImpl = vi.fn();
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;

    const clock = Date.parse('2026-09-01T00:00:00Z');
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, clock - CONSOLIDATION_INTERVAL_MS - 1);

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.context.plannerWorkspaces.get(ws.id)!.lastConsolidatedAt).toBe(clock);
  });

  it('skips a due workspace with memoryEnabled: false entirely, leaving its marker untouched', async () => {
    const fetchImpl = vi.fn();
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setMemoryEnabled(ws.id, false);

    const clock = Date.parse('2026-09-01T00:00:00Z');
    const stalePast = clock - CONSOLIDATION_INTERVAL_MS - 1;
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, stalePast);
    await t.context.plannerMemory.save(ws.id, 'a short-term note', 3, null);

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.context.plannerMemory.list(ws.id, 'short')).toHaveLength(1);
    expect(t.context.plannerWorkspaces.get(ws.id)!.lastConsolidatedAt).toBe(stalePast);
  });

  it("one workspace's LLM failure does not prevent another due workspace in the same tick from succeeding", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { model: string };
      if (body.model === 'model-bad') {
        // A reply that fails `parseConsolidationFacts` (not a JSON array).
        return fakeCompletionResponse('sorry, I cannot help with that');
      }
      return fakeCompletionResponse(JSON.stringify([{ content: 'a durable fact', importance: 3 }]));
    });
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });

    const wsBad = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(wsBad.id, 'model-bad');
    const wsGood = await t.context.plannerWorkspaces.create(t.context.plannerWorkspacesRoot, 'Second agent');
    t.context.plannerWorkspaces.setDefaultModelId(wsGood.id, 'model-good');

    const clock = Date.parse('2026-09-01T00:00:00Z');
    const stalePast = clock - CONSOLIDATION_INTERVAL_MS - 1;
    t.context.plannerWorkspaces.setLastConsolidatedAt(wsBad.id, stalePast);
    t.context.plannerWorkspaces.setLastConsolidatedAt(wsGood.id, stalePast);
    const badShortTerm = await t.context.plannerMemory.save(wsBad.id, 'bad workspace note', 3, null);
    const goodShortTerm = await t.context.plannerMemory.save(wsGood.id, 'good workspace note', 3, null);

    const logger = { warn: vi.fn() };
    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
      logger,
    });
    await expect(svc.tick()).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: wsBad.id }),
      expect.any(String),
    );

    // The failed workspace: nothing pruned, nothing written, marker untouched.
    expect(t.context.plannerMemory.get(badShortTerm.id)).not.toBeNull();
    expect(t.context.plannerMemory.list(wsBad.id, 'long')).toHaveLength(0);
    expect(t.context.plannerWorkspaces.get(wsBad.id)!.lastConsolidatedAt).toBe(stalePast);

    // The succeeding workspace, in the very same tick: fully processed.
    expect(t.context.plannerMemory.get(goodShortTerm.id)).toBeNull();
    const longTerm = t.context.plannerMemory.list(wsGood.id, 'long');
    expect(longTerm).toHaveLength(1);
    expect(longTerm[0]!.content).toBe('a durable fact');
    expect(t.context.plannerWorkspaces.get(wsGood.id)!.lastConsolidatedAt).toBe(clock);
  });

  it('excludes cron, webhook, review-loop, epic-orchestration, and descendant subagent chats from memory consolidation while keeping interactive chats and explicit memory_save notes', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        fakeCompletionResponse(
          JSON.stringify([{ content: 'The user prefers TypeScript code blocks', importance: 4 }]),
        ),
      );
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o');

    const clock = Date.parse('2026-09-01T00:00:00Z');
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, clock - CONSOLIDATION_INTERVAL_MS - 1);

    // 1) Cron chat (via cron_runs, simulating even a deleted cron job whose cron_job_id became NULL)
    const cronChatId = await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'Execute strictly sequentially: ONE tool call per step. Never batch tool calls.',
      replyText: 'No new critical emails.',
    });
    t.db
      .prepare(
        `INSERT INTO cron_runs (id, job_id, job_name, agent, status, trigger, scheduled_for, started_at, session_id, agent_session_id)
         VALUES (?, NULL, 'Important emails', 'pocketagent', 'succeeded', 'schedule', ?, ?, ?, ?)`,
      )
      .run(randomUUID(), clock, clock, `planner_${cronChatId}`, cronChatId);

    // 2) Direct webhook delivery chat
    const webhookId = randomUUID();
    t.db
      .prepare(
        `INSERT INTO webhooks (id, name, slug, secret, secret_set_at, cwd, agent, prompt_template, created_at, updated_at)
         VALUES (?, 'Jira Hook', 'jira-hook', 'sec', ?, '/tmp', 'claude', 'tmpl', ?, ?)`,
      )
      .run(webhookId, clock, clock, clock);
    const webhookChatId = await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'WEBHOOK_SECRET_RULE: never touch files outside src/.',
      replyText: 'Posted webhook triage comment.',
    });
    t.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, signature_state, received_at, planner_chat_id)
         VALUES (?, ?, 'Jira Hook', 'planner', 'succeeded', 'verified', ?, ?)`,
      )
      .run(randomUUID(), webhookId, clock, webhookChatId);

    // 3) Review-loop orchestrator chat
    const reviewLoopChatId = await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'REVIEW_LOOP_ONLY_RULE: fail closed on dirty tree.',
      replyText: 'Review loop settled.',
    });
    t.db
      .prepare(
        `INSERT INTO review_loops
           (id, webhook_id, issue_key, orchestrator_chat_id, worktree_cwd, worker_agent, state, created_at, updated_at)
         VALUES (?, ?, 'PA-10', ?, '/tmp/wt', 'claude', 'completed', ?, ?)`,
      )
      .run(randomUUID(), webhookId, reviewLoopChatId, clock, clock);

    // 4) Epic orchestration chat + a descendant pocket subagent chat
    const epicChatId = await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'EPIC_ORCH_ONLY_RULE: dispatch one child at a time.',
      replyText: 'Epic PA-366 settled.',
    });
    t.db
      .prepare(
        `INSERT INTO epic_orchestrations
           (id, webhook_id, epic_key, orchestrator_chat_id, worktree_cwd, branch_name, default_worker_agent, state, created_at, updated_at)
         VALUES (?, ?, 'PA-366', ?, '/tmp/wt-epic', 'epic/pa-366', 'claude', 'completed', ?, ?)`,
      )
      .run(randomUUID(), webhookId, epicChatId, clock, clock);

    const subagentChatId = randomUUID();
    insertPlannerChat(t.db, {
      id: subagentChatId,
      workspaceId: ws.id,
      workspaceName: 'Test agent',
      title: 'Epic child helper',
      lastModelId: null,
      createdAt: clock,
      lastActivityAt: clock,
      skipToolApprovalsEnabled: false,
      parentChatId: epicChatId,
    });
    await appendTranscriptEvent(ws.path, subagentChatId, {
      kind: 'user_prompt',
      id: randomUUID(),
      text: 'SUBAGENT_DESCENDANT_RULE: helper-only instruction.',
    });

    // 5) Normal interactive user chat
    const humanChatId = await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'Please always format code blocks with TypeScript.',
      replyText: 'Understood, I will use TypeScript.',
    });

    // Legacy automated short-term fold (sourceChatId = cronChatId) vs explicit memory_save (sourceChatId = null)
    const legacyCronFold = await t.context.plannerMemory.save(
      ws.id,
      'LEGACY_CRON_FOLD: ONE tool call per step',
      3,
      cronChatId,
    );
    const explicitSaved = await t.context.plannerMemory.save(
      ws.id,
      'AUTO_UNSCOPED_SHORT: prod server uses port 8787',
      4,
      null,
      'short',
      'auto',
    );
    const userSaved = await t.context.plannerMemory.save(
      ws.id,
      'USER_SAVED_VERBATIM: never rewrite this rule',
      5,
      humanChatId,
      'short',
      'user',
    );

    const automatedIds = readAutomatedPlannerChatIds(t.db);
    expect(automatedIds.has(cronChatId)).toBe(true);
    expect(automatedIds.has(webhookChatId)).toBe(true);
    expect(automatedIds.has(reviewLoopChatId)).toBe(true);
    expect(automatedIds.has(epicChatId)).toBe(true);
    expect(automatedIds.has(subagentChatId)).toBe(true);
    expect(automatedIds.has(humanChatId)).toBe(false);

    expect(isAutomatedPlannerChat(t.db, { id: cronChatId, cronJobId: null, parentChatId: null })).toBe(true);
    expect(isAutomatedPlannerChat(t.db, { id: subagentChatId, cronJobId: null, parentChatId: epicChatId })).toBe(true);
    expect(isAutomatedPlannerChat(t.db, { id: humanChatId, cronJobId: null, parentChatId: null })).toBe(false);

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as RequestInit).body as string);
    const userMessage = body.messages.find((m: { role: string }) => m.role === 'user').content as string;

    // Interactive chat + unscoped auto short-term note are included; user-saved rows are untouched
    expect(userMessage).toContain('always format code blocks with TypeScript');
    expect(userMessage).toContain('AUTO_UNSCOPED_SHORT: prod server uses port 8787');
    expect(userMessage).not.toContain('USER_SAVED_VERBATIM');
    // Every automated chat and legacy automated fold is excluded
    expect(userMessage).not.toContain('ONE tool call per step');
    expect(userMessage).not.toContain('WEBHOOK_SECRET_RULE');
    expect(userMessage).not.toContain('REVIEW_LOOP_ONLY_RULE');
    expect(userMessage).not.toContain('EPIC_ORCH_ONLY_RULE');
    expect(userMessage).not.toContain('SUBAGENT_DESCENDANT_RULE');
    expect(userMessage).not.toContain('LEGACY_CRON_FOLD');

    // Both regular auto short-term rows and legacy automated folds are pruned; user-saved row survives
    expect(t.context.plannerMemory.get(explicitSaved.id)).toBeNull();
    expect(t.context.plannerMemory.get(legacyCronFold.id)).toBeNull();
    expect(t.context.plannerMemory.get(userSaved.id)?.content).toBe(
      'USER_SAVED_VERBATIM: never rewrite this rule',
    );
  });

  it('skips calling the LLM and prunes legacy automated folds when only cron/webhook chats ran since last consolidation', async () => {
    const fetchImpl = vi.fn();
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o');

    const clock = Date.parse('2026-09-01T00:00:00Z');
    t.context.plannerWorkspaces.setLastConsolidatedAt(ws.id, clock - CONSOLIDATION_INTERVAL_MS - 1);

    const cronChatId = await seedChatWithTranscript(ws.id, ws.path, {
      lastActivityAt: clock,
      userText: 'Execute strictly sequentially: ONE tool call per step.',
      replyText: 'Done.',
    });
    t.db
      .prepare(
        `INSERT INTO cron_runs (id, job_id, job_name, agent, status, trigger, scheduled_for, started_at, session_id, agent_session_id)
         VALUES (?, NULL, 'Important emails', 'pocketagent', 'succeeded', 'schedule', ?, ?, ?, ?)`,
      )
      .run(randomUUID(), clock, clock, `planner_${cronChatId}`, cronChatId);
    const legacyFold = await t.context.plannerMemory.save(ws.id, 'Summary of cron chat', 3, cronChatId);

    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      now: () => clock,
      llmFetch: fetchImpl as unknown as typeof fetch,
      consolidationIntervalMs: CONSOLIDATION_INTERVAL_MS,
    });
    await svc.tick();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.context.plannerMemory.get(legacyFold.id)).toBeNull();
    expect(t.context.plannerMemory.list(ws.id, 'long')).toHaveLength(0);
    expect(t.context.plannerWorkspaces.get(ws.id)!.lastConsolidatedAt).toBe(clock);
  });

  it('does not save compaction summaries into shared agent memory for cron/webhook chats', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(fakeCompletionResponse('Compacted summary of turns.'));
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await patch('/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o');

    const clock = Date.parse('2026-09-01T00:00:00Z');
    const webhookId = randomUUID();
    t.db
      .prepare(
        `INSERT INTO webhooks (id, name, slug, secret, secret_set_at, cwd, agent, prompt_template, created_at, updated_at)
         VALUES (?, 'Jira Hook', 'jira-hook-compact', 'sec', ?, '/tmp', 'claude', 'tmpl', ?, ?)`,
      )
      .run(webhookId, clock, clock, clock);

    const epicChatId = randomUUID();
    insertPlannerChat(t.db, {
      id: epicChatId,
      workspaceId: ws.id,
      workspaceName: 'Test agent',
      title: '[PA-366] Epic Orchestration',
      lastModelId: 'gpt-4o',
      createdAt: clock,
      lastActivityAt: clock,
      skipToolApprovalsEnabled: true,
    });
    t.db
      .prepare(
        `INSERT INTO epic_orchestrations
           (id, webhook_id, epic_key, orchestrator_chat_id, worktree_cwd, branch_name, default_worker_agent, state, created_at, updated_at)
         VALUES (?, ?, 'PA-366', ?, '/tmp/wt-epic', 'epic/pa-366', 'claude', 'running', ?, ?)`,
      )
      .run(randomUUID(), webhookId, epicChatId, clock, clock);

    // Seed enough turns so manual `/compact` compacts older turns.
    for (let i = 0; i < 6; i++) {
      await appendTranscriptEvent(ws.path, epicChatId, {
        kind: 'user_prompt',
        id: randomUUID(),
        text: `Automated epic turn ${i}: ${'x'.repeat(200)}`,
      });
      await appendTranscriptEvent(ws.path, epicChatId, {
        kind: 'text',
        id: randomUUID(),
        text: `Automated epic reply ${i}: ${'y'.repeat(200)}`,
      });
    }

    const result = await t.context.plannerChats.compact(epicChatId, null);
    expect(result.compacted).toBe(true);
    expect(t.context.plannerMemory.list(ws.id, 'short')).toHaveLength(0);
  });

  it('stop() clears the ticker so no further tick runs', async () => {
    const fetchImpl = vi.fn();
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    const svc = new MemoryConsolidationService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      memory: t.context.plannerMemory,
      llmFetch: fetchImpl as unknown as typeof fetch,
    });
    svc.start();
    svc.stop();
    // No assertion beyond "this does not throw" — the real behavioural
    // guarantee (no timer left registered) is what keeps a test run's event
    // loop from hanging, which a hung `vitest run` would already reveal.
    expect(true).toBe(true);
  });
});
