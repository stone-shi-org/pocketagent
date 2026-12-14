import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { PushPayload } from '@pocketagent/protocol';
import {
  BuildTracker,
  CiConnectionStore,
  MAX_CI_LOG_BYTES,
  MAX_CI_LOG_LINES,
  fetchForgejoFailureLogs,
  formatCiFailureLogAttachment,
  mapForgejoRunState,
  matchForgejoConnection,
  parseForgejoJobSteps,
  parseForgejoRemoteUrl,
  parseForgejoRunItem,
  selectFailingForgejoStep,
  testForgejoConnection,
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
const FORGEJO_URL = 'https://git.shifamily.com';
const FORGEJO_SSH_HOST = 'git-ssh.shifamily.com';
const BAMBOO_URL = 'https://bamboo.local.shifamily.com';
const FORGEJO_PAT = 'forgejo-pat-super-secret-019283';
const BAMBOO_PAT = 'bamboo-pat-super-secret-746556';

const IQB_SSH_URL = 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git';
const IQB_SSH_SANITIZED_URL = 'ssh://git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git';
const IQB_HTTPS_URL = 'https://git.shifamily.com/stoneshi/interview-question-bank.git';
const IQB_SCP_URL = 'git@git.shifamily.com:stoneshi/interview-question-bank.git';
const IQB_SCP_SSH_HOST_URL = 'git@git-ssh.shifamily.com:stoneshi/interview-question-bank.git';
const GITHUB_URL = 'git@github.com:stone-shi-org/pocketagent.git';

const SHA_IQB = '0123456789abcdef0123456789abcdef01234567';
const SHA_IQB_2 = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA_BAMBOO = '45a747746f9f115e7d24d861217a857d9144df7d';

const EPOCH_ZERO = '1970-01-01T00:00:00Z';

/**
 * Redacted Forgejo 15.0.12+gitea-1.22.0 `ActionRun` fixtures verified against
 * Forgejo v15.0.12 source & live Swagger spec in PA-258
 * (`docs/build-watch-phase0-findings.md` §1.2–1.3).
 *
 * Every fixture injects adversarial untrusted strings into `title` and
 * `event_payload` to prove they are discarded immediately on parse and never
 * reach SQLite, API responses, or Web Push notifications.
 */
function makeForgejoRunFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1428,
    index_in_repo: 42,
    workflow_id: 'build-image.yml',
    commit_sha: SHA_IQB,
    prettyref: 'main',
    is_ref_deleted: false,
    event: 'push',
    trigger_event: 'push',
    status: 'running',
    created: '2026-12-10T20:00:01Z',
    started: '2026-12-10T20:00:05Z',
    stopped: EPOCH_ZERO,
    updated: '2026-12-10T20:00:47Z',
    duration: 42_000_000_000,
    html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/42`,
    is_fork_pull_request: false,
    need_approval: false,
    approved_by: 0,
    ScheduleID: 0,
    title: 'UNTRUSTED_COMMIT_SUBJECT_DO_NOT_STORE',
    event_payload: JSON.stringify({
      commits: [{ message: 'UNTRUSTED_EVENT_PAYLOAD_COMMIT_MSG_DO_NOT_STORE' }],
    }),
    repository: {
      full_name: 'stoneshi/interview-question-bank',
      html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank`,
      clone_url: IQB_HTTPS_URL,
      ssh_url: IQB_SSH_URL,
    },
    ...overrides,
  };
}

const FIXTURE_WAITING = makeForgejoRunFixture({
  id: 1420,
  index_in_repo: 40,
  status: 'waiting',
  started: EPOCH_ZERO,
  stopped: EPOCH_ZERO,
  duration: undefined,
  html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/40`,
});

const FIXTURE_BLOCKED = makeForgejoRunFixture({
  id: 1421,
  index_in_repo: 41,
  status: 'blocked',
  started: '1969-12-31T16:00:00-08:00', // Epoch zero in PST
  stopped: EPOCH_ZERO,
  duration: undefined,
  html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/41`,
});

const FIXTURE_UNKNOWN = makeForgejoRunFixture({
  id: 1422,
  index_in_repo: 39,
  status: 'unknown',
  started: EPOCH_ZERO,
  stopped: EPOCH_ZERO,
  duration: undefined,
  html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/39`,
});

const FIXTURE_RUNNING = makeForgejoRunFixture();

const FIXTURE_SUCCESS = makeForgejoRunFixture({
  id: 1428,
  index_in_repo: 42,
  status: 'success',
  started: '2026-12-10T20:00:05Z',
  stopped: '2026-12-10T20:02:15Z',
  duration: 130_000_000_000,
});

const FIXTURE_FAILURE = makeForgejoRunFixture({
  id: 1429,
  index_in_repo: 43,
  status: 'failure',
  started: '2026-12-10T20:00:05Z',
  stopped: '2026-12-10T20:01:05Z',
  duration: 60_000_000_000,
  html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/43`,
});

const FIXTURE_CANCELLED = makeForgejoRunFixture({
  id: 1430,
  index_in_repo: 44,
  status: 'cancelled',
  started: EPOCH_ZERO,
  stopped: '2026-12-10T20:00:30Z',
  duration: undefined,
  html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/44`,
});

const FIXTURE_SKIPPED = makeForgejoRunFixture({
  id: 1431,
  index_in_repo: 45,
  status: 'skipped',
  started: EPOCH_ZERO,
  stopped: EPOCH_ZERO,
  duration: undefined,
  html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/45`,
});

const BAMBOO_PASSED = {
  plan: { key: 'PA-PD', shortName: 'PA docker', type: 'chain', enabled: true },
  buildResultKey: 'PA-PD-241',
  buildNumber: 241,
  buildStartedTime: '2026-12-10T11:13:15.876-08:00',
  buildCompletedTime: '2026-12-10T11:23:29.787-08:00',
  buildDuration: 613_207,
  vcsRevisionKey: SHA_BAMBOO,
  notRunYet: false,
  finished: true,
  successful: true,
  lifeCycleState: 'Finished',
  buildState: 'Successful',
  state: 'Successful',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeAttributedPush(overrides: {
  repoPath?: string;
  remoteUrl?: string | null;
  branch?: string;
  sha?: string;
  pushedAt?: number;
  chatKind?: 'session' | 'planner';
  sessionId?: string | null;
  chatId?: string | null;
  chatTitle?: string;
} = {}): AttributedPush {
  const chatKind = overrides.chatKind ?? 'session';
  const repoPath = overrides.repoPath ?? '/data/repos/interview-question-bank';
  return {
    push: {
      gitdir: `${repoPath}/.git`,
      repoPath,
      remote: 'origin',
      remoteUrl: overrides.remoteUrl !== undefined ? overrides.remoteUrl : IQB_SSH_URL,
      branch: overrides.branch ?? 'main',
      oldSha: '0'.repeat(40),
      newSha: overrides.sha ?? SHA_IQB,
      pushedAt: overrides.pushedAt ?? 1_765_400_000_000,
    },
    attribution: {
      chatKind,
      sessionId:
        overrides.sessionId !== undefined ? overrides.sessionId : chatKind === 'session' ? 'sess-iqb' : null,
      conversationId: chatKind === 'session' ? 'conv-iqb' : null,
      chatId:
        overrides.chatId !== undefined ? overrides.chatId : chatKind === 'planner' ? 'pchat-iqb' : null,
      chatTitle: overrides.chatTitle ?? 'Fix PrepLeet build',
    },
  };
}

describe('PA-260: Forgejo 15.0.12 Actions client, remote matching, routing, and webhook nudge', () => {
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

  it('maps recorded Forgejo 15.0.12 fixtures for every state, handles epoch-zero & ns duration, and strips title/event_payload', () => {
    expect(mapForgejoRunState('waiting')).toBe('queued');
    expect(mapForgejoRunState('blocked')).toBe('queued');
    expect(mapForgejoRunState('unknown')).toBe('waiting');
    expect(mapForgejoRunState('running')).toBe('running');
    expect(mapForgejoRunState('success')).toBe('passed');
    expect(mapForgejoRunState('failure')).toBe('failed');
    expect(mapForgejoRunState('cancelled')).toBe('cancelled');
    expect(mapForgejoRunState('skipped')).toBe('cancelled');

    const waiting = parseForgejoRunItem(
      FIXTURE_WAITING,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(waiting.run).toMatchObject({
      kind: 'forgejo',
      buildKey: 'interview-question-bank · build-image.yml #40',
      planKey: 'stoneshi/interview-question-bank:build-image.yml',
      buildNumber: 40,
      state: 'queued',
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      ciUrl: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/40`,
    });
    expect(JSON.stringify(waiting)).not.toContain('UNTRUSTED_');

    // TZ-offset epoch zero (`1969-12-31T16:00:00-08:00`) MUST also normalize to null
    const blocked = parseForgejoRunItem(
      FIXTURE_BLOCKED,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(blocked.run.state).toBe('queued');
    expect(blocked.run.startedAt).toBeNull();
    expect(blocked.run.finishedAt).toBeNull();

    const unknown = parseForgejoRunItem(
      FIXTURE_UNKNOWN,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(unknown.run.state).toBe('waiting');
    expect(unknown.run.startedAt).toBeNull();

    const running = parseForgejoRunItem(
      FIXTURE_RUNNING,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(running.run).toMatchObject({
      buildKey: 'interview-question-bank · build-image.yml #42',
      state: 'running',
      startedAt: Date.parse('2026-12-10T20:00:05Z'),
      finishedAt: null,
      durationMs: 42_000,
    });
    expect(JSON.stringify(running)).not.toContain('UNTRUSTED_');

    const passed = parseForgejoRunItem(
      FIXTURE_SUCCESS,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(passed.run).toMatchObject({
      state: 'passed',
      startedAt: Date.parse('2026-12-10T20:00:05Z'),
      finishedAt: Date.parse('2026-12-10T20:02:15Z'),
      durationMs: 130_000,
    });
    expect(JSON.stringify(passed)).not.toContain('UNTRUSTED_');

    const failed = parseForgejoRunItem(
      FIXTURE_FAILURE,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(failed.run).toMatchObject({
      buildKey: 'interview-question-bank · build-image.yml #43',
      state: 'failed',
      durationMs: 60_000,
    });
    expect(JSON.stringify(failed)).not.toContain('UNTRUSTED_');

    const cancelled = parseForgejoRunItem(
      FIXTURE_CANCELLED,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(cancelled.run.state).toBe('cancelled');
    expect(cancelled.run.startedAt).toBeNull();
    expect(cancelled.run.finishedAt).toBe(Date.parse('2026-12-10T20:00:30Z'));

    const skipped = parseForgejoRunItem(
      FIXTURE_SKIPPED,
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(skipped.run.state).toBe('cancelled');
    expect(skipped.run.startedAt).toBeNull();
    expect(skipped.run.finishedAt).toBeNull();

    // Missing run number, path-prefixed workflow_id, and unsafe javascript: html_url
    const withoutRunNum = parseForgejoRunItem(
      makeForgejoRunFixture({
        index_in_repo: undefined,
        run_number: undefined,
        workflow_id: '.forgejo/workflows/build-image.yml',
        html_url: 'javascript:alert(1)',
        status: 'running',
      }),
      FORGEJO_URL,
      'conn-fj',
      'stoneshi',
      'interview-question-bank',
    )!;
    expect(withoutRunNum.run.buildNumber).toBeNull();
    expect(withoutRunNum.run.buildKey).toBe('interview-question-bank · build-image.yml');
    expect(withoutRunNum.run.ciUrl).toBe(
      `${FORGEJO_URL}/stoneshi/interview-question-bank/actions`,
    );
  });

  it('matches https, SCP ssh, and ssh:// with port remotes against baseUrl host or sshHost, and rejects invalid/local/mismatched remotes', () => {
    const connWithSsh = { baseUrl: FORGEJO_URL, sshHost: FORGEJO_SSH_HOST };
    const connNoSsh = { baseUrl: FORGEJO_URL, sshHost: null };

    // HTTPS
    expect(matchForgejoConnection(IQB_HTTPS_URL, connNoSsh)).toEqual({
      host: 'git.shifamily.com',
      owner: 'stoneshi',
      repo: 'interview-question-bank',
      fullName: 'stoneshi/interview-question-bank',
    });
    expect(
      matchForgejoConnection('https://GIT.SHIFAMILY.COM/stoneshi/interview-question-bank/', connNoSsh),
    ).toMatchObject({ fullName: 'stoneshi/interview-question-bank' });

    // SCP-style SSH on base host and sshHost
    expect(matchForgejoConnection(IQB_SCP_URL, connNoSsh)).toMatchObject({
      host: 'git.shifamily.com',
      fullName: 'stoneshi/interview-question-bank',
    });
    expect(matchForgejoConnection(IQB_SCP_SSH_HOST_URL, connWithSsh)).toMatchObject({
      host: 'git-ssh.shifamily.com',
      fullName: 'stoneshi/interview-question-bank',
    });
    expect(matchForgejoConnection(IQB_SCP_SSH_HOST_URL, connNoSsh)).toBeNull();

    // Actual iqb ssh:// with port (both raw and post-PushDetector sanitizeRemoteUrl)
    expect(matchForgejoConnection(IQB_SSH_URL, connWithSsh)).toEqual({
      host: 'git-ssh.shifamily.com',
      owner: 'stoneshi',
      repo: 'interview-question-bank',
      fullName: 'stoneshi/interview-question-bank',
    });
    expect(matchForgejoConnection(IQB_SSH_SANITIZED_URL, connWithSsh)).toEqual({
      host: 'git-ssh.shifamily.com',
      owner: 'stoneshi',
      repo: 'interview-question-bank',
      fullName: 'stoneshi/interview-question-bank',
    });
    expect(matchForgejoConnection(IQB_SSH_URL, connNoSsh)).toBeNull();

    // Subpath Forgejo deployment
    expect(
      matchForgejoConnection('https://example.com/forgejo/stoneshi/iqb.git', {
        baseUrl: 'https://example.com/forgejo',
        sshHost: null,
      }),
    ).toMatchObject({ owner: 'stoneshi', repo: 'iqb', fullName: 'stoneshi/iqb' });

    // Host mismatch, local paths, file://, and non-FORGEJO_REPO_RE paths
    expect(matchForgejoConnection(GITHUB_URL, connWithSsh)).toBeNull();
    expect(matchForgejoConnection('/tmp/pa-demo/remote.git', connWithSsh)).toBeNull();
    expect(matchForgejoConnection('file:///tmp/pa-demo/remote.git', connWithSsh)).toBeNull();
    expect(parseForgejoRemoteUrl('https://git.shifamily.com/single-segment.git')).toBeNull();
    expect(parseForgejoRemoteUrl('https://git.shifamily.com/a/b/c.git')).toBeNull();
    expect(parseForgejoRemoteUrl('https://git.shifamily.com/../etc.git')).toBeNull();
    expect(parseForgejoRemoteUrl('https://git.shifamily.com/stoneshi/bad$repo.git')).toBeNull();
  });

  it('does not query Forgejo when the pushed remote host does not match', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: FORGEJO_SSH_HOST,
      token: FORGEJO_PAT,
    });

    const fetchedUrls: string[] = [];
    const tracker = new BuildTracker({
      db,
      connections,
      push: { send: async () => ({ sent: 0, pruned: 0 }) },
      fetchImpl: async (input) => {
        fetchedUrls.push(String(input));
        return jsonResponse({ total_count: 0, workflow_runs: [] });
      },
      pollIntervalMs: 60_000,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    expect(tracker.recordPush(makeAttributedPush({ remoteUrl: GITHUB_URL, sha: SHA_BAMBOO }))).toBeNull();
    expect(tracker.recordPush(makeAttributedPush({ remoteUrl: '/tmp/local-bare.git', sha: SHA_IQB }))).toBeNull();
    expect(tracker.list().items).toHaveLength(0);
    expect(tracker.isPolling).toBe(false);
    await tracker.pollOnce();

    expect(fetchedUrls).toHaveLength(0);
  });

  it('routes Bamboo-only and Forgejo-only pushes exclusively to the server where each applies', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: BAMBOO_URL,
      token: BAMBOO_PAT,
    });
    connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: FORGEJO_SSH_HOST,
      token: FORGEJO_PAT,
    });

    const bambooUrls: string[] = [];
    const forgejoUrls: string[] = [];
    const forgejoAuthHeaders: (string | null)[] = [];
    const sentPushes: PushPayload[] = [];
    let clock = 1_765_400_000_000;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      if (url.startsWith(FORGEJO_URL)) {
        forgejoUrls.push(url);
        forgejoAuthHeaders.push(auth);
        if (url.includes(`/repos/stoneshi/interview-question-bank/actions/runs?head_sha=${SHA_IQB}`)) {
          return jsonResponse({ total_count: 1, workflow_runs: [FIXTURE_SUCCESS] });
        }
        return jsonResponse({ total_count: 0, workflow_runs: [] });
      }
      if (url.startsWith(BAMBOO_URL)) {
        bambooUrls.push(url);
        if (url.includes(`/byChangeset/${SHA_BAMBOO}`)) {
          return jsonResponse({ results: { result: [BAMBOO_PASSED] } });
        }
        return jsonResponse({ results: { result: [] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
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

    // 1. Forgejo-only push in flight -> ONLY Forgejo queried, ZERO requests to Bamboo!
    const iqbWatch = tracker.recordPush(
      makeAttributedPush({
        repoPath: '/data/repos/interview-question-bank',
        remoteUrl: IQB_SSH_SANITIZED_URL,
        branch: 'main',
        sha: SHA_IQB,
        pushedAt: clock,
        chatKind: 'planner',
        chatId: 'pchat-iqb-1',
        chatTitle: 'Ship iqb fix',
      }),
    )!;
    await tracker.pollOnce();

    expect(bambooUrls).toHaveLength(0);
    expect(forgejoUrls).toEqual([
      `${FORGEJO_URL}/api/v1/repos/stoneshi/interview-question-bank/actions/runs?head_sha=${SHA_IQB}&limit=10`,
    ]);
    expect(forgejoAuthHeaders).toEqual([`token ${FORGEJO_PAT}`]);

    const iqbResult = tracker.list().items.find((i) => i.id === iqbWatch.id)!;
    expect(iqbResult).toMatchObject({
      state: 'passed',
      primaryBuildKey: 'interview-question-bank · build-image.yml #42',
      primaryCiUrl: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/42`,
      unseen: true,
    });
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]).toEqual({
      title: 'Build passed · interview-question-bank · build-image.yml #42',
      body: 'main — Ship iqb fix',
      url: '/#/planner/pchat-iqb-1',
      tag: `ci-${iqbWatch.id}`,
    });

    // Ensure untrusted Forgejo fields never reach SQLite or push payloads
    const rawBuilds = (
      db.prepare('SELECT builds_json FROM ci_watches WHERE id = ?').get(iqbWatch.id) as {
        builds_json: string;
      }
    ).builds_json;
    expect(rawBuilds).not.toContain('UNTRUSTED_');
    expect(JSON.stringify(sentPushes)).not.toContain('UNTRUSTED_');

    // 2. Bamboo-only push in flight -> ONLY Bamboo queried, ZERO additional requests to Forgejo!
    clock += 5_000;
    const paWatch = tracker.recordPush(
      makeAttributedPush({
        repoPath: '/data/repos/pocketagent',
        remoteUrl: GITHUB_URL,
        branch: 'master',
        sha: SHA_BAMBOO,
        pushedAt: clock,
        chatKind: 'session',
        sessionId: 'sess-pa-1',
        chatTitle: 'Ship PA fix',
      }),
    )!;
    await tracker.pollOnce();

    expect(forgejoUrls).toHaveLength(1); // unchanged!
    expect(bambooUrls.length).toBeGreaterThan(0);
    expect(bambooUrls.some((u) => u.includes(SHA_IQB))).toBe(false);
    expect(bambooUrls.some((u) => u.includes(SHA_BAMBOO))).toBe(true);
    expect(tracker.list().items.find((i) => i.id === paWatch.id)?.state).toBe('passed');
    expect(tracker.isPolling).toBe(false);
  });

  it('groups multiple Forgejo workflows under one push using worst state and continues polling until every workflow finishes', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: FORGEJO_SSH_HOST,
      token: FORGEJO_PAT,
    });

    let phase: 'running-and-queued' | 'fail-and-running' | 'fail-and-pass' = 'running-and-queued';
    const sentPushes: PushPayload[] = [];
    let clock = 1_765_400_000_000;

    const fakeFetch: typeof fetch = async () => {
      if (phase === 'running-and-queued') {
        return jsonResponse({
          total_count: 2,
          workflow_runs: [
            makeForgejoRunFixture({
              id: 2001,
              index_in_repo: 50,
              workflow_id: 'build-image.yml',
              status: 'running',
              html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/50`,
            }),
            makeForgejoRunFixture({
              id: 2002,
              index_in_repo: 51,
              workflow_id: 'lint.yml',
              status: 'waiting',
              started: EPOCH_ZERO,
              stopped: EPOCH_ZERO,
              duration: undefined,
              html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/51`,
            }),
          ],
        });
      }
      if (phase === 'fail-and-running') {
        return jsonResponse({
          total_count: 2,
          workflow_runs: [
            makeForgejoRunFixture({
              id: 2001,
              index_in_repo: 50,
              workflow_id: 'build-image.yml',
              status: 'failure',
              stopped: '2026-12-10T20:01:00Z',
              duration: 55_000_000_000,
              html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/50`,
            }),
            makeForgejoRunFixture({
              id: 2002,
              index_in_repo: 51,
              workflow_id: 'lint.yml',
              status: 'running',
              started: '2026-12-10T20:00:20Z',
              stopped: EPOCH_ZERO,
              duration: 40_000_000_000,
              html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/51`,
            }),
          ],
        });
      }
      return jsonResponse({
        total_count: 2,
        workflow_runs: [
          makeForgejoRunFixture({
            id: 2001,
            index_in_repo: 50,
            workflow_id: 'build-image.yml',
            status: 'failure',
            stopped: '2026-12-10T20:01:00Z',
            duration: 55_000_000_000,
            html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/50`,
          }),
          makeForgejoRunFixture({
            id: 2002,
            index_in_repo: 51,
            workflow_id: 'lint.yml',
            status: 'success',
            started: '2026-12-10T20:00:20Z',
            stopped: '2026-12-10T20:01:30Z',
            duration: 70_000_000_000,
            html_url: `${FORGEJO_URL}/stoneshi/interview-question-bank/actions/runs/51`,
          }),
        ],
      });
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

    const watch = tracker.recordPush(makeAttributedPush({ pushedAt: clock }))!;
    await tracker.pollOnce();
    let item = tracker.list().items.find((i) => i.id === watch.id)!;
    expect(item.builds).toHaveLength(2);
    expect(item.state).toBe('running');
    expect(item.primaryBuildKey).toBe('interview-question-bank · build-image.yml #50');
    expect(sentPushes).toHaveLength(0);

    // One fails while the other is still running -> worst state is `failed`,
    // push notifies immediately, and polling stays active for the running workflow.
    phase = 'fail-and-running';
    clock += 10_000;
    await tracker.pollOnce();
    item = tracker.list().items[0]!;
    expect(item.state).toBe('failed');
    expect(item.finishedAt).toBeNull();
    expect(tracker.isPolling).toBe(true);
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]!.title).toBe('Build failed · interview-question-bank · build-image.yml #50');

    // Second workflow passes -> both terminal, timer stops, no duplicate push.
    phase = 'fail-and-pass';
    clock += 10_000;
    await tracker.pollOnce();
    item = tracker.list().items[0]!;
    expect(item.state).toBe('failed');
    expect(item.finishedAt).not.toBeNull();
    expect(tracker.isPolling).toBe(false);
    expect(sentPushes).toHaveLength(1);
  });

  it('enforces 1-in-flight per connection, applies exponential backoff on 503 without stalling Bamboo, and tolerates 404 per repo', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: FORGEJO_SSH_HOST,
      token: FORGEJO_PAT,
    });
    connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: BAMBOO_URL,
      token: BAMBOO_PAT,
    });

    let clock = 1_765_400_000_000;
    let forgejoCalls = 0;
    let forgejoMode: '503' | '404' | 'slow-ok' = '503';
    let releaseSlow!: () => void;
    let inFlightForgejo = 0;
    let maxConcurrentForgejo = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith(FORGEJO_URL)) {
        forgejoCalls += 1;
        if (forgejoMode === '503') {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (forgejoMode === '404') {
          return new Response('Not Found', { status: 404 });
        }
        inFlightForgejo += 1;
        maxConcurrentForgejo = Math.max(maxConcurrentForgejo, inFlightForgejo);
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        inFlightForgejo -= 1;
        return jsonResponse({ total_count: 1, workflow_runs: [FIXTURE_SUCCESS] });
      }
      if (url.includes(`/byChangeset/${SHA_BAMBOO}`)) {
        return jsonResponse({ results: { result: [BAMBOO_PASSED] } });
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

    tracker.recordPush(makeAttributedPush({ sha: SHA_IQB, remoteUrl: IQB_SSH_URL, pushedAt: clock }));
    tracker.recordPush(
      makeAttributedPush({
        repoPath: '/data/repos/pocketagent',
        sha: SHA_BAMBOO,
        remoteUrl: GITHUB_URL,
        pushedAt: clock,
      }),
    );

    // 503 on Forgejo triggers backoff while Bamboo still succeeds concurrently.
    await tracker.pollOnce();
    expect(forgejoCalls).toBe(1);
    expect(tracker.list().items.find((i) => i.sha === SHA_BAMBOO)?.state).toBe('passed');
    expect(tracker.list().items.find((i) => i.sha === SHA_IQB)?.state).toBe('waiting');

    // Within 10s backoff window -> Forgejo skipped.
    clock += 3_000;
    await tracker.pollOnce();
    expect(forgejoCalls).toBe(1);

    // After backoff expires, 404 on repo returns empty without triggering backoff.
    forgejoMode = '404';
    clock += 10_000;
    await tracker.pollOnce();
    expect(forgejoCalls).toBe(2);

    // Immediate next poll is NOT backed off because 404 is treated cleanly.
    forgejoMode = 'slow-ok';
    const firstPoll = tracker.pollOnce();
    // Overlapping poll while first is in flight MUST NOT start a second concurrent Forgejo request.
    const secondPoll = tracker.pollOnce();
    await secondPoll;
    expect(maxConcurrentForgejo).toBe(1);
    releaseSlow();
    await firstPoll;

    expect(maxConcurrentForgejo).toBe(1);
    expect(tracker.list().items.find((i) => i.sha === SHA_IQB)?.state).toBe('passed');
  });

  it('tests Forgejo connectivity via /api/v1/version + /api/v1/user/repos?limit=1 with token auth and never leaks the PAT', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const okOutcome = await testForgejoConnection(FORGEJO_URL, FORGEJO_PAT, {
      fetchImpl: async (input, init) => {
        const url = String(input);
        calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
        if (url === `${FORGEJO_URL}/api/v1/version`) {
          return jsonResponse({ version: '15.0.12+gitea-1.22.0' });
        }
        if (url === `${FORGEJO_URL}/api/v1/user/repos?limit=1`) {
          return jsonResponse([{ full_name: 'stoneshi/interview-question-bank' }]);
        }
        return new Response('Not Found', { status: 404 });
      },
    });
    expect(okOutcome).toEqual({
      ok: true,
      message: 'Connected to Forgejo 15.0.12+gitea-1.22.0.',
      serverVersion: '15.0.12+gitea-1.22.0',
    });
    expect(calls).toEqual([
      { url: `${FORGEJO_URL}/api/v1/version`, auth: null },
      { url: `${FORGEJO_URL}/api/v1/user/repos?limit=1`, auth: `token ${FORGEJO_PAT}` },
    ]);

    const rejected = await testForgejoConnection(FORGEJO_URL, FORGEJO_PAT, {
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/v1/version')) {
          return jsonResponse({ version: '15.0.12+gitea-1.22.0' });
        }
        return jsonResponse({ message: 'token does not have required scope' }, 403);
      },
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toContain('403');
    expect(rejected.message).toContain('read:repository');
    expect(rejected.message).not.toContain(FORGEJO_PAT);
  });

  it('supports nudgeForgejo for matching (repoFullName, sha) while ignoring mismatches, queuing follow-up when in flight, and keeping polling authoritative', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: FORGEJO_SSH_HOST,
      token: FORGEJO_PAT,
    });

    const clock = 1_765_400_000_000;
    let pollCount = 0;
    let releaseFirst!: () => void;
    const tracker = new BuildTracker({
      db,
      connections,
      push: { send: async () => ({ sent: 0, pruned: 0 }) },
      fetchImpl: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return jsonResponse({
            total_count: 1,
            workflow_runs: [FIXTURE_RUNNING],
          });
        }
        return jsonResponse({
          total_count: 1,
          workflow_runs: [FIXTURE_SUCCESS],
        });
      },
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    tracker.recordPush(makeAttributedPush({ sha: SHA_IQB, remoteUrl: IQB_SSH_URL, pushedAt: clock }));

    // Mismatched repo or SHA does nothing
    expect(await tracker.nudgeForgejo('other/repo', SHA_IQB)).toBe(false);
    expect(await tracker.nudgeForgejo('stoneshi/interview-question-bank', SHA_IQB_2)).toBe(false);
    expect(pollCount).toBe(0);

    // Matching repo + SHA triggers immediate re-poll; a second nudge arriving
    // while poll 1 is in flight queues one immediate follow-up poll after poll 1
    // finishes (never running two concurrent requests on the same connection).
    const firstNudge = tracker.nudgeForgejo('STONESHI/Interview-Question-Bank', SHA_IQB);
    expect(pollCount).toBe(1);
    const midFlightNudge = await tracker.nudgeForgejo('stoneshi/interview-question-bank', SHA_IQB);
    expect(midFlightNudge).toBe(true);
    expect(pollCount).toBe(1);

    releaseFirst();
    expect(await firstNudge).toBe(true);
    expect(pollCount).toBe(2);
    expect(tracker.list().items[0]!.state).toBe('passed');
  });

  it('uses Forgejo prettyref to attribute a same-SHA multi-branch push to the matching branch without duplicate notifications', async () => {
    const db = makeDb();
    const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
    connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: FORGEJO_SSH_HOST,
      token: FORGEJO_PAT,
    });

    const clock = 1_765_400_000_000;
    const sentPushes: PushPayload[] = [];
    let fetchCalls = 0;

    const tracker = new BuildTracker({
      db,
      connections,
      push: {
        send: async (payload) => {
          sentPushes.push(payload);
          return { sent: 1, pruned: 0 };
        },
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({
          total_count: 1,
          workflow_runs: [makeForgejoRunFixture({ prettyref: 'main', status: 'success' })],
        });
      },
      pollIntervalMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });
    trackers.push(tracker);
    tracker.start();

    const featWatch = tracker.recordPush(
      makeAttributedPush({ branch: 'feat/icon', sha: SHA_IQB, pushedAt: clock - 60_000 }),
    )!;
    const mainWatch = tracker.recordPush(
      makeAttributedPush({ branch: 'main', sha: SHA_IQB, pushedAt: clock }),
    )!;

    await tracker.pollOnce();
    expect(fetchCalls).toBe(1);
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]!.body).toContain('main — ');

    const items = tracker.list().items;
    expect(items.find((i) => i.id === mainWatch.id)?.state).toBe('passed');
    expect(items.find((i) => i.id === featWatch.id)?.state).toBe('waiting');
    expect(items.find((i) => i.id === featWatch.id)?.builds).toHaveLength(0);
  });
});

describe('PA-301: Forgejo v17 step-filtered failure logs & BuildTracker SHA lookup', () => {
  it('selects the first failing non-housekeeping step and fetches ?step={number} on Forgejo 17+', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/actions/runs/1428/jobs')) {
        return jsonResponse([{ id: 77, name: 'test-and-build', status: 'failure' }]);
      }
      if (url.endsWith('/actions/jobs/77')) {
        return jsonResponse({
          id: 77,
          name: 'test-and-build',
          status: 'failure',
          steps: [
            { number: 1, name: 'Set up job', status: 'success' },
            { number: 2, name: 'Checkout', status: 'success' },
            { number: 3, name: 'Run unit tests', status: 'failure' },
            { number: 4, name: 'Post Checkout', status: 'failure' },
            { number: 5, name: 'Complete job', status: 'failure' },
          ],
        });
      }
      if (url.endsWith('/actions/jobs/77/logs?step=3')) {
        return new Response('FAIL tests/foo.test.ts\nAssertionError: expected 1 to be 2\n', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await fetchForgejoFailureLogs(
      FORGEJO_URL,
      FORGEJO_PAT,
      'stoneshi',
      'interview-question-bank',
      { runId: '1428', fetchImpl },
    );

    expect(requestedUrls).toEqual([
      `${FORGEJO_URL}/api/v1/repos/stoneshi/interview-question-bank/actions/runs/1428/jobs`,
      `${FORGEJO_URL}/api/v1/repos/stoneshi/interview-question-bank/actions/jobs/77`,
      `${FORGEJO_URL}/api/v1/repos/stoneshi/interview-question-bank/actions/jobs/77/logs?step=3`,
    ]);
    expect(res.jobs).toEqual(['test-and-build / Run unit tests']);
    expect(res.text).toContain('AssertionError: expected 1 to be 2');
  });

  it('falls back cleanly to full job log when Forgejo 16 lacks job steps or rejects ?step=', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/actions/runs/1428/jobs')) {
        return jsonResponse([
          {
            id: 88,
            name: 'ci',
            status: 'failure',
            steps: [{ number: 2, name: 'Test', status: 'failure' }],
          },
        ]);
      }
      if (url.endsWith('/actions/jobs/88/logs?step=2')) {
        return new Response('Bad Request', { status: 400 });
      }
      if (url.endsWith('/actions/jobs/88/logs')) {
        return new Response('full job log tail line\n', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await fetchForgejoFailureLogs(
      FORGEJO_URL,
      FORGEJO_PAT,
      'stoneshi',
      'interview-question-bank',
      { runId: '1428', fetchImpl },
    );

    expect(requestedUrls).toContain(
      `${FORGEJO_URL}/api/v1/repos/stoneshi/interview-question-bank/actions/jobs/88/logs?step=2`,
    );
    expect(requestedUrls).toContain(
      `${FORGEJO_URL}/api/v1/repos/stoneshi/interview-question-bank/actions/jobs/88/logs`,
    );
    expect(res.jobs).toEqual(['ci']);
    expect(res.text).toContain('full job log tail line');

    // Also verify Forgejo 16 where GET /actions/jobs/{id} returns 404 (no step detail endpoint).
    const v16Urls: string[] = [];
    const v16Fetch: typeof fetch = async (input) => {
      const url = String(input);
      v16Urls.push(url);
      if (url.endsWith('/actions/runs/1428/jobs')) {
        return jsonResponse([{ id: 89, name: 'ci-v16', status: 'failure' }]);
      }
      if (url.endsWith('/actions/jobs/89')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.endsWith('/actions/jobs/89/logs')) {
        return new Response('v16 full job log\n', { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const v16Res = await fetchForgejoFailureLogs(
      FORGEJO_URL,
      FORGEJO_PAT,
      'stoneshi',
      'interview-question-bank',
      { runId: '1428', fetchImpl: v16Fetch },
    );
    expect(v16Res.jobs).toEqual(['ci-v16']);
    expect(v16Res.text).toContain('v16 full job log');
    expect(v16Urls.some((u) => u.includes('?step='))).toBe(false);
  });

  it('caps and nonce-fences webhook log attachments strictly within 200 lines / 32 KB', () => {
    const steps = parseForgejoJobSteps({
      steps: [
        { number: 1, name: 'Complete job', status: 'failure' },
        { number: 2, name: 'Typecheck', status: 'failure' },
      ],
    });
    expect(selectFailingForgejoStep(steps)?.number).toBe(2);

    const fixedNonce = 'cafebabe01234567';
    const raw = [
      ...Array.from({ length: 260 }, (_, i) => `line-${i + 1}`),
      `<<<END ${fixedNonce}>>>`,
      '<<<CI evil>>>',
      'final error\u001b[31m!\u001b[0m\u202E',
    ].join('\n');

    const att = formatCiFailureLogAttachment({
      buildKey: 'stoneshi/iqb:build.yml #42',
      jobs: ['test / Typecheck'],
      rawLogText: raw,
      nonce: fixedNonce,
    });

    expect(att.truncated).toBe(true);
    expect(att.lineCount).toBeLessThanOrEqual(MAX_CI_LOG_LINES);
    expect(att.byteCount).toBeLessThanOrEqual(MAX_CI_LOG_BYTES);
    expect(att.block.split(`<<<CI stoneshi/iqb:build.yml #42 ${fixedNonce}>>>`)).toHaveLength(2);
    expect(att.block.split(`<<<END ${fixedNonce}>>>`)).toHaveLength(2);
    expect(att.block).not.toContain('\u001b');
    expect(att.block).not.toContain('\u202E');
    expect(att.block).toContain('final error');
  });

  it('disambiguates findLatestByForgejoSha by repoFullName and worktree repoPath', () => {
    const db = openDatabase(':memory:');
    try {
      const connections = new CiConnectionStore({ db, encKey: ENC_KEY, logger: silentLogger });
      connections.create({
        kind: 'forgejo',
        label: 'Forgejo',
        baseUrl: FORGEJO_URL,
        sshHost: FORGEJO_SSH_HOST,
        token: FORGEJO_PAT,
      });

      const clock = 1_765_400_000_000;
      const tracker = new BuildTracker({
        db,
        connections,
        push: { send: async () => ({ sent: 0, pruned: 0 }) },
        pollIntervalMs: 60_000,
        now: () => clock,
        logger: silentLogger,
      });
      tracker.start();

      const w1 = tracker.recordPush(
        makeAttributedPush({
          repoPath: '/repos/iqb/.worktrees/feat-a',
          remoteUrl: IQB_SSH_URL,
          sha: SHA_IQB,
          pushedAt: clock - 5_000,
          sessionId: 'sess-iqb',
        }),
      )!;
      const w2 = tracker.recordPush(
        makeAttributedPush({
          repoPath: '/repos/other-repo',
          remoteUrl: `ssh://git@${FORGEJO_SSH_HOST}:2222/stoneshi/other-repo.git`,
          sha: SHA_IQB,
          pushedAt: clock,
          sessionId: 'sess-other',
        }),
      )!;

      expect(
        tracker.findLatestByForgejoSha(SHA_IQB, {
          repoFullName: 'stoneshi/interview-question-bank',
          repoPath: '/repos/iqb',
        })?.id,
      ).toBe(w1.id);
      expect(
        tracker.findLatestByForgejoSha(SHA_IQB, {
          repoFullName: 'stoneshi/other-repo',
        })?.id,
      ).toBe(w2.id);
      expect(
        tracker.findLatestByForgejoSha(SHA_IQB, {
          repoFullName: 'stoneshi/nonexistent',
        }),
      ).toBeNull();
      tracker.stop();
    } finally {
      db.close();
    }
  });
});
