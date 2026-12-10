import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HubAgentSummaryResponse,
  SERVER_PROTOCOL_RANGE,
  type AgentStatusSummary,
} from '@pocketagent/protocol';
import { openHubDatabase } from '../src/db.js';
import { HealthPoller } from '../src/registry/health.js';
import { HostRegistry } from '../src/registry/store.js';
import { createTestApp, TEST_TOKEN, type TestApp } from '../../server/tests/helpers.js';
import { createTestHub, testEncKey, type TestHub } from './helpers.js';

function healthResponse(version = '1.7.0'): Response {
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

function summaryResponse(summary: AgentStatusSummary): Response {
  return new Response(JSON.stringify(summary), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeSummary(overrides: Partial<AgentStatusSummary> = {}): AgentStatusSummary {
  const coding = {
    needYou: 1,
    running: 2,
    unread: 1,
    idle: 3,
    ...overrides.byKind?.coding,
  };
  const pocket = {
    needYou: 1,
    running: 1,
    unread: 2,
    ...overrides.byKind?.pocket,
  };
  return {
    needYou: overrides.needYou ?? coding.needYou + pocket.needYou,
    running: overrides.running ?? coding.running + pocket.running,
    unread: overrides.unread ?? coding.unread + pocket.unread,
    idle: overrides.idle ?? coding.idle,
    queued: overrides.queued ?? 2,
    byKind: { coding, pocket },
    computedAt: overrides.computedAt ?? 1_700_000_000_000,
  };
}

describe('PA-250: Hub agent summary polling, caching, and GET /api/hub/agents/summary', () => {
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

  it('fetches /api/agents/summary with pah_ credential, caches 404 as unavailable and offline as unreachable, and polls on the fast cadence with backoff', async () => {
    const registry = new HostRegistry(openHubDatabase(':memory:'), testEncKey());
    registry.create({ id: 'live01', label: 'Live 01', baseUrl: 'http://live01.test' });
    registry.bind('live01', { id: 'c1', token: 'pah_live01_token' }, 'host-live01');

    registry.create({ id: 'old01', label: 'Old 01', baseUrl: 'http://old01.test' });
    registry.bind('old01', { id: 'c2', token: 'pah_old01_token' }, 'host-old01');

    registry.create({ id: 'down01', label: 'Down 01', baseUrl: 'http://down01.test' });
    registry.bind('down01', { id: 'c3', token: 'pah_down01_token' }, 'host-down01');

    const authSeen: Record<string, string | null> = {};
    let liveSummaryCalls = 0;
    let oldSummaryCalls = 0;

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === 'http://live01.test/health') return healthResponse('1.8.0');
      if (url === 'http://live01.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://live01.test/api/ci/agent-builds') return new Response('', { status: 404 });
      if (url === 'http://live01.test/api/agents/summary') {
        liveSummaryCalls += 1;
        authSeen.live01 = new Headers(init?.headers).get('authorization');
        return summaryResponse(
          makeSummary({
            byKind: {
              coding: { needYou: 1, running: liveSummaryCalls, unread: 0, idle: 2 },
              pocket: { needYou: 0, running: 1, unread: 1 },
            },
            queued: 1,
          }),
        );
      }

      if (url === 'http://old01.test/health') return healthResponse('1.4.0');
      if (url === 'http://old01.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://old01.test/api/ci/agent-builds') return new Response('', { status: 404 });
      if (url === 'http://old01.test/api/agents/summary') {
        oldSummaryCalls += 1;
        authSeen.old01 = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({ error: { code: 'not_found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url === 'http://down01.test/health') {
        throw new Error('ECONNREFUSED');
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const poller = new HealthPoller({
      registry,
      fetchImpl,
      intervalMs: 60_000,
      summaryIntervalMs: 30,
    });
    await poller.start();

    expect(authSeen.live01).toBe('Bearer pah_live01_token');
    expect(authSeen.old01).toBe('Bearer pah_old01_token');

    const liveInitial = registry.agentSummaryFor('live01');
    expect(liveInitial?.status).toBe('ok');
    if (liveInitial?.status === 'ok') {
      expect(liveInitial.summary.byKind.coding.running).toBe(1);
    }

    // 404 -> unavailable (never zero)
    const oldInitial = registry.agentSummaryFor('old01');
    expect(oldInitial?.status).toBe('unavailable');

    // Offline host -> unreachable
    const downInitial = registry.agentSummaryFor('down01');
    expect(downInitial?.status).toBe('unreachable');

    // Wait ~120ms so live01 refreshes multiple times on the 30ms cadence while
    // old01 (404) backs off exponentially (60ms -> 120ms -> ...).
    await new Promise((resolve) => setTimeout(resolve, 140));
    poller.stop();

    expect(liveSummaryCalls).toBeGreaterThanOrEqual(3);
    expect(oldSummaryCalls).toBeLessThan(liveSummaryCalls);
    const liveRefreshed = registry.agentSummaryFor('live01');
    expect(liveRefreshed?.status).toBe('ok');
    if (liveRefreshed?.status === 'ok') {
      expect(liveRefreshed.summary.byKind.coding.running).toBe(liveSummaryCalls);
    }
  });

  it('aggregates fleet totals across online hosts, excludes offline/unavailable hosts from totals, and enforces Hub cookie-only auth', async () => {
    const summaryA = makeSummary({
      byKind: {
        coding: { needYou: 1, running: 2, unread: 1, idle: 4 },
        pocket: { needYou: 2, running: 1, unread: 3 },
      },
      queued: 2,
    });
    const summaryB = makeSummary({
      byKind: {
        coding: { needYou: 0, running: 3, unread: 2, idle: 1 },
        pocket: { needYou: 1, running: 0, unread: 0 },
      },
      queued: 3,
    });

    const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url === 'http://host-a.test/health') return healthResponse('1.8.0');
      if (url === 'http://host-a.test/api/capabilities') {
        return new Response(
          JSON.stringify({
            capabilitiesVersion: 1,
            platform: 'darwin',
            arch: 'arm64',
            osVersion: '24.0.0',
            description: '',
            tags: [],
            agents: [],
            executables: [],
            projects: [],
            pocketAgents: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://host-a.test/api/agents/summary') return summaryResponse(summaryA);
      if (url === 'http://host-a.test/api/ci/agent-builds') return new Response('', { status: 404 });

      if (url === 'http://host-b.test/health') return healthResponse('1.8.0');
      if (url === 'http://host-b.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://host-b.test/api/agents/summary') return summaryResponse(summaryB);
      if (url === 'http://host-b.test/api/ci/agent-builds') return new Response('', { status: 404 });

      if (url === 'http://host-old.test/health') return healthResponse('1.3.0');
      if (url === 'http://host-old.test/api/capabilities') return new Response('', { status: 404 });
      if (url === 'http://host-old.test/api/agents/summary') return new Response('', { status: 404 });
      if (url === 'http://host-old.test/api/ci/agent-builds') return new Response('', { status: 404 });

      if (url === 'http://host-off.test/health') throw new Error('ECONNREFUSED');
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    hub = await createTestHub({ fetchImpl });
    const { registry, health, mcpTokens } = hub.context;

    registry.create({ id: 'host-a', label: 'Mac Studio', baseUrl: 'http://host-a.test' });
    registry.bind('host-a', { id: 'ca', token: 'pah_token_a' }, 'backend-a');

    registry.create({ id: 'host-b', label: 'Linux Box', baseUrl: 'http://host-b.test' });
    registry.bind('host-b', { id: 'cb', token: 'pah_token_b' }, 'backend-b');

    registry.create({ id: 'host-old', label: 'Old Box', baseUrl: 'http://host-old.test' });
    registry.bind('host-old', { id: 'co', token: 'pah_token_old' }, 'backend-old');

    registry.create({ id: 'host-off', label: 'Offline Box', baseUrl: 'http://host-off.test' });
    registry.bind('host-off', { id: 'cf', token: 'pah_token_off' }, 'backend-off');

    // Disabled host must not appear in the live summary list.
    registry.create({ id: 'host-dis', label: 'Disabled Box', baseUrl: 'http://host-dis.test' });
    registry.update('host-dis', { enabled: false });

    await health.start();

    // 1. Cookie-only gate checks: unauth -> 401, phm_ -> 401, pah_ -> 401
    const unauth = await fetch(`${hub.baseUrl}/api/hub/agents/summary`);
    expect(unauth.status).toBe(401);

    const phm = mcpTokens.mint('coordinator');
    const viaPhm = await fetch(`${hub.baseUrl}/api/hub/agents/summary`, {
      headers: { authorization: `Bearer ${phm.token}` },
    });
    expect(viaPhm.status).toBe(401);

    const viaPah = await fetch(`${hub.baseUrl}/api/hub/agents/summary`, {
      headers: { authorization: 'Bearer pah_token_a' },
    });
    expect(viaPah.status).toBe(401);

    // 2. Authenticated with Hub session cookie -> 200
    const res = await fetch(`${hub.baseUrl}/api/hub/agents/summary`, {
      headers: { cookie: hub.cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const body = HubAgentSummaryResponse.parse(await res.json());

    // Fleet totals = host-a + host-b ONLY
    expect(body.totals).toEqual({
      needYou: 4, // (1+2) + (0+1)
      running: 6, // (2+1) + (3+0)
      unread: 6, // (1+3) + (2+0)
      idle: 5, // 4 + 1
      queued: 5, // 2 + 3
      byKind: {
        coding: { needYou: 1, running: 5, unread: 3, idle: 5 },
        pocket: { needYou: 3, running: 1, unread: 3 },
      },
    });

    // Disabled host is omitted; 4 enabled hosts present
    expect(body.hosts.map((h) => h.hostId)).toEqual(['host-a', 'host-b', 'host-old', 'host-off']);

    const byId = Object.fromEntries(body.hosts.map((h) => [h.hostId, h]));
    expect(byId['host-a']).toMatchObject({
      hostId: 'host-a',
      label: 'Mac Studio',
      online: true,
      platform: 'darwin',
      status: 'ok',
      summary: summaryA,
    });
    expect(byId['host-b']).toMatchObject({
      hostId: 'host-b',
      label: 'Linux Box',
      online: true,
      platform: null,
      status: 'ok',
      summary: summaryB,
    });
    expect(byId['host-old']).toMatchObject({
      hostId: 'host-old',
      label: 'Old Box',
      online: true,
      status: 'unavailable',
    });
    expect('summary' in byId['host-old']!).toBe(false);

    expect(byId['host-off']).toMatchObject({
      hostId: 'host-off',
      label: 'Offline Box',
      online: false,
      status: 'unreachable',
    });
    expect('summary' in byId['host-off']!).toBe(false);

    // No baseUrl, paths, or session details leak into the Hub response
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('http://host-');
    expect(serialized).not.toContain('pah_token');
  });

  it('probes a real PocketAgent backend immediately upon bind and serves its counts from GET /api/hub/agents/summary', async () => {
    backend = await createTestApp();
    await backend.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (backend.app.server.address() as AddressInfo).port;
    const backendUrl = `http://127.0.0.1:${port}`;

    // Create an unread Pocket Agent chat on the real backend.
    const chat = backend.context.plannerChats.create({ title: 'Secret real chat title' });
    backend.db
      .prepare('UPDATE planner_chats SET last_activity_at = ? WHERE id = ?')
      .run(Date.now() + 10_000, chat.id);

    hub = await createTestHub();
    await hub.context.health.start();

    const addRes = await fetch(`${hub.baseUrl}/api/hub/hosts`, {
      method: 'POST',
      headers: { cookie: hub.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dev01', label: 'Dev 01', baseUrl: backendUrl }),
    });
    expect(addRes.status).toBe(200);

    const bindRes = await fetch(`${hub.baseUrl}/api/hub/hosts/dev01/bind`, {
      method: 'POST',
      headers: { cookie: hub.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ token: TEST_TOKEN, label: 'PA-250 Test Hub' }),
    });
    expect(bindRes.status).toBe(200);

    const summaryRes = await fetch(`${hub.baseUrl}/api/hub/agents/summary`, {
      headers: { cookie: hub.cookie },
    });
    expect(summaryRes.status).toBe(200);
    const body = HubAgentSummaryResponse.parse(await summaryRes.json());
    expect(body.totals.unread).toBe(1);
    expect(body.totals.byKind.pocket.unread).toBe(1);
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({
      hostId: 'dev01',
      label: 'Dev 01',
      online: true,
      status: 'ok',
    });
    expect(JSON.stringify(body)).not.toContain('Secret real chat title');
    expect(JSON.stringify(body)).not.toContain(chat.id);
  });
});
