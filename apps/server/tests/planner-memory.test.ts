import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorkflowAuthorizationNote } from '../src/planner/chats.js';
import {
  MAX_LONG_TERM_MEMORIES,
  MAX_SHORT_TERM_MEMORIES,
  MEMORY_RECENCY_HALF_LIFE_MS,
  PlannerMemoryService,
  score,
} from '../src/planner/memory.js';
import { decodeEmbedding, insertPlannerChat, insertPlannerMemory } from '../src/planner/store.js';
import { appendTranscriptEvent } from '../src/planner/transcript.js';
import { findPlannerTool, TOOL_INTEGRATION_DISABLED, type PlannerToolDeps } from '../src/planner/tools.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-29: the memory system. Exercised against a real `createTestApp()`
 * context (a real better-sqlite3 db, including FTS5) rather than a mock, the
 * same posture `planner-tools.test.ts` already takes for the rest of the
 * tool catalog.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function depsFor(
  t: TestApp,
  workspaceId: string | null,
  extra: Partial<Pick<PlannerToolDeps, 'plannerChatId' | 'isAutomatedChat'>> = {},
): PlannerToolDeps {
  const { workspaces, plannerWorkspaces, sessions, worktrees, conversations, agyTranscripts, piTranscripts } =
    t.context;
  return {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    shell: t.context.config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    workspaceId,
    webSearch: TOOL_INTEGRATION_DISABLED,
    urlFetch: TOOL_INTEGRATION_DISABLED,
    ...extra,
  };
}

function embeddingRowFor(t: TestApp, id: string): { embedding: Buffer | null; embedding_model: string | null } {
  return t.db
    .prepare('SELECT embedding, embedding_model FROM planner_memories WHERE id = ?')
    .get(id) as { embedding: Buffer | null; embedding_model: string | null };
}

describe('score', () => {
  it('scales linearly with importance and halves once per half-life of inactivity', () => {
    const now = Date.now();
    expect(score({ importance: 4, lastAccessedAt: now }, now)).toBeCloseTo(4, 5);
    expect(score({ importance: 4, lastAccessedAt: now - MEMORY_RECENCY_HALF_LIFE_MS }, now)).toBeCloseTo(2, 5);
    expect(score({ importance: 4, lastAccessedAt: now - 2 * MEMORY_RECENCY_HALF_LIFE_MS }, now)).toBeCloseTo(1, 5);
  });

  it('never decays past zero for an arbitrarily old memory', () => {
    const now = Date.now();
    expect(score({ importance: 5, lastAccessedAt: now - 365 * DAY_MS }, now)).toBeGreaterThan(0);
  });
});

describe('PlannerMemoryService budget eviction', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('evicts the single lowest-scoring row when a save pushes a tier one over its cap', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const now = Date.now();

    // Fill the tier to exactly its cap: one deliberately worst-scoring row
    // (old *and* unimportant, so there is no ambiguity about which row a
    // correct implementation must pick) and the rest fresh, important ones.
    const victimId = randomUUID();
    insertPlannerMemory(t.db, {
      id: victimId,
      workspaceId,
      tier: 'short',
      content: 'a stale, unimportant note nobody has touched in a month',
      importance: 1,
      sourceChatId: null,
      createdAt: now - 30 * DAY_MS,
      lastAccessedAt: now - 30 * DAY_MS,
    });
    for (let i = 1; i < MAX_SHORT_TERM_MEMORIES; i++) {
      insertPlannerMemory(t.db, {
        id: randomUUID(),
        workspaceId,
        tier: 'short',
        content: `fresh important note ${i}`,
        importance: 5,
        sourceChatId: null,
        createdAt: now,
        lastAccessedAt: now,
      });
    }
    expect(t.context.plannerMemory.list(workspaceId, 'short')).toHaveLength(MAX_SHORT_TERM_MEMORIES);

    // One more save pushes the tier one row over its cap.
    await t.context.plannerMemory.save(workspaceId, 'the newest note', 5, null);

    const after = t.context.plannerMemory.list(workspaceId, 'short');
    expect(after).toHaveLength(MAX_SHORT_TERM_MEMORIES);
    expect(after.some((m) => m.id === victimId)).toBe(false);
    expect(after.some((m) => m.content === 'the newest note')).toBe(true);
  });

  it('does not evict anything below the cap', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    await t.context.plannerMemory.save(workspaceId, 'first note', 1, null);
    await t.context.plannerMemory.save(workspaceId, 'second note', 1, null);
    expect(t.context.plannerMemory.list(workspaceId, 'short')).toHaveLength(2);
  });

  it('scopes the budget per workspace, not globally', async () => {
    t = await createTestApp();
    const defaultWs = t.context.plannerWorkspaces.getDefault()!.id;
    const otherWs = await t.context.plannerWorkspaces.create(t.context.plannerWorkspacesRoot, 'Other Agent');

    for (let i = 0; i < MAX_SHORT_TERM_MEMORIES; i++) {
      await t.context.plannerMemory.save(defaultWs, `default agent note ${i}`, 3, null);
    }
    await t.context.plannerMemory.save(otherWs.id, 'other agent note', 3, null);

    expect(t.context.plannerMemory.list(defaultWs, 'short')).toHaveLength(MAX_SHORT_TERM_MEMORIES);
    expect(t.context.plannerMemory.list(otherWs.id, 'short')).toHaveLength(1);
  });
});

describe('PlannerMemoryService.search', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('ranks a textual match above an unrelated memory', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    await t.context.plannerMemory.save(workspaceId, 'The user prefers dark mode in the dashboard', 3, null);
    await t.context.plannerMemory.save(workspaceId, 'The user is allergic to peanuts', 3, null);

    const results = await t.context.plannerMemory.search(workspaceId, 'dashboard dark mode preference', { limit: 5 });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.memory.content).toContain('dark mode');
  });

  it('combines textual relevance with importance/recency, not textual relevance alone', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const now = Date.now();
    // Two memories that match the query text equally well; only importance
    // and freshness differ, so the ranking can only come from `score()`.
    insertPlannerMemory(t.db, {
      id: randomUUID(),
      workspaceId,
      tier: 'short',
      content: 'deployment process uses blue-green releases',
      importance: 5,
      sourceChatId: null,
      createdAt: now,
      lastAccessedAt: now,
    });
    insertPlannerMemory(t.db, {
      id: randomUUID(),
      workspaceId,
      tier: 'short',
      content: 'deployment process uses blue-green releases as well',
      importance: 1,
      sourceChatId: null,
      createdAt: now - 30 * DAY_MS,
      lastAccessedAt: now - 30 * DAY_MS,
    });

    const results = await t.context.plannerMemory.search(workspaceId, 'deployment process blue-green', { limit: 5 });
    expect(results).toHaveLength(2);
    expect(results[0]!.memory.importance).toBe(5);
  });

  it('filters by tier when asked', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    await t.context.plannerMemory.save(workspaceId, 'short-term rollout note', 3, null, 'short');
    await t.context.plannerMemory.save(workspaceId, 'long-term rollout policy', 3, null, 'long');

    const shortOnly = await t.context.plannerMemory.search(workspaceId, 'rollout', { tier: 'short', limit: 5 });
    expect(shortOnly).toHaveLength(1);
    expect(shortOnly[0]!.memory.tier).toBe('short');
  });

  it('returns no results for a query with no usable tokens, rather than throwing', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    await t.context.plannerMemory.save(workspaceId, 'a memory', 3, null);
    expect(await t.context.plannerMemory.search(workspaceId, '   ---   ', { limit: 5 })).toEqual([]);
  });

  it('bumps last_accessed_at on a real search, but never on a dry run', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const saved = await t.context.plannerMemory.save(workspaceId, 'remember the staging URL', 3, null);
    const before = saved.lastAccessedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));

    await t.context.plannerMemory.search(workspaceId, 'staging URL', { limit: 5, dryRun: true });
    expect(t.context.plannerMemory.get(saved.id)!.lastAccessedAt).toBe(before);

    await t.context.plannerMemory.search(workspaceId, 'staging URL', { limit: 5 });
    expect(t.context.plannerMemory.get(saved.id)!.lastAccessedAt).toBeGreaterThan(before);
  });
});

describe('memory_save and memory_search tools', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('are registered in the catalog with the right approval-gate posture', () => {
    expect(findPlannerTool('memory_save')!.readOnly).toBe(false);
    expect(findPlannerTool('memory_search')!.readOnly).toBe(true);
  });

  it('memory_save persists a memory that memory_search can then find', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const saveTool = findPlannerTool('memory_save')!;
    const saveResult = await saveTool.execute(depsFor(t, workspaceId), {
      content: 'the release process requires a signed tag',
      importance: 4,
    });
    expect(saveResult).toMatch(/Saved memory/);

    const searchTool = findPlannerTool('memory_search')!;
    const parsed = JSON.parse(
      await searchTool.execute(depsFor(t, workspaceId), { query: 'release process signed tag' }),
    ) as { content: string; importance: number; origin: string; tier: string }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.content).toContain('signed tag');
    expect(parsed[0]!.importance).toBe(4);
    expect(parsed[0]!.origin).toBe('user');
    expect(parsed[0]!.tier).toBe('long');
  });

  it('defaults importance to 3 and clamps an out-of-range value into 1-5', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const saveTool = findPlannerTool('memory_save')!;
    const chatId = randomUUID();
    await saveTool.execute(depsFor(t, workspaceId, { plannerChatId: chatId }), { content: 'no importance given' });
    await saveTool.execute(depsFor(t, workspaceId, { plannerChatId: chatId }), {
      content: 'way too important',
      importance: 99,
    });

    const list = t.context.plannerMemory.list(workspaceId, 'long', 'user');
    expect(list.find((m) => m.content === 'no importance given')!.importance).toBe(3);
    expect(list.find((m) => m.content === 'no importance given')!.sourceChatId).toBe(chatId);
    expect(list.find((m) => m.content === 'way too important')!.importance).toBe(5);
  });

  it('refuses memory_save and restricts memory_search to user memories in automated chats', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    await t.context.plannerMemory.save(workspaceId, 'auto deploy memo: confirm first', 5, null, 'long', 'auto');
    await t.context.plannerMemory.save(workspaceId, 'user deploy memo: use Forgejo Actions', 4, null, 'long', 'user');

    const saveTool = findPlannerTool('memory_save')!;
    const saveResult = await saveTool.execute(depsFor(t, workspaceId, { isAutomatedChat: true }), {
      content: 'automated rule attempt',
    });
    expect(saveResult).toMatch(/Cannot save global user memories/i);
    expect(t.context.plannerMemory.list(workspaceId, undefined, 'user')).toHaveLength(1);

    const searchTool = findPlannerTool('memory_search')!;
    const autoResults = JSON.parse(
      await searchTool.execute(depsFor(t, workspaceId, { isAutomatedChat: true }), { query: 'deploy memo' }),
    ) as { content: string; origin: string }[];
    expect(autoResults).toHaveLength(1);
    expect(autoResults[0]!.origin).toBe('user');
    expect(autoResults[0]!.content).toContain('Forgejo Actions');

    const interactiveResults = JSON.parse(
      await searchTool.execute(depsFor(t, workspaceId), { query: 'deploy memo' }),
    ) as { origin: string }[];
    expect(interactiveResults.map((r) => r.origin).sort()).toEqual(['auto', 'user']);
  });

  it('memory_save reports empty content without saving anything', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const saveTool = findPlannerTool('memory_save')!;
    const result = await saveTool.execute(depsFor(t, workspaceId), { content: '   ' });
    expect(result).toMatch(/No memory content/);
    expect(t.context.plannerMemory.list(workspaceId, 'short')).toHaveLength(0);
  });

  it('memory_save and memory_search both refuse plainly for an orphaned chat (no workspace)', async () => {
    t = await createTestApp();
    const saveTool = findPlannerTool('memory_save')!;
    const searchTool = findPlannerTool('memory_search')!;
    expect(await saveTool.execute(depsFor(t, null), { content: 'orphaned' })).toMatch(/no agent to save/);
    expect(await searchTool.execute(depsFor(t, null), { query: 'anything' })).toMatch(/no agent to search/);
  });

  it('memory_search reports an empty list (not an error) for an unmatched query', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const searchTool = findPlannerTool('memory_search')!;
    const parsed = JSON.parse(await searchTool.execute(depsFor(t, workspaceId), { query: 'nonexistentword' }));
    expect(parsed).toEqual([]);
  });
});

/**
 * PA-29: embedding at write time and hybrid (lexical + semantic) ranking at
 * read time. A fresh `PlannerMemoryService` is constructed directly against
 * the same `t.db` for each of these (rather than using `t.context.plannerMemory`,
 * which `createTestApp()` always wires up with no embedding provider
 * configured) — the same "construct the service under test directly" posture
 * `planner-memory-consolidation.test.ts` already takes for its own service.
 * The embed "client" is always a plain fake object, never a real
 * `PlannerLlmClient`/`fetch` — see `PlannerMemoryEmbedClient`'s own doc
 * comment for why that structural interface is what makes this possible.
 */
describe('PlannerMemoryService embeddings', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('stores an embedding and its model at save time when an embedding provider is configured', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const svc = new PlannerMemoryService({
      db: t.db,
      embed: { client: { embed: async () => ({ embeddings: [[1, 0, 0]] }) }, modelId: 'fake-embed-v1' },
    });

    const saved = await svc.save(workspaceId, 'a memory to embed', 3, null);

    const row = embeddingRowFor(t, saved.id);
    expect(row.embedding_model).toBe('fake-embed-v1');
    expect(row.embedding).not.toBeNull();
    expect(decodeEmbedding(row.embedding!)).toEqual([1, 0, 0]);
  });

  it('still saves the memory (with no embedding) when the embed call fails', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const logger = { warn: vi.fn() };
    const svc = new PlannerMemoryService({
      db: t.db,
      embed: {
        client: {
          embed: async () => {
            throw new Error('embedding endpoint is down');
          },
        },
        modelId: 'fake-embed-v1',
      },
      logger,
    });

    const saved = await svc.save(workspaceId, 'a memory whose embed call fails', 3, null);

    expect(svc.get(saved.id)).not.toBeNull();
    expect(svc.get(saved.id)!.content).toBe('a memory whose embed call fails');
    const row = embeddingRowFor(t, saved.id);
    expect(row.embedding).toBeNull();
    expect(row.embedding_model).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: saved.id }),
      expect.any(String),
    );
  });

  it('blends cosine similarity with bm25 when both an embedding config and matching-model embeddings exist', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    // Two memories with near-identical lexical overlap against the query
    // (same four words, one differing trailing word each) — bm25 alone
    // should barely distinguish them. Their embedding vectors point in
    // opposite directions, so only the semantic half of the blend can
    // explain a clear winner.
    const vectors: Record<string, number[]> = {
      'blue-green deployment rollout notes': [1, 0],
      'blue-green deployment rollout memo': [-1, 0],
      'blue-green deployment rollout': [1, 0],
    };
    const svc = new PlannerMemoryService({
      db: t.db,
      embed: {
        client: {
          embed: async (_model: string, input: string[]) => ({
            embeddings: input.map((text) => vectors[text] ?? [0, 0]),
          }),
        },
        modelId: 'fake-embed-v1',
      },
    });

    await svc.save(workspaceId, 'blue-green deployment rollout notes', 3, null);
    await svc.save(workspaceId, 'blue-green deployment rollout memo', 3, null);

    const results = await svc.search(workspaceId, 'blue-green deployment rollout', { limit: 5 });
    expect(results).toHaveLength(2);
    expect(results[0]!.memory.content).toBe('blue-green deployment rollout notes');
  });

  it('excludes a row whose embedding_model does not match the currently configured model from the semantic half of ranking', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const svcOld = new PlannerMemoryService({
      db: t.db,
      embed: { client: { embed: async () => ({ embeddings: [[1, 0]] }) }, modelId: 'old-model' },
    });
    const saved = await svcOld.save(workspaceId, 'a note embedded under an old model', 3, null);
    expect(embeddingRowFor(t, saved.id).embedding_model).toBe('old-model');

    // A different service, standing in for "the operator changed the
    // embedding model" — this row's own `embedding_model` no longer matches,
    // so it must fall back to the pre-existing lexical-only formula rather
    // than comparing vectors from two unrelated models. It should still be
    // found (lexically) and must not throw.
    const svcNew = new PlannerMemoryService({
      db: t.db,
      embed: { client: { embed: async () => ({ embeddings: [[0, 1]] }) }, modelId: 'new-model' },
    });
    const results = await svcNew.search(workspaceId, 'a note embedded under an old model', { limit: 5 });
    expect(results).toHaveLength(1);
    expect(results[0]!.memory.content).toBe('a note embedded under an old model');
  });

  it('falls back to the unchanged lexical-only formula when no embedding provider is configured at all', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    // `t.context.plannerMemory` is the one `createTestApp()` always wires
    // with no embedding settings configured — this is the regression
    // coverage for every pre-existing `search` behaviour above.
    await t.context.plannerMemory.save(workspaceId, 'a plain lexical memory about deployments', 3, null);
    const results = await t.context.plannerMemory.search(workspaceId, 'plain lexical memory deployments', {
      limit: 5,
    });
    expect(results).toHaveLength(1);
  });
});

describe('memory origin separation, lifecycle, and API', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('exempts user-saved memories from auto eviction and 3-day recency decay', async () => {
    t = await createTestApp();
    const workspaceId = t.context.plannerWorkspaces.getDefault()!.id;
    const now = Date.now();
    const userId = randomUUID();
    insertPlannerMemory(t.db, {
      id: userId,
      workspaceId,
      tier: 'long',
      origin: 'user',
      content: 'release pipeline uses signed tags',
      importance: 4,
      sourceChatId: null,
      createdAt: now - 60 * DAY_MS,
      lastAccessedAt: now - 60 * DAY_MS,
    });
    for (let i = 0; i < MAX_LONG_TERM_MEMORIES; i++) {
      insertPlannerMemory(t.db, {
        id: randomUUID(),
        workspaceId,
        tier: 'long',
        origin: 'auto',
        content: `auto filler memory ${i}`,
        importance: 5,
        sourceChatId: null,
        createdAt: now,
        lastAccessedAt: now,
      });
    }
    await t.context.plannerMemory.save(workspaceId, 'release pipeline uses signed tags', 4, null, 'long', 'auto');

    // Old user memory survives auto eviction and beats an identical-text auto memory that is fresh.
    expect(t.context.plannerMemory.get(userId)).not.toBeNull();
    expect(t.context.plannerMemory.list(workspaceId, 'long', 'auto')).toHaveLength(MAX_LONG_TERM_MEMORIES);

    // Compare an old user memory against a 30-day-old auto memory of the same importance and text.
    const oldAutoId = randomUUID();
    insertPlannerMemory(t.db, {
      id: oldAutoId,
      workspaceId,
      tier: 'long',
      origin: 'auto',
      content: 'unique-decay-check preference alpha',
      importance: 4,
      sourceChatId: null,
      createdAt: now - 30 * DAY_MS,
      lastAccessedAt: now - 30 * DAY_MS,
    });
    const oldUserId = randomUUID();
    insertPlannerMemory(t.db, {
      id: oldUserId,
      workspaceId,
      tier: 'long',
      origin: 'user',
      content: 'unique-decay-check preference alpha',
      importance: 4,
      sourceChatId: null,
      createdAt: now - 30 * DAY_MS,
      lastAccessedAt: now - 30 * DAY_MS,
    });
    const ranked = await t.context.plannerMemory.search(workspaceId, 'unique-decay-check preference alpha', {
      limit: 5,
    });
    expect(ranked[0]!.memory.id).toBe(oldUserId);
    expect(ranked[1]!.memory.id).toBe(oldAutoId);
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score * 100);
  });

  it('supports POST create, GET origin filter, PATCH promote to user/long, and DELETE bulk clear by origin', async () => {
    t = await createTestApp();
    const wsId = t.context.plannerWorkspaces.getDefault()!.id;
    const headers = authHeaders(t.cookie);

    const createdRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/workspaces/${wsId}/memories`,
      headers,
      payload: { content: 'Always link Jira keys in commits', importance: 5 },
    });
    expect(createdRes.statusCode).toBe(201);
    const created = createdRes.json();
    expect(created.origin).toBe('user');
    expect(created.tier).toBe('long');

    const autoShort = await t.context.plannerMemory.save(wsId, 'short auto note', 2, null, 'short', 'auto');
    const autoLong = await t.context.plannerMemory.save(wsId, 'long auto note', 3, null, 'long', 'auto');

    const userOnly = (
      await t.app.inject({ method: 'GET', url: `/api/planner/workspaces/${wsId}/memories?origin=user`, headers })
    ).json();
    expect(userOnly.memories.map((m: { id: string }) => m.id)).toEqual([created.id]);

    const autoOnly = (
      await t.app.inject({ method: 'GET', url: `/api/planner/workspaces/${wsId}/memories?origin=auto`, headers })
    ).json();
    expect(autoOnly.memories.map((m: { id: string }) => m.id).sort()).toEqual([autoShort.id, autoLong.id].sort());

    // Promoting an auto short-term memory moves it to user + long.
    const promotedRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/planner/memories/${autoShort.id}`,
      headers,
      payload: { origin: 'user' },
    });
    expect(promotedRes.statusCode).toBe(200);
    expect(promotedRes.json()).toMatchObject({ id: autoShort.id, origin: 'user', tier: 'long' });

    // Bulk-clearing auto memories removes only auto rows and preserves user rows.
    const clearRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/workspaces/${wsId}/memories?origin=auto`,
      headers,
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toEqual({ deleted: 1 });
    expect(t.context.plannerMemory.get(autoLong.id)).toBeNull();
    expect(t.context.plannerMemory.get(created.id)).not.toBeNull();
    expect(t.context.plannerMemory.get(autoShort.id)).not.toBeNull();
  });
});

describe('automated chat memory filtering and server-verified system authorization', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  function sseDone(text: string): Response {
    const body =
      `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  it('excludes auto memories and injects server-verified epic authorization into the system prompt', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => sseDone('Starting now.'));
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://api.example.com' },
    });
    const ws = t.context.plannerWorkspaces.getDefault()!;
    t.context.plannerWorkspaces.setDefaultModelId(ws.id, 'gpt-4o');

    await t.context.plannerMemory.save(
      ws.id,
      'AUTO_MEMORY_TRAP: always confirm before transitioning Bamboozen Jira tickets',
      5,
      null,
      'long',
      'auto',
    );
    await t.context.plannerMemory.save(
      ws.id,
      'USER_MEMORY_FACT: project PA Jira repo lives at agents-remote-control',
      4,
      null,
      'long',
      'user',
    );

    const now = Date.now();
    const webhookId = randomUUID();
    const deliveryId = randomUUID();
    t.db
      .prepare(
        `INSERT INTO webhooks (id, name, slug, auth_mode, secret, secret_set_at, filter_json, cwd, agent, prompt_template, agent_identity, created_at, updated_at)
         VALUES (?, 'Task and feature', 'task-and-feature-test', 'hmac', 'sec', ?, ?, '/tmp', 'claude', 'tmpl', 'Bamboozen', ?, ?)`,
      )
      .run(webhookId, now, JSON.stringify({ excludeActors: ['Bamboozen'] }), now, now);

    const epicChatId = randomUUID();
    insertPlannerChat(t.db, {
      id: epicChatId,
      workspaceId: ws.id,
      workspaceName: 'Test agent',
      title: '[PA-405] Epic Orchestration',
      lastModelId: 'gpt-4o',
      createdAt: now,
      lastActivityAt: now,
      skipToolApprovalsEnabled: true,
    });
    t.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, signature_state, issue_key, planner_chat_id, skip_permissions_enabled, received_at)
         VALUES (?, ?, 'Task and feature', ?, 'running', 'delivery', 'valid', 'PA-405', ?, 1, ?)`,
      )
      .run(deliveryId, webhookId, `pocket:${ws.id}`, epicChatId, now);
    const orchestrationId = randomUUID();
    t.db
      .prepare(
        `INSERT INTO epic_orchestrations
           (id, webhook_id, epic_key, orchestrator_chat_id, worktree_cwd, branch_name, default_worker_agent, jira_verified, plan_locked, max_actions, state, delivery_id, created_at, updated_at)
         VALUES (?, ?, 'PA-405', ?, '/tmp/wt-pa-405', 'epic/pa-405', 'agy', 1, 1, 10, 'running', ?, ?, ?)`,
      )
      .run(orchestrationId, webhookId, epicChatId, deliveryId, now, now);
    t.db
      .prepare(
        `INSERT INTO epic_orchestration_children
           (id, orchestration_id, child_key, ordinal, summary, state, created_at, updated_at)
         VALUES (?, ?, 'PA-415', 0, 'Pending child ticket', 'pending', ?, ?)`,
      )
      .run(randomUUID(), orchestrationId, now, now);

    // Run a turn and inspect the exact messages sent to the LLM.
    for await (const _ev of t.context.plannerChats.sendMessage(
      epicChatId,
      'Deliver Bamboozen Jira epic PA-405 for project PA.',
      { origin: 'webhook', webhookDeliveryId: deliveryId },
    )) {
      // drain
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const reqBody = JSON.parse((fetchImpl.mock.calls[0]![1] as RequestInit).body as string) as {
      messages: { role: string; content: string }[];
    };
    const systemMsg = reqBody.messages.find((m) => m.role === 'system')!.content;
    expect(systemMsg).toContain('## Server-Verified Epic Orchestration Authorization');
    expect(systemMsg).toContain('`PA-405`');
    expect(systemMsg).toContain('HMAC-SHA256 signature');
    expect(systemMsg).toContain('`Bamboozen`');
    expect(systemMsg).toContain('and its server-verified children');
    expect(systemMsg).toContain('USER_MEMORY_FACT');
    expect(systemMsg).toContain('Explicitly saved memories from the user');
    expect(systemMsg).not.toContain('AUTO_MEMORY_TRAP');

    // Context preview reports the same user-only filter and system section.
    const previewRes = await t.app.inject({
      method: 'GET',
      url: `/api/planner/chats/${epicChatId}/context-preview`,
      headers: authHeaders(t.cookie),
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview.memoryOriginFilter).toBe('user');
    expect(preview.candidates.map((c: { memory: { origin: string } }) => c.memory.origin)).toEqual(['user']);
    expect(preview.systemPrompt.some((s: { id: string }) => s.id === 'workflowAuthorization')).toBe(true);

    // Interactive chat still receives both user and auto memories under separate headings, and no webhook auth note.
    const humanChatId = randomUUID();
    insertPlannerChat(t.db, {
      id: humanChatId,
      workspaceId: ws.id,
      workspaceName: 'Test agent',
      title: 'Human chat',
      lastModelId: 'gpt-4o',
      createdAt: now,
      lastActivityAt: now,
      skipToolApprovalsEnabled: false,
    });
    await appendTranscriptEvent(ws.path, humanChatId, {
      kind: 'user_prompt',
      id: randomUUID(),
      text: 'Check Bamboozen Jira project PA.',
    });
    const humanPreview = (
      await t.app.inject({
        method: 'GET',
        url: `/api/planner/chats/${humanChatId}/context-preview`,
        headers: authHeaders(t.cookie),
      })
    ).json();
    expect(humanPreview.memoryOriginFilter).toBeNull();
    expect(
      humanPreview.candidates.map((c: { memory: { origin: string } }) => c.memory.origin).sort(),
    ).toEqual(['auto', 'user']);
    expect(humanPreview.systemPrompt.some((s: { id: string }) => s.id === 'workflowAuthorization')).toBe(false);

    // Terminal epic orchestration drops the authorization note.
    t.db.prepare("UPDATE epic_orchestrations SET state = 'completed' WHERE orchestrator_chat_id = ?").run(epicChatId);
    expect(buildWorkflowAuthorizationNote(t.db, { id: epicChatId })).toBeNull();
  });

  it('covers review-loop, generic valid webhook, and invalid/non-webhook chats accurately', async () => {
    t = await createTestApp();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    const now = Date.now();
    const webhookId = randomUUID();
    t.db
      .prepare(
        `INSERT INTO webhooks (id, name, slug, type, auth_mode, secret, secret_set_at, cwd, agent, prompt_template, agent_identity, created_at, updated_at)
         VALUES (?, 'Hook', 'hook-auth-test', 'jira', 'bearer', 'sec', ?, '/tmp', 'claude', 'tmpl', 'BotUser', ?, ?)`,
      )
      .run(webhookId, now, now, now);

    const loopChatId = randomUUID();
    insertPlannerChat(t.db, {
      id: loopChatId,
      workspaceId: ws.id,
      workspaceName: 'Test',
      title: 'Loop',
      lastModelId: null,
      createdAt: now,
      lastActivityAt: now,
      skipToolApprovalsEnabled: true,
    });
    t.db
      .prepare(
        `INSERT INTO review_loops
           (id, webhook_id, issue_key, orchestrator_chat_id, worktree_cwd, worker_agent, state, created_at, updated_at)
         VALUES (?, ?, 'PA-99', ?, '/tmp/wt-99', 'claude', 'running', ?, ?)`,
      )
      .run(randomUUID(), webhookId, loopChatId, now, now);
    const loopNote = buildWorkflowAuthorizationNote(t.db, { id: loopChatId })!;
    expect(loopNote).toContain('## Server-Verified Review Loop Authorization');
    expect(loopNote).toContain('bearer token');
    expect(loopNote).toContain('`PA-99`');
    expect(loopNote).toContain('`BotUser`');

    t.db.prepare("UPDATE review_loops SET state = 'failed' WHERE orchestrator_chat_id = ?").run(loopChatId);
    expect(buildWorkflowAuthorizationNote(t.db, { id: loopChatId })).toBeNull();

    // Generic authenticated webhook delivery (does NOT claim Jira implementation approval).
    const genericChatId = randomUUID();
    insertPlannerChat(t.db, {
      id: genericChatId,
      workspaceId: ws.id,
      workspaceName: 'Test',
      title: 'Generic',
      lastModelId: null,
      createdAt: now,
      lastActivityAt: now,
      skipToolApprovalsEnabled: false,
    });
    t.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, signature_state, planner_chat_id, skip_permissions_enabled, received_at)
         VALUES (?, ?, 'Hook', ?, 'running', 'delivery', 'valid', ?, 0, ?)`,
      )
      .run(randomUUID(), webhookId, `pocket:${ws.id}`, genericChatId, now);
    const genericNote = buildWorkflowAuthorizationNote(t.db, { id: genericChatId })!;
    expect(genericNote).toContain('## Server-Verified Webhook Dispatch');
    expect(genericNote).not.toContain('implementation approval');

    // Invalid signature delivery produces no authorization note.
    const invalidChatId = randomUUID();
    t.db
      .prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, webhook_name, agent, status, trigger, signature_state, planner_chat_id, skip_permissions_enabled, received_at)
         VALUES (?, ?, 'Hook', ?, 'running', 'delivery', 'invalid', ?, 0, ?)`,
      )
      .run(randomUUID(), webhookId, `pocket:${ws.id}`, invalidChatId, now);
    expect(buildWorkflowAuthorizationNote(t.db, { id: invalidChatId })).toBeNull();
  });
});
