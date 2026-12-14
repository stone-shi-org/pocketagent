import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { PushPayload } from '@pocketagent/protocol';
import {
  BuildTracker,
  CiConnectionStore,
  fetchBambooActiveResults,
  mapBambooState,
  parseBambooResultItem,
  testBambooConnection,
  type AttributedPush,
} from '../src/ci/index.js';
import { openDatabase, type Db } from '../src/db/index.js';
import { parseBambooEvent } from '../src/webhooks/bamboo.js';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
} as unknown as FastifyBaseLogger;

const ENC_KEY = crypto.randomBytes(32);
const BAMBOO_URL = 'https://bamboo.local.shifamily.com';
const SHA_RUN = 'dd5b45a2a80e0e06e3f5ee960234b77589ea30a1';
const SHA_PASS = '45a747746f9f115e7d24d861217a857d9144df7d';
const SHA_FAIL = '69a544bcf6eb3b154ca1b0a7bc123158d9e4f85b';
const SHA_CANCEL = '57b6b1dcd948e794c0ade9aa603c9ea9e9d3fc19';

/**
 * Redacted Bamboo 12.1.8 response fixtures captured in PA-258
 * (`docs/build-watch-phase0-findings.md` §2.2), with adversarial untrusted
 * strings injected into `buildReason`/`reasonSummary`/`triggerSentence` to
 * prove they are stripped before storage or notifications.
 */
const FIXTURE_IN_PROGRESS = {
  link: { href: `${BAMBOO_URL}/rest/api/latest/result/PA-PD-242`, rel: 'self' },
  plan: { key: 'PA-PD', shortName: 'PA docker', type: 'chain', enabled: true },
  planName: 'PA docker',
  projectName: 'pocket agent',
  buildResultKey: 'PA-PD-242',
  key: 'PA-PD-242',
  buildNumber: 242,
  buildStartedTime: '2026-12-10T12:45:45.699-08:00',
  buildDurationInSeconds: 0,
  buildDuration: 0,
  vcsRevisionKey: SHA_RUN,
  notRunYet: false,
  finished: false,
  successful: false,
  buildReason: 'UNTRUSTED_COMMIT_MESSAGE_DO_NOT_STORE',
  reasonSummary: 'UNTRUSTED_REASON_SUMMARY',
  triggerSentence: 'UNTRUSTED_TRIGGER_SENTENCE',
  progress: {
    isValid: true,
    isUnderAverageTime: true,
    percentageCompleted: 0.5198381139806977,
    percentageCompletedPretty: '51%',
  },
  state: 'Unknown',
  buildState: 'Unknown',
  lifeCycleState: 'InProgress',
};

const FIXTURE_PASSED = {
  plan: { key: 'PA-PD', shortName: 'PA docker', type: 'chain', enabled: true },
  buildResultKey: 'PA-PD-241',
  buildNumber: 241,
  buildStartedTime: '2026-12-10T11:13:15.876-08:00',
  buildCompletedTime: '2026-12-10T11:23:29.787-08:00',
  buildDurationInSeconds: 613,
  buildDuration: 613207,
  vcsRevisionKey: SHA_PASS,
  notRunYet: false,
  finished: true,
  successful: true,
  buildReason: 'UNTRUSTED_PASS_REASON',
  triggerSentence: 'UNTRUSTED_PASS_TRIGGER',
  state: 'Successful',
  buildState: 'Successful',
  lifeCycleState: 'Finished',
};

const FIXTURE_FAILED = {
  plan: { key: 'PA-PD', shortName: 'PA docker', type: 'chain', enabled: true },
  buildResultKey: 'PA-PD-231',
  buildNumber: 231,
  buildStartedTime: '2026-12-09T13:40:36.046-08:00',
  buildCompletedTime: '2026-12-09T13:46:22.231-08:00',
  buildDurationInSeconds: 345,
  buildDuration: 345604,
  vcsRevisionKey: SHA_FAIL,
  notRunYet: false,
  finished: true,
  successful: false,
  buildReason: 'UNTRUSTED_FAIL_REASON',
  triggerSentence: 'UNTRUSTED_FAIL_TRIGGER',
  state: 'Failed',
  buildState: 'Failed',
  lifeCycleState: 'Finished',
};

/** Critical PA-258 finding: cancelled builds have `finished: false` and `lifeCycleState: "NotBuilt"`. */
const FIXTURE_CANCELLED_MID_RUN = {
  plan: { key: 'LIV-LIV', shortName: 'live-stt-docker', type: 'chain', enabled: true },
  buildResultKey: 'LIV-LIV-34',
  buildNumber: 34,
  buildStartedTime: '2026-09-13T09:55:17.651-07:00',
  buildCompletedTime: '2026-09-13T10:06:05.645-07:00',
  buildDurationInSeconds: 647,
  vcsRevisionKey: SHA_CANCEL,
  notRunYet: false,
  finished: false,
  successful: false,
  buildReason: 'UNTRUSTED_CANCEL_REASON',
  state: 'Unknown',
  buildState: 'Unknown',
  lifeCycleState: 'NotBuilt',
};

const FIXTURE_CANCELLED_BEFORE_START = {
  plan: { key: 'EM-EM', shortName: 'em', type: 'chain', enabled: true },
  buildResultKey: 'EM-EM-44',
  buildNumber: 44,
  buildCompletedTime: '2026-09-13T10:06:05.645-07:00',
  notRunYet: false,
  finished: false,
  successful: false,
  state: 'Unknown',
  buildState: 'Unknown',
  lifeCycleState: 'NotBuilt',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeAttributedPush(overrides: {
  sha?: string;
  branch?: string;
  pushedAt?: number;
  chatKind?: 'session' | 'planner';
  sessionId?: string | null;
  chatId?: string | null;
  chatTitle?: string;
} = {}): AttributedPush {
  const chatKind = overrides.chatKind ?? 'session';
  return {
    push: {
      gitdir: '/repo/.git',
      repoPath: '/repo',
      remote: 'origin',
      remoteUrl: 'ssh://git@git.example.com/org/repo.git',
      branch: overrides.branch ?? 'feat/ci-watch',
      oldSha: '0000000000000000000000000000000000000000',
      newSha: overrides.sha ?? SHA_RUN,
      pushedAt: overrides.pushedAt ?? 1_765_400_000_000,
    },
    attribution: {
      chatKind,
      sessionId: overrides.sessionId !== undefined ? overrides.sessionId : chatKind === 'session' ? 'sess-42' : null,
      conversationId: chatKind === 'session' ? 'conv-42' : null,
      chatId: overrides.chatId !== undefined ? overrides.chatId : chatKind === 'planner' ? 'pchat-99' : null,
      chatTitle: overrides.chatTitle ?? 'Fix tmux re-adopt race',
    },
  };
}

describe('PA-259: Bamboo response mapping & BuildTracker', () => {
  const openDbs: Db[] = [];
  const trackers: BuildTracker[] = [];

  function makeDb(): Db {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    for (const tr of trackers.splice(0)) tr.stop();
    for (const db of openDbs.splice(0)) db.close();
  });

  it('maps recorded Bamboo 12.1.8 fixtures to canonical states and strips all untrusted CI text', () => {
    expect(mapBambooState('Pending', 'Unknown')).toBe('queued');
    expect(mapBambooState('Queued', 'Unknown')).toBe('queued');
    expect(mapBambooState('InProgress', 'Unknown')).toBe('running');
    expect(mapBambooState('NotBuilt', 'Unknown')).toBe('cancelled');
    expect(mapBambooState('Finished', 'Successful')).toBe('passed');
    expect(mapBambooState('Finished', 'Failed')).toBe('failed');
    expect(mapBambooState('Finished', 'Unknown')).toBe('cancelled');

    const running = parseBambooResultItem(FIXTURE_IN_PROGRESS, BAMBOO_URL, 'conn-1')!;
    expect(running.run).toMatchObject({
      buildKey: 'PA-PD-242',
      planKey: 'PA-PD',
      buildNumber: 242,
      state: 'running',
      ciUrl: `${BAMBOO_URL}/browse/PA-PD-242`,
      progressPct: 52,
    });
    expect(running.vcsRevisionKey).toBe(SHA_RUN);
    expect(JSON.stringify(running)).not.toContain('UNTRUSTED_');

    const passed = parseBambooResultItem(FIXTURE_PASSED, BAMBOO_URL, 'conn-1')!;
    expect(passed.run.state).toBe('passed');
    expect(passed.run.durationMs).toBe(613207);
    expect(JSON.stringify(passed)).not.toContain('UNTRUSTED_');

    const failed = parseBambooResultItem(FIXTURE_FAILED, BAMBOO_URL, 'conn-1')!;
    expect(failed.run.state).toBe('failed');
    expect(JSON.stringify(failed)).not.toContain('UNTRUSTED_');

    // Cancelled builds with `finished: false` MUST map to `cancelled`
    const cancelledMid = parseBambooResultItem(FIXTURE_CANCELLED_MID_RUN, BAMBOO_URL, 'conn-1')!;
    expect(cancelledMid.run.state).toBe('cancelled');
    expect(JSON.stringify(cancelledMid)).not.toContain('UNTRUSTED_');

    const cancelledBefore = parseBambooResultItem(FIXTURE_CANCELLED_BEFORE_START, BAMBOO_URL, 'conn-1')!;
    expect(cancelledBefore.run.state).toBe('cancelled');
    expect(cancelledBefore.vcsRevisionKey).toBeNull();
    expect(cancelledBefore.run.startedAt).toBeNull();
    expect(cancelledBefore.run.finishedAt).not.toBeNull();
  });

  it('groups multiple plans under one push, computes worst state, sends push on both pass and fail, and survives restart', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: BAMBOO_URL,
      token: 'bamboo-secret-token-xyz',
    });

    const sentPushes: PushPayload[] = [];
    let phase: 'running-and-queued' | 'one-pass-one-fail' = 'running-and-queued';
    let clock = 1_765_400_000_000;

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/api/latest/result?')) {
        return jsonResponse({
          results: {
            result:
              phase === 'running-and-queued'
                ? [
                    { ...FIXTURE_IN_PROGRESS, vcsRevisionKey: SHA_FAIL, buildResultKey: 'PA-PD-242' },
                    {
                      plan: { key: 'PA-PT' },
                      buildResultKey: 'PA-PT-88',
                      buildNumber: 88,
                      vcsRevisionKey: SHA_FAIL,
                      lifeCycleState: 'Queued',
                      buildState: 'Unknown',
                      finished: false,
                    },
                  ]
                : [],
          },
        });
      }
      if (url.endsWith('/rest/api/latest/result/PA-PD-242')) {
        return jsonResponse(
          phase === 'running-and-queued'
            ? { ...FIXTURE_IN_PROGRESS, vcsRevisionKey: SHA_FAIL }
            : { ...FIXTURE_PASSED, buildResultKey: 'PA-PD-242', buildNumber: 242, vcsRevisionKey: SHA_FAIL },
        );
      }
      if (url.endsWith('/rest/api/latest/result/PA-PT-88')) {
        return jsonResponse(
          phase === 'running-and-queued'
            ? {
                plan: { key: 'PA-PT' },
                buildResultKey: 'PA-PT-88',
                buildNumber: 88,
                vcsRevisionKey: SHA_FAIL,
                lifeCycleState: 'Queued',
                buildState: 'Unknown',
                finished: false,
              }
            : { ...FIXTURE_FAILED, plan: { key: 'PA-PT' }, buildResultKey: 'PA-PT-88', buildNumber: 88 },
        );
      }
      if (url.includes(`/byChangeset/${SHA_PASS}`)) {
        return jsonResponse({ results: { result: [FIXTURE_PASSED] } });
      }
      if (url.includes('/byChangeset/')) {
        return jsonResponse({ results: { result: [] } });
      }
      return jsonResponse({ results: { result: [] } });
    };

    const tracker = new BuildTracker({
      db,
      connections,
      push: {
        send: async (payload) => {
          sentPushes.push(payload);
          return { sent: 1, pruned: 0 };
        },
      },
      fetchImpl: fakeFetch,
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    // Push 1 (coding session): triggers two plans (PA-PD running + PA-PT queued) -> worst state = running
    const watch1 = tracker.recordPush(
      makeAttributedPush({ sha: SHA_FAIL, branch: 'fix/tmux', pushedAt: clock }),
    )!;
    expect(watch1.state).toBe('waiting');
    expect(tracker.isPolling).toBe(true);

    await tracker.pollOnce();
    const mid = tracker.list().items.find((i) => i.id === watch1.id)!;
    expect(mid.builds).toHaveLength(2);
    expect(mid.state).toBe('running');
    expect(mid.unseen).toBe(false);
    expect(sentPushes).toHaveLength(0);

    // Phase 2: PA-PD passes, PA-PT fails -> worst state = failed, Web Push sent!
    phase = 'one-pass-one-fail';
    clock += 10_000;
    await tracker.pollOnce();
    const afterFail = tracker.list().items.find((i) => i.id === watch1.id)!;
    expect(afterFail.state).toBe('failed');
    expect(afterFail.primaryBuildKey).toBe('PA-PT-88');
    expect(afterFail.unseen).toBe(true);
    expect(tracker.list().unseenFailedCount).toBe(1);
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]).toEqual({
      title: 'Build failed · PA-PT-88',
      body: 'fix/tmux — Fix tmux re-adopt race',
      url: '/#/s/sess-42',
      tag: `ci-${watch1.id}`,
    });
    // Ensure zero untrusted text in SQLite row or notification
    const rawRow = db.prepare('SELECT builds_json FROM ci_watches WHERE id = ?').get(watch1.id) as {
      builds_json: string;
    };
    expect(rawRow.builds_json).not.toContain('UNTRUSTED_');

    // Push 2 (Pocket Agent chat): passes immediately -> Web Push sent with /#/planner/<chatId>!
    clock += 5_000;
    const watch2 = tracker.recordPush(
      makeAttributedPush({
        sha: SHA_PASS,
        branch: 'master',
        pushedAt: clock,
        chatKind: 'planner',
        chatId: 'pchat-77',
        chatTitle: 'Autocomplete dictionary',
      }),
    )!;
    await tracker.pollOnce();
    const afterPass = tracker.list().items.find((i) => i.id === watch2.id)!;
    expect(afterPass.state).toBe('passed');
    expect(afterPass.unseen).toBe(true);
    expect(sentPushes).toHaveLength(2);
    expect(sentPushes[1]).toEqual({
      title: 'Build passed · PA-PD-241',
      body: 'master — Autocomplete dictionary',
      url: '/#/planner/pchat-77',
      tag: `ci-${watch2.id}`,
    });

    // All watches terminal -> poll timer stops (0 req/s when idle)
    expect(tracker.isPolling).toBe(false);

    // Simulate server restart with same DB: watches survive and do NOT re-send push
    tracker.stop();
    const restarted = new BuildTracker({
      db,
      connections,
      push: {
        send: async (payload) => {
          sentPushes.push(payload);
          return { sent: 1, pruned: 0 };
        },
      },
      fetchImpl: fakeFetch,
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(restarted);
    restarted.start();
    expect(restarted.list().items).toHaveLength(2);
    expect(restarted.isPolling).toBe(false);
    expect(sentPushes).toHaveLength(2);

    // Marking seen clears unseen flags server-side
    expect(restarted.markSeen([watch1.id])).toBe(1);
    expect(restarted.list().unseenFailedCount).toBe(0);
    expect(restarted.list().unseenCount).toBe(1);
  });

  it('transitions to no-build after the 15-minute window and stops polling without sending a push', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: BAMBOO_URL,
      token: 'secret-token',
    });

    let clock = 1_765_400_000_000;
    const sentPushes: PushPayload[] = [];
    const seenUrls: string[] = [];

    const tracker = new BuildTracker({
      db,
      connections,
      push: {
        send: async (payload) => {
          sentPushes.push(payload);
          return { sent: 1, pruned: 0 };
        },
      },
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return jsonResponse({ results: { result: [] } });
      },
      pollIntervalMs: 60_000,
      noBuildWindowMs: 15 * 60 * 1000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    const watch = tracker.recordPush(makeAttributedPush({ pushedAt: clock }))!;
    await tracker.pollOnce();
    expect(tracker.list().items[0]!.state).toBe('waiting');

    // After 60s, fallback `byCheckoutChangeset` is also checked
    clock += 60_000;
    await tracker.pollOnce();
    expect(seenUrls.some((u) => u.includes('/byCheckoutChangeset/'))).toBe(true);
    expect(tracker.list().items[0]!.state).toBe('waiting');

    // At 15 minutes, watch transitions to `no-build` and polling stops
    clock += 14 * 60 * 1000;
    await tracker.pollOnce();
    const expired = tracker.list().items.find((i) => i.id === watch.id)!;
    expect(expired.state).toBe('no-build');
    expect(expired.unseen).toBe(false);
    expect(tracker.isPolling).toBe(false);
    expect(sentPushes).toHaveLength(0);
  });

  it('isolates slow/failing CI servers so sibling connections are never stalled and applies backoff', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Slow Bamboo',
      baseUrl: 'https://slow.bamboo.example',
      token: 'slow-token',
    });
    connections.create({
      kind: 'bamboo',
      label: 'Fast Bamboo',
      baseUrl: 'https://fast.bamboo.example',
      token: 'fast-token',
    });

    let clock = 1_765_400_000_000;
    let slowCalls = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('https://slow.bamboo.example')) {
        slowCalls += 1;
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.includes(`/byChangeset/${SHA_PASS}`)) {
        return jsonResponse({ results: { result: [FIXTURE_PASSED] } });
      }
      return jsonResponse({ results: { result: [] } });
    };

    const tracker = new BuildTracker({
      db,
      connections,
      push: { send: async () => ({ sent: 0, pruned: 0 }) },
      fetchImpl: fakeFetch,
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    tracker.recordPush(makeAttributedPush({ sha: SHA_PASS, pushedAt: clock }));
    await tracker.pollOnce();

    // Fast Bamboo resolved the build even though Slow Bamboo returned 503
    expect(tracker.list().items[0]!.state).toBe('passed');
    expect(slowCalls).toBe(1);

    // Record another push right away: Slow Bamboo is in backoff (10s) and skipped!
    tracker.recordPush(makeAttributedPush({ sha: SHA_RUN, branch: 'feat/2', pushedAt: clock }));
    clock += 2_000;
    await tracker.pollOnce();
    expect(slowCalls).toBe(1);

    // After backoff expires, Slow Bamboo is retried
    clock += 10_000;
    await tracker.pollOnce();
    expect(slowCalls).toBe(2);
  });

  it('omits comma-separated lifeCycleState (Bamboo 12.1.8 HTTP 400 quirk) and verifies /result in testBambooConnection', async () => {
    const VALID_SINGLE_STATES = new Set(['Pending', 'Queued', 'InProgress', 'Finished', 'NotBuilt']);
    const seenUrls: string[] = [];

    const strictBamboo12Fetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      seenUrls.push(url.toString());
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== 'Bearer pat-ok') {
        return jsonResponse({ message: 'Unauthorized' }, 401);
      }
      if (url.pathname === '/rest/api/latest/info') {
        return jsonResponse({ version: '12.1.8', buildNumber: '120109', state: 'RUNNING' });
      }
      if (url.pathname === '/rest/api/latest/result') {
        const lcs = url.searchParams.get('lifeCycleState');
        if (lcs !== null && lcs !== '' && !VALID_SINGLE_STATES.has(lcs)) {
          return jsonResponse({ message: 'Invalid lifeCycleState' }, 400);
        }
        return jsonResponse({ results: { result: [FIXTURE_IN_PROGRESS] } });
      }
      return jsonResponse({ results: { result: [] } });
    };

    const active = await fetchBambooActiveResults(BAMBOO_URL, 'pat-ok', 'conn-1', {
      fetchImpl: strictBamboo12Fetch,
    });
    expect(active).toHaveLength(1);
    expect(active[0]!.run.buildKey).toBe('PA-PD-242');
    expect(seenUrls[0]).toBe(
      `${BAMBOO_URL}/rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100`,
    );

    seenUrls.length = 0;
    const testOk = await testBambooConnection(BAMBOO_URL, 'pat-ok', {
      fetchImpl: strictBamboo12Fetch,
    });
    expect(testOk).toEqual({
      ok: true,
      message: 'Connected to Bamboo 12.1.8 (RUNNING).',
      serverVersion: '12.1.8',
    });
    expect(seenUrls).toEqual([
      `${BAMBOO_URL}/rest/api/latest/info`,
      `${BAMBOO_URL}/rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=1`,
    ]);

    // If /info succeeds but /result returns 403, testBambooConnection fails while preserving serverVersion.
    const testDenied = await testBambooConnection(BAMBOO_URL, 'pat-ok', {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/rest/api/latest/info')) {
          return jsonResponse({ version: '12.1.8', state: 'RUNNING' });
        }
        return jsonResponse({ message: 'Forbidden' }, 403);
      },
    });
    expect(testDenied.ok).toBe(false);
    expect(testDenied.serverVersion).toBe('12.1.8');
    expect(testDenied.message).toContain('403');
  });

  it('isolates Bamboo poll steps so non-retryable 400 on /result still discovers via byChangeset, and Step 1 discoveries survive Step 3 503', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: BAMBOO_URL,
      token: 'bamboo-secret-token-xyz',
    });

    const warnLogs: Record<string, unknown>[] = [];
    const capturingLogger = {
      ...silentLogger,
      warn: (obj: Record<string, unknown>) => {
        warnLogs.push(obj);
      },
    } as unknown as FastifyBaseLogger;

    let mode: 'step1-400' | 'step3-503' = 'step1-400';
    let clock = 1_765_400_000_000;

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/api/latest/result?')) {
        if (mode === 'step1-400') {
          return jsonResponse({ message: 'Bad Request' }, 400);
        }
        return jsonResponse({ results: { result: [FIXTURE_IN_PROGRESS] } });
      }
      if (url.includes(`/byChangeset/${SHA_PASS}`)) {
        return jsonResponse({ results: { result: [FIXTURE_PASSED] } });
      }
      if (url.includes(`/byChangeset/${SHA_RUN}`)) {
        if (mode === 'step3-503') {
          return new Response('Service Unavailable', { status: 503 });
        }
        return jsonResponse({ results: { result: [] } });
      }
      return jsonResponse({ results: { result: [] } });
    };

    const tracker = new BuildTracker({
      db,
      connections,
      push: { send: async () => ({ sent: 0, pruned: 0 }) },
      fetchImpl: fakeFetch,
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: capturingLogger,
    });
    trackers.push(tracker);
    tracker.start();

    // Case 1: Step 1 returns HTTP 400 -> Step 3 (`byChangeset`) still runs and resolves the build!
    const wPass = tracker.recordPush(makeAttributedPush({ sha: SHA_PASS, branch: 'master', pushedAt: clock }))!;
    await tracker.pollOnce();
    expect(tracker.list().items.find((i) => i.id === wPass.id)?.state).toBe('passed');
    expect(warnLogs.some((l) => l.step === 'active_results')).toBe(true);

    // Case 2: Step 1 succeeds and discovers PA-PD-242 (InProgress), then Step 3 fails with 503 ->
    // Step 1's discovery is STILL persisted (`running`) and backoff logs `step: 'by_changeset'`.
    mode = 'step3-503';
    warnLogs.length = 0;
    clock += 5_000;
    const wRun = tracker.recordPush(makeAttributedPush({ sha: SHA_RUN, branch: 'feat/step3', pushedAt: clock }))!;
    await tracker.pollOnce();
    const runItem = tracker.list().items.find((i) => i.id === wRun.id)!;
    expect(runItem.state).toBe('running');
    expect(runItem.primaryBuildKey).toBe('PA-PD-242');
    expect(warnLogs.some((l) => l.step === 'by_changeset')).toBe(true);
  });

  it('attributes a build to the single best matching branch when the same SHA is pushed to two branches, deduplicates byChangeset, and stays sticky after finish', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: BAMBOO_URL,
      token: 'bamboo-secret-token-xyz',
    });

    const SHA_SAME = 'c0de25d5d81f79a9673cb1951be4f43c2e0cfd7c';
    const tFeaturePush = Date.parse('2026-12-10T15:48:51-08:00');
    const tBranchBuildStart = Date.parse('2026-12-10T15:48:55-08:00');
    const tMasterPush = Date.parse('2026-12-10T15:54:08-08:00');
    const tMasterBuildStart = Date.parse('2026-12-10T15:54:10-08:00');
    const tMasterBuildEnd = Date.parse('2026-12-10T16:04:26-08:00');

    let clock = tMasterPush + 5_000;
    let phase: 'master-running' | 'master-passed' | 'with-branch-plan' = 'master-running';
    let byChangesetCalls = 0;
    const sentPushes: PushPayload[] = [];

    const masterBuild = (finished: boolean) => ({
      plan: { key: 'PA-PD', shortName: 'PA docker', type: 'chain', enabled: true },
      buildResultKey: 'PA-PD-246',
      buildNumber: 246,
      buildStartedTime: new Date(tMasterBuildStart).toISOString(),
      ...(finished
        ? {
            buildCompletedTime: new Date(tMasterBuildEnd).toISOString(),
            buildDuration: tMasterBuildEnd - tMasterBuildStart,
          }
        : {
            progress: { isValid: true, percentageCompleted: 0.4 },
          }),
      vcsRevisionKey: SHA_SAME,
      notRunYet: false,
      finished,
      successful: finished,
      state: finished ? 'Successful' : 'Unknown',
      buildState: finished ? 'Successful' : 'Unknown',
      lifeCycleState: finished ? 'Finished' : 'InProgress',
    });

    const branchPlanBuild = {
      plan: { key: 'PA-PD0', shortName: 'PA docker (branch)', type: 'chain_branch', enabled: true },
      buildResultKey: 'PA-PD0-1',
      buildNumber: 1,
      buildStartedTime: new Date(tBranchBuildStart).toISOString(),
      buildCompletedTime: new Date(tBranchBuildStart + 60_000).toISOString(),
      buildDuration: 60_000,
      vcsRevisionKey: SHA_SAME,
      notRunYet: false,
      finished: true,
      successful: true,
      state: 'Successful',
      buildState: 'Successful',
      lifeCycleState: 'Finished',
    };

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/api/latest/result?')) {
        return jsonResponse({
          results: { result: [masterBuild(phase !== 'master-running')] },
        });
      }
      if (url.endsWith('/rest/api/latest/result/PA-PD-246')) {
        return jsonResponse(masterBuild(phase !== 'master-running'));
      }
      if (url.includes(`/byChangeset/${SHA_SAME}`)) {
        byChangesetCalls += 1;
        const list =
          phase === 'with-branch-plan'
            ? [branchPlanBuild, masterBuild(true)]
            : [masterBuild(phase !== 'master-running')];
        return jsonResponse({ results: { result: list } });
      }
      return jsonResponse({ results: { result: [] } });
    };

    const tracker = new BuildTracker({
      db,
      connections,
      push: {
        send: async (payload) => {
          sentPushes.push(payload);
          return { sent: 1, pruned: 0 };
        },
      },
      fetchImpl: fakeFetch,
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    // Push 1: feature branch (no build triggered)
    const featureWatch = tracker.recordPush(
      makeAttributedPush({
        sha: SHA_SAME,
        branch: 'pocket-agent-robot-icon',
        pushedAt: tFeaturePush,
        chatTitle: 'Pocket agent icon design',
      }),
    )!;
    // Push 2: master with identical SHA (triggers PA-PD-246 2 s later)
    const masterWatch = tracker.recordPush(
      makeAttributedPush({
        sha: SHA_SAME,
        branch: 'master',
        pushedAt: tMasterPush,
        chatTitle: 'Pocket agent icon design',
      }),
    )!;

    // Poll 1: PA-PD-246 is InProgress -> attaches ONLY to `master`, NOT `pocket-agent-robot-icon`;
    // `byChangeset` is deduplicated to 1 request for the shared SHA.
    await tracker.pollOnce();
    expect(byChangesetCalls).toBe(1);
    const itemsAfterRun = tracker.list().items;
    const masterAfterRun = itemsAfterRun.find((i) => i.id === masterWatch.id)!;
    const featureAfterRun = itemsAfterRun.find((i) => i.id === featureWatch.id)!;
    expect(masterAfterRun.state).toBe('running');
    expect(masterAfterRun.primaryBuildKey).toBe('PA-PD-246');
    expect(featureAfterRun.state).toBe('waiting');
    expect(featureAfterRun.builds).toHaveLength(0);

    // Poll 2: PA-PD-246 finishes -> ONLY `master` transitions to `passed` and fires ONE notification.
    phase = 'master-passed';
    clock = tMasterBuildEnd + 2_000;
    // Keep featureWatch still within its 15-min window? Note tMasterBuildEnd - tFeaturePush = 15m35s;
    // test with a timestamp 2s BEFORE featureWatch's 15-min cutoff so featureWatch stays `waiting`
    // for one extra poll and proves it does NOT steal PA-PD-246 from terminal `master`!
    clock = tFeaturePush + 14 * 60 * 1000;
    await tracker.pollOnce();
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]).toEqual({
      title: 'Build passed · PA-PD-246',
      body: 'master — Pocket agent icon design',
      url: '/#/s/sess-42',
      tag: `ci-${masterWatch.id}`,
    });
    expect(tracker.list().items.find((i) => i.id === masterWatch.id)?.state).toBe('passed');
    expect(tracker.list().items.find((i) => i.id === featureWatch.id)?.state).toBe('waiting');
    expect(tracker.list().items.find((i) => i.id === featureWatch.id)?.builds).toHaveLength(0);

    // Poll 3: `master` is now terminal (`passed`), `featureWatch` is STILL `waiting` and polls again ->
    // `featureWatch` MUST NOT steal `PA-PD-246` from terminal `master`!
    clock += 10_000;
    await tracker.pollOnce();
    expect(tracker.list().items.find((i) => i.id === featureWatch.id)?.builds).toHaveLength(0);
    expect(sentPushes).toHaveLength(1);

    // Poll 4: if a branch plan `PA-PD0-1` (started at tFeaturePush + 4s) appears in byChangeset,
    // it attaches cleanly to `featureWatch` without touching `masterWatch`!
    phase = 'with-branch-plan';
    clock += 10_000;
    await tracker.pollOnce();
    const finalFeature = tracker.list().items.find((i) => i.id === featureWatch.id)!;
    const finalMaster = tracker.list().items.find((i) => i.id === masterWatch.id)!;
    expect(finalFeature.state).toBe('passed');
    expect(finalFeature.primaryBuildKey).toBe('PA-PD0-1');
    expect(finalFeature.builds.map((b) => b.buildKey)).toEqual(['PA-PD0-1']);
    expect(finalMaster.builds.map((b) => b.buildKey)).toEqual(['PA-PD-246']);
  });

  it('PA-301: resolves watches by Bamboo buildKey, SHA fallback, and one-shot nudgeBambooBuild ahead of the 10 s poll', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Local Bamboo',
      baseUrl: BAMBOO_URL,
      token: 'bamboo-pat-pa301-test-token',
    });

    const clock = 1_765_400_000_000;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/rest/api/latest/result/PA-PD-900')) {
        return jsonResponse({
          buildResultKey: 'PA-PD-900',
          plan: { key: 'PA-PD' },
          buildNumber: 900,
          lifeCycleState: 'Finished',
          buildState: 'Failed',
          vcsRevisionKey: SHA_FAIL,
          buildStartedTime: '2026-12-10T20:00:05.000Z',
          buildCompletedTime: '2026-12-10T20:01:05.000Z',
          buildDuration: 60_000,
        });
      }
      return jsonResponse({ results: { result: [] } });
    };

    const tracker = new BuildTracker({
      db,
      connections,
      push: { send: async () => ({ sent: 0, pruned: 0 }) },
      fetchImpl: fakeFetch,
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    const watch = tracker.recordPush(
      makeAttributedPush({
        sha: SHA_FAIL,
        branch: 'feat/pa-301',
        pushedAt: clock - 5_000,
      }),
    )!;

    // Before poll: not in builds_json yet, but SHA fallback finds it only when repoPath shares tree (or omitted).
    expect(tracker.findLatestByBambooBuildKey('PA-PD-900')).toBeNull();
    expect(
      tracker.findLatestByBambooBuildKey('PA-PD-900', { sha: SHA_FAIL, repoPath: '/repos/other' }),
    ).toBeNull();
    expect(
      tracker.findLatestByBambooBuildKey('PA-PD-900', { sha: SHA_FAIL, repoPath: '/repo' })?.id,
    ).toBe(watch.id);
    expect(tracker.findLatestByBambooBuildKey('PA-PD-900', { sha: SHA_FAIL })?.id).toBe(watch.id);

    // One-shot nudge with mismatched repoPath does not attach to an unrelated watch.
    const mismatched = await tracker.nudgeBambooBuild('PA-PD-900', { repoPath: '/repos/other' });
    expect(mismatched.watch).toBeNull();
    expect(mismatched.vcsRevisionKey).toBe(SHA_FAIL);

    // One-shot nudge resolves vcsRevisionKey from Bamboo REST and attaches build to matching watch.
    const nudged = await tracker.nudgeBambooBuild('PA-PD-900', { repoPath: '/repo' });
    expect(nudged.vcsRevisionKey).toBe(SHA_FAIL);
    expect(nudged.watch?.id).toBe(watch.id);
    expect(nudged.watch?.builds.some((b) => b.buildKey === 'PA-PD-900')).toBe(true);

    // Subsequent lookup by buildKey succeeds directly from SQLite without HTTP.
    expect(tracker.findLatestByBambooBuildKey('PA-PD-900')?.id).toBe(watch.id);

    // Bamboo payload parser extracts optional sha & branch cleanly.
    const parsed = parseBambooEvent({
      planKey: 'PA-PD',
      buildResultKey: 'PA-PD-900',
      buildState: 'Failed',
      vcsRevisionKey: SHA_FAIL.toUpperCase(),
      planBranchName: 'refs/heads/feat/pa-301',
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.facts.sha).toBe(SHA_FAIL);
      expect(parsed.facts.branch).toBe('feat/pa-301');
    }
  });
});
