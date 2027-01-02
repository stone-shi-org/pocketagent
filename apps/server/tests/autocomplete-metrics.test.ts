import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTOCOMPLETE_EVENTS_MAX_ROWS,
  AUTOCOMPLETE_METRICS_MAX_BATCH_BYTES,
  AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS,
  AutocompleteEventLogEntry,
  type AutocompleteMetricEventInput,
  type AutocompleteStatsResponse,
} from '@pocketagent/protocol';
import { buildApp } from '../src/app.js';
import {
  AUTOCOMPLETE_EVENTS_DDL,
  AUTOCOMPLETE_METRICS_DDL,
  MIGRATIONS,
  openDatabase,
} from '../src/db/index.js';
import { isAllowedProvisionRoute, rejectForbiddenConfigKeys } from '../src/mcp-server/tools.js';
import {
  AutocompleteMetricsStore,
  computeHistogramPercentile,
  latencyBucketIndex,
  utcDayString,
} from '../src/prompt-history/metrics-store.js';
import { PromptAutocompleteService } from '../src/prompt-history/autocomplete.js';
import { createTestApp, makeConfig, makeWorkspace, TEST_TOKEN, type TestApp } from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('autocomplete metrics pure helpers (PA-246)', () => {
  it('maps latencies to histogram buckets and estimates p50/p95 accurately', () => {
    expect(latencyBucketIndex(0)).toBe(0);
    expect(latencyBucketIndex(50)).toBe(0);
    expect(latencyBucketIndex(51)).toBe(1);
    expect(latencyBucketIndex(150)).toBe(2);
    expect(latencyBucketIndex(5000)).toBe(8);
    expect(latencyBucketIndex(8000)).toBe(9);

    expect(computeHistogramPercentile([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 0.5, 0)).toBeNull();

    // 5 requests in (50, 100], 4 in (150, 250], 1 in (600, 1000]
    const counts = [0, 5, 0, 4, 0, 0, 1, 0, 0, 0];
    expect(computeHistogramPercentile(counts, 0.5, 1900)).toBe(100);
    expect(computeHistogramPercentile(counts, 0.95, 1900)).toBe(800);
  });
});

describe('autocomplete metrics routes, store, retention, privacy, auth & server request stats (PA-246)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function boot(
    opts: {
      plannerLlmFetch?: typeof fetch;
      loggerStream?: NodeJS.WritableStream;
      envOverrides?: Record<string, string>;
    } = {},
  ): Promise<TestApp> {
    const t = await createTestApp(
      {
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
        ...(opts.envOverrides ?? {}),
      },
      undefined,
      undefined,
      undefined,
      opts.plannerLlmFetch,
      undefined,
      undefined,
      opts.loggerStream,
    );
    cleanups.push(t.cleanup);
    return t;
  }

  async function createProviderAndModel(
    t: TestApp,
    opts: {
      label?: string;
      kind?: 'openai-compatible' | 'gemini';
      baseUrl?: string;
      modelId?: string;
      modelLabel?: string;
      inputPricePerMTok?: number | null;
      outputPricePerMTok?: number | null;
      cacheReadPricePerMTok?: number | null;
      cacheWritePricePerMTok?: number | null;
    } = {},
  ): Promise<{ providerId: string; modelRowId: string }> {
    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: { cookie: t.cookie },
      payload: {
        label: opts.label ?? 'Local Llama',
        kind: opts.kind ?? 'openai-compatible',
        baseUrl: opts.baseUrl ?? 'http://llama.fake/v1',
      },
    });
    expect(provRes.statusCode).toBe(201);
    const providerId = provRes.json().id as string;

    const modRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: { cookie: t.cookie },
      payload: {
        providerId,
        modelId: opts.modelId ?? 'qwen2.5-0.5b',
        label: opts.modelLabel ?? 'Qwen 2.5 0.5B',
        ...(opts.inputPricePerMTok !== undefined ? { inputPricePerMTok: opts.inputPricePerMTok } : {}),
        ...(opts.outputPricePerMTok !== undefined ? { outputPricePerMTok: opts.outputPricePerMTok } : {}),
        ...(opts.cacheReadPricePerMTok !== undefined
          ? { cacheReadPricePerMTok: opts.cacheReadPricePerMTok }
          : {}),
        ...(opts.cacheWritePricePerMTok !== undefined
          ? { cacheWritePricePerMTok: opts.cacheWritePricePerMTok }
          : {}),
      },
    });
    expect(modRes.statusCode).toBe(201);
    return { providerId, modelRowId: modRes.json().id as string };
  }

  it('upserts daily counters across sources, models, wire modes, devices, and context_level without NULL-key duplicates', async () => {
    const t = await boot();
    const { modelRowId } = await createProviderAndModel(t);
    const now = Date.now();

    const batch1: AutocompleteMetricEventInput[] = [
      // Two history events on desktop -> should upsert into ONE daily row (model_id='', wire_mode='')
      {
        ts: now - 2000,
        surface: 'prompt',
        source: 'history',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'accepted_full',
        suggestionChars: 24,
        suggestionWords: 4,
        typedPrefixChars: 3,
        visibleMs: 420,
        acceptAfterMs: 420,
        acceptedChars: 24,
        typedThroughChars: 0,
      },
      {
        ts: now - 1500,
        surface: 'prompt',
        source: 'history',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'accepted_partial',
        suggestionChars: 30,
        suggestionWords: 5,
        typedPrefixChars: 4,
        visibleMs: 350,
        acceptAfterMs: 350,
        acceptedChars: 8,
        typedThroughChars: 0,
      },
      {
        ts: now - 1200,
        surface: 'prompt',
        source: 'history',
        device: 'phone',
        contextLevel: 'basic',
        outcome: 'typed_through',
        suggestionChars: 12,
        suggestionWords: 2,
        typedPrefixChars: 3,
        visibleMs: 600,
        acceptAfterMs: null,
        acceptedChars: 0,
        typedThroughChars: 12,
      },
      // N-gram dismissed + diverged
      {
        ts: now - 1000,
        surface: 'prompt',
        source: 'ngram',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'dismissed',
        suggestionChars: 15,
        suggestionWords: 3,
        typedPrefixChars: 10,
        visibleMs: 500,
        acceptAfterMs: null,
        acceptedChars: 0,
        typedThroughChars: 0,
      },
      {
        ts: now - 900,
        surface: 'prompt',
        source: 'ngram',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'diverged',
        suggestionChars: 14,
        suggestionWords: 3,
        typedPrefixChars: 10,
        visibleMs: 450,
        acceptAfterMs: null,
        acceptedChars: 0,
        typedThroughChars: 0,
      },
      // Model event with shown snapshot followed by alreadyCountedShown accept (no double-count!)
      {
        ts: now - 800,
        requestId: 'req-abc',
        surface: 'prompt',
        source: 'model',
        modelId: modelRowId,
        wireMode: 'completions',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'shown',
        suggestionChars: 18,
        suggestionWords: 3,
        typedPrefixChars: 12,
        visibleMs: 350,
        acceptAfterMs: null,
        acceptedChars: 0,
        typedThroughChars: 0,
        latencyMs: 95,
      },
      {
        ts: now - 500,
        requestId: 'req-abc',
        surface: 'prompt',
        source: 'model',
        modelId: modelRowId,
        wireMode: 'completions',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'accepted_full',
        suggestionChars: 18,
        suggestionWords: 3,
        typedPrefixChars: 12,
        visibleMs: 650,
        acceptAfterMs: 650,
        acceptedChars: 18,
        typedThroughChars: 0,
        latencyMs: 95,
        alreadyCountedShown: true,
      },
    ];

    const post1 = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: { events: batch1 },
    });
    expect(post1.statusCode).toBe(200);
    expect(post1.json()).toEqual({ recorded: 7 });

    // Confirm SQLite upserted the two desktop history events into a single row (no NULL PK dupes)
    const rawDesktopHistory = t.context.db
      .prepare(
        `SELECT * FROM autocomplete_metrics
          WHERE source = 'history' AND device = 'desktop' AND context_level = 'basic'`,
      )
      .all() as Array<{
      shown: number;
      accepted_full: number;
      accepted_partial: number;
      accepted_chars: number;
      model_id: string;
      wire_mode: string;
    }>;
    expect(rawDesktopHistory).toHaveLength(1);
    expect(rawDesktopHistory[0]).toMatchObject({
      shown: 2,
      accepted_full: 1,
      accepted_partial: 1,
      accepted_chars: 32,
      model_id: '',
      wire_mode: '',
    });

    // Check aggregated stats API
    const statsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/stats?days=7',
      headers: { cookie: t.cookie },
    });
    expect(statsRes.statusCode).toBe(200);
    const stats = statsRes.json() as AutocompleteStatsResponse;
    expect(stats.days).toBe(7);
    expect(stats.eventCount).toBe(7);

    const historyRow = stats.rows.find((r) => r.source === 'history');
    expect(historyRow).toMatchObject({
      source: 'history',
      modelId: null,
      wireMode: null,
      contextLevel: 'basic',
      shown: 3,
      acceptedFull: 1,
      acceptedPartial: 1,
      acceptedChars: 32,
      typedThrough: 1,
      typedThroughChars: 12,
    });
    expect(historyRow?.acceptedRate).toBeCloseTo(2 / 3, 5);
    expect(historyRow?.typedThroughRate).toBeCloseTo(1 / 3, 5);

    const ngramRow = stats.rows.find((r) => r.source === 'ngram');
    expect(ngramRow).toMatchObject({
      shown: 2,
      dismissed: 1,
      diverged: 1,
      dismissedRate: 0.5,
    });

    const modelRow = stats.rows.find((r) => r.source === 'model');
    expect(modelRow).toMatchObject({
      modelId: modelRowId,
      modelLabel: 'Qwen 2.5 0.5B',
      providerLabel: 'Local Llama',
      wireMode: 'completions',
      contextLevel: 'basic',
      shown: 1, // NOT 2 — alreadyCountedShown prevented double-counting
      acceptedFull: 1,
      acceptedChars: 18,
      acceptedRate: 1,
    });
  });

  it('enforces batch schema validation, 200-event cap, and 64 KB body limit', async () => {
    const t = await boot();
    const now = Date.now();

    // Invalid source -> 400
    const badSource = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now,
            source: 'magic-oracle',
            device: 'desktop',
            outcome: 'shown',
          },
        ],
      },
    });
    expect(badSource.statusCode).toBe(400);

    // 201 events -> 400 (exceeds 200 cap)
    const tooManyEvents = Array.from({ length: AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS + 1 }, (_, i) => ({
      ts: now - i,
      source: 'history',
      device: 'desktop',
      contextLevel: 'basic',
      outcome: 'shown',
    }));
    const overEventCap = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: { events: tooManyEvents },
    });
    expect(overEventCap.statusCode).toBe(400);

    // Exactly 200 events under 64 KB -> 200
    const atCap = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: { events: tooManyEvents.slice(0, AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS) },
    });
    expect(atCap.statusCode).toBe(200);
    expect(atCap.json()).toEqual({ recorded: AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS });

    // > 64 KB raw JSON payload -> 413 Payload Too Large
    const hugeEvents = Array.from({ length: 25 }, (_, i) => ({
      ts: now - i,
      source: 'history',
      device: 'desktop',
      contextLevel: 'basic',
      outcome: 'shown',
      typedText: 'x'.repeat(3000),
      suggestionText: 'y'.repeat(3000),
    }));
    const rawSize = Buffer.byteLength(JSON.stringify({ events: hugeEvents }), 'utf8');
    expect(rawSize).toBeGreaterThan(AUTOCOMPLETE_METRICS_MAX_BATCH_BYTES);
    const overByteCap = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: { events: hugeEvents },
    });
    expect(overByteCap.statusCode).toBe(413);

    // Invalid query params on stats / events -> 400
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/autocomplete/stats?days=999', headers: { cookie: t.cookie } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/autocomplete/events?since=not-a-date', headers: { cookie: t.cookie } }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await t.app.inject({
          method: 'GET',
          url: `/api/autocomplete/events?limit=${AUTOCOMPLETE_EVENTS_MAX_ROWS + 1}`,
          headers: { cookie: t.cookie },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('prunes expired metrics (90 days) and events (14 days and ring-buffer row cap) including at boot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ac-retention-'));
    const ws = makeWorkspace();
    const dbPath = path.join(dir, 'test.db');
    try {
      const db = openDatabase(dbPath);
      const now = Date.UTC(2026, 11, 9, 12, 0, 0); // 2026-12-09T12:00:00Z
      const store = new AutocompleteMetricsStore(db, {
        retentionDays: 90,
        eventRetentionDays: 14,
        maxEventRows: 5,
      });

      // Seed metrics: 100d old (should prune), 90d old (91st calendar day -> should prune), 89d old (keep), today (keep)
      store.recordClientBatch(
        [
          {
            ts: now - 100 * DAY_MS,
            source: 'history',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'shown',
            suggestionChars: 5,
            suggestionWords: 1,
            typedPrefixChars: 3,
            acceptedChars: 0,
            typedThroughChars: 0,
          },
          {
            ts: now - 90 * DAY_MS,
            source: 'history',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'shown',
            suggestionChars: 5,
            suggestionWords: 1,
            typedPrefixChars: 3,
            acceptedChars: 0,
            typedThroughChars: 0,
          },
          {
            ts: now - 89 * DAY_MS,
            source: 'history',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'shown',
            suggestionChars: 5,
            suggestionWords: 1,
            typedPrefixChars: 3,
            acceptedChars: 0,
            typedThroughChars: 0,
          },
          {
            ts: now,
            source: 'history',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'shown',
            suggestionChars: 5,
            suggestionWords: 1,
            typedPrefixChars: 3,
            acceptedChars: 0,
            typedThroughChars: 0,
          },
        ],
        { now },
      );

      // Ring buffer cap (5 rows): insert 8 recent events -> keeps strictly 5 newest
      // (including the `ts: now` row inserted above, the 5 newest are now, now-1000..now-4000)
      const recentEvents: AutocompleteMetricEventInput[] = Array.from({ length: 8 }, (_, i) => ({
        ts: now - (8 - i) * 1000,
        source: 'ngram',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'accepted_full',
        suggestionChars: 10,
        suggestionWords: 2,
        typedPrefixChars: 5,
        acceptedChars: 10,
        typedThroughChars: 0,
      }));
      store.recordClientBatch(recentEvents, { now });
      const afterCap = store.listEvents();
      expect(afterCap).toHaveLength(5);
      expect(afterCap[0]!.ts).toBe(now);
      expect(afterCap[4]!.ts).toBe(now - 4000);

      // Insert an event older than 14 days directly and verify prune removes it + old metrics
      db.prepare(
        `INSERT INTO autocomplete_events (
           ts, source, device, context_level, outcome,
           suggestion_chars, suggestion_words, typed_prefix_chars, accepted_chars, typed_through_chars
         ) VALUES (?, 'vocabulary', 'desktop', 'basic', 'shown', 4, 1, 3, 0, 0)`,
      ).run(now - 15 * DAY_MS);

      const pruned = store.prune(now);
      expect(pruned.prunedMetrics).toBe(2); // 100d & 90d old rows deleted
      expect(pruned.prunedEventsByAge).toBe(1); // 15d old event deleted

      const remainingDays = (
        db.prepare('SELECT DISTINCT day FROM autocomplete_metrics ORDER BY day ASC').all() as Array<{
          day: string;
        }>
      ).map((r) => r.day);
      expect(remainingDays).toEqual([utcDayString(now - 89 * DAY_MS), utcDayString(now)]);

      // Seed another stale metric + event and verify boot-time pruning in buildApp cleans both
      const veryOldDay = utcDayString(now - 120 * DAY_MS);
      db.prepare(
        `INSERT INTO autocomplete_metrics (day, source, model_id, wire_mode, device, context_level, shown)
         VALUES (?, 'suggestion', '', '', 'desktop', 'basic', 3)`,
      ).run(veryOldDay);
      db.prepare(
        `INSERT INTO autocomplete_events (
           ts, source, device, context_level, outcome,
           suggestion_chars, suggestion_words, typed_prefix_chars, accepted_chars, typed_through_chars
         ) VALUES (?, 'suggestion', 'desktop', 'basic', 'shown', 4, 1, 0, 0, 0)`,
      ).run(now - 20 * DAY_MS);

      const built = await buildApp({
        config: makeConfig({ workspaceRoots: [ws.root], databasePath: dbPath }),
        db,
        plannerWorkspacesRoot: path.join(dir, 'planner-ws'),
        plannerSkillsRoot: path.join(dir, 'planner-skills'),
        attachmentStagingDir: path.join(dir, 'attachments'),
        docWorkspacesRoot: path.join(dir, 'doc-ws'),
        enableDocWorkspaceWatchers: false,
        enableNotesSync: false,
        disableAttachmentRetention: true,
        plannerAiTitles: false,
        plannerFollowUpSuggestions: false,
        legacyProviderEnv: {},
        serveStatic: false,
        authClock: () => now,
        sessionExpirySweepIntervalMs: 0,
      });
      await built.app.close();

      const staleMetricCount = (
        db.prepare('SELECT COUNT(*) AS c FROM autocomplete_metrics WHERE day = ?').get(veryOldDay) as {
          c: number;
        }
      ).c;
      const staleEventCount = (
        db
          .prepare('SELECT COUNT(*) AS c FROM autocomplete_events WHERE ts < ?')
          .get(now - 14 * DAY_MS) as { c: number }
      ).c;
      expect(staleMetricCount).toBe(0);
      expect(staleEventCount).toBe(0);
      db.close();
    } finally {
      ws.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops typed_text and suggestion_text when autocompleteLogText is off, stores only in SQLite when on, keeps old rows when turned off, and clears on DELETE', async () => {
    const logChunks: string[] = [];
    const loggerStream = new PassThrough();
    loggerStream.on('data', (chunk) => logChunks.push(String(chunk)));

    const t = await boot({ loggerStream });
    const now = Date.now();
    const SECRET_OFF_DRAFT = 'CONFIDENTIAL_OFF_DRAFT_9911';
    const SECRET_OFF_SUGG = 'CONFIDENTIAL_OFF_SUGGESTION_9922';
    const SECRET_ON_DRAFT = 'OPT_IN_DRAFT_TEXT_7733';
    const SECRET_ON_SUGG = 'OPT_IN_SUGGESTION_TEXT_7744';

    // Default: autocompleteLogText is false
    const initSettings = await t.app.inject({
      method: 'GET',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
    });
    expect(initSettings.json().autocompleteLogText).toBe(false);

    // Client sends text while toggle is OFF -> server MUST store NULL
    const offPost = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now - 2000,
            source: 'history',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'accepted_full',
            suggestionChars: SECRET_OFF_SUGG.length,
            suggestionWords: 1,
            typedPrefixChars: SECRET_OFF_DRAFT.length,
            acceptedChars: SECRET_OFF_SUGG.length,
            typedText: SECRET_OFF_DRAFT,
            suggestionText: SECRET_OFF_SUGG,
          },
        ],
      },
    });
    expect(offPost.statusCode).toBe(200);

    const dbRowOff = t.context.db
      .prepare('SELECT typed_text, suggestion_text FROM autocomplete_events ORDER BY id DESC LIMIT 1')
      .get() as { typed_text: string | null; suggestion_text: string | null };
    expect(dbRowOff).toEqual({ typed_text: null, suggestion_text: null });

    // Enable opt-in autocompleteLogText
    const enableRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteLogText: true },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().autocompleteLogText).toBe(true);

    // Send event while toggle is ON -> stored in SQLite and returned in JSONL
    const onPost = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now - 1000,
            source: 'ngram',
            device: 'phone',
            contextLevel: 'basic',
            outcome: 'accepted_partial',
            suggestionChars: SECRET_ON_SUGG.length,
            suggestionWords: 1,
            typedPrefixChars: SECRET_ON_DRAFT.length,
            acceptedChars: 6,
            typedText: SECRET_ON_DRAFT,
            suggestionText: SECRET_ON_SUGG,
          },
        ],
      },
    });
    expect(onPost.statusCode).toBe(200);

    // Turn toggle OFF again -> MUST NOT delete old rows, and new events drop text again
    const disableRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteLogText: false },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().autocompleteLogText).toBe(false);

    const eventsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/events',
      headers: { cookie: t.cookie },
    });
    expect(eventsRes.statusCode).toBe(200);
    expect(eventsRes.headers['content-type']).toContain('application/x-ndjson');
    const lines = eventsRes.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AutocompleteEventLogEntry);
    expect(lines).toHaveLength(2);
    // Newest first: the ON event still has its text; the earlier OFF event has nulls
    expect(lines[0]!.typedText).toBe(SECRET_ON_DRAFT);
    expect(lines[0]!.suggestionText).toBe(SECRET_ON_SUGG);
    expect(lines[1]!.typedText).toBeNull();
    expect(lines[1]!.suggestionText).toBeNull();

    // Test `since` and `limit` filtering
    const sinceRes = await t.app.inject({
      method: 'GET',
      url: `/api/autocomplete/events?since=${now - 1500}&limit=1`,
      headers: { cookie: t.cookie },
    });
    expect(sinceRes.statusCode).toBe(200);
    const sinceLines = sinceRes.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AutocompleteEventLogEntry);
    expect(sinceLines).toHaveLength(1);
    expect(sinceLines[0]!.source).toBe('ngram');

    // Clear events & metrics -> empties both tables
    const delEvents = await t.app.inject({
      method: 'DELETE',
      url: '/api/autocomplete/events',
      headers: { cookie: t.cookie },
    });
    expect(delEvents.statusCode).toBe(200);
    expect(delEvents.json()).toEqual({ deleted: 2 });

    const delMetrics = await t.app.inject({
      method: 'DELETE',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
    });
    expect(delMetrics.statusCode).toBe(200);
    expect(delMetrics.json().deleted).toBeGreaterThanOrEqual(2);

    const afterClearEvents = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/events',
      headers: { cookie: t.cookie },
    });
    expect(afterClearEvents.statusCode).toBe(200);
    expect(afterClearEvents.body).toBe('');

    const afterClearStats = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/stats?days=7',
      headers: { cookie: t.cookie },
    });
    expect(afterClearStats.statusCode).toBe(200);
    expect(afterClearStats.json().rows).toEqual([]);
    expect(afterClearStats.json().eventCount).toBe(0);

    // Privacy invariant: ZERO draft or suggestion text reached server logs!
    const allLogs = logChunks.join('');
    expect(allLogs).not.toContain(SECRET_OFF_DRAFT);
    expect(allLogs).not.toContain(SECRET_OFF_SUGG);
    expect(allLogs).not.toContain(SECRET_ON_DRAFT);
    expect(allLogs).not.toContain(SECRET_ON_SUGG);
  });

  it('enforces auth boundary: allows cookie & bound Hub pah_, refuses unauth, master bearer, pam_, phm_, pax_, in-process MCP, provision routes, and MCP autocompleteLogText mutations', async () => {
    const t = await boot({ envOverrides: { POCKETAGENT_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop' } });
    const now = Date.now();
    const samplePayload = {
      events: [
        {
          ts: now,
          source: 'history',
          device: 'desktop',
          contextLevel: 'basic',
          outcome: 'shown',
        },
      ],
    };

    const mcpCreated = t.context.mcpTokens.mint('metrics-mcp', ['read', 'sessions', 'planner', 'admin']);
    const pair = t.context.pageWatchTokens.createPairingCode('ext');
    const paxToken = t.context.pageWatchTokens.exchangePairingCode(pair.code, '127.0.0.1')!.minted.token;
    expect(paxToken).toMatch(/^pax_/);
    const fakePhmToken = `phm_${crypto.randomBytes(24).toString('base64url')}`;

    const routes: Array<{ method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: unknown }> = [
      { method: 'POST', url: '/api/autocomplete/metrics', payload: samplePayload },
      { method: 'GET', url: '/api/autocomplete/stats?days=7' },
      { method: 'GET', url: '/api/autocomplete/events' },
      { method: 'DELETE', url: '/api/autocomplete/events' },
      { method: 'DELETE', url: '/api/autocomplete/metrics' },
    ];

    for (const r of routes) {
      // Unauthenticated -> 401
      expect((await t.app.inject({ method: r.method, url: r.url, ...(r.payload ? { payload: r.payload } : {}) })).statusCode).toBe(401);
      // Master bearer -> 401
      expect(
        (
          await t.app.inject({
            method: r.method,
            url: r.url,
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
            ...(r.payload ? { payload: r.payload } : {}),
          })
        ).statusCode,
      ).toBe(401);
      // pam_ MCP token -> 401
      expect(
        (
          await t.app.inject({
            method: r.method,
            url: r.url,
            headers: { authorization: `Bearer ${mcpCreated.token}` },
            ...(r.payload ? { payload: r.payload } : {}),
          })
        ).statusCode,
      ).toBe(401);
      // phm_ Hub MCP token -> 401
      expect(
        (
          await t.app.inject({
            method: r.method,
            url: r.url,
            headers: { authorization: `Bearer ${fakePhmToken}` },
            ...(r.payload ? { payload: r.payload } : {}),
          })
        ).statusCode,
      ).toBe(401);
      // pax_ Page Watch token -> 401
      expect(
        (
          await t.app.inject({
            method: r.method,
            url: r.url,
            headers: { authorization: `Bearer ${paxToken}` },
            ...(r.payload ? { payload: r.payload } : {}),
          })
        ).statusCode,
      ).toBe(401);

      // Never in isAllowedProvisionRoute
      expect(isAllowedProvisionRoute(r.method, r.url.split('?')[0]!)).toBe(false);
    }

    // Bound Hub credential (pah_) -> ALLOWED on all 5 routes
    const hubBind = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'metrics-hub' },
    });
    expect(hubBind.statusCode).toBe(200);
    const hubToken = hubBind.json().token as string;
    expect(hubToken).toMatch(/^pah_/);

    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/autocomplete/metrics',
          headers: { authorization: `Bearer ${hubToken}` },
          payload: samplePayload,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await t.app.inject({
          method: 'GET',
          url: '/api/autocomplete/stats?days=7',
          headers: { authorization: `Bearer ${hubToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await t.app.inject({
          method: 'GET',
          url: '/api/autocomplete/events',
          headers: { authorization: `Bearer ${hubToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await t.app.inject({
          method: 'DELETE',
          url: '/api/autocomplete/events',
          headers: { authorization: `Bearer ${hubToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await t.app.inject({
          method: 'DELETE',
          url: '/api/autocomplete/metrics',
          headers: { authorization: `Bearer ${hubToken}` },
        })
      ).statusCode,
    ).toBe(200);

    // MCP refusal for autocompleteLogText & no /mcp tool for autocomplete metrics
    expect(() => rejectForbiddenConfigKeys({ autocompleteLogText: true }, 'update_planner_settings')).toThrow(
      /autocompleteLogText/,
    );

    const initMcp = await t.app.inject({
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
    expect(initMcp.statusCode).toBe(200);
    const mcpSessionId = initMcp.headers['mcp-session-id'] as string;

    // No autocomplete metrics/events tool in /mcp catalog
    const toolsRes = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpCreated.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': mcpSessionId,
      },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    expect(toolsRes.statusCode).toBe(200);
    expect(toolsRes.body).not.toContain('autocomplete_metrics');
    expect(toolsRes.body).not.toContain('autocomplete_events');

    // MCP update_planner_settings refuses autocompleteLogText
    const mcpPatch = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpCreated.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': mcpSessionId,
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'update_planner_settings', arguments: { patch: { autocompleteLogText: true } } },
      },
    });
    expect(mcpPatch.statusCode).toBe(200);
    expect(mcpPatch.body).toContain('autocompleteLogText');

    // In-process MCP principal gets 403 directly on all autocomplete metrics routes & PATCH autocompleteLogText
    const mcpWs = makeWorkspace();
    cleanups.push(async () => mcpWs.cleanup());
    const { app: mcpTestApp } = await buildApp({
      config: makeConfig({ workspaceRoots: [mcpWs.root], databasePath: ':memory:' }),
      plannerWorkspacesRoot: path.join(mcpWs.root, '.pw'),
      plannerSkillsRoot: path.join(mcpWs.root, '.ps'),
      attachmentStagingDir: path.join(mcpWs.root, '.att'),
      docWorkspacesRoot: path.join(mcpWs.root, '.dw'),
      enableDocWorkspaceWatchers: false,
      enableNotesSync: false,
      disableAttachmentRetention: true,
      plannerAiTitles: false,
      plannerFollowUpSuggestions: false,
      legacyProviderEnv: {},
      serveStatic: false,
      sessionExpirySweepIntervalMs: 0,
    });
    cleanups.push(async () => {
      await mcpTestApp.close();
    });
    mcpTestApp.addHook('preHandler', async (req) => {
      if (!req.url.startsWith('/api/auth/login')) {
        req.mcpPrincipal = { id: 'mcp-1', label: 'inproc', scopes: ['read', 'admin'] };
      }
    });
    const loginRes = await mcpTestApp.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    const cookie = (loginRes.headers['set-cookie'] as string).split(';')[0]!;

    for (const r of routes) {
      const res = await mcpTestApp.inject({
        method: r.method,
        url: r.url,
        headers: { cookie },
        ...(r.payload ? { payload: r.payload } : {}),
      });
      expect(res.statusCode).toBe(403);
    }

    const patchLogText = await mcpTestApp.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie },
      payload: { autocompleteLogText: true },
    });
    expect(patchLogText.statusCode).toBe(403);
  });

  it('records server-side POST /api/complete outcomes (skipped, answered, empty, filtered, error, timeout) and latency histogram with requestId correlation', async () => {
    let mode: 'answered' | 'empty' | 'filtered' | 'error' | 'timeout' = 'answered';
    const mockFetch: typeof fetch = async (_input, init) => {
      if (mode === 'error') {
        return new Response('upstream failure', { status: 500 });
      }
      if (mode === 'timeout') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Timed out');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      const text =
        mode === 'answered'
          ? 'database connection pool'
          : mode === 'filtered'
            ? 'completely unrelated words'
            : '   \n  ';
      return new Response(
        JSON.stringify({
          usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 },
          choices: [{ text }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const t = await boot({ plannerLlmFetch: mockFetch });

    // 1. Skipped (no model configured)
    const skippedRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'check the datab', device: 'desktop' },
    });
    expect(skippedRes.statusCode).toBe(200);
    expect(skippedRes.json().completion).toBe('');
    expect(typeof skippedRes.json().requestId).toBe('string');

    // Configure model with explicit plain completions so no probe complicates request counts
    const { modelRowId } = await createProviderAndModel(t);
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId, autocompleteRequestType: 'completions' },
    });

    // Warmup call must NOT pollute request outcome counts
    const warmRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: '', warmup: true },
    });
    expect(warmRes.statusCode).toBe(200);

    // 2. Answered
    mode = 'answered';
    const answeredRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'check the datab', device: 'desktop', contextLevel: 'basic' },
    });
    expect(answeredRes.statusCode).toBe(200);
    expect(answeredRes.json().completion).toBe('ase connection pool');
    const answeredRequestId = answeredRes.json().requestId as string;
    expect(typeof answeredRequestId).toBe('string');
    expect(answeredRes.json().modelId).toBe(modelRowId);

    // 3. Filtered (non-empty answer discarded by partial-word rule)
    mode = 'filtered';
    const filteredRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'check the datab', device: 'desktop' },
    });
    expect(filteredRes.statusCode).toBe(200);
    expect(filteredRes.json().completion).toBe('');
    expect(typeof filteredRes.json().requestId).toBe('string');

    // 4. Empty (model returned whitespace)
    mode = 'empty';
    const emptyRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'check the ', device: 'desktop' },
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json().completion).toBe('');

    // 5. Error (HTTP 500)
    mode = 'error';
    const errRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'check the ', device: 'desktop' },
    });
    expect(errRes.statusCode).toBe(200);
    expect(errRes.json().completion).toBe('');

    // 6. Timeout (using short completionTimeoutMs on service directly)
    mode = 'timeout';
    const fastTimeoutSvc = new PromptAutocompleteService({
      db: t.context.db,
      encKey: t.context.config.settingsEncKey,
      fetchImpl: mockFetch,
      logger: t.app.log,
      metrics: t.context.autocompleteMetrics,
      completionTimeoutMs: 40,
    });
    const timedOutRes = await fastTimeoutSvc.complete({
      text: 'check the ',
      recentPrompts: [],
      device: 'desktop',
      contextLevel: 'basic',
    });
    expect(timedOutRes.completion).toBe('');
    expect(typeof timedOutRes.requestId).toBe('string');

    // Client correlates an accepted event with `answeredRequestId`
    await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: Date.now(),
            requestId: answeredRequestId,
            source: 'model',
            modelId: modelRowId,
            wireMode: 'completions',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'accepted_full',
            suggestionChars: 'ase connection pool'.length,
            suggestionWords: 3,
            typedPrefixChars: 'check the datab'.length,
            visibleMs: 400,
            acceptAfterMs: 400,
            acceptedChars: 'ase connection pool'.length,
            latencyMs: answeredRes.json().latencyMs,
          },
        ],
      },
    });

    const statsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/stats?days=7',
      headers: { cookie: t.cookie },
    });
    expect(statsRes.statusCode).toBe(200);
    const stats = statsRes.json() as AutocompleteStatsResponse;

    const modelRow = stats.rows.find((r) => r.source === 'model' && r.modelId === modelRowId);
    expect(modelRow).toBeDefined();
    expect(modelRow!.requests).toMatchObject({
      total: 5,
      answered: 1,
      empty: 1,
      filtered: 1,
      error: 1,
      timeout: 1,
      skipped: 0,
      warmup: 1,
    });
    // PA-308: warmup + answered + filtered + empty all returned usage (2 in / 4 out each);
    // error and timeout did not. Unpriced model returns null estimatedCostUsd.
    expect(modelRow!.promptTokens).toBe(8);
    expect(modelRow!.completionTokens).toBe(16);
    expect(modelRow!.usageRequests).toBe(4);
    expect(modelRow!.estimatedCostUsd).toBeNull();
    expect(modelRow!.requests.emptyRate).toBeCloseTo(2 / 5, 5);
    expect(modelRow!.requests.errorRate).toBeCloseTo(2 / 5, 5);
    expect(modelRow!.requests.emptyOrErrorRate).toBeCloseTo(4 / 5, 5);
    expect(typeof modelRow!.latencyP50Ms).toBe('number');
    expect(typeof modelRow!.latencyP95Ms).toBe('number');
    expect(modelRow!.shown).toBe(1);
    expect(modelRow!.acceptedFull).toBe(1);

    const skippedRow = stats.rows.find((r) => r.source === 'model' && r.modelId === null);
    expect(skippedRow?.requests.skipped).toBe(1);

    // Event log contains correlated answered event + filtered/empty/error/timeout/skipped server events
    const eventsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/events',
      headers: { cookie: t.cookie },
    });
    const events = eventsRes.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AutocompleteEventLogEntry);
    expect(events.some((e) => e.requestId === answeredRequestId && e.outcome === 'accepted_full')).toBe(
      true,
    );
    expect(events.some((e) => e.outcome === 'filtered')).toBe(true);
    expect(events.some((e) => e.outcome === 'empty')).toBe(true);
    expect(events.some((e) => e.outcome === 'error')).toBe(true);
    expect(events.some((e) => e.outcome === 'timeout')).toBe(true);
    expect(events.some((e) => e.outcome === 'skipped')).toBe(true);
    // Toggle is off -> all text fields strictly null
    expect(events.every((e) => e.typedText === null && e.suggestionText === null)).toBe(true);
    // Correlated server usage rows exist for answered & warmup with token counts, while client row has nulls
    expect(
      events.some(
        (e) =>
          e.requestId === answeredRequestId &&
          e.outcome === 'answered' &&
          e.promptTokens === 2 &&
          e.completionTokens === 4 &&
          e.cacheReadTokens === null,
      ),
    ).toBe(true);
    expect(events.some((e) => e.outcome === 'warmup' && e.promptTokens === 2)).toBe(true);
    const clientAcceptEvent = events.find(
      (e) => e.requestId === answeredRequestId && e.outcome === 'accepted_full',
    );
    expect(clientAcceptEvent?.promptTokens).toBeNull();
    expect(clientAcceptEvent?.completionTokens).toBeNull();
    expect(clientAcceptEvent?.cacheReadTokens).toBeNull();
  });

  it('PA-308: captures OpenAI completions/chat, Anthropic cache normalization, Gemini usageMetadata (incl. thoughts), missing vs zero usage, and estimatedCostUsd', async () => {
    const queue: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async () => {
      const next = queue.shift();
      if (!next) throw new Error('Unexpected fetch call');
      return new Response(JSON.stringify(next), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const t = await boot({ plannerLlmFetch: mockFetch });

    // 1. OpenAI-compatible priced model (completions + chat-completions)
    const openai = await createProviderAndModel(t, {
      label: 'OpenAI Proxy',
      baseUrl: 'https://proxy.example/v1',
      modelId: 'gpt-4o-mini',
      modelLabel: 'GPT-4o mini',
      inputPricePerMTok: 1.0,
      outputPricePerMTok: 4.0,
      cacheReadPricePerMTok: 0.25,
      cacheWritePricePerMTok: 1.25,
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: openai.modelRowId, autocompleteRequestType: 'completions' },
    });

    // OpenAI completions with prompt_tokens_details.cached_tokens (inclusive convention)
    queue.push({
      choices: [{ text: 'all unit tests' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    });
    const compRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ', device: 'desktop' },
    });
    expect(compRes.statusCode).toBe(200);
    expect(compRes.json().completion).toBe('all unit tests');

    // Switch to explicit chat-completions: test Anthropic-style cache normalization
    // input_tokens (200) + cache_read (600) + cache_creation (200) = 1000 prompt tokens
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteRequestType: 'chat' },
    });
    queue.push({
      choices: [{ message: { content: 'the integration suite' } }],
      usage: {
        input_tokens: 200,
        output_tokens: 50,
        cache_read_input_tokens: 600,
        cache_creation_input_tokens: 200,
      },
    });
    // Also test OpenAI prompt_tokens smaller than cache_read (normalized to inclusive: 100 + 300 = 400)
    queue.push({
      choices: [{ message: { content: '   ' } }], // empty outcome still captures usage!
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        cache_read_input_tokens: 300,
      },
    });
    // Also test filtered outcome captures usage
    queue.push({
      choices: [{ message: { content: 'unrelated continuation' } }],
      usage: { prompt_tokens: 300, completion_tokens: 10 },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ', device: 'desktop' },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ', device: 'desktop' },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run xyz', device: 'desktop' },
    });

    // 2. Gemini native provider (unpriced -> estimatedCostUsd must stay null)
    const gemini = await createProviderAndModel(t, {
      label: 'Gemini Studio',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      modelId: 'gemini-2.5-flash-lite',
      modelLabel: 'Gemini 2.5 Flash-Lite',
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: gemini.modelRowId },
    });
    queue.push({
      candidates: [{ content: { parts: [{ text: 'now please' }] } }],
      usageMetadata: {
        promptTokenCount: 500,
        candidatesTokenCount: 12,
        thoughtsTokenCount: 28,
        cachedContentTokenCount: 350,
      },
    });
    const gemRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'deploy ', device: 'desktop' },
    });
    expect(gemRes.statusCode).toBe(200);
    expect(gemRes.json().completion).toBe('now please');

    // 3. Provider omitting usage or returning empty `{}` leaves usageRequests = 0 (and cost = null even if priced!)
    const noUsage = await createProviderAndModel(t, {
      label: 'No Usage Proxy',
      baseUrl: 'https://nousage.example/v1',
      modelId: 'opaque-1',
      modelLabel: 'Opaque',
      inputPricePerMTok: 2.0,
      outputPricePerMTok: 8.0,
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: noUsage.modelRowId, autocompleteRequestType: 'completions' },
    });
    queue.push({ choices: [{ text: 'first' }] });
    queue.push({ choices: [{ text: 'second' }], usage: {} });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'do ', device: 'desktop' },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'do ', device: 'desktop' },
    });

    // 4. Provider explicitly reporting 0 tokens increments usageRequests to 1 (distinguished from omitted)
    const zeroUsage = await createProviderAndModel(t, {
      label: 'Zero Usage Proxy',
      baseUrl: 'https://zero.example/v1',
      modelId: 'zero-1',
      modelLabel: 'Zero',
      inputPricePerMTok: 1.0,
      outputPricePerMTok: 2.0,
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: zeroUsage.modelRowId, autocompleteRequestType: 'completions' },
    });
    queue.push({ choices: [{ text: 'ok' }], usage: { prompt_tokens: 0, completion_tokens: 0 } });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'say ', device: 'desktop' },
    });

    const stats = (
      await t.app.inject({
        method: 'GET',
        url: '/api/autocomplete/stats?days=7',
        headers: { cookie: t.cookie },
      })
    ).json() as AutocompleteStatsResponse;

    const compRow = stats.rows.find(
      (r) => r.modelId === openai.modelRowId && r.wireMode === 'completions',
    )!;
    expect(compRow.promptTokens).toBe(1000);
    expect(compRow.completionTokens).toBe(100);
    expect(compRow.cacheReadTokens).toBe(400);
    expect(compRow.cacheWriteTokens).toBe(0);
    expect(compRow.usageRequests).toBe(1);
    // (600 * 1 + 400 * 0.25 + 100 * 4) / 1e6 = 1100 / 1e6 = 0.0011
    expect(compRow.estimatedCostUsd).toBeCloseTo(0.0011, 8);

    const chatRow = stats.rows.find(
      (r) => r.modelId === openai.modelRowId && r.wireMode === 'chat-completions',
    )!;
    expect(chatRow.promptTokens).toBe(1000 + 400 + 300);
    expect(chatRow.completionTokens).toBe(50 + 20 + 10);
    expect(chatRow.cacheReadTokens).toBe(600 + 300);
    expect(chatRow.cacheWriteTokens).toBe(200);
    expect(chatRow.usageRequests).toBe(3);
    // uncached = 1700 - 900 - 200 = 600; (600*1 + 900*0.25 + 200*1.25 + 80*4) / 1e6 = 1395 / 1e6
    expect(chatRow.estimatedCostUsd).toBeCloseTo(0.001395, 8);

    const gemRow = stats.rows.find((r) => r.modelId === gemini.modelRowId)!;
    expect(gemRow.wireMode).toBe('gemini');
    expect(gemRow.promptTokens).toBe(500);
    expect(gemRow.completionTokens).toBe(40); // 12 candidates + 28 thoughts
    expect(gemRow.cacheReadTokens).toBe(350);
    expect(gemRow.cacheWriteTokens).toBe(0);
    expect(gemRow.usageRequests).toBe(1);
    expect(gemRow.estimatedCostUsd).toBeNull();

    const noUsageRow = stats.rows.find((r) => r.modelId === noUsage.modelRowId)!;
    expect(noUsageRow.requests.answered).toBe(2);
    expect(noUsageRow.usageRequests).toBe(0);
    expect(noUsageRow.promptTokens).toBe(0);
    expect(noUsageRow.completionTokens).toBe(0);
    expect(noUsageRow.estimatedCostUsd).toBeNull();

    const zeroRow = stats.rows.find((r) => r.modelId === zeroUsage.modelRowId)!;
    expect(zeroRow.usageRequests).toBe(1);
    expect(zeroRow.promptTokens).toBe(0);
    expect(zeroRow.completionTokens).toBe(0);
    expect(zeroRow.estimatedCostUsd).toBe(0);

    // Totals aggregate all tokens and sum priced models' estimated costs
    expect(stats.totals.promptTokens).toBe(1000 + 1700 + 500);
    expect(stats.totals.completionTokens).toBe(100 + 80 + 40);
    expect(stats.totals.cacheReadTokens).toBe(400 + 900 + 350);
    expect(stats.totals.cacheWriteTokens).toBe(200);
    expect(stats.totals.usageRequests).toBe(6);
    expect(stats.totals.estimatedCostUsd).toBeCloseTo(0.0011 + 0.001395, 8);
  });

  it('PA-308: sums usage on auto-mode assistant_reply retry, records probe/warmup once without inflating emptyOrErrorRate or latency, and exports JSONL without double-counting', async () => {
    const calls: string[] = [];
    let releaseProbe: (() => void) | null = null;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      // 1. First /completions call is the auto-probe (returns normal plain completion so mode caches as 'completions')
      if (calls.length === 1) {
        await probeGate;
        return new Response(
          JSON.stringify({
            choices: [{ text: 'push' }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // 2. Subsequent /completions call returns an assistant-style reply -> triggers retry to /chat/completions
      if (url.endsWith('/completions') && calls.length === 2) {
        return new Response(
          JSON.stringify({
            choices: [{ text: "Sure! I'd be happy to help." }],
            usage: { prompt_tokens: 40, completion_tokens: 9 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // 3. Retry /chat/completions succeeds
      if (url.endsWith('/chat/completions') && calls.length === 3) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'the migration script' } }],
            usage: {
              prompt_tokens: 110,
              completion_tokens: 5,
              prompt_tokens_details: { cached_tokens: 60 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // 4. Subsequent warmup on cached chat-completions
      if (url.endsWith('/chat/completions') && calls.length === 4) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '' } }],
            usage: { prompt_tokens: 25, completion_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // 5. Failed warmup (500) must NOT increment error/emptyOrErrorRate
      return new Response('boom', { status: 500 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const { modelRowId } = await createProviderAndModel(t, {
      label: 'Auto Proxy',
      baseUrl: 'https://auto.example/v1',
      modelId: 'auto-1',
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId, autocompleteRequestType: 'auto' },
    });

    // Fire two concurrent warmups while probe is in flight -> probe must be recorded ONCE
    const w1 = t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: '', warmup: true },
    });
    const w2 = t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: '', warmup: true },
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseProbe!();
    const [warm1, warm2] = await Promise.all([w1, w2]);
    expect(warm1.statusCode).toBe(200);
    expect(warm2.statusCode).toBe(200);
    expect(calls).toHaveLength(1);

    // Warmup-only completions row: warmup=1, tokens=3/1, rates & latency null, total=0, shown=0
    let stats = (
      await t.app.inject({
        method: 'GET',
        url: '/api/autocomplete/stats?days=7',
        headers: { cookie: t.cookie },
      })
    ).json() as AutocompleteStatsResponse;
    const probeRow = stats.rows.find((r) => r.modelId === modelRowId && r.wireMode === 'completions')!;
    expect(probeRow.requests.warmup).toBe(1);
    expect(probeRow.requests.total).toBe(0);
    expect(probeRow.requests.emptyOrErrorRate).toBeNull();
    expect(probeRow.shown).toBe(0);
    expect(probeRow.latencyP50Ms).toBeNull();
    expect(probeRow.promptTokens).toBe(3);
    expect(probeRow.completionTokens).toBe(1);
    expect(probeRow.usageRequests).toBe(1);

    // Real request: /completions returns assistant_reply (40/9), retries on /chat/completions (110/5, 60 cached)
    const retryRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ', device: 'desktop' },
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json().completion).toBe('the migration script');
    expect(retryRes.json().wireMode).toBe('chat-completions');
    const retryRequestId = retryRes.json().requestId as string;

    // Warmup on chat-completions (25/1) + failing warmup (500)
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: '', warmup: true },
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: '', warmup: true },
    });

    stats = (
      await t.app.inject({
        method: 'GET',
        url: '/api/autocomplete/stats?days=7',
        headers: { cookie: t.cookie },
      })
    ).json() as AutocompleteStatsResponse;

    const chatRow = stats.rows.find(
      (r) => r.modelId === modelRowId && r.wireMode === 'chat-completions',
    )!;
    // answered=1 (NOT 2), warmup=1 (500 warmup did not record error), emptyOrErrorRate=0
    expect(chatRow.requests).toMatchObject({
      total: 1,
      answered: 1,
      error: 0,
      timeout: 0,
      warmup: 1,
      emptyOrErrorRate: 0,
    });
    expect(chatRow.promptTokens).toBe(40 + 110 + 25);
    expect(chatRow.completionTokens).toBe(9 + 5 + 1);
    expect(chatRow.cacheReadTokens).toBe(60);
    // 2 upstream calls in retry + 1 chat warmup = 3
    expect(chatRow.usageRequests).toBe(3);

    // JSONL export: every line validates against AutocompleteEventLogEntry, answered row has summed tokens
    const eventsBody = (
      await t.app.inject({
        method: 'GET',
        url: '/api/autocomplete/events',
        headers: { cookie: t.cookie },
      })
    ).body;
    const events = eventsBody
      .trim()
      .split('\n')
      .map((line) => AutocompleteEventLogEntry.parse(JSON.parse(line)));
    const answeredEvents = events.filter((e) => e.requestId === retryRequestId);
    expect(answeredEvents).toHaveLength(1);
    expect(answeredEvents[0]).toMatchObject({
      outcome: 'answered',
      wireMode: 'chat-completions',
      promptTokens: 150,
      completionTokens: 14,
      cacheReadTokens: 60,
    });
    // Warmup events also exported with token counts
    expect(events.filter((e) => e.outcome === 'warmup')).toHaveLength(2);
  });

  it('PA-308: strips/ignores client-supplied token fields on POST /api/autocomplete/metrics and direct recordClientBatch calls', async () => {
    const t = await boot();
    const { modelRowId } = await createProviderAndModel(t);
    const now = Date.now();

    const postRes = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now,
            requestId: 'forged-req',
            source: 'model',
            modelId: modelRowId,
            wireMode: 'chat-completions',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'accepted_full',
            suggestionChars: 10,
            suggestionWords: 2,
            typedPrefixChars: 4,
            acceptedChars: 10,
            promptTokens: 999_999,
            completionTokens: 888_888,
            cacheReadTokens: 777_777,
            cacheWriteTokens: 666_666,
            usageRequests: 500,
            prompt_tokens: 123_456,
            usage: { promptTokens: 42_000, completionTokens: 9_000 },
          },
        ],
      },
    });
    expect(postRes.statusCode).toBe(200);

    // Client also cannot submit server-only 'warmup' outcome
    const forgedOutcome = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now,
            source: 'model',
            device: 'desktop',
            outcome: 'warmup',
          },
        ],
      },
    });
    expect(forgedOutcome.statusCode).toBe(400);

    // Direct store call with extra properties also writes 0 / null
    t.context.autocompleteMetrics.recordClientBatch([
      {
        ts: now - 100,
        source: 'model',
        modelId: modelRowId,
        wireMode: 'chat-completions',
        device: 'desktop',
        contextLevel: 'basic',
        outcome: 'shown',
        suggestionChars: 5,
        suggestionWords: 1,
        typedPrefixChars: 2,
        acceptedChars: 0,
        typedThroughChars: 0,
        promptTokens: 55_555,
        completionTokens: 44_444,
      } as AutocompleteMetricEventInput,
    ]);

    const stats = t.context.autocompleteMetrics.getStats(7, now);
    const row = stats.rows.find((r) => r.modelId === modelRowId)!;
    expect(row.promptTokens).toBe(0);
    expect(row.completionTokens).toBe(0);
    expect(row.cacheReadTokens).toBe(0);
    expect(row.cacheWriteTokens).toBe(0);
    expect(row.usageRequests).toBe(0);
    expect(row.requests.warmup).toBe(0);
    expect(row.estimatedCostUsd).toBeNull();
    expect(stats.totals.promptTokens).toBe(0);
    expect(stats.totals.estimatedCostUsd).toBeNull();

    const events = t.context.autocompleteMetrics.listEvents();
    expect(events.every((e) => e.promptTokens === null && e.completionTokens === null && e.cacheReadTokens === null)).toBe(true);
  });

  it('PA-308: migrates existing pre-PA-308 DB (both schema_version migration and idempotent PRAGMA repair) preserving existing rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ac-mig-'));
    try {
      const pa308Index = MIGRATIONS.findIndex((m) =>
        m.includes('ALTER TABLE autocomplete_metrics ADD COLUMN prompt_tokens'),
      );
      expect(pa308Index).toBeGreaterThan(0);

      for (const mode of ['version_step', 'same_version_probe'] as const) {
        const dbPath = path.join(dir, `${mode}.db`);
        const today = utcDayString(Date.now());
        if (mode === 'version_step') {
          // Replay exactly the migrations preceding PA-308 so subsequent
          // migrations appended later (e.g. PA-328) are also applied cleanly
          // instead of being re-run on top of an already-migrated schema.
          const initial = new Database(dbPath);
          initial.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
          initial.prepare('INSERT INTO schema_version (version) VALUES (?)').run(pa308Index);
          for (const migration of MIGRATIONS.slice(0, pa308Index)) initial.exec(migration);
          initial.exec('DROP TABLE IF EXISTS autocomplete_metrics; DROP TABLE IF EXISTS autocomplete_events;');
          initial.exec(AUTOCOMPLETE_METRICS_DDL);
          initial.exec(AUTOCOMPLETE_EVENTS_DDL);
          initial
            .prepare(
              `INSERT INTO autocomplete_metrics (day, source, model_id, wire_mode, device, context_level, shown, req_answered)
               VALUES (?, 'model', 'legacy-m', 'completions', 'desktop', 'basic', 5, 7)`,
            )
            .run(today);
          initial
            .prepare(
              `INSERT INTO autocomplete_events (ts, source, device, context_level, outcome)
               VALUES (?, 'history', 'desktop', 'basic', 'shown')`,
            )
            .run(Date.now());
          initial.close();
        } else {
          const initial = openDatabase(dbPath);
          // Recreate pre-PA-308 tables at head schema_version to exercise the idempotent PRAGMA repair.
          initial.exec('DROP TABLE autocomplete_metrics; DROP TABLE autocomplete_events;');
          initial.exec(AUTOCOMPLETE_METRICS_DDL);
          initial.exec(AUTOCOMPLETE_EVENTS_DDL);
          initial
            .prepare(
              `INSERT INTO autocomplete_metrics (day, source, model_id, wire_mode, device, context_level, shown, req_answered)
               VALUES (?, 'model', 'legacy-m', 'completions', 'desktop', 'basic', 5, 7)`,
            )
            .run(today);
          initial
            .prepare(
              `INSERT INTO autocomplete_events (ts, source, device, context_level, outcome)
               VALUES (?, 'history', 'desktop', 'basic', 'shown')`,
            )
            .run(Date.now());
          initial.close();
        }

        const migrated = openDatabase(dbPath);
        const metricCols = (
          migrated.prepare('PRAGMA table_info(autocomplete_metrics)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        for (const col of [
          'prompt_tokens',
          'completion_tokens',
          'cache_read_tokens',
          'cache_write_tokens',
          'usage_requests',
          'req_warmup',
        ]) {
          expect(metricCols).toContain(col);
        }
        const eventCols = (
          migrated.prepare('PRAGMA table_info(autocomplete_events)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        for (const col of ['prompt_tokens', 'completion_tokens', 'cache_read_tokens']) {
          expect(eventCols).toContain(col);
        }

        const store = new AutocompleteMetricsStore(migrated);
        const before = store.getStats(7);
        const legacyRow = before.rows.find((r) => r.modelId === 'legacy-m')!;
        expect(legacyRow.shown).toBe(5);
        expect(legacyRow.requests.answered).toBe(7);
        expect(legacyRow.requests.warmup).toBe(0);
        expect(legacyRow.promptTokens).toBe(0);
        expect(legacyRow.completionTokens).toBe(0);
        expect(legacyRow.usageRequests).toBe(0);
        expect(legacyRow.estimatedCostUsd).toBeNull();

        const legacyEvents = store.listEvents();
        expect(legacyEvents).toHaveLength(1);
        expect(legacyEvents[0]!.promptTokens).toBeNull();

        // Subsequent upsert adds token counts onto the migrated legacy row
        store.recordServerRequest({
          requestId: 'post-mig',
          modelId: 'legacy-m',
          wireMode: 'completions',
          device: 'desktop',
          contextLevel: 'basic',
          outcome: 'answered',
          latencyMs: 80,
          typedPrefixChars: 4,
          usage: { promptTokens: 120, completionTokens: 15, cacheReadTokens: 30, cacheWriteTokens: 5 },
        });
        const after = store.getStats(7).rows.find((r) => r.modelId === 'legacy-m')!;
        expect(after.requests.answered).toBe(8);
        expect(after.promptTokens).toBe(120);
        expect(after.completionTokens).toBe(15);
        expect(after.cacheReadTokens).toBe(30);
        expect(after.cacheWriteTokens).toBe(5);
        expect(after.usageRequests).toBe(1);
        migrated.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PA-313: table-rebuild migration adds surface to composite PK and preserves existing rows & PA-308 token columns under surface="prompt"', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ac-pa313-mig-'));
    try {
      const dbPath = path.join(dir, 'pre-pa313.db');
      const initial = openDatabase(dbPath);
      const today = utcDayString(Date.now());
      const yesterday = utcDayString(Date.now() - DAY_MS);

      // Recreate pre-PA-313 (post-PA-308) tables without `surface`.
      initial.exec('DROP TABLE autocomplete_metrics; DROP TABLE autocomplete_events;');
      initial.exec(AUTOCOMPLETE_METRICS_DDL);
      initial.exec(AUTOCOMPLETE_EVENTS_DDL);
      for (const col of [
        'prompt_tokens',
        'completion_tokens',
        'cache_read_tokens',
        'cache_write_tokens',
        'usage_requests',
        'req_warmup',
      ] as const) {
        initial.exec(`ALTER TABLE autocomplete_metrics ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
      for (const col of ['prompt_tokens', 'completion_tokens', 'cache_read_tokens'] as const) {
        initial.exec(`ALTER TABLE autocomplete_events ADD COLUMN ${col} INTEGER`);
      }

      initial
        .prepare(
          `INSERT INTO autocomplete_metrics (
             day, source, model_id, wire_mode, device, context_level,
             shown, accepted_full, accepted_partial, accepted_chars,
             dismissed, typed_through, typed_through_chars, diverged,
             req_answered, req_empty, req_filtered, req_error, req_timeout, req_skipped, req_warmup,
             lat_le_100, lat_le_250, lat_sum_ms,
             prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, usage_requests
           ) VALUES (?, 'model', 'm-legacy', 'chat-completions', 'desktop', 'rich',
                     12, 4, 2, 95, 3, 2, 18, 1,
                     9, 1, 1, 1, 0, 0, 2,
                     6, 3, 1250,
                     4200, 310, 1500, 200, 11)`,
        )
        .run(today);
      initial
        .prepare(
          `INSERT INTO autocomplete_metrics (
             day, source, model_id, wire_mode, device, context_level, shown
           ) VALUES (?, 'history', '', '', 'phone', 'basic', 7)`,
        )
        .run(yesterday);
      initial
        .prepare(
          `INSERT INTO autocomplete_events (
             ts, request_id, source, model_id, wire_mode, device, context_level, outcome,
             prompt_tokens, completion_tokens, cache_read_tokens
           ) VALUES (?, 'req-legacy', 'model', 'm-legacy', 'chat-completions', 'desktop', 'rich', 'answered', 400, 30, 100)`,
        )
        .run(Date.now());
      initial.close();

      // Reopen -> runs transactional table-rebuild migration.
      const migrated = openDatabase(dbPath);
      const info = migrated
        .prepare('PRAGMA table_info(autocomplete_metrics)')
        .all() as Array<{ name: string; pk: number; dflt_value: string | null }>;
      const pkCols = info
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      expect(pkCols).toEqual([
        'day',
        'surface',
        'source',
        'model_id',
        'wire_mode',
        'device',
        'context_level',
      ]);
      const surfaceCol = info.find((c) => c.name === 'surface');
      expect(surfaceCol?.dflt_value).toBe("'prompt'");

      const indexes = (
        migrated.prepare('PRAGMA index_list(autocomplete_metrics)').all() as Array<{ name: string }>
      ).map((i) => i.name);
      expect(indexes).toContain('idx_autocomplete_metrics_day');

      const eventCols = (
        migrated.prepare('PRAGMA table_info(autocomplete_events)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(eventCols).toContain('surface');

      const metricRows = migrated
        .prepare('SELECT * FROM autocomplete_metrics ORDER BY day ASC')
        .all() as Array<Record<string, unknown>>;
      expect(metricRows).toHaveLength(2);
      expect(metricRows[0]).toMatchObject({ day: yesterday, surface: 'prompt', source: 'history', shown: 7 });
      expect(metricRows[1]).toMatchObject({
        day: today,
        surface: 'prompt',
        source: 'model',
        model_id: 'm-legacy',
        wire_mode: 'chat-completions',
        device: 'desktop',
        context_level: 'rich',
        shown: 12,
        accepted_full: 4,
        accepted_partial: 2,
        accepted_chars: 95,
        dismissed: 3,
        typed_through: 2,
        typed_through_chars: 18,
        diverged: 1,
        req_answered: 9,
        req_warmup: 2,
        lat_le_100: 6,
        lat_le_250: 3,
        lat_sum_ms: 1250,
        prompt_tokens: 4200,
        completion_tokens: 310,
        cache_read_tokens: 1500,
        cache_write_tokens: 200,
        usage_requests: 11,
      });

      const eventRows = migrated
        .prepare('SELECT * FROM autocomplete_events')
        .all() as Array<Record<string, unknown>>;
      expect(eventRows).toHaveLength(1);
      expect(eventRows[0]).toMatchObject({
        request_id: 'req-legacy',
        surface: 'prompt',
        prompt_tokens: 400,
        completion_tokens: 30,
        cache_read_tokens: 100,
      });

      // CHECK constraints reject invalid surface values.
      expect(() =>
        migrated
          .prepare(
            `INSERT INTO autocomplete_metrics (day, surface, source, model_id, wire_mode, device, context_level)
             VALUES (?, 'bogus', 'history', '', '', 'desktop', 'basic')`,
          )
          .run(today),
      ).toThrow();
      expect(() =>
        migrated
          .prepare(
            `INSERT INTO autocomplete_events (ts, surface, source, device, context_level, outcome)
             VALUES (?, 'bogus', 'history', 'desktop', 'basic', 'shown')`,
          )
          .run(Date.now()),
      ).toThrow();
      migrated.close();

      // Re-opening a second time is an idempotent no-op with zero row loss.
      const reopened = openDatabase(dbPath);
      expect(
        (reopened.prepare('SELECT COUNT(*) AS c FROM autocomplete_metrics').get() as { c: number }).c,
      ).toBe(2);
      reopened.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PA-313: keeps prompt and note buckets separate on identical keys and filters stats & events by ?surface=', async () => {
    const t = await boot();
    const { modelRowId } = await createProviderAndModel(t, {
      modelId: 'shared-model',
      modelLabel: 'Shared Model',
      inputPricePerMTok: 1.0,
      outputPricePerMTok: 2.0,
    });
    const now = Date.now();
    const today = utcDayString(now);

    // 1. Omitted `surface` defaults to `'prompt'`; explicit `'note'` lands in a separate bucket.
    const postRes = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now - 2000,
            source: 'model',
            modelId: modelRowId,
            wireMode: 'chat-completions',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'accepted_full',
            suggestionChars: 10,
            suggestionWords: 2,
            typedPrefixChars: 4,
            visibleMs: 400,
            acceptAfterMs: 400,
            acceptedChars: 10,
            typedThroughChars: 0,
            typedText: 'PROMPT_SECRET_TEXT',
            suggestionText: 'PROMPT_SECRET_SUGGESTION',
          },
          {
            ts: now - 1000,
            surface: 'note',
            source: 'model',
            modelId: modelRowId,
            wireMode: 'chat-completions',
            device: 'desktop',
            contextLevel: 'basic',
            outcome: 'dismissed',
            suggestionChars: 14,
            suggestionWords: 3,
            typedPrefixChars: 6,
            visibleMs: 500,
            acceptAfterMs: null,
            acceptedChars: 0,
            typedThroughChars: 0,
            typedText: 'NOTE_SECRET_DRAFT',
            suggestionText: 'NOTE_SECRET_SUGGESTION',
          },
        ],
      },
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.json()).toEqual({ recorded: 2 });

    // 2. Server-side requests on identical (day, model_id, wire_mode, device, context_level)
    //    for `prompt` vs `note` keep separate token and request counters.
    t.context.autocompleteMetrics.recordServerRequest({
      ts: now - 1800,
      requestId: 'srv-prompt-1',
      modelId: modelRowId,
      wireMode: 'chat-completions',
      device: 'desktop',
      contextLevel: 'basic',
      outcome: 'answered',
      latencyMs: 90,
      typedPrefixChars: 4,
      usage: { promptTokens: 1000, completionTokens: 200, cacheReadTokens: 300, cacheWriteTokens: null },
    });
    t.context.autocompleteMetrics.recordServerRequest({
      ts: now - 800,
      requestId: 'srv-note-1',
      surface: 'note',
      modelId: modelRowId,
      wireMode: 'chat-completions',
      device: 'desktop',
      contextLevel: 'basic',
      outcome: 'answered',
      latencyMs: 220,
      typedPrefixChars: 6,
      usage: { promptTokens: 4000, completionTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 100 },
    });

    // Two distinct DB rows on the exact same day/source/model/wire/device/context.
    const rawRows = t.context.db
      .prepare(
        `SELECT surface, shown, accepted_full, dismissed, prompt_tokens, completion_tokens, cache_read_tokens
           FROM autocomplete_metrics
          WHERE day = ? AND source = 'model' AND model_id = ?
          ORDER BY surface ASC`,
      )
      .all(today, modelRowId) as Array<Record<string, unknown>>;
    expect(rawRows).toHaveLength(2);
    expect(rawRows[0]).toMatchObject({
      surface: 'note',
      shown: 1,
      accepted_full: 0,
      dismissed: 1,
      prompt_tokens: 4000,
      completion_tokens: 500,
      cache_read_tokens: 2000,
    });
    expect(rawRows[1]).toMatchObject({
      surface: 'prompt',
      shown: 1,
      accepted_full: 1,
      dismissed: 0,
      prompt_tokens: 1000,
      completion_tokens: 200,
      cache_read_tokens: 300,
    });

    // GET /api/autocomplete/stats?surface=all keeps both rows separated with combined totals.
    const allStatsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/stats?days=7&surface=all',
      headers: { cookie: t.cookie },
    });
    expect(allStatsRes.statusCode).toBe(200);
    const allStats = allStatsRes.json() as AutocompleteStatsResponse;
    expect(allStats.rows).toHaveLength(2);
    expect(allStats.rows.map((r) => r.surface).sort()).toEqual(['note', 'prompt']);
    expect(allStats.eventCount).toBe(4);
    expect(allStats.totals).toMatchObject({
      shown: 2,
      acceptedFull: 1,
      dismissed: 1,
      promptTokens: 5000,
      completionTokens: 700,
      cacheReadTokens: 2300,
      cacheWriteTokens: 100,
      usageRequests: 2,
    });

    // GET /api/autocomplete/stats?surface=prompt
    const promptStats = (
      await t.app.inject({
        method: 'GET',
        url: '/api/autocomplete/stats?days=7&surface=prompt',
        headers: { cookie: t.cookie },
      })
    ).json() as AutocompleteStatsResponse;
    expect(promptStats.rows).toHaveLength(1);
    expect(promptStats.rows[0]!.surface).toBe('prompt');
    expect(promptStats.eventCount).toBe(2);
    expect(promptStats.totals).toMatchObject({
      shown: 1,
      acceptedFull: 1,
      dismissed: 0,
      promptTokens: 1000,
      completionTokens: 200,
      usageRequests: 1,
    });

    // GET /api/autocomplete/stats?surface=note
    const noteStats = (
      await t.app.inject({
        method: 'GET',
        url: '/api/autocomplete/stats?days=7&surface=note',
        headers: { cookie: t.cookie },
      })
    ).json() as AutocompleteStatsResponse;
    expect(noteStats.rows).toHaveLength(1);
    expect(noteStats.rows[0]!.surface).toBe('note');
    expect(noteStats.eventCount).toBe(2);
    expect(noteStats.totals).toMatchObject({
      shown: 1,
      acceptedFull: 0,
      dismissed: 1,
      promptTokens: 4000,
      completionTokens: 500,
      cacheReadTokens: 2000,
      cacheWriteTokens: 100,
      usageRequests: 1,
    });

    // GET /api/autocomplete/events?surface=note exports only note rows, valid schema, text strictly NULL.
    const noteEventsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/events?surface=note',
      headers: { cookie: t.cookie },
    });
    expect(noteEventsRes.statusCode).toBe(200);
    const noteLines = noteEventsRes.body.trim().split('\n').map((l) => AutocompleteEventLogEntry.parse(JSON.parse(l)));
    expect(noteLines).toHaveLength(2);
    expect(noteLines.every((e) => e.surface === 'note')).toBe(true);
    expect(noteLines.every((e) => e.typedText === null && e.suggestionText === null)).toBe(true);
    expect(noteEventsRes.body).not.toContain('NOTE_SECRET');
    expect(noteEventsRes.body).not.toContain('PROMPT_SECRET');

    const promptEventsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/events?surface=prompt',
      headers: { cookie: t.cookie },
    });
    expect(promptEventsRes.statusCode).toBe(200);
    const promptLines = promptEventsRes.body
      .trim()
      .split('\n')
      .map((l) => AutocompleteEventLogEntry.parse(JSON.parse(l)));
    expect(promptLines).toHaveLength(2);
    expect(promptLines.every((e) => e.surface === 'prompt')).toBe(true);

    // Invalid surface rejected with 400 on stats, events, and POST metrics.
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/autocomplete/stats?surface=invalid', headers: { cookie: t.cookie } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/autocomplete/events?surface=invalid', headers: { cookie: t.cookie } }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/autocomplete/metrics',
          headers: { cookie: t.cookie },
          payload: {
            events: [
              {
                ts: now,
                surface: 'invalid',
                source: 'history',
                device: 'desktop',
                outcome: 'shown',
              },
            ],
          },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('PA-460: accepts tablet device metrics alongside desktop and phone', async () => {
    const t = await boot();
    const now = Date.now();
    const postRes = await t.app.inject({
      method: 'POST',
      url: '/api/autocomplete/metrics',
      headers: { cookie: t.cookie },
      payload: {
        events: [
          {
            ts: now,
            surface: 'prompt',
            source: 'history',
            device: 'tablet',
            outcome: 'accepted_full',
            suggestionChars: 14,
            suggestionWords: 2,
            typedPrefixChars: 4,
            visibleMs: 420,
            acceptAfterMs: 420,
            acceptedChars: 14,
            typedThroughChars: 0,
          },
        ],
      },
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.json()).toEqual({ recorded: 1 });

    const eventsRes = await t.app.inject({
      method: 'GET',
      url: '/api/autocomplete/events?surface=prompt',
      headers: { cookie: t.cookie },
    });
    expect(eventsRes.statusCode).toBe(200);
    const lines = eventsRes.body
      .trim()
      .split('\n')
      .map((l) => AutocompleteEventLogEntry.parse(JSON.parse(l)));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.device).toBe('tablet');
    expect(lines[0]?.outcome).toBe('accepted_full');
  });
});
