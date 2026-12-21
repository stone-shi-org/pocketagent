import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PlannerSettingsDto,
  TranscriptSearchReindexResponse,
  TranscriptSearchResponse,
} from '@pocketagent/protocol';
import { buildApp } from '../src/app.js';
import { encodeProjectDir } from '../src/conversations/index.js';
import { hideChat, openDatabase } from '../src/db/index.js';
import { rejectForbiddenConfigKeys } from '../src/mcp-server/tools.js';
import { encodeEmbedding } from '../src/planner/store.js';
import {
  authHeaders,
  createTestApp,
  makeConfig,
  makeWorkspace,
  TEST_TOKEN,
  type TestApp,
} from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function writeClaudeTranscript(
  projectsDir: string,
  cwd: string,
  sessionId: string,
  turns: Array<{ user: string; assistant: string; timestampMs: number }>,
): string {
  const dir = path.join(projectsDir, encodeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  const lines: Record<string, unknown>[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    lines.push(
      {
        type: 'user',
        uuid: `${sessionId}-u-${i}`,
        sessionId,
        cwd,
        timestamp: new Date(turn.timestampMs).toISOString(),
        message: { role: 'user', content: turn.user },
      },
      {
        type: 'assistant',
        uuid: `${sessionId}-a-${i}`,
        sessionId,
        cwd,
        timestamp: new Date(turn.timestampMs + 500).toISOString(),
        message: {
          id: `${sessionId}-m-${i}`,
          content: [{ type: 'text', text: turn.assistant }],
        },
      },
    );
  }
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return file;
}

async function createCatalogEmbeddingModel(
  t: TestApp,
  opts: {
    label: string;
    kind: 'openai-compatible' | 'gemini';
    baseUrl: string;
    modelId: string;
    assign?: boolean;
  },
): Promise<{ providerId: string; modelRowId: string }> {
  const provRes = await t.app.inject({
    method: 'POST',
    url: '/api/planner/providers',
    headers: authHeaders(t.cookie),
    payload: {
      label: opts.label,
      kind: opts.kind,
      baseUrl: opts.baseUrl,
      ...(opts.kind === 'gemini' ? { apiKey: '' } : {}),
    },
  });
  expect(provRes.statusCode).toBe(201);
  const providerId = provRes.json().id as string;

  const modelRes = await t.app.inject({
    method: 'POST',
    url: '/api/planner/models',
    headers: authHeaders(t.cookie),
    payload: {
      providerId,
      modelId: opts.modelId,
      label: opts.modelId,
      capabilities: ['embedding'],
    },
  });
  expect(modelRes.statusCode).toBe(201);
  const modelRowId = modelRes.json().id as string;

  if (opts.assign !== false) {
    const assignRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { embeddingModelRowId: modelRowId },
    });
    expect(assignRes.statusCode).toBe(200);
  }

  return { providerId, modelRowId };
}

function makeOpenAiEmbedResponse(vectors: number[][]): Response {
  return new Response(
    JSON.stringify({
      object: 'list',
      data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('PA-322: Opt-in semantic embeddings, hybrid BM25 + cosine ranking, and Settings controls', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('never contacts the embedding endpoint and never returns semantic/hybrid hits in off or keyword mode even when embeddings already exist', async () => {
    const claudeDir = makeTempDir('pa322-privacy-');
    const fetchSpy = vi.fn(async () => makeOpenAiEmbedResponse([[1, 0, 0]]));

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      fetchSpy as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { conversationsProjectsDir: claudeDir },
    );
    cleanups.push(() => t.cleanup());

    // Configure an embedding model in the catalog while transcriptSearchIndexMode remains default 'keyword'.
    await createCatalogEmbeddingModel(t, {
      label: 'Local Embeddings',
      kind: 'openai-compatible',
      baseUrl: 'http://embed.local:11434/v1',
      modelId: 'nomic-embed-text',
    });

    const now = Date.now();
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-paraphrase', [
      {
        user: 'How do we rotate TLS certificates on edge ingress?',
        assistant: 'Use cert-manager with ACME HTTP-01 challenges.',
        timestampMs: now - 10_000,
      },
    ]);
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-keyword', [
      {
        user: 'Fix the aurora-pipeline retry bug.',
        assistant: 'Updated backoff jitter in aurora-pipeline.',
        timestampMs: now - 5_000,
      },
    ]);

    await t.context.transcriptSearch.reindex('incremental');

    // Pre-seed vectors in transcript_chunk_embeddings as if the user had opted in earlier.
    const chunkRows = t.db
      .prepare('SELECT chunk_sha256 FROM transcript_chunks')
      .all() as Array<{ chunk_sha256: string }>;
    expect(chunkRows.length).toBe(2);
    for (const row of chunkRows) {
      t.db
        .prepare(
          `INSERT INTO transcript_chunk_embeddings (chunk_sha256, embedding_model, embedding, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(row.chunk_sha256, 'nomic-embed-text', encodeEmbedding([1, 0, 0]), now);
    }

    // 1) 'keyword' mode (default): zero HTTP calls, zero semantic/hybrid hits, status does not join embeddings.
    await t.context.transcriptSearch.runEmbeddingPass();
    await t.context.transcriptSearch.reindex('embeddings');
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    const kwStatus = t.context.transcriptSearch.getStatus();
    expect(kwStatus.mode).toBe('keyword');
    expect(kwStatus.embeddedCount).toBe(0);
    expect(kwStatus.pendingEmbeddings).toBe(0);
    expect(kwStatus.embeddingConfigured).toBe(true);
    expect(kwStatus.embeddingProviderLabel).toBe('Local Embeddings');

    const kwSearchRes = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'aurora-pipeline' },
    });
    expect(kwSearchRes.statusCode).toBe(200);
    const kwBody = kwSearchRes.json() as TranscriptSearchResponse;
    expect(kwBody.mode).toBe('keyword');
    expect(kwBody.degradedReason).toBeNull();
    expect(kwBody.hits).toHaveLength(1);
    expect(kwBody.hits[0]!.matchType).toBe('keyword');

    // Paraphrase query with zero keyword overlap returns 0 hits in keyword mode.
    const paraphraseKw = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'renewing https ssl keys' },
    });
    expect((paraphraseKw.json() as TranscriptSearchResponse).hits).toHaveLength(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 2) 'off' mode via PATCH /api/planner/settings: zero HTTP calls, disabled response, empty hits.
    const setOffRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { transcriptSearchIndexMode: 'off' },
    });
    expect(setOffRes.statusCode).toBe(200);
    expect((setOffRes.json() as PlannerSettingsDto).transcriptSearchIndexMode).toBe('off');

    await t.context.transcriptSearch.runEmbeddingPass();
    const offSearch = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'aurora-pipeline' },
    });
    const offBody = offSearch.json() as TranscriptSearchResponse;
    expect(offBody.mode).toBe('disabled');
    expect(offBody.hits).toEqual([]);
    expect(offBody.status.state).toBe('disabled');
    expect(offBody.status.embeddedCount).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it('aborts an in-flight embedding pass cleanly when switching transcriptSearchIndexMode to off', async () => {
    const claudeDir = makeTempDir('pa322-abort-');
    let abortedCount = 0;
    let firstCallStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      firstCallStarted = resolve;
    });

    const slowFetch = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          firstCallStarted();
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedCount++;
              reject(new Error('Aborted'));
            },
            { once: true },
          );
        }),
    );

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      slowFetch as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        conversationsProjectsDir: claudeDir,
        transcriptSearchOptions: {
          embeddingBatchSize: 1,
          embeddingTimeoutMs: 10_000,
          embeddingRetryDelaysMs: [],
        },
      },
    );
    cleanups.push(() => t.cleanup());

    await createCatalogEmbeddingModel(t, {
      label: 'Slow Embed',
      kind: 'openai-compatible',
      baseUrl: 'http://slow.local/v1',
      modelId: 'embed-slow',
    });

    const now = Date.now();
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-1', [
      { user: 'First conversation turn', assistant: 'Reply one', timestampMs: now - 2000 },
    ]);
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-2', [
      { user: 'Second conversation turn', assistant: 'Reply two', timestampMs: now - 1000 },
    ]);
    await t.context.transcriptSearch.syncAll();

    // Switch to 'embeddings' (triggers background pass immediately).
    const enableRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { transcriptSearchIndexMode: 'embeddings' },
    });
    expect(enableRes.statusCode).toBe(200);
    await startedPromise;

    // Switch immediately to 'off' while batch 1 is in-flight.
    const disableRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { transcriptSearchIndexMode: 'off' },
    });
    expect(disableRes.statusCode).toBe(200);
    await t.context.transcriptSearch.runEmbeddingPass();

    expect(abortedCount).toBe(1);
    expect(slowFetch).toHaveBeenCalledTimes(1);
    const storedCount = (
      t.db.prepare('SELECT COUNT(*) AS cnt FROM transcript_chunk_embeddings').get() as { cnt: number }
    ).cnt;
    expect(storedCount).toBe(0);
    expect(t.context.transcriptSearch.getStatus().state).toBe('disabled');
    expect(t.context.transcriptSearch.getStatus().degradedError).toBeNull();
  });

  it('embeds chunks in newest-first batches, respects transcriptSearchEmbeddingMaxAgeDays, deduplicates unchanged turns by chunk_sha256, and isolates vectors across embedding_model changes (OpenAI + Gemini)', async () => {
    const claudeDir = makeTempDir('pa322-batch-');
    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    const recordedBatches: Array<{ url: string; model: string; inputs: string[] }> = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      // Native Gemini :batchEmbedContents or :embedContent
      if (url.includes(':batchEmbedContents')) {
        const requests = body.requests as Array<{ content: { parts: Array<{ text: string }> } }>;
        const inputs = requests.map((r) => r.content.parts[0]!.text);
        recordedBatches.push({ url, model: 'gemini-embedding-001', inputs });
        return new Response(
          JSON.stringify({
            embeddings: inputs.map(() => ({ values: [0, 1, 0] })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes(':embedContent')) {
        const text = (body.content as { parts: Array<{ text: string }> }).parts[0]!.text;
        recordedBatches.push({ url, model: 'gemini-embedding-001', inputs: [text] });
        return new Response(
          JSON.stringify({ embedding: { values: [0, 1, 0] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // OpenAI-compatible /embeddings
      const model = String(body.model ?? '');
      const inputs = Array.isArray(body.input) ? (body.input as string[]) : [String(body.input)];
      recordedBatches.push({ url, model, inputs });
      return makeOpenAiEmbedResponse(inputs.map(() => [1, 0, 0]));
    });

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      mockFetch as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        conversationsProjectsDir: claudeDir,
        transcriptSearchOptions: {
          embeddingBatchSize: 2,
          now: () => fixedNow,
        },
      },
    );
    cleanups.push(() => t.cleanup());

    const openAiModel = await createCatalogEmbeddingModel(t, {
      label: 'OpenAI Embed',
      kind: 'openai-compatible',
      baseUrl: 'http://embed-a.local/v1',
      modelId: 'embed-model-a',
    });
    const geminiModel = await createCatalogEmbeddingModel(t, {
      label: 'Gemini Studio',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      modelId: 'gemini-embedding-001',
      assign: false,
    });
    expect(openAiModel.modelRowId).not.toBe(geminiModel.modelRowId);

    // Write 4 conversations: 1 old (120 days ago) + 3 recent (20d, 10d, 1d ago).
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-old-120d', [
      { user: 'MARKER_OLD_120D legacy task', assistant: 'Done 120d ago', timestampMs: fixedNow - 120 * DAY_MS },
    ]);
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-20d', [
      { user: 'MARKER_20D task', assistant: 'Done 20d ago', timestampMs: fixedNow - 20 * DAY_MS },
    ]);
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-10d', [
      { user: 'MARKER_10D task', assistant: 'Done 10d ago', timestampMs: fixedNow - 10 * DAY_MS },
    ]);
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-1d', [
      { user: 'MARKER_1D newest task', assistant: 'Done 1d ago', timestampMs: fixedNow - 1 * DAY_MS },
    ]);
    await t.context.transcriptSearch.syncAll();

    // Opt in to embeddings with 30-day max age cap via PATCH /api/planner/settings.
    const patchRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: {
        transcriptSearchIndexMode: 'embeddings',
        transcriptSearchEmbeddingMaxAgeDays: 30,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toMatchObject({
      transcriptSearchIndexMode: 'embeddings',
      transcriptSearchEmbeddingMaxAgeDays: 30,
    });
    await t.context.transcriptSearch.runEmbeddingPass();

    // Verify batches: size <= 2, newest first (1d, 10d in batch 1; 20d in batch 2); 120d excluded!
    expect(recordedBatches).toHaveLength(2);
    expect(recordedBatches[0]!.inputs).toHaveLength(2);
    expect(recordedBatches[0]!.inputs[0]).toContain('MARKER_1D');
    expect(recordedBatches[0]!.inputs[1]).toContain('MARKER_10D');
    expect(recordedBatches[1]!.inputs).toHaveLength(1);
    expect(recordedBatches[1]!.inputs[0]).toContain('MARKER_20D');

    const status30d = t.context.transcriptSearch.getStatus();
    expect(status30d.chunkCount).toBe(4);
    expect(status30d.embeddedCount).toBe(3);
    expect(status30d.pendingEmbeddings).toBe(0);
    expect(status30d.state).toBe('idle');
    expect(status30d.embeddingMaxAgeDays).toBe(30);

    // Growing conversation deduplication: append turn 2 to conv-1d without modifying turn 1.
    recordedBatches.length = 0;
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-1d', [
      { user: 'MARKER_1D newest task', assistant: 'Done 1d ago', timestampMs: fixedNow - 1 * DAY_MS },
      { user: 'MARKER_1D_TURN2 follow-up', assistant: 'Turn 2 answer', timestampMs: fixedNow - 1000 },
    ]);
    await t.context.transcriptSearch.syncAll({ force: true });
    await t.context.transcriptSearch.runEmbeddingPass();

    // Only the new turn (MARKER_1D_TURN2) is embedded; unchanged turn 1 is deduplicated by chunk_sha256!
    expect(recordedBatches).toHaveLength(1);
    expect(recordedBatches[0]!.inputs).toHaveLength(1);
    expect(recordedBatches[0]!.inputs[0]).toContain('MARKER_1D_TURN2');

    // Lift max-age cap back to null -> the 120-day-old chat is now automatically embedded.
    recordedBatches.length = 0;
    const allHistoryRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { transcriptSearchEmbeddingMaxAgeDays: null },
    });
    expect(allHistoryRes.statusCode).toBe(200);
    await t.context.transcriptSearch.runEmbeddingPass();
    expect(recordedBatches).toHaveLength(1);
    expect(recordedBatches[0]!.inputs).toHaveLength(1);
    expect(recordedBatches[0]!.inputs[0]).toContain('MARKER_OLD_120D');
    expect(t.context.transcriptSearch.getStatus().embeddedCount).toBe(5);

    // Switch global embeddingModelRowId to native Gemini (gemini-embedding-001):
    // onEmbeddingSettingsChanged() triggers re-embedding under the new model without mixing vectors.
    recordedBatches.length = 0;
    const switchModelRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { embeddingModelRowId: geminiModel.modelRowId },
    });
    expect(switchModelRes.statusCode).toBe(200);
    await t.context.transcriptSearch.runEmbeddingPass();

    expect(recordedBatches.length).toBeGreaterThanOrEqual(3);
    expect(recordedBatches.every((b) => b.model === 'gemini-embedding-001')).toBe(true);
    expect(recordedBatches[0]!.url).toContain(':batchEmbedContents');

    // Verify DB stores distinct model namespaces (5 rows for embed-model-a + 5 rows for gemini-embedding-001).
    const countsByModel = t.db
      .prepare(
        `SELECT embedding_model, COUNT(*) AS cnt
         FROM transcript_chunk_embeddings
         GROUP BY embedding_model
         ORDER BY embedding_model ASC`,
      )
      .all() as Array<{ embedding_model: string; cnt: number }>;
    expect(countsByModel).toEqual([
      { embedding_model: 'embed-model-a', cnt: 5 },
      { embedding_model: 'gemini-embedding-001', cnt: 5 },
    ]);
  });

  it('supports hybrid ranking (semantic-only paraphrase, hybrid boost, keyword-only), groupByChat collapse, pre-filtered vector scans, and clean degradation on errors/timeouts', async () => {
    const claudeDir = makeTempDir('pa322-hybrid-');
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(chunk.toString('utf8')));

    // Deterministic semantic space:
    //   dim 0 = TLS/SSL/HTTPS certificate concepts
    //   dim 1 = Database/SQL/Postgres concepts
    //   dim 2 = Unrelated / noise
    const vectorForText = (text: string): number[] => {
      const lower = text.toLowerCase();
      if (lower.includes('keyword_only_orthogonal')) return [0, 1, 0]; // cosine = 0 with query
      if (lower.includes('below_threshold_chat')) return [0.05, 0.998, 0]; // cosine ~ 0.05 < 0.15
      if (lower.includes('rotating tls certificates')) return [0.96, 0.28, 0]; // cosine ~ 0.96 with query
      if (lower.includes('tls_multi_turn_sem')) return [0.92, 0.39, 0];
      if (lower.includes('tls_multi_turn_dual')) return [0.95, 0.31, 0];
      if (lower.includes('hidden_tls_secret')) return [0.99, 0.14, 0];
      if (lower.includes('projectb_tls_chat')) return [0.98, 0.2, 0];
      if (lower.includes('planner_tls_chat')) return [0.97, 0.24, 0];
      if (lower.includes('renewing https ssl keys')) return [1, 0, 0];
      return [0, 0, 1];
    };

    let fetchMode: 'ok' | 'error500' | 'transient503' | 'hang' = 'ok';
    let transientFailuresRemaining = 0;
    let embedCallCount = 0;

    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      embedCallCount++;
      if (fetchMode === 'hang') {
        return await new Promise<Response>(() => {
          // Intentionally never resolves; tests queryEmbeddingTimeoutMs degradation.
        });
      }
      if (fetchMode === 'error500') {
        return new Response('Internal server error', { status: 500 });
      }
      if (fetchMode === 'transient503' && transientFailuresRemaining > 0) {
        transientFailuresRemaining--;
        return new Response('Service temporarily unavailable', { status: 503 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
      return makeOpenAiEmbedResponse(body.input.map(vectorForText));
    });

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      mockFetch as unknown as typeof fetch,
      undefined,
      undefined,
      logStream,
      undefined,
      undefined,
      undefined,
      {
        conversationsProjectsDir: claudeDir,
        transcriptSearchOptions: {
          embeddingBatchSize: 4,
          queryEmbeddingTimeoutMs: 60,
          embeddingRetryDelaysMs: [5],
        },
      },
    );
    cleanups.push(() => t.cleanup());

    await createCatalogEmbeddingModel(t, {
      label: 'Hybrid Embed',
      kind: 'openai-compatible',
      baseUrl: 'http://hybrid.local/v1',
      modelId: 'hybrid-embed-v1',
    });

    const projectB = path.join(t.workspaceRoot, 'project-b');
    fs.mkdirSync(projectB, { recursive: true });

    const T1 = 1_750_000_000_000;
    const T2 = 1_750_100_000_000;
    const T3 = 1_750_200_000_000;

    // 1) Paraphrase-only chat (zero lexical overlap with "renewing https ssl keys").
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-semantic-only', [
      {
        user: 'How do we automate rotating TLS certificates on our edge ingress?',
        assistant: 'Deploy cert-manager with Let’s Encrypt ACME issuers.',
        timestampMs: T1,
      },
    ]);

    // 2) Dual-match multi-turn chat: turn 0 semantic-only + turn 1 hybrid (both keyword & semantic).
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-dual-multi', [
      {
        user: 'Walk through tls_multi_turn_sem ingress automation.',
        assistant: 'Ingress controller watches secret mounts.',
        timestampMs: T1,
      },
      {
        user: 'Document renewing https ssl keys for tls_multi_turn_dual rotation.',
        assistant: 'Renewing https ssl keys requires zero-downtime reload.',
        timestampMs: T2,
      },
    ]);

    // 3) Keyword-only match (contains query words, orthogonal embedding -> cosine = 0 -> matchType 'keyword').
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-keyword-only', [
      {
        user: 'Notes on renewing https ssl keys for keyword_only_orthogonal benchmark.',
        assistant: 'Recorded SQL metrics.',
        timestampMs: T2,
      },
    ]);

    // 4) Below cosine threshold (0.05 < 0.15) with no keyword overlap -> must NOT appear.
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-below-threshold', [
      {
        user: 'Unrelated below_threshold_chat discussion about gardening.',
        assistant: 'Water tomatoes daily.',
        timestampMs: T2,
      },
    ]);

    // 5) Hidden coding chat with very high cosine (0.99) -> excluded unless includeHidden: true.
    writeClaudeTranscript(claudeDir, t.projectDir, 'conv-hidden-sem', [
      {
        user: 'Confidential hidden_tls_secret conversation.',
        assistant: 'Stored in HSM.',
        timestampMs: T3,
      },
    ]);
    hideChat(t.db, 'conv-hidden-sem');

    // 6) Coding chat in projectB with very high cosine (0.98) -> filtered by cwd.
    writeClaudeTranscript(claudeDir, projectB, 'conv-projectb-sem', [
      {
        user: 'Configure projectb_tls_chat edge proxy.',
        assistant: 'Enabled mTLS.',
        timestampMs: T3,
      },
    ]);

    // 7) Pocket Agent chat in a dedicated workspace with high cosine (0.97) -> filtered by kind/plannerWorkspaceId.
    const secondWsRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/workspaces',
      headers: authHeaders(t.cookie),
      payload: { name: 'Security PA' },
    });
    expect(secondWsRes.statusCode).toBe(201);
    const secondWs = secondWsRes.json() as { id: string; name: string };
    const paChat = t.context.plannerChats.create({
      workspaceId: secondWs.id,
      title: 'PA Security Plan',
    });
    await t.context.plannerChats.recordLiveTranscript(paChat.id, {
      userText: 'Checklist for planner_tls_chat certificate lifecycle.',
      modelText: 'Monitor expiry 30 days ahead.',
      turnComplete: { interrupted: false, durationMs: 50, inputTokens: 10, outputTokens: 10 },
    });
    await t.context.transcriptSearch.flushPendingLiveUpdates();
    // Pin planner turn_at to T3 for deterministic date filtering.
    t.db
      .prepare('UPDATE transcript_chunks SET turn_at = ? WHERE source_key = ?')
      .run(T3, `planner:planner:${paChat.id}`);
    t.db
      .prepare('UPDATE transcript_sources SET last_turn_at = ?, updated_at = ? WHERE source_key = ?')
      .run(T3, T3, `planner:planner:${paChat.id}`);

    await t.context.transcriptSearch.syncAll();

    // Test bounded retry on transient 503 during initial embedding pass!
    fetchMode = 'transient503';
    transientFailuresRemaining = 1;
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { transcriptSearchIndexMode: 'embeddings' },
    });
    await t.context.transcriptSearch.runEmbeddingPass();
    fetchMode = 'ok';
    expect(t.context.transcriptSearch.getStatus().state).toBe('idle');
    expect(t.context.transcriptSearch.getStatus().pendingEmbeddings).toBe(0);

    const postSearch = async (payload: Record<string, unknown>) =>
      t.app.inject({
        method: 'POST',
        url: '/api/transcripts/search',
        headers: authHeaders(t.cookie),
        payload,
      });

    // Hybrid search: single query embedding call + dual match boosted above semantic & keyword!
    const callsBeforeSearch = embedCallCount;
    const res = await postSearch({ query: 'renewing https ssl keys', groupByChat: true });
    expect(res.statusCode).toBe(200);
    expect(embedCallCount - callsBeforeSearch).toBe(1);
    const body = res.json() as TranscriptSearchResponse;
    expect(body.mode).toBe('hybrid');
    expect(body.degradedReason).toBeNull();

    // Hidden chat & below-threshold chat must NOT appear.
    expect(body.hits.some((h) => h.conversationId === 'conv-hidden-sem')).toBe(false);
    expect(body.hits.some((h) => h.conversationId === 'conv-below-threshold')).toBe(false);

    // Top hit MUST be the dual-match hybrid conversation, collapsed with additionalMatches: 1!
    const topHit = body.hits[0]!;
    expect(topHit.conversationId).toBe('conv-dual-multi');
    expect(topHit.matchType).toBe('hybrid');
    expect(topHit.turnIndex).toBe(1);
    expect(topHit.additionalMatches).toBe(1);

    // Paraphrase semantic-only chat MUST appear with matchType 'semantic' and lazily fetched snippet!
    const semHit = body.hits.find((h) => h.conversationId === 'conv-semantic-only')!;
    expect(semHit).toBeDefined();
    expect(semHit.matchType).toBe('semantic');
    expect(semHit.snippet).toContain('rotating TLS certificates');
    expect(semHit.score).toBeGreaterThan(0.4);
    expect(semHit.score).toBeLessThan(topHit.score);

    // Keyword-only orthogonal chat MUST appear with matchType 'keyword' and score < hybrid score!
    const kwHit = body.hits.find((h) => h.conversationId === 'conv-keyword-only')!;
    expect(kwHit).toBeDefined();
    expect(kwHit.matchType).toBe('keyword');
    expect(kwHit.score).toBeLessThan(topHit.score);

    // groupByChat: false returns both turns of conv-dual-multi with accurate matchType ('hybrid' + 'semantic').
    const ungrouped = (
      await postSearch({ query: 'renewing https ssl keys', groupByChat: false })
    ).json() as TranscriptSearchResponse;
    const dualTurns = ungrouped.hits.filter((h) => h.conversationId === 'conv-dual-multi');
    expect(dualTurns).toHaveLength(2);
    expect(dualTurns.map((h) => h.matchType).sort()).toEqual(['hybrid', 'semantic']);
    expect(dualTurns.every((h) => h.additionalMatches === 0)).toBe(true);

    // Metadata pre-filters applied before vector scan:
    // 1) kind: 'planner' + plannerWorkspaceId
    const plannerOnly = (
      await postSearch({
        query: 'renewing https ssl keys',
        kind: 'planner',
        plannerWorkspaceId: secondWs.id,
      })
    ).json() as TranscriptSearchResponse;
    expect(plannerOnly.hits).toHaveLength(1);
    expect(plannerOnly.hits[0]!.plannerChatId).toBe(paChat.id);
    expect(plannerOnly.hits[0]!.matchType).toBe('semantic');

    // 2) cwd filter -> only projectB's semantic hit!
    const cwdFiltered = (
      await postSearch({ query: 'renewing https ssl keys', cwd: projectB })
    ).json() as TranscriptSearchResponse;
    expect(cwdFiltered.hits).toHaveLength(1);
    expect(cwdFiltered.hits[0]!.conversationId).toBe('conv-projectb-sem');
    expect(cwdFiltered.hits[0]!.matchType).toBe('semantic');

    // 3) agents filter -> agents: ['planner'] excludes coding semantic hits
    const agentFiltered = (
      await postSearch({ query: 'renewing https ssl keys', agents: ['planner'] })
    ).json() as TranscriptSearchResponse;
    expect(agentFiltered.hits).toHaveLength(1);
    expect(agentFiltered.hits[0]!.agent).toBe('planner');

    // 4) dateFrom / dateTo -> [T1 - 1000, T1 + 1000] returns only T1 turns (assistant timestamp T1 + 500)
    const dateFiltered = (
      await postSearch({
        query: 'renewing https ssl keys',
        dateFrom: T1 - 1000,
        dateTo: T1 + 1000,
      })
    ).json() as TranscriptSearchResponse;
    expect(dateFiltered.hits.length).toBeGreaterThan(0);
    expect(
      dateFiltered.hits.every(
        (h) => h.turnAt !== null && h.turnAt >= T1 - 1000 && h.turnAt <= T1 + 1000,
      ),
    ).toBe(true);
    expect(dateFiltered.hits.some((h) => h.conversationId === 'conv-semantic-only')).toBe(true);
    expect(dateFiltered.hits.some((h) => h.conversationId === 'conv-projectb-sem')).toBe(false);

    // 5) includeHidden: true surfaces conv-hidden-sem
    const withHidden = (
      await postSearch({ query: 'renewing https ssl keys', includeHidden: true })
    ).json() as TranscriptSearchResponse;
    expect(withHidden.hits.some((h) => h.conversationId === 'conv-hidden-sem')).toBe(true);

    // Verify vector scan SQL does NOT select c.content (only lazy-fetches winning semantic hits):
    // Spy on db.prepare to confirm the vector scan SELECT omits c.content.
    const prepareSpy = vi.spyOn(t.db, 'prepare');
    await postSearch({ query: 'renewing https ssl keys', cwd: projectB });
    const vecScanSql = prepareSpy.mock.calls
      .map((call) => String(call[0]))
      .find((sql) => sql.includes('INNER JOIN transcript_chunk_embeddings'));
    expect(vecScanSql).toBeDefined();
    expect(vecScanSql).not.toContain('c.content');
    prepareSpy.mockRestore();

    // Query-time HTTP 500 error -> degrades cleanly to keyword-only!
    fetchMode = 'error500';
    const degraded500 = (
      await postSearch({ query: 'renewing https ssl keys' })
    ).json() as TranscriptSearchResponse;
    expect(degraded500.mode).toBe('degraded');
    expect(degraded500.degradedReason).toContain('500');
    expect(degraded500.status.state).toBe('degraded');
    // Keyword hits still returned; semantic-only hits omitted.
    expect(degraded500.hits.length).toBeGreaterThanOrEqual(2);
    expect(degraded500.hits.every((h) => h.matchType === 'keyword')).toBe(true);
    expect(degraded500.hits.some((h) => h.conversationId === 'conv-semantic-only')).toBe(false);

    // Query-time timeout -> degrades cleanly within ~60ms to keyword-only!
    fetchMode = 'hang';
    const degradedTimeout = (
      await postSearch({ query: 'renewing https ssl keys' })
    ).json() as TranscriptSearchResponse;
    expect(degradedTimeout.mode).toBe('degraded');
    expect(degradedTimeout.degradedReason).toMatch(/timed out/i);
    expect(degradedTimeout.hits.every((h) => h.matchType === 'keyword')).toBe(true);
    expect(degradedTimeout.hits.some((h) => h.conversationId === 'conv-dual-multi')).toBe(true);

    // Manual retry via POST /api/transcripts/search/reindex { mode: 'embeddings' } clears degraded state!
    fetchMode = 'ok';
    const retryRes = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search/reindex',
      headers: authHeaders(t.cookie),
      payload: { mode: 'embeddings' },
    });
    expect(retryRes.statusCode).toBe(200);
    const retryBody = retryRes.json() as TranscriptSearchReindexResponse;
    expect(retryBody.ok).toBe(true);
    expect(retryBody.mode).toBe('embeddings');
    expect(retryBody.status.state).toBe('idle');
    expect(retryBody.status.degradedError).toBeNull();

    // Unconfigured embedding model in 'embeddings' mode -> degrades cleanly without failing keyword search.
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { embeddingModelRowId: null },
    });
    const unconfiguredRes = (
      await postSearch({ query: 'renewing https ssl keys' })
    ).json() as TranscriptSearchResponse;
    expect(unconfiguredRes.mode).toBe('degraded');
    expect(unconfiguredRes.degradedReason).toContain('Providers and Models');
    expect(unconfiguredRes.hits.every((h) => h.matchType === 'keyword')).toBe(true);
    expect(unconfiguredRes.hits.length).toBeGreaterThanOrEqual(2);

    // Privacy invariant: zero raw query or snippet text leaked into server logs even during failures/timeouts.
    const fullLogs = logChunks.join('');
    expect(fullLogs).not.toContain('renewing https ssl keys');
    expect(fullLogs).not.toContain('rotating TLS certificates');
    expect(fullLogs).not.toContain('hidden_tls_secret');
  });

  it('refuses MCP principals attempting to update transcriptSearchIndexMode or transcriptSearchEmbeddingMaxAgeDays', async () => {
    // 1) Unit guard in server MCP tools
    expect(() =>
      rejectForbiddenConfigKeys(
        { transcriptSearchIndexMode: 'embeddings' },
        'update_planner_settings',
      ),
    ).toThrow(/transcriptSearchIndexMode/);
    expect(() =>
      rejectForbiddenConfigKeys(
        { transcriptSearchEmbeddingMaxAgeDays: 30 },
        'update_planner_settings',
      ),
    ).toThrow(/transcriptSearchEmbeddingMaxAgeDays/);

    // 2) Live /mcp tool calls (`update_planner_settings` and `provision_request`)
    const t = await createTestApp();
    cleanups.push(() => t.cleanup());
    const mcpIssued = t.context.mcpTokens.mint('admin-mcp', [
      'read',
      'sessions',
      'planner',
      'admin',
    ]);

    const mcpInit = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpIssued.token}`,
        accept: 'application/json, text/event-stream',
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
    expect(mcpInit.statusCode).toBe(200);
    const mcpSid = mcpInit.headers['mcp-session-id'];

    let rpcId = 2;
    for (const [key, value] of [
      ['transcriptSearchIndexMode', 'embeddings'],
      ['transcriptSearchEmbeddingMaxAgeDays', 90],
    ] as const) {
      const mcpCall = await t.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${mcpIssued.token}`,
          accept: 'application/json, text/event-stream',
          ...(mcpSid ? { 'mcp-session-id': String(mcpSid) } : {}),
        },
        payload: {
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: {
            name: 'update_planner_settings',
            arguments: { patch: { [key]: value } },
          },
        },
      });
      expect(mcpCall.statusCode).toBe(200);
      expect(mcpCall.body).toContain('isError');
      expect(mcpCall.body).toContain(key);

      const provisionCall = await t.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${mcpIssued.token}`,
          accept: 'application/json, text/event-stream',
          ...(mcpSid ? { 'mcp-session-id': String(mcpSid) } : {}),
        },
        payload: {
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: {
            name: 'provision_request',
            arguments: {
              method: 'PATCH',
              path: '/api/planner/settings',
              body: { [key]: value },
            },
          },
        },
      });
      expect(provisionCall.statusCode).toBe(200);
      expect(provisionCall.body).toContain('isError');
      expect(provisionCall.body).toContain(key);
    }

    // 3) Direct route-level guard: in-process request.mcpPrincipal on PATCH /api/planner/settings -> 403
    const ws = makeWorkspace();
    const mcpDb = openDatabase(':memory:');
    const { app: mcpApp } = await buildApp({
      config: makeConfig({ POCKETAGENT_WORKSPACE_ROOTS: ws.root }),
      db: mcpDb,
      enableCron: false,
      enableDocWorkspaceWatchers: false,
      enableNotesSync: false,
      enableTranscriptSearchWorkers: false,
      legacyProviderEnv: {},
      serveStatic: false,
    });
    mcpApp.addHook('preHandler', async (req) => {
      if (req.headers['x-test-mcp-principal'] === '1') {
        req.mcpPrincipal = {
          id: 'mcp-1',
          label: 'MCP',
          scopes: ['read', 'sessions', 'planner', 'admin'],
        };
      }
    });
    await mcpApp.ready();
    try {
      const login = await mcpApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { token: TEST_TOKEN },
      });
      const cookie = login.headers['set-cookie'] as string;

      const refusedMode = await mcpApp.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: { cookie, 'x-test-mcp-principal': '1' },
        payload: { transcriptSearchIndexMode: 'embeddings' },
      });
      expect(refusedMode.statusCode).toBe(403);

      const refusedAge = await mcpApp.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: { cookie, 'x-test-mcp-principal': '1' },
        payload: { transcriptSearchEmbeddingMaxAgeDays: 30 },
      });
      expect(refusedAge.statusCode).toBe(403);

      // Verify stored defaults remain completely untouched.
      const settingsAfter = (
        await mcpApp.inject({
          method: 'GET',
          url: '/api/planner/settings',
          headers: { cookie },
        })
      ).json() as PlannerSettingsDto;
      expect(settingsAfter.transcriptSearchIndexMode).toBe('keyword');
      expect(settingsAfter.transcriptSearchEmbeddingMaxAgeDays).toBeNull();
    } finally {
      await mcpApp.close();
      mcpDb.close();
      ws.cleanup();
    }
  });
});
