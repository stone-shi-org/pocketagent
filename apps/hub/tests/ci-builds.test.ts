import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HubAgentBuildsResponse,
  MarkHubAgentBuildsSeenResponse,
  SERVER_PROTOCOL_RANGE,
  type AgentBuildWatch,
  type AgentBuildsListResponse,
  type AgentStatusSummary,
} from '@pocketagent/protocol';
import { openHubDatabase } from '../src/db.js';
import { HealthPoller } from '../src/registry/health.js';
import { HostRegistry } from '../src/registry/store.js';
import { createTestApp, TEST_TOKEN, type TestApp } from '../../server/tests/helpers.js';
import { createTestHub, testEncKey, type TestHub } from './helpers.js';

const NOW = 1_765_400_120_000;

function healthResponse(version = '1.9.0'): Response {
  return new Response(
    JSON.stringify({
      status: 'ok',
      version,
      protocol: SERVER_PROTOCOL_RANGE,
      uptimeSeconds: 10,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function emptySummaryResponse(): Response {
  const summary: AgentStatusSummary = {
    needYou: 0,
    running: 0,
    unread: 0,
    idle: 0,
    queued: 0,
    byKind: {
      coding: { needYou: 0, running: 0, unread: 0, idle: 0 },
      pocket: { needYou: 0, running: 0, unread: 0 },
    },
    computedAt: NOW,
  };
  return new Response(JSON.stringify(summary), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeWatch(overrides: Partial<AgentBuildWatch> = {}): AgentBuildWatch {
  return {
    id: 'ciw-1',
    repoPath: '/repo/pocketagent',
    repoName: 'pocketagent',
    remote: 'origin',
    remoteUrl: 'ssh://git@git.example.com/org/pocketagent.git',
    branch: 'feat/ci-watch',
    sha: 'dd5b45a2a80e0e06e3f5ee960234b77589ea30a1',
    pushedAt: NOW - 60_000,
    chatKind: 'session',
    sessionId: 'sess-1',
    conversationId: 'conv-1',
    chatId: null,
    chatTitle: 'PA-261 Hub build watch',
    state: 'running',
    builds: [
      {
        connectionId: 'ci-bamboo-1',
        kind: 'bamboo',
        ciBaseUrl: 'https://bamboo.example.com',
        buildKey: 'PA-PD-242',
        planKey: 'PA-PD',
        buildNumber: 242,
        state: 'running',
        ciUrl: 'https://bamboo.example.com/browse/PA-PD-242',
        startedAt: NOW - 55_000,
        finishedAt: null,
        durationMs: null,
      },
    ],
    primaryBuildKey: 'PA-PD-242',
    primaryCiUrl: 'https://bamboo.example.com/browse/PA-PD-242',
    startedAt: NOW - 55_000,
    finishedAt: null,
    seenAt: null,
    unseen: false,
    ...overrides,
  };
}

function buildsResponse(items: AgentBuildWatch[]): Response {
  const unseenCount = items.filter((w) => w.unseen).length;
  const unseenFailedCount = items.filter((w) => w.unseen && w.state === 'failed').length;
  const body: AgentBuildsListResponse = {
    items,
    unseenCount,
    unseenFailedCount,
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PA-261: Hub CI agent-builds probing, aggregation, deduplication, and seen fan-out', () => {
  let hub: TestHub | null = null;
  let backend: TestApp | null = null;

  afterEach(async () => {
    if (hub) {
      await hub.cleanup();
      hub = null;
    }
    if (backend) {
      await backend.cleanup();
      backend = null;
    }
  });

  it('probes /api/ci/agent-builds with pah_, caches 404 as unavailable and offline as unreachable, and fast-polls only when in-flight or panel demand is active', async () => {
    const registry = new HostRegistry(openHubDatabase(':memory:'), testEncKey());
    registry.create({ id: 'live01', label: 'Live 01', baseUrl: 'http://live01.test' });
    registry.bind('live01', { id: 'c1', token: 'pah_live01_tok' }, 'b-live01');

    registry.create({ id: 'idle01', label: 'Idle 01', baseUrl: 'http://idle01.test' });
    registry.bind('idle01', { id: 'c2', token: 'pah_idle01_tok' }, 'b-idle01');

    registry.create({ id: 'old01', label: 'Old 01', baseUrl: 'http://old01.test' });
    registry.bind('old01', { id: 'c3', token: 'pah_old01_tok' }, 'b-old01');

    registry.create({ id: 'down01', label: 'Down 01', baseUrl: 'http://down01.test' });
    registry.bind('down01', { id: 'c4', token: 'pah_down01_tok' }, 'b-down01');

    const authSeen: Record<string, string | null> = {};
    const counts = {
      liveBuilds: 0,
      idleBuilds: 0,
      oldBuilds: 0,
      oldSummary: 0,
    };

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === 'http://live01.test/health') return healthResponse('1.9.0');
      if (url === 'http://live01.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://live01.test/api/agents/summary') return emptySummaryResponse();
      if (url === 'http://live01.test/api/ci/agent-builds') {
        counts.liveBuilds += 1;
        authSeen.live01 = new Headers(init?.headers).get('authorization');
        return buildsResponse([makeWatch({ id: 'ciw-live', state: 'running' })]);
      }

      if (url === 'http://idle01.test/health') return healthResponse('1.9.0');
      if (url === 'http://idle01.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://idle01.test/api/agents/summary') return emptySummaryResponse();
      if (url === 'http://idle01.test/api/ci/agent-builds') {
        counts.idleBuilds += 1;
        authSeen.idle01 = new Headers(init?.headers).get('authorization');
        return buildsResponse([]);
      }

      if (url === 'http://old01.test/health') return healthResponse('1.7.0');
      if (url === 'http://old01.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://old01.test/api/agents/summary') {
        counts.oldSummary += 1;
        return emptySummaryResponse();
      }
      if (url === 'http://old01.test/api/ci/agent-builds') {
        counts.oldBuilds += 1;
        authSeen.old01 = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
      }

      if (url === 'http://down01.test/health') throw new Error('ECONNREFUSED');
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const poller = new HealthPoller({
      registry,
      fetchImpl,
      intervalMs: 60_000,
      summaryIntervalMs: 30,
      ciBuildsDemandTtlMs: 250,
    });
    await poller.start();

    expect(authSeen.live01).toBe('Bearer pah_live01_tok');
    expect(authSeen.idle01).toBe('Bearer pah_idle01_tok');
    expect(authSeen.old01).toBe('Bearer pah_old01_tok');
    expect(registry.ciBuildsFor('live01')?.status).toBe('ok');
    expect(registry.ciBuildsFor('idle01')?.status).toBe('ok');
    expect(registry.ciBuildsFor('old01')?.status).toBe('unavailable');
    expect(registry.ciBuildsFor('down01')?.status).toBe('unreachable');

    // Without panel demand: live01 (in-flight build) polls on the 30ms cadence,
    // idle01 (empty, no demand) stays at 1 initial probe, and old01's 404 on
    // CI builds does NOT slow down old01's /api/agents/summary polling.
    await new Promise((r) => setTimeout(r, 120));
    expect(counts.liveBuilds).toBeGreaterThanOrEqual(3);
    expect(counts.idleBuilds).toBe(1);
    expect(counts.oldSummary).toBeGreaterThanOrEqual(3);

    // Once panel demand is noted (e.g. GET /api/hub/ci/agent-builds), idle01
    // immediately joins the fast cadence while old01 stays backed off.
    poller.noteCiBuildsDemand();
    await new Promise((r) => setTimeout(r, 110));
    poller.stop();

    expect(counts.idleBuilds).toBeGreaterThanOrEqual(3);
    expect(counts.oldBuilds).toBeLessThan(counts.oldSummary);
  });

  it('aggregates across hosts, dedupes Bamboo + Forgejo builds, rewrites deep links, reports unavailable/unreachable hosts, and refuses phm_ tokens', async () => {
    // dev01 and mac01 both watch the same Bamboo build PA-PD-242 (with different
    // casing / trailing slash on ciBaseUrl) — dev01 still sees `running` while
    // mac01 already saw `failed` (unseen). They also watch the same Forgejo run
    // (#42 on stoneshi/iqb), plus each has a unique build of its own.
    const devBambooDup = makeWatch({
      id: 'ciw-dev-dup',
      pushedAt: NOW - 120_000,
      chatKind: 'session',
      sessionId: 'sess-dev-1',
      conversationId: 'conv-dev-1',
      chatTitle: 'Refactor Hub poller',
      state: 'running',
      unseen: false,
      seenAt: null,
      builds: [
        {
          connectionId: 'ci-b1',
          kind: 'bamboo',
          ciBaseUrl: 'https://BAMBOO.Example.com:443/',
          buildKey: 'PA-PD-242',
          planKey: 'PA-PD',
          buildNumber: 242,
          state: 'running',
          ciUrl: 'https://bamboo.example.com/browse/PA-PD-242',
          startedAt: NOW - 110_000,
          finishedAt: null,
          durationMs: null,
        },
      ],
    });
    const macBambooDup = makeWatch({
      id: 'ciw-mac-dup',
      pushedAt: NOW - 115_000,
      chatKind: 'session',
      sessionId: 'sess-mac-1',
      conversationId: 'conv-mac-1',
      chatTitle: 'Duplicate mirror watch',
      state: 'failed',
      unseen: true,
      seenAt: null,
      finishedAt: NOW - 30_000,
      builds: [
        {
          connectionId: 'ci-b2',
          kind: 'bamboo',
          ciBaseUrl: 'https://bamboo.example.com',
          buildKey: 'pa-pd-242',
          planKey: 'PA-PD',
          buildNumber: 242,
          state: 'failed',
          ciUrl: 'https://bamboo.example.com/browse/PA-PD-242',
          startedAt: NOW - 110_000,
          finishedAt: NOW - 30_000,
          durationMs: 80_000,
        },
      ],
    });

    const devForgejoDup = makeWatch({
      id: 'ciw-dev-fj',
      repoName: 'interview-question-bank',
      remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
      branch: 'main',
      pushedAt: NOW - 90_000,
      chatKind: 'planner',
      sessionId: null,
      conversationId: null,
      chatId: 'pchat-dev-9',
      chatTitle: 'Ship iqb workflow',
      state: 'passed',
      unseen: true,
      seenAt: null,
      finishedAt: NOW - 20_000,
      primaryBuildKey: 'interview-question-bank · build-image.yml #42',
      primaryCiUrl: 'https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/42',
      builds: [
        {
          connectionId: 'ci-fj-1',
          kind: 'forgejo',
          ciBaseUrl: 'https://git.shifamily.com/',
          buildKey: 'interview-question-bank · build-image.yml #42',
          planKey: 'stoneshi/interview-question-bank:build-image.yml',
          buildNumber: 42,
          state: 'passed',
          ciUrl: 'https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/42',
          startedAt: NOW - 85_000,
          finishedAt: NOW - 20_000,
          durationMs: 65_000,
        },
      ],
    });
    const macForgejoDup = makeWatch({
      id: 'ciw-mac-fj',
      repoName: 'iqb',
      remoteUrl: 'https://git.shifamily.com/stoneshi/interview-question-bank.git',
      branch: 'main',
      pushedAt: NOW - 85_000,
      chatKind: 'planner',
      sessionId: null,
      conversationId: null,
      chatId: 'pchat-mac-9',
      chatTitle: 'Mirror iqb checkout',
      state: 'passed',
      unseen: true,
      seenAt: null,
      finishedAt: NOW - 20_000,
      primaryBuildKey: 'iqb · build-image.yml #42',
      primaryCiUrl: null, // exercises remoteUrl + buildNumber dedupe fallback
      builds: [
        {
          connectionId: 'ci-fj-2',
          kind: 'forgejo',
          ciBaseUrl: 'https://GIT.SHIFAMILY.COM',
          buildKey: 'iqb · build-image.yml #42',
          planKey: 'build-image.yml',
          buildNumber: 42,
          state: 'passed',
          ciUrl: null,
          startedAt: NOW - 85_000,
          finishedAt: NOW - 20_000,
          durationMs: 65_000,
        },
      ],
    });

    const macUnique = makeWatch({
      id: 'ciw-mac-only',
      pushedAt: NOW - 40_000,
      chatKind: 'session',
      sessionId: null,
      conversationId: 'conv-mac-archived',
      chatId: null,
      chatTitle: 'Archived conversation push',
      state: 'queued',
      unseen: false,
      seenAt: null,
      primaryBuildKey: 'IOS-APP-12',
      primaryCiUrl: 'https://bamboo.example.com/browse/IOS-APP-12',
      builds: [
        {
          connectionId: 'ci-b2',
          kind: 'bamboo',
          ciBaseUrl: 'https://bamboo.example.com',
          buildKey: 'IOS-APP-12',
          planKey: 'IOS-APP',
          buildNumber: 12,
          state: 'queued',
          ciUrl: 'https://bamboo.example.com/browse/IOS-APP-12',
          startedAt: null,
          finishedAt: null,
          durationMs: null,
        },
      ],
    });

    const seenCalls: { url: string; auth: string | null; body: unknown }[] = [];

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/api/capabilities')) return new Response('', { status: 404 });
      if (url.endsWith('/api/agents/summary')) return emptySummaryResponse();
      if (url === 'http://dev01.test/health') return healthResponse('1.9.0');
      if (url === 'http://mac01.test/health') return healthResponse('1.9.0');
      if (url === 'http://old01.test/health') return healthResponse('1.6.0');
      if (url === 'http://off01.test/health') throw new Error('ECONNREFUSED');

      if (url === 'http://dev01.test/api/ci/agent-builds') {
        return buildsResponse([devBambooDup, devForgejoDup]);
      }
      if (url === 'http://mac01.test/api/ci/agent-builds') {
        return buildsResponse([macBambooDup, macForgejoDup, macUnique]);
      }
      if (url === 'http://old01.test/api/ci/agent-builds') {
        return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
      }
      if (url.endsWith('/api/ci/agent-builds/seen')) {
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        seenCalls.push({
          url,
          auth: new Headers(init?.headers).get('authorization'),
          body: parsed,
        });
        const markedCount = Array.isArray(parsed.ids) ? parsed.ids.length : 1;
        return new Response(JSON.stringify({ ok: true, marked: markedCount }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    hub = await createTestHub({ fetchImpl });
    const { registry, health, mcpTokens } = hub.context;

    registry.create({ id: 'dev01', label: 'Dev Box', baseUrl: 'http://dev01.test' });
    registry.bind('dev01', { id: 'c1', token: 'pah_dev01_secret' }, 'b-dev01');

    registry.create({ id: 'mac01', label: 'Mac Mini', baseUrl: 'http://mac01.test' });
    registry.bind('mac01', { id: 'c2', token: 'pah_mac01_secret' }, 'b-mac01');

    registry.create({ id: 'old01', label: 'Legacy Box', baseUrl: 'http://old01.test' });
    registry.bind('old01', { id: 'c3', token: 'pah_old01_secret' }, 'b-old01');

    registry.create({ id: 'off01', label: 'Offline Box', baseUrl: 'http://off01.test' });
    registry.bind('off01', { id: 'c4', token: 'pah_off01_secret' }, 'b-off01');

    registry.create({ id: 'dis01', label: 'Disabled Box', baseUrl: 'http://dis01.test' });
    registry.update('dis01', { enabled: false });

    await health.start();

    // 1. Auth boundary: unauth, phm_, and pah_ are all 401 on GET and POST /seen
    const phm = mcpTokens.mint('coordinator');
    for (const headers of [
      {},
      { authorization: `Bearer ${phm.token}` },
      { authorization: 'Bearer pah_dev01_secret' },
    ]) {
      const getRes = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds`, { headers });
      expect(getRes.status).toBe(401);
      const seenRes = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds/seen`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({}),
      });
      expect(seenRes.status).toBe(401);
    }

    // 2. Cookie session succeeds and returns deduped items + host probe statuses
    const res = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds`, {
      headers: { cookie: hub.cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const body = HubAgentBuildsResponse.parse(await res.json());

    // 5 raw watches collapse to 3 deduped items (PA-PD-242, iqb #42, IOS-APP-12)
    expect(body.items).toHaveLength(3);
    expect(body.unseenCount).toBe(2);
    expect(body.unseenFailedCount).toBe(1);

    // Order is newest push first: macUnique -> devForgejoDup -> devBambooDup
    expect(body.items.map((w) => w.id)).toEqual(['ciw-mac-only', 'ciw-dev-fj', 'ciw-dev-dup']);

    // Deep-link rewrite covers /c/, /planner/, and /s/
    const byId = Object.fromEntries(body.items.map((w) => [w.id, w]));
    expect(byId['ciw-mac-only']).toMatchObject({
      hostId: 'mac01',
      label: 'Mac Mini',
      hostLabel: 'Mac Mini',
      chatUrl: '/#/h/mac01/c/conv-mac-archived',
      state: 'queued',
    });
    expect(byId['ciw-dev-fj']).toMatchObject({
      hostId: 'dev01',
      label: 'Dev Box',
      hostLabel: 'Dev Box',
      chatUrl: '/#/h/dev01/planner/pchat-dev-9',
      state: 'passed',
      unseen: true,
    });
    expect(byId['ciw-dev-fj']!.sources).toEqual([
      { hostId: 'dev01', watchId: 'ciw-dev-fj' },
      { hostId: 'mac01', watchId: 'ciw-mac-fj' },
    ]);

    // Deduped Bamboo row keeps canonical owner dev01 (earlier push) but takes
    // the fresher terminal `failed` state + `unseen: true` observed by mac01.
    expect(byId['ciw-dev-dup']).toMatchObject({
      hostId: 'dev01',
      label: 'Dev Box',
      hostLabel: 'Dev Box',
      chatUrl: '/#/h/dev01/s/sess-dev-1',
      state: 'failed',
      unseen: true,
    });
    expect(byId['ciw-dev-dup']!.sources).toEqual([
      { hostId: 'dev01', watchId: 'ciw-dev-dup' },
      { hostId: 'mac01', watchId: 'ciw-mac-dup' },
    ]);

    // Per-host statuses: disabled omitted, 404 -> unavailable, offline -> unreachable
    expect(body.hosts.map((h) => [h.hostId, h.status])).toEqual([
      ['dev01', 'ok'],
      ['mac01', 'ok'],
      ['old01', 'unavailable'],
      ['off01', 'unreachable'],
    ]);
    const oldHost = body.hosts.find((h) => h.hostId === 'old01')!;
    expect('itemCount' in oldHost).toBe(false);
    const offHost = body.hosts.find((h) => h.hostId === 'off01')!;
    expect('itemCount' in offHost).toBe(false);

    // No credentials or backend baseUrls leak
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('pah_');
    expect(serialized).not.toContain('http://dev01.test');
    expect(serialized).not.toContain('http://mac01.test');

    // 3. POST /api/hub/ci/agent-builds/seen for the deduped Bamboo watch fans
    // out to BOTH dev01 and mac01 and clears unseen immediately in cache.
    const markRes = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds/seen`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin: hub.baseUrl,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ items: [{ hostId: 'dev01', id: 'ciw-dev-dup' }] }),
    });
    expect(markRes.status).toBe(200);
    const markBody = MarkHubAgentBuildsSeenResponse.parse(await markRes.json());
    expect(markBody.ok).toBe(true);
    expect(markBody.marked).toBe(2);

    expect(seenCalls).toHaveLength(2);
    expect(seenCalls.find((c) => c.url === 'http://dev01.test/api/ci/agent-builds/seen')).toEqual({
      url: 'http://dev01.test/api/ci/agent-builds/seen',
      auth: 'Bearer pah_dev01_secret',
      body: { ids: ['ciw-dev-dup'] },
    });
    expect(seenCalls.find((c) => c.url === 'http://mac01.test/api/ci/agent-builds/seen')).toEqual({
      url: 'http://mac01.test/api/ci/agent-builds/seen',
      auth: 'Bearer pah_mac01_secret',
      body: { ids: ['ciw-mac-dup'] },
    });

    // Immediate follow-up GET reflects unseenFailedCount === 0 (while iqb #42 remains unseen).
    const afterRes = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds`, {
      headers: { cookie: hub.cookie },
    });
    const afterBody = HubAgentBuildsResponse.parse(await afterRes.json());
    expect(afterBody.unseenFailedCount).toBe(0);
    expect(afterBody.unseenCount).toBe(1);
    expect(afterBody.items.find((w) => w.id === 'ciw-dev-dup')?.unseen).toBe(false);
  });

  it('probes a real PocketAgent backend upon bind and fans out /seen back to the backend database', async () => {
    backend = await createTestApp({
      POCKETAGENT_SETTINGS_ENC_KEY: testEncKey().toString('base64'),
    });
    await backend.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (backend.app.server.address() as AddressInfo).port;
    const backendUrl = `http://127.0.0.1:${port}`;

    // Configure a CI server connection on the backend so `recordPush` records watches.
    backend.context.ci.connections.create({
      kind: 'bamboo',
      label: 'Local Bamboo',
      baseUrl: 'https://bamboo.local',
      token: 'bamboo-secret-pat-do-not-leak',
    });

    const realNow = Date.now();
    // Insert one finished unseen failed watch directly via the real backend tracker.
    const watch = backend.context.ci.tracker.recordPush({
      push: {
        gitdir: '/tmp/demo/.git',
        repoPath: '/tmp/demo',
        remote: 'origin',
        remoteUrl: 'https://git.example.com/acme/demo.git',
        branch: 'feat/hub-watch',
        oldSha: '0'.repeat(40),
        newSha: 'a'.repeat(40),
        pushedAt: realNow - 5_000,
      },
      attribution: {
        chatKind: 'planner',
        sessionId: null,
        conversationId: null,
        chatId: 'pchat-real-1',
        chatTitle: 'Real backend push chat',
      },
    });
    expect(watch).not.toBeNull();
    backend.db
      .prepare(
        `UPDATE ci_watches
            SET state = 'failed',
                builds_json = ?,
                started_at = ?,
                finished_at = ?,
                seen_at = NULL
          WHERE id = ?`,
      )
      .run(
        JSON.stringify([
          {
            connectionId: 'ci-b1',
            kind: 'bamboo',
            ciBaseUrl: 'https://bamboo.local',
            buildKey: 'DEMO-CI-7',
            planKey: 'DEMO-CI',
            buildNumber: 7,
            state: 'failed',
            ciUrl: 'https://bamboo.local/browse/DEMO-CI-7',
            startedAt: realNow - 4_000,
            finishedAt: realNow - 1_000,
            durationMs: 3_000,
          },
        ]),
        realNow - 4_000,
        realNow - 1_000,
        watch!.id,
      );

    hub = await createTestHub();
    await hub.context.health.start();

    const addRes = await fetch(`${hub.baseUrl}/api/hub/hosts`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin: hub.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dev01', label: 'Dev 01', baseUrl: backendUrl }),
    });
    expect(addRes.status).toBe(200);

    const bindRes = await fetch(`${hub.baseUrl}/api/hub/hosts/dev01/bind`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin: hub.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ token: TEST_TOKEN, label: 'PA-261 Test Hub' }),
    });
    expect(bindRes.status).toBe(200);

    const buildsRes = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds`, {
      headers: { cookie: hub.cookie },
    });
    expect(buildsRes.status).toBe(200);
    const rawBuildsText = await buildsRes.text();
    expect(rawBuildsText).not.toContain('bamboo-secret-pat-do-not-leak');
    const body = HubAgentBuildsResponse.parse(JSON.parse(rawBuildsText));
    expect(body.unseenFailedCount).toBe(1);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: watch!.id,
      hostId: 'dev01',
      label: 'Dev 01',
      chatUrl: '/#/h/dev01/planner/pchat-real-1',
      primaryBuildKey: 'DEMO-CI-7',
      state: 'failed',
      unseen: true,
    });

    // Mark seen through the Hub and confirm the real backend persisted seen_at.
    const seenRes = await fetch(`${hub.baseUrl}/api/hub/ci/agent-builds/seen`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin: hub.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [watch!.id] }),
    });
    expect(seenRes.status).toBe(200);
    const seenBody = MarkHubAgentBuildsSeenResponse.parse(await seenRes.json());
    expect(seenBody.marked).toBe(1);
    expect(backend.context.ci.tracker.list().unseenFailedCount).toBe(0);

    // PA-262: Host-scoped `POST /h/<hostId>/api/ci/agent-builds/:id/send-failure`
    // is refused for `phm_` Hub MCP tokens (401), and routed with `pah_` for a
    // Hub browser cookie session (never hitting `/mcp`).
    const phm = hub.context.mcpTokens.mint('Hub MCP');
    const phmSend = await fetch(`${hub.baseUrl}/h/dev01/api/ci/agent-builds/${watch!.id}/send-failure`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${phm.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(phmSend.status).toBe(401);

    // Browser cookie session reaches the backend via `pah_` (backend answers 404
    // for missing planner chat `pchat-real-1`, proving the Hub proxied through
    // with valid `pah_` authentication rather than 401/403).
    const cookieSend = await fetch(`${hub.baseUrl}/h/dev01/api/ci/agent-builds/${watch!.id}/send-failure`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin: hub.baseUrl,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(cookieSend.status).toBe(404);
    expect((await cookieSend.json()).error.code).toBe('not_found');
  });
});
