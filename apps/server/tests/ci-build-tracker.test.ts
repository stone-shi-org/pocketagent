import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { PushPayload } from '@pocketagent/protocol';
import {
  BuildTracker,
  CiConnectionStore,
  mapBambooState,
  parseBambooResultItem,
  type AttributedPush,
} from '../src/ci/index.js';
import { openDatabase, type Db } from '../src/db/index.js';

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
});
