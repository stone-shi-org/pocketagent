import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IOS_BUNDLE_ID,
  MCP_SCOPES,
  NativeLiveActivityApnsPayload,
  NativeLiveActivityContentState,
  NativeLiveActivityRegisterBody,
  NativeLiveActivityRelayEnvelope,
  NativeLiveActivityUnregisterBody,
} from '@pocketagent/protocol';
import {
  APNS_LIVE_ACTIVITY_TOPIC_SUFFIX,
  LIVE_ACTIVITY_TOKEN_TTL_MS,
  buildApnsLiveActivityNotification,
  deriveLiveActivityUpdateFromEvent,
  type ApnsHttp2Request,
} from '@pocketagent/node-kit';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import type { NativePushServiceOptions } from '@pocketagent/node-kit';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

function makeApp(
  env: Record<string, string> = {},
  nativePushOptions?: Omit<NativePushServiceOptions, 'logger'>,
): Promise<TestApp> {
  return createTestApp(
    env,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    nativePushOptions ? { nativePushOptions } : undefined,
  );
}

const LA_TOKEN_A = '1122aabb'.repeat(8);
const LA_TOKEN_A_UPPER = LA_TOKEN_A.toUpperCase();
const LA_TOKEN_B = '3344ccdd'.repeat(8);

function generateP256Pem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

describe('PA-338: Live Activity APNs push-to-update (server)', () => {
  let testApp: TestApp | undefined;

  afterEach(async () => {
    await testApp?.cleanup();
    testApp = undefined;
  });

  it('validates register/unregister/content-state schemas and strips traversal/private relay URLs', () => {
    expect(
      NativeLiveActivityRegisterBody.parse({
        platform: 'ios',
        pushToken: LA_TOKEN_A_UPPER,
        activityKind: 'agent',
        targetId: 'sess-123',
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }).activityKind,
    ).toBe('agent');

    expect(
      NativeLiveActivityUnregisterBody.safeParse({
        platform: 'ios',
        pushToken: LA_TOKEN_A,
      }).success,
    ).toBe(true);

    expect(
      NativeLiveActivityRegisterBody.safeParse({
        platform: 'ios',
        pushToken: LA_TOKEN_A,
        activityKind: 'agent',
        targetId: '../etc/passwd',
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }).success,
    ).toBe(false);

    expect(
      NativeLiveActivityRegisterBody.safeParse({
        platform: 'ios',
        pushToken: LA_TOKEN_A,
        activityKind: 'ci',
        targetId: 'watch-1',
        environment: 'sandbox',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
        relayUrl: 'https://127.0.0.1/relay',
      }).success,
    ).toBe(false);
    expect(
      NativeLiveActivityRegisterBody.safeParse({
        platform: 'ios',
        pushToken: LA_TOKEN_A,
        activityKind: 'ci',
        targetId: 'watch-1',
        environment: 'sandbox',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
        relayUrl: 'https://localhost./relay',
      }).success,
    ).toBe(false);

    expect(
      NativeLiveActivityContentState.safeParse({
        phase: 'running',
        statusLabel: 'Running',
        pendingApprovals: 0,
        progressPct: 42,
        startedAtEpochSec: 1700000000,
        updatedAtEpochSec: 1700000060,
      }).success,
    ).toBe(true);
  });

  it('builds strictly generic, privacy-preserving APNs liveactivity payloads', () => {
    const nowMs = 1_750_000_000_000;
    const secret = 'SUPER_SECRET_CMD_rm_-rf_prod_token_999';
    const derived = deriveLiveActivityUpdateFromEvent({
      title: `Approval needed: ${secret}`,
      body: `Run ${secret} on /home/alice/secret.env`,
      url: '/#/s/sess-42',
      tag: 'approval-sess-42',
      kind: 'approval',
    });
    expect(derived).toEqual({
      activityKind: 'agent',
      targetId: 'sess-42',
      phase: 'waiting_approval',
      pendingApprovals: 1,
    });

    const built = buildApnsLiveActivityNotification(derived!, nowMs);
    expect(built.pushType).toBe('liveactivity');
    expect(built.event).toBe('update');
    expect(built.priority).toBe(10);
    expect(NativeLiveActivityApnsPayload.safeParse(built.payload).success).toBe(true);
    const serialized = JSON.stringify(built.payload);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('secret.env');
    expect(built.payload.aps['content-state'].statusLabel).toBe('Waiting for approval');
    expect(built.payload.aps['content-state'].updatedAtEpochSec).toBe(1_750_000_000);
    expect(built.payload.aps['stale-date']).toBe(1_750_000_900);

    const ended = buildApnsLiveActivityNotification(
      { activityKind: 'ci', targetId: 'watch-7', phase: 'failed' },
      nowMs,
    );
    expect(ended.event).toBe('end');
    expect(ended.payload.aps['dismissal-date']).toBe(1_750_000_300);
    expect(ended.payload.aps['content-state'].statusLabel).toBe('Build failed');

    // Legacy 4-field CI finish push payload (tag `ci-<id>` without explicit kind/watchId)
    expect(
      deriveLiveActivityUpdateFromEvent(
        {
          title: 'Build passed · PA-PD-1',
          body: 'main — chat',
          url: '/#/s/sess-1',
          tag: 'mac02-ci-ciw-1234',
        },
        { hostId: 'mac02' },
      ),
    ).toEqual({
      activityKind: 'ci',
      targetId: 'ciw-1234',
      hostId: 'mac02',
      phase: 'passed',
      pendingApprovals: 0,
    });
  });

  it('enforces auth boundaries, CSRF, and cleans up on unregister, expiry, and logout', async () => {
    let clock = 1_750_000_000_000;
    testApp = await makeApp({}, { now: () => clock });

    const body = {
      platform: 'ios',
      pushToken: LA_TOKEN_A_UPPER,
      activityKind: 'agent',
      targetId: 'sess-1',
      environment: 'sandbox',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    };

    expect(
      (
        await testApp.app.inject({
          method: 'POST',
          url: '/api/push/native/live-activity/register',
          payload: body,
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await testApp.app.inject({
          method: 'POST',
          url: '/api/push/native/live-activity/register',
          headers: { cookie: testApp.cookie, origin: 'https://evil.example.com' },
          payload: body,
        })
      ).statusCode,
    ).toBe(403);

    const pam = testApp.context.mcpTokens.mint('mcp-client', [...MCP_SCOPES]);
    const pax = testApp.context.pageWatchTokens.mint('ext-client');
    for (const token of [pam.token, pax.token, 'phm_fake_hub_mcp_token', TEST_TOKEN]) {
      const res = await testApp.app.inject({
        method: 'POST',
        url: '/api/push/native/live-activity/register',
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      });
      expect(res.statusCode).toBe(401);
    }

    const internalApi = (
      testApp.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpRes = await internalApi.request(
      { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
      'POST',
      '/api/push/native/live-activity/register',
      body,
    );
    expect(mcpRes.status).toBe(403);

    // Cookie session succeeds
    const reg = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/live-activity/register',
      headers: { cookie: testApp.cookie },
      payload: body,
    });
    expect(reg.statusCode).toBe(200);
    expect(reg.headers['cache-control']).toBe('no-store');
    expect(testApp.context.nativePush.countLiveActivities()).toBe(1);
    expect(testApp.context.nativePush.getLiveActivity('ios', LA_TOKEN_A)?.targetId).toBe('sess-1');

    // TTL expiration
    clock += LIVE_ACTIVITY_TOKEN_TTL_MS + 1;
    expect(testApp.context.nativePush.countLiveActivities()).toBe(0);

    // Re-register & logout clears token
    clock += 1000;
    await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/live-activity/register',
      headers: { cookie: testApp.cookie },
      payload: body,
    });
    expect(testApp.context.nativePush.countLiveActivities()).toBe(1);

    await testApp.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: testApp.cookie },
    });
    expect(testApp.context.nativePush.countLiveActivities()).toBe(0);
  });

  it('delivers direct HTTP/2 liveactivity pushes with .push-type.liveactivity topic and prunes on end/410', async () => {
    const sentRequests: ApnsHttp2Request[] = [];
    const pem = generateP256Pem();
    const nowMs = 1_750_000_000_000;
    testApp = await makeApp(
      {
        POCKETAGENT_APNS_KEY_PATH: '/unused/AuthKey_TESTKEY123.p8',
        POCKETAGENT_APNS_KEY_ID: 'TESTKEY123',
        POCKETAGENT_APNS_TEAM_ID: 'TEAMID1234',
        POCKETAGENT_APNS_BUNDLE_ID: DEFAULT_IOS_BUNDLE_ID,
      },
      {
        privateKeyPem: pem,
        now: () => nowMs,
        apnsHttp2Send: async (req) => {
          sentRequests.push(req);
          if (req.path.endsWith(LA_TOKEN_B)) {
            return { status: 410, reason: 'Unregistered' };
          }
          return { status: 200 };
        },
      },
    );

    await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/live-activity/register',
      headers: { cookie: testApp.cookie },
      payload: {
        platform: 'ios',
        pushToken: LA_TOKEN_A,
        activityKind: 'agent',
        targetId: 'sess-9',
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      },
    });
    await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/live-activity/register',
      headers: { cookie: testApp.cookie },
      payload: {
        platform: 'ios',
        pushToken: LA_TOKEN_B,
        activityKind: 'ci',
        targetId: 'watch-9',
        environment: 'sandbox',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      },
    });

    // Approval event updates agent Live Activity without leaking body text
    await testApp.context.push.send({
      title: 'PocketAgent — approval needed',
      body: 'PRIVATE_PROMPT_CONTENT',
      url: '/#/s/sess-9',
      tag: 'approval-sess-9',
      kind: 'approval',
    });

    const updateReq = sentRequests.find((r) => r.headers['apns-push-type'] === 'liveactivity');
    expect(updateReq).toBeDefined();
    expect(updateReq!.path).toBe(`/3/device/${LA_TOKEN_A}`);
    expect(updateReq!.headers['apns-topic']).toBe(
      `${DEFAULT_IOS_BUNDLE_ID}${APNS_LIVE_ACTIVITY_TOPIC_SUFFIX}`,
    );
    expect(updateReq!.body).not.toContain('PRIVATE_PROMPT_CONTENT');
    const parsedUpdate = NativeLiveActivityApnsPayload.parse(JSON.parse(updateReq!.body));
    expect(parsedUpdate.aps.event).toBe('update');
    expect(parsedUpdate.aps['content-state'].phase).toBe('waiting_approval');
    expect(testApp.context.nativePush.getLiveActivity('ios', LA_TOKEN_A)).not.toBeNull();

    // Turn complete ends Live Activity and prunes its token
    sentRequests.length = 0;
    await testApp.context.push.send({
      title: 'Turn complete',
      body: 'SECRET_SUMMARY',
      url: '/#/s/sess-9',
      tag: 'turn-complete-sess-9',
      kind: 'turn-complete',
    });
    const endReq = sentRequests.find((r) => r.headers['apns-push-type'] === 'liveactivity');
    expect(endReq).toBeDefined();
    expect(JSON.parse(endReq!.body).aps.event).toBe('end');
    expect(testApp.context.nativePush.getLiveActivity('ios', LA_TOKEN_A)).toBeNull();

    // 410 Unregistered prunes CI Live Activity token
    const ciResult = await testApp.context.nativePush.sendLiveActivityUpdate({
      activityKind: 'ci',
      targetId: 'watch-9',
      phase: 'running',
      progressPct: 60,
    });
    expect(ciResult).toEqual({ sent: 0, pruned: 1 });
    expect(testApp.context.nativePush.getLiveActivity('ios', LA_TOKEN_B)).toBeNull();
  });

  it('forwards liveactivity updates via stateless HTTPS relay envelope when relayUrl is configured', async () => {
    const relayBodies: unknown[] = [];
    const relayInits: (RequestInit | undefined)[] = [];
    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      relayInits.push(init);
      relayBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    testApp = await makeApp(
      {
        POCKETAGENT_APNS_RELAY_URL: 'https://relay.example.com/v1/apns',
        POCKETAGENT_APNS_BUNDLE_ID: DEFAULT_IOS_BUNDLE_ID,
      },
      { fetchImpl: fakeFetch },
    );

    await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/live-activity/register',
      headers: { cookie: testApp.cookie },
      payload: {
        platform: 'ios',
        pushToken: LA_TOKEN_A,
        activityKind: 'ci',
        targetId: 'watch-5',
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      },
    });

    await testApp.context.push.send({
      title: 'Build passed · PA-PD-5',
      body: 'feat/secret-branch — Secret Chat',
      url: '/#/planner/chat-1',
      tag: 'ci-watch-5',
      kind: 'build-passed',
      watchId: 'watch-5',
    });

    const laEnvelope = relayBodies.find(
      (b) => (b as { pushType?: string }).pushType === 'liveactivity',
    );
    expect(laEnvelope).toBeDefined();
    const parsed = NativeLiveActivityRelayEnvelope.parse(laEnvelope);
    expect(parsed.topic).toBe(`${DEFAULT_IOS_BUNDLE_ID}${APNS_LIVE_ACTIVITY_TOPIC_SUFFIX}`);
    expect(parsed.serverId).toBe(testApp.context.nativePush.getServerId());
    expect(parsed.payload.aps['content-state'].phase).toBe('passed');
    expect(relayInits.every((i) => i?.redirect === 'error')).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain('secret-branch');
    expect(testApp.context.nativePush.countLiveActivities()).toBe(0);
  });
});
