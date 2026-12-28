import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROID_PUSH_CHANNEL_APPROVALS,
  DEFAULT_ANDROID_PACKAGE_ID,
  DEFAULT_IOS_BUNDLE_ID,
  DEFAULT_MACOS_BUNDLE_ID,
  NativePushAndroidRelayEnvelope,
  NativePushRelayEnvelope,
  type PushPayload,
} from '@pocketagent/protocol';
import {
  APNS_APPROVAL_CATEGORY,
  NativePushService,
  type ApnsHttp2Request,
} from '@pocketagent/node-kit';
import { HUB_AUTH_COOKIE_NAME } from '../src/auth.js';
import { HubConfigError, loadHubConfig } from '../src/config.js';
import { PushNotificationRelay } from '../src/push/relay.js';
import { createTestHub, HUB_TOKEN, testEncKey, type TestHub } from './helpers.js';

async function waitForHubStreamEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 3000,
): Promise<{ ended: boolean; text: string }> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const step = await Promise.race([
      reader.read().then((r) => ({ kind: 'read' as const, r })),
      new Promise<{ kind: 'timeout' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'timeout' }), remaining),
      ),
    ]);
    if (step.kind === 'timeout') {
      return { ended: false, text };
    }
    if (step.r.done) {
      return { ended: true, text };
    }
    text += decoder.decode(step.r.value, { stream: true });
  }
  return { ended: false, text };
}

const TOKEN_A = 'aa11bb22'.repeat(8);
const TOKEN_B = 'cc33dd44'.repeat(8);

function generateP256Pem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

describe('PA-337: Hub native APNs push registration, auth boundaries, and relay fan-out', () => {
  let hub: TestHub | undefined;

  afterEach(async () => {
    await hub?.cleanup();
    hub = undefined;
  });

  it('validates POCKETAGENT_HUB_APNS_* config strictly at boot', () => {
    const baseEnv = {
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_TOKEN,
      POCKETAGENT_SETTINGS_ENC_KEY: testEncKey().toString('base64'),
    };
    expect(loadHubConfig(baseEnv).apns).toBeNull();
    expect(
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_APNS_RELAY_URL: 'https://relay.example.com/apns',
      }).apns?.relayUrl,
    ).toBe('https://relay.example.com/apns');
    expect(
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_APNS_KEY_PATH: '/tmp/AuthKey.p8',
        POCKETAGENT_HUB_APNS_KEY_ID: 'ABC1234567',
        POCKETAGENT_HUB_APNS_TEAM_ID: 'TEAM123456',
      }).apns?.direct?.allowedBundleIds,
    ).toEqual([DEFAULT_IOS_BUNDLE_ID, DEFAULT_MACOS_BUNDLE_ID]);
    expect(
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_APNS_KEY_PATH: '/tmp/AuthKey.p8',
        POCKETAGENT_HUB_APNS_KEY_ID: 'ABC1234567',
        POCKETAGENT_HUB_APNS_TEAM_ID: 'TEAM123456',
        POCKETAGENT_HUB_APNS_MACOS_BUNDLE_ID: 'com.custom.pocketagent.macos',
      }).apns?.direct?.allowedBundleIds,
    ).toEqual([DEFAULT_IOS_BUNDLE_ID, 'com.custom.pocketagent.macos']);

    expect(() =>
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_APNS_KEY_ID: 'ABC1234567',
      }),
    ).toThrow(HubConfigError);
    expect(() =>
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_APNS_RELAY_URL: 'http://relay.example.com/apns',
      }),
    ).toThrow(HubConfigError);
    expect(() =>
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_APNS_KEY_PATH: '/tmp/AuthKey.p8',
        POCKETAGENT_HUB_APNS_KEY_ID: 'ABC1234567',
        POCKETAGENT_HUB_APNS_TEAM_ID: 'TEAM123456',
        POCKETAGENT_HUB_APNS_MACOS_BUNDLE_ID: 'invalid mac bundle!',
      }),
    ).toThrow(HubConfigError);
  });

  it('enforces Hub cookie auth, CSRF, blocks /h/<id>/api/push/native/* proxying, and cleans up on logout', async () => {
    const backendHits: string[] = [];
    const fakeFetch = vi.fn(async (url: string | URL | Request) => {
      backendHits.push(url.toString());
      return new Response('should not reach backend', { status: 200 });
    }) as unknown as typeof fetch;

    hub = await createTestHub({ fetchImpl: fakeFetch });
    hub.context.registry.create({
      id: 'dev01',
      label: 'dev01',
      baseUrl: 'http://127.0.0.1:9991',
    });
    hub.context.registry.bind('dev01', { id: 'c1', token: 'pah_dev01' }, 'b1');

    const payload = {
      platform: 'ios',
      deviceToken: TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    };

    // Unauthenticated -> 401
    expect(
      (
        await fetch(`${hub.baseUrl}/api/push/native/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
      ).status,
    ).toBe(401);

    // Cross-origin CSRF -> 403
    expect(
      (
        await fetch(`${hub.baseUrl}/api/push/native/register`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: hub.cookie,
            origin: 'https://evil.example.com',
          },
          body: JSON.stringify(payload),
        })
      ).status,
    ).toBe(403);

    // Hub MCP token (`phm_`) and operator master token as bearer -> 401
    const phm = hub.context.mcpTokens.mint('hub-mcp-client', 'client', ['read'], null);
    for (const bearer of [phm.token, HUB_TOKEN]) {
      expect(
        (
          await fetch(`${hub.baseUrl}/api/push/native/register`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${bearer}`,
            },
            body: JSON.stringify(payload),
          })
        ).status,
      ).toBe(401);
    }

    // Proxied `/h/<hostId>/api/push/native/*` is rejected and NEVER dials the backend
    for (const p of ['/h/dev01/api/push/native/register', '/h/dev01/api/push/native/unregister']) {
      const res = await fetch(`${hub.baseUrl}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: hub.cookie },
        body: JSON.stringify(payload),
      });
      expect(res.status, p).toBe(404);
    }
    expect(backendHits.filter((u) => u.includes('/api/push/native'))).toHaveLength(0);

    // Valid Hub cookie session -> 200
    const regRes = await fetch(`${hub.baseUrl}/api/push/native/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hub.cookie },
      body: JSON.stringify(payload),
    });
    expect(regRes.status).toBe(200);
    expect(hub.context.nativePush.count()).toBe(1);

    // /api/push/status exposes native count
    const statusRes = await fetch(`${hub.baseUrl}/api/push/status`, {
      headers: { cookie: hub.cookie },
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      native: { enabled: boolean; mode: string; devices: number; liveActivities: number; serverId: string };
    };
    const hubServerId = hub.context.nativePush.getServerId();
    expect(hubServerId).toMatch(/^[0-9a-f]{32}$/);
    expect(statusBody.native).toEqual({
      enabled: false,
      mode: 'disabled',
      devices: 1,
      liveActivities: 0,
      serverId: hubServerId,
    });
    expect(new NativePushService(hub.context.db, null).getServerId()).toBe(hubServerId);

    // Hub logout removes the session's registered APNs device
    const logoutRes = await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: hub.cookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(hub.context.nativePush.count()).toBe(0);
  });

  it('fans out PushNotificationRelay events from bound hosts to Hub APNs with rewritten deep links and privacy', async () => {
    const sentHttp2: ApnsHttp2Request[] = [];
    hub = await createTestHub({
      config: {
        apns: {
          direct: {
            keyPath: '/unused-in-test.p8',
            keyId: 'HUBKEY1234',
            teamId: 'HUBTEAM567',
            bundleId: DEFAULT_IOS_BUNDLE_ID,
          },
          relayUrl: null,
          bundleId: DEFAULT_IOS_BUNDLE_ID,
        },
      },
      nativePushOptions: {
        privateKeyPem: generateP256Pem(),
        apnsHttp2Send: async (req) => {
          sentHttp2.push(req);
          return req.path.endsWith(TOKEN_B)
            ? { status: 410, reason: 'Unregistered' }
            : { status: 200 };
        },
      },
    });

    hub.context.nativePush.register({
      platform: 'ios',
      deviceToken: TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });
    hub.context.nativePush.register({
      platform: 'ios',
      deviceToken: TOKEN_B,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });

    hub.context.registry.create({ id: 'dev01', label: 'dev01', baseUrl: 'http://127.0.0.1:8801' });
    hub.context.registry.create({ id: 'mac02', label: 'mac02', baseUrl: 'http://127.0.0.1:8802' });
    hub.context.registry.bind('mac02', { id: 'c2', token: 'pah_mac02' }, 'b2');

    const fakeFetch = (async (url: string | URL | Request) => {
      if (url.toString().includes(':8802/api/push/events')) {
        const stream = new ReadableStream({
          start(controller) {
            const payload: PushPayload = {
              title: 'PocketAgent — approval needed',
              body: 'cat /etc/passwd && echo secret-token',
              url: '/#/s/sess-remote-1',
              tag: 'approval-sess-remote-1',
              approvalId: 'perm-remote-55',
            };
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const relay = new PushNotificationRelay({
      registry: hub.context.registry,
      pushService: hub.context.push,
      fetchImpl: fakeFetch,
    });
    await relay.start();
    await new Promise((r) => setTimeout(r, 120));
    relay.stop();

    expect(sentHttp2).toHaveLength(2);
    const body = JSON.parse(sentHttp2[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: 'approval',
      url: '/#/h/mac02/s/sess-remote-1',
      serverId: hub.context.nativePush.getServerId(),
      hostId: 'mac02',
      sessionId: 'sess-remote-1',
      approvalId: 'perm-remote-55',
      aps: {
        alert: { title: 'Approval needed' },
        category: APNS_APPROVAL_CATEGORY,
        'interruption-level': 'time-sensitive',
      },
    });
    expect(sentHttp2[0]!.body).not.toContain('/etc/passwd');
    expect(sentHttp2[0]!.body).not.toContain('secret-token');

    // TOKEN_B was pruned on 410 Unregistered; TOKEN_A remains.
    expect(hub.context.nativePush.list().map((d) => d.deviceToken)).toEqual([TOKEN_A]);
  });

  it('supports stateless relay mode on Hub', async () => {
    const relayEnvelopes: unknown[] = [];
    hub = await createTestHub({
      config: {
        apns: {
          direct: null,
          relayUrl: 'https://relay.example.com/hub-apns',
          bundleId: DEFAULT_IOS_BUNDLE_ID,
        },
      },
      nativePushOptions: {
        fetchImpl: (async (_url, init) => {
          relayEnvelopes.push(JSON.parse(String(init?.body ?? '{}')));
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      },
    });

    hub.context.nativePush.register({
      platform: 'ios',
      deviceToken: TOKEN_A,
      environment: 'sandbox',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });

    const result = await hub.context.push.send(
      {
        title: 'PocketAgent — turn complete',
        body: 'Top-secret prompt summary',
        url: '/#/h/dev01/s/sess-7',
        tag: 'dev01-turn-complete-sess-7',
      },
      { hostId: 'dev01' },
    );
    expect(result).toEqual({ sent: 1, pruned: 0 });
    expect(relayEnvelopes).toHaveLength(1);
    expect(() => NativePushRelayEnvelope.parse(relayEnvelopes[0])).not.toThrow();
    expect(JSON.stringify(relayEnvelopes[0])).not.toContain('Top-secret prompt summary');
  });

  it('PA-371: validates Hub Android push config, fans out relayed events to Android FCM/relay + iOS APNs, and streams /api/push/events SSE to cookie sessions only', async () => {
    const baseEnv = {
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_TOKEN,
      POCKETAGENT_SETTINGS_ENC_KEY: testEncKey().toString('base64'),
    };
    expect(loadHubConfig(baseEnv).androidPush).toBeNull();
    expect(
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_ANDROID_PUSH_RELAY_URL: 'https://ntfy.example.com/hub-push',
        POCKETAGENT_HUB_ANDROID_PUSH_RELAY_TOKEN: 'relay-secret-123',
      }).androidPush,
    ).toMatchObject({
      relayUrl: 'https://ntfy.example.com/hub-push',
      relayAuthToken: 'relay-secret-123',
    });
    expect(() =>
      loadHubConfig({
        ...baseEnv,
        POCKETAGENT_HUB_ANDROID_PUSH_RELAY_URL: 'http://insecure.example.com/hub-push',
      }),
    ).toThrow(HubConfigError);

    const androidToken = 'hUbAndRoidTokEn1:APA91bF9xYzAbCdEfGhIjKlMnOpQr';
    const androidRelayCalls: Array<{ auth: string | null; body: unknown }> = [];
    hub = await createTestHub({
      config: {
        androidPush: {
          fcm: null,
          relayUrl: 'https://ntfy.example.com/hub-push',
          relayAuthToken: 'hub-relay-bearer',
          packageId: DEFAULT_ANDROID_PACKAGE_ID,
        },
      },
      nativePushOptions: {
        fetchImpl: (async (_url, init) => {
          const headers = new Headers(init?.headers);
          androidRelayCalls.push({
            auth: headers.get('authorization'),
            body: JSON.parse(String(init?.body ?? '{}')),
          });
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      },
    });

    // Register Android device via Hub cookie session
    const reg = await fetch(`${hub.baseUrl}/api/push/native/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hub.cookie },
      body: JSON.stringify({
        platform: 'android',
        deviceToken: androidToken,
        environment: 'production',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      }),
    });
    expect(reg.status).toBe(200);
    expect(hub.context.nativePush.get('android', androidToken)?.deviceToken).toBe(androidToken);

    // /api/push/events rejects unauthenticated and phm_ Hub MCP token
    expect((await fetch(`${hub.baseUrl}/api/push/events`)).status).toBe(401);
    const phm = hub.context.mcpTokens.mint('hub-mcp-sse', 'client', ['read'], null);
    expect(
      (
        await fetch(`${hub.baseUrl}/api/push/events`, {
          headers: { authorization: `Bearer ${phm.token}` },
        })
      ).status,
    ).toBe(401);

    // Cookie-authenticated client connects to Hub GET /api/push/events SSE stream
    const sseController = new AbortController();
    const sseRes = await fetch(`${hub.baseUrl}/api/push/events`, {
      headers: { cookie: hub.cookie, accept: 'text/event-stream' },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Emit a relayed host approval + live-activity transition through Hub push service
    await new Promise((r) => setTimeout(r, 40));
    const sendResult = await hub.context.push.send(
      {
        title: '[mac02] PocketAgent — approval needed',
        body: 'sudo rm -rf /secret/hub-test',
        url: '/#/h/mac02/s/sess-hub-9',
        tag: 'mac02-approval-sess-hub-9',
        approvalId: 'perm-hub-42',
      },
      { hostId: 'mac02' },
    );
    expect(sendResult).toEqual({ sent: 1, pruned: 0 });
    hub.context.push.emitLiveActivity(
      {
        activityKind: 'agent',
        targetId: 'sess-hub-9',
        phase: 'waiting_approval',
        pendingApprovals: 1,
      },
      { hostId: 'mac02' },
    );

    let sseText = '';
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (sseText.includes('event: live-activity') && sseText.includes('perm-hub-42')) break;
    }
    sseController.abort();
    reader.releaseLock();

    expect(sseText).toContain('event: ready');
    expect(sseText).toContain(hub.context.nativePush.getServerId());
    expect(sseText).toContain('perm-hub-42');
    expect(sseText).toContain('event: live-activity');
    expect(sseText).toContain('"hostId":"mac02"');

    // Verify Android webhook relay received strictly generic privacy-safe envelope + operator auth
    expect(androidRelayCalls).toHaveLength(1);
    expect(androidRelayCalls[0]!.auth).toBe('Bearer hub-relay-bearer');
    const parsedEnv = NativePushAndroidRelayEnvelope.parse(androidRelayCalls[0]!.body);
    expect(parsedEnv.payload).toMatchObject({
      title: 'Approval needed',
      channelId: ANDROID_PUSH_CHANNEL_APPROVALS,
      url: '/#/h/mac02/s/sess-hub-9',
      hostId: 'mac02',
      sessionId: 'sess-hub-9',
      approvalId: 'perm-hub-42',
      serverId: hub.context.nativePush.getServerId(),
    });
    expect(JSON.stringify(parsedEnv)).not.toContain('sudo rm -rf');

    // Hub logout removes the registered Android device
    await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: hub.cookie },
    });
    expect(hub.context.nativePush.count()).toBe(0);
  });

  it('PA-371 review fix: replays deduplicated pending approvals on Hub /api/push/events connect and clears resolved ones', async () => {
    hub = await createTestHub();

    // Raise an approval on mac02 while NO SSE client is connected (simulating reconnect / App Lock pause).
    await hub.context.push.send(
      {
        title: '[mac02] PocketAgent — approval needed',
        body: 'Session A waiting',
        url: '/#/h/mac02/s/sess-a',
        tag: 'mac02-approval-sess-a',
        approvalId: 'perm-a-1',
      },
      { hostId: 'mac02' },
    );
    // Duplicate push for the same (hostId, session) updates/deduplicates rather than duplicating replay.
    await hub.context.push.send(
      {
        title: '[mac02] PocketAgent — approval needed',
        body: 'Session A waiting (updated)',
        url: '/#/h/mac02/s/sess-a',
        tag: 'mac02-approval-sess-a',
        approvalId: 'perm-a-2',
      },
      { hostId: 'mac02' },
    );
    // Second distinct pending approval on dev01.
    await hub.context.push.send(
      {
        title: '[dev01] PocketAgent — approval needed',
        body: 'Session B waiting',
        url: '/#/h/dev01/s/sess-b',
        tag: 'dev01-approval-sess-b',
        approvalId: 'perm-b-1',
      },
      { hostId: 'dev01' },
    );

    // Client connects AFTER approvals were raised and immediately receives deduplicated replay.
    const ctrl1 = new AbortController();
    const res1 = await fetch(`${hub.baseUrl}/api/push/events`, {
      headers: { cookie: hub.cookie, accept: 'text/event-stream' },
      signal: ctrl1.signal,
    });
    expect(res1.status).toBe(200);
    const reader1 = res1.body!.getReader();
    const decoder = new TextDecoder();
    let replay1 = '';
    const deadline1 = Date.now() + 3000;
    while (Date.now() < deadline1) {
      const { done, value } = await reader1.read();
      if (done) break;
      replay1 += decoder.decode(value, { stream: true });
      if (replay1.includes('perm-a-2') && replay1.includes('perm-b-1')) break;
    }
    ctrl1.abort();
    reader1.releaseLock();

    expect(replay1).toContain('event: ready');
    expect(replay1).not.toContain('perm-a-1');
    expect(replay1).toContain('perm-a-2');
    expect(replay1).toContain('perm-b-1');
    expect(replay1.match(/mac02-approval-sess-a/g)).toHaveLength(1);

    // Resolve mac02/sess-a via live-activity transition (pendingApprovals: 0).
    hub.context.push.emitLiveActivity(
      {
        activityKind: 'agent',
        targetId: 'sess-a',
        phase: 'running',
        pendingApprovals: 0,
      },
      { hostId: 'mac02' },
    );

    // Reconnecting client receives ONLY still-pending perm-b-1 (never resolved perm-a-2).
    const ctrl2 = new AbortController();
    const res2 = await fetch(`${hub.baseUrl}/api/push/events`, {
      headers: { cookie: hub.cookie, accept: 'text/event-stream' },
      signal: ctrl2.signal,
    });
    expect(res2.status).toBe(200);
    const reader2 = res2.body!.getReader();
    let replay2 = '';
    const deadline2 = Date.now() + 3000;
    while (Date.now() < deadline2) {
      const { done, value } = await reader2.read();
      if (done) break;
      replay2 += decoder.decode(value, { stream: true });
      if (replay2.includes('perm-b-1')) break;
    }
    ctrl2.abort();
    reader2.releaseLock();

    expect(replay2).toContain('perm-b-1');
    expect(replay2).not.toContain('perm-a-2');
  });

  it('PA-371 review fix: closes Hub /api/push/events SSE streams on logout, revocation, and session expiry', async () => {
    let nowMs = Date.now();
    hub = await createTestHub({
      config: { sessionTtlMs: 60_000 },
      authClock: () => nowMs,
      sessionExpirySweepIntervalMs: 0,
    });

    const sessionB = hub.context.auth.createSession('hub-sibling-device');
    const cookieB = `${HUB_AUTH_COOKIE_NAME}=${sessionB.id}`;
    const sessionC = hub.context.auth.createSession('hub-expiring-device');
    const cookieC = `${HUB_AUTH_COOKIE_NAME}=${sessionC.id}`;

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const ctrlC = new AbortController();

    const [resA, resB, resC] = await Promise.all([
      fetch(`${hub.baseUrl}/api/push/events`, {
        headers: { cookie: hub.cookie, accept: 'text/event-stream' },
        signal: ctrlA.signal,
      }),
      fetch(`${hub.baseUrl}/api/push/events`, {
        headers: { cookie: cookieB, accept: 'text/event-stream' },
        signal: ctrlB.signal,
      }),
      fetch(`${hub.baseUrl}/api/push/events`, {
        headers: { cookie: cookieC, accept: 'text/event-stream' },
        signal: ctrlC.signal,
      }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resC.status).toBe(200);

    const readerA = resA.body!.getReader();
    const readerB = resB.body!.getReader();
    const readerC = resC.body!.getReader();
    await Promise.all([readerA.read(), readerB.read(), readerC.read()]);

    // 1) Logout session A closes stream A immediately; B and C remain live.
    const logoutA = await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: hub.cookie },
    });
    expect(logoutA.status).toBe(200);
    expect((await waitForHubStreamEnd(readerA)).ended).toBe(true);

    // 2) Revoke session B via auth.destroySession closes stream B immediately.
    hub.context.auth.destroySession(sessionB.id);
    expect((await waitForHubStreamEnd(readerB)).ended).toBe(true);

    // 3) Advance clock past sessionC TTL and emit a push event: stream C closes without receiving it.
    nowMs += 120_000;
    await hub.context.push.send(
      {
        title: '[mac02] PocketAgent — approval needed',
        body: 'Must not reach expired Hub stream',
        url: '/#/h/mac02/s/sess-exp',
        tag: 'mac02-approval-sess-exp',
        approvalId: 'perm-exp-hub',
      },
      { hostId: 'mac02' },
    );
    const endC = await waitForHubStreamEnd(readerC);
    expect(endC.ended).toBe(true);
    expect(endC.text).not.toContain('perm-exp-hub');

    ctrlA.abort();
    ctrlB.abort();
    ctrlC.abort();
    readerA.releaseLock();
    readerB.releaseLock();
    readerC.releaseLock();
  });

  it('PA-371 review round 2: replays pending browser-help requests on Hub SSE connect and evicts them on resolve and turn_complete/abort', async () => {
    hub = await createTestHub();

    const readReplay = async (waitForToken?: string): Promise<string> => {
      const ctrl = new AbortController();
      const res = await fetch(`${hub!.baseUrl}/api/push/events`, {
        headers: { cookie: hub!.cookie, accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const step = await Promise.race([
          reader.read().then((r) => ({ kind: 'read' as const, r })),
          new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 150)),
        ]);
        if (step.kind === 'timeout') {
          if (!waitForToken && text.includes('event: ready')) break;
          continue;
        }
        if (step.r.done) break;
        text += decoder.decode(step.r.value, { stream: true });
        if (waitForToken && text.includes(waitForToken)) break;
      }
      ctrl.abort();
      reader.releaseLock();
      return text;
    };

    // 1) Request browser help on chat-1 (br-1) and chat-2 (br-2) on host mac02.
    await hub.context.push.send(
      {
        title: '[mac02] PocketAgent — your help is needed in a browser',
        body: 'Chat 1 is waiting for you to finish something in its browser.',
        url: '/#/h/mac02/browser/br-1',
        tag: 'mac02-browser-help-br-1',
        sessionId: 'chat-1',
      },
      { hostId: 'mac02' },
    );
    await hub.context.push.send(
      {
        title: '[mac02] PocketAgent — your help is needed in a browser',
        body: 'Chat 2 is waiting for you to finish something in its browser.',
        url: '/#/h/mac02/browser/br-2',
        tag: 'mac02-browser-help-br-2',
        sessionId: 'chat-2',
      },
      { hostId: 'mac02' },
    );

    const replay1 = await readReplay('browser-help-br-2');
    expect(replay1).toContain('mac02-browser-help-br-1');
    expect(replay1).toContain('mac02-browser-help-br-2');

    // 2) Resolve br-1 via browser_help_resolved live-activity (labelKind: 'browser-help') -> evicts ONLY br-1.
    hub.context.push.emitLiveActivity(
      {
        activityKind: 'agent',
        targetId: 'chat-1',
        phase: 'running',
        pendingApprovals: 0,
        labelKind: 'browser-help',
      },
      { hostId: 'mac02' },
    );

    const replay2 = await readReplay('browser-help-br-2');
    expect(replay2).not.toContain('mac02-browser-help-br-1');
    expect(replay2).toContain('mac02-browser-help-br-2');

    // 3) Turn completes/aborts while br-2 is still pending -> evicts br-2.
    hub.context.push.emitLiveActivity(
      {
        activityKind: 'agent',
        targetId: 'chat-2',
        phase: 'completed',
        pendingApprovals: 0,
        labelKind: 'browser-help',
      },
      { hostId: 'mac02' },
    );

    const replay3 = await readReplay();
    expect(replay3).toContain('event: ready');
    expect(replay3).not.toContain('mac02-browser-help-br-1');
    expect(replay3).not.toContain('mac02-browser-help-br-2');

    // 4) Legacy browser-help payload (without sessionId) is also evicted on abort/failed with labelKind: 'browser-help'.
    await hub.context.push.send(
      {
        title: '[dev01] PocketAgent — your help is needed in a browser',
        body: 'Legacy chat waiting',
        url: '/#/h/dev01/browser/br-legacy',
        tag: 'dev01-browser-help-br-legacy',
      },
      { hostId: 'dev01' },
    );
    expect(await readReplay('browser-help-br-legacy')).toContain('dev01-browser-help-br-legacy');

    hub.context.push.emitLiveActivity(
      {
        activityKind: 'agent',
        targetId: 'chat-legacy',
        phase: 'failed',
        pendingApprovals: 0,
        labelKind: 'browser-help',
      },
      { hostId: 'dev01' },
    );
    const replay4 = await readReplay();
    expect(replay4).toContain('event: ready');
    expect(replay4).not.toContain('dev01-browser-help-br-legacy');
  });
});
