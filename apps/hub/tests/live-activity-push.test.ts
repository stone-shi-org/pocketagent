import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IOS_BUNDLE_ID,
  NativeLiveActivityApnsPayload,
  type PushPayload,
} from '@pocketagent/protocol';
import {
  APNS_LIVE_ACTIVITY_TOPIC_SUFFIX,
  type ApnsHttp2Request,
} from '@pocketagent/node-kit';
import { PushNotificationRelay } from '../src/push/relay.js';
import { createTestHub, HUB_TOKEN, type TestHub } from './helpers.js';

const LA_TOKEN_A = 'aa55bb66'.repeat(8);
const LA_TOKEN_B = 'cc77dd88'.repeat(8);

function generateP256Pem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

describe('PA-338: Hub Live Activity APNs registration, auth, and host-scoped fan-out', () => {
  let hub: TestHub | undefined;

  afterEach(async () => {
    await hub?.cleanup();
    hub = undefined;
  });

  it('enforces Hub cookie auth, blocks /h/<id>/api/push/native/live-activity/* proxying, and clears on logout', async () => {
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
      pushToken: LA_TOKEN_A,
      activityKind: 'agent',
      targetId: 'sess-1',
      hostId: 'dev01',
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    };

    expect(
      (
        await fetch(`${hub.baseUrl}/api/push/native/live-activity/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
      ).status,
    ).toBe(401);

    const phm = hub.context.mcpTokens.mint('hub-mcp', 'client', ['read'], null);
    for (const bearer of [phm.token, HUB_TOKEN]) {
      expect(
        (
          await fetch(`${hub.baseUrl}/api/push/native/live-activity/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
            body: JSON.stringify(payload),
          })
        ).status,
      ).toBe(401);
    }

    // Proxied path must never forward to the backend
    const proxied = await fetch(`${hub.baseUrl}/h/dev01/api/push/native/live-activity/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hub.cookie },
      body: JSON.stringify(payload),
    });
    expect([403, 404]).toContain(proxied.status);
    expect(backendHits).toEqual([]);

    // Hub cookie session succeeds
    const reg = await fetch(`${hub.baseUrl}/api/push/native/live-activity/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hub.cookie },
      body: JSON.stringify(payload),
    });
    expect(reg.status).toBe(200);
    expect(hub.context.nativePush.countLiveActivities()).toBe(1);

    // Unregister via endpoint
    const unreg = await fetch(`${hub.baseUrl}/api/push/native/live-activity/unregister`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hub.cookie },
      body: JSON.stringify({ platform: 'ios', pushToken: LA_TOKEN_A }),
    });
    expect(unreg.status).toBe(200);
    expect(hub.context.nativePush.countLiveActivities()).toBe(0);

    // Logout removes remaining tokens
    await fetch(`${hub.baseUrl}/api/push/native/live-activity/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hub.cookie },
      body: JSON.stringify(payload),
    });
    await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: hub.cookie },
    });
    expect(hub.context.nativePush.countLiveActivities()).toBe(0);
  });

  it('scopes relayed Live Activity updates by hostId and forwards watchId for CI finishes', async () => {
    const sent: ApnsHttp2Request[] = [];
    hub = await createTestHub({
      config: {
        apns: {
          direct: {
            keyPath: '/unused/key.p8',
            keyId: 'HUBKEY1234',
            teamId: 'TEAMID1234',
            bundleId: DEFAULT_IOS_BUNDLE_ID,
          },
          relayUrl: null,
          bundleId: DEFAULT_IOS_BUNDLE_ID,
        },
      },
      nativePushOptions: {
        privateKeyPem: generateP256Pem(),
        apnsHttp2Send: async (req) => {
          sent.push(req);
          return { status: 200 };
        },
      },
    });

    hub.context.registry.create({ id: 'mac01', label: 'mac01', baseUrl: 'http://127.0.0.1:9911' });
    hub.context.registry.create({ id: 'mac02', label: 'mac02', baseUrl: 'http://127.0.0.1:9912' });

    hub.context.nativePush.registerLiveActivity({
      platform: 'ios',
      pushToken: LA_TOKEN_A,
      activityKind: 'ci',
      targetId: 'watch-1',
      hostId: 'mac01',
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });
    hub.context.nativePush.registerLiveActivity({
      platform: 'ios',
      pushToken: LA_TOKEN_B,
      activityKind: 'ci',
      targetId: 'watch-1',
      hostId: 'mac02',
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });

    const relay = new PushNotificationRelay({
      registry: hub.context.registry,
      pushService: hub.context.push,
    });
    const dispatch = (
      relay as unknown as {
        dispatchPayload: (
          row: { id: string; label: string; is_default: number },
          payload: PushPayload,
        ) => Promise<void>;
      }
    ).dispatchPayload.bind(relay);

    await dispatch(
      { id: 'mac02', label: 'mac02', is_default: 0 },
      {
        title: 'Build failed · PA-PD-10',
        body: 'main — SECRET_CHAT',
        url: '/#/s/sess-1',
        tag: 'ci-watch-1',
        kind: 'build-failed',
        watchId: 'watch-1',
      },
    );

    const laReqs = sent.filter((r) => r.headers['apns-push-type'] === 'liveactivity');
    expect(laReqs).toHaveLength(1);
    expect(laReqs[0]!.path).toBe(`/3/device/${LA_TOKEN_B}`);
    expect(laReqs[0]!.headers['apns-topic']).toBe(
      `${DEFAULT_IOS_BUNDLE_ID}${APNS_LIVE_ACTIVITY_TOPIC_SUFFIX}`,
    );
    expect(laReqs[0]!.body).not.toContain('SECRET_CHAT');
    const parsed = NativeLiveActivityApnsPayload.parse(JSON.parse(laReqs[0]!.body));
    expect(parsed.aps.event).toBe('end');
    expect(parsed.aps['content-state'].phase).toBe('failed');
    expect(hub.context.nativePush.getLiveActivity('ios', LA_TOKEN_A)).not.toBeNull();
    expect(hub.context.nativePush.getLiveActivity('ios', LA_TOKEN_B)).toBeNull();
  });
});
