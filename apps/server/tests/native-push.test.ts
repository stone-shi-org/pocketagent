import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROID_PUSH_CHANNEL_APPROVALS,
  ANDROID_PUSH_CHANNEL_CI,
  DEFAULT_ANDROID_PACKAGE_ID,
  DEFAULT_IOS_BUNDLE_ID,
  DEFAULT_MACOS_BUNDLE_ID,
  MCP_SCOPES,
  NativePushAndroidRelayEnvelope,
  NativePushRegisterBody,
  NativePushRelayEnvelope,
  NativePushUnregisterBody,
  ResolveSessionPermissionRequest,
  isValidNativePushRelayUrl,
} from '@pocketagent/protocol';
import {
  APNS_APPROVAL_CATEGORY,
  APNS_APPROVAL_OPEN_CATEGORY,
  APNS_PRODUCTION_ORIGIN,
  APNS_SANDBOX_ORIGIN,
  APNS_TOKEN_REFRESH_MS,
  AndroidPushConfigError,
  ApnsConfigError,
  ApnsTokenProvider,
  FCM_MESSAGING_SCOPE,
  FCM_TOKEN_REFRESH_MARGIN_MS,
  FcmAccessTokenProvider,
  NativePushService,
  buildAndroidPushNotification,
  buildApnsNotification,
  loadApnsPrivateKeyFromPem,
  parseAndroidPushEnvConfig,
  parseApnsEnvConfig,
  parseFcmServiceAccountJson,
  resolveDirectApnsTopic,
  type AndroidPushSender,
  type ApnsHttp2Request,
} from '@pocketagent/node-kit';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { ConfigError } from '../src/config/index.js';
import { openDatabase } from '../src/db/index.js';
import { createTestApp, makeConfig, TEST_TOKEN, type TestApp } from './helpers.js';

const VALID_TOKEN_A = 'A1B2C3D4'.repeat(8); // 64 hex chars (mixed case -> lowercased in DB)
const VALID_TOKEN_A_LOWER = VALID_TOKEN_A.toLowerCase();
const VALID_TOKEN_B = 'f0e1d2c3'.repeat(8);

function generateTestApnsKeyPair(): { privatePem: string; publicKey: crypto.KeyObject } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

describe('PA-337: native APNs push protocol schemas', () => {
  it('validates NativePushRegisterBody and NativePushUnregisterBody', () => {
    expect(
      NativePushRegisterBody.parse({
        platform: 'ios',
        deviceToken: VALID_TOKEN_A,
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }),
    ).toMatchObject({ platform: 'ios', environment: 'production' });

    expect(
      NativePushRegisterBody.parse({
        platform: 'ios',
        deviceToken: VALID_TOKEN_B,
        environment: 'sandbox',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
        relayUrl: 'https://relay.example.com/v1/apns',
      }),
    ).toMatchObject({ relayUrl: 'https://relay.example.com/v1/apns' });

    // Accepts valid Android FCM / UnifiedPush registration tokens (preserving case).
    const ANDROID_FCM_TOKEN = 'dE2fGhIjKlMnOpQr:APA91bF-9xYz_1234567890AbCdEfGhIj';
    expect(
      NativePushRegisterBody.parse({
        platform: 'android',
        deviceToken: ANDROID_FCM_TOKEN,
        environment: 'production',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      }),
    ).toMatchObject({ platform: 'android', deviceToken: ANDROID_FCM_TOKEN });

    expect(
      NativePushRegisterBody.parse({
        platform: 'android',
        deviceToken: ANDROID_FCM_TOKEN,
        environment: 'sandbox',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
        relayUrl: 'https://ntfy.example.com/up-pocketagent-1',
      }),
    ).toMatchObject({
      platform: 'android',
      relayUrl: 'https://ntfy.example.com/up-pocketagent-1',
    });

    // Rejects invalid platform, non-hex/short iOS token, invalid Android token, bad bundleId, bad environment.
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'windows',
        deviceToken: VALID_TOKEN_A,
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }).success,
    ).toBe(false);
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'android',
        deviceToken: 'too-short',
        environment: 'production',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      }).success,
    ).toBe(false);
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'android',
        deviceToken: 'has spaces and /slashes/ invalid',
        environment: 'production',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      }).success,
    ).toBe(false);
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'ios',
        deviceToken: 'not-hex-token!',
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }).success,
    ).toBe(false);
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'ios',
        deviceToken: 'deadbeef',
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }).success,
    ).toBe(false);
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'ios',
        deviceToken: VALID_TOKEN_A,
        environment: 'staging',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      }).success,
    ).toBe(false);
    expect(
      NativePushRegisterBody.safeParse({
        platform: 'ios',
        deviceToken: VALID_TOKEN_A,
        environment: 'production',
        bundleId: 'com.example/../../evil',
      }).success,
    ).toBe(false);

    // Rejects non-https, credentialed, or private/loopback client-supplied relay URLs (SSRF guard).
    for (const badRelay of [
      'http://relay.example.com/apns',
      'https://user:pass@relay.example.com/apns',
      'https://127.0.0.1/apns',
      'https://localhost/apns',
      'https://localhost./apns',
      'https://localhost../apns',
      'https://sub.localhost./apns',
      'https://127.0.0.1./apns',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/apns',
      'https://192.168.1.10/apns',
      'https://100.64.0.1/apns',
      'https://[::1]/apns',
      'https://[0:0:0:0:0:ffff:127.0.0.1]/apns',
      'https://[fc00::1]/apns',
      'https://[fe80::1]/apns',
      'https://relay.local/apns',
      'https://relay.local./apns',
      'javascript:alert(1)',
    ]) {
      expect(isValidNativePushRelayUrl(badRelay), badRelay).toBe(false);
      expect(
        NativePushRegisterBody.safeParse({
          platform: 'ios',
          deviceToken: VALID_TOKEN_A,
          environment: 'production',
          bundleId: DEFAULT_IOS_BUNDLE_ID,
          relayUrl: badRelay,
        }).success,
        badRelay,
      ).toBe(false);
    }

    expect(
      NativePushUnregisterBody.safeParse({ platform: 'ios', deviceToken: VALID_TOKEN_A }).success,
    ).toBe(true);
    expect(
      NativePushUnregisterBody.safeParse({
        platform: 'android',
        deviceToken: 'dE2fGhIjKlMnOpQr:APA91bF-9xYz_1234567890',
      }).success,
    ).toBe(true);
    expect(
      NativePushUnregisterBody.safeParse({ platform: 'ios', deviceToken: 'xyz' }).success,
    ).toBe(false);
    expect(
      NativePushUnregisterBody.safeParse({ platform: 'android', deviceToken: 'bad token!' }).success,
    ).toBe(false);

    expect(ResolveSessionPermissionRequest.safeParse({ decision: 'allow' }).success).toBe(true);
    expect(ResolveSessionPermissionRequest.safeParse({ decision: 'deny' }).success).toBe(true);
    expect(ResolveSessionPermissionRequest.safeParse({ decision: 'auto' }).success).toBe(false);
  });
});

describe('PA-337: APNs config validation and privacy-preserving payloads', () => {
  it('parses direct and relay env vars and rejects partial/invalid settings', () => {
    expect(parseApnsEnvConfig({}, 'POCKETAGENT_APNS_')).toBeNull();

    const direct = parseApnsEnvConfig(
      {
        POCKETAGENT_APNS_KEY_PATH: '/run/secrets/AuthKey.p8',
        POCKETAGENT_APNS_KEY_ID: 'ABC1234567',
        POCKETAGENT_APNS_TEAM_ID: 'TEAM123456',
      },
      'POCKETAGENT_APNS_',
    );
    expect(direct?.direct?.bundleId).toBe(DEFAULT_IOS_BUNDLE_ID);
    expect(direct?.relayUrl).toBeNull();

    const relay = parseApnsEnvConfig(
      { POCKETAGENT_APNS_RELAY_URL: 'https://push.example.com/apns' },
      'POCKETAGENT_APNS_',
    );
    expect(relay?.direct).toBeNull();
    expect(relay?.relayUrl).toBe('https://push.example.com/apns');

    // Partial direct config fails loudly at boot.
    expect(() =>
      makeConfig({ POCKETAGENT_APNS_KEY_ID: 'ABC1234567' }),
    ).toThrow(ConfigError);
    expect(() =>
      parseApnsEnvConfig(
        {
          POCKETAGENT_APNS_KEY_PATH: '/tmp/k.p8',
          POCKETAGENT_APNS_KEY_ID: 'short',
          POCKETAGENT_APNS_TEAM_ID: 'TEAM123456',
        },
        'POCKETAGENT_APNS_',
      ),
    ).toThrow(ApnsConfigError);
    expect(() =>
      parseApnsEnvConfig(
        { POCKETAGENT_APNS_RELAY_URL: 'http://insecure.example.com/apns' },
        'POCKETAGENT_APNS_',
      ),
    ).toThrow(ApnsConfigError);
    expect(() =>
      parseApnsEnvConfig(
        { POCKETAGENT_APNS_RELAY_URL: 'https://u:p@relay.example.com/apns' },
        'POCKETAGENT_APNS_',
      ),
    ).toThrow(ApnsConfigError);
  });

  it('never leaks shell commands, diffs, prompts, passwords, or file paths into APNs payloads', () => {
    const secrets = [
      'rm -rf /Users/alice/super-secret-repo',
      'sk-live-secret-api-key-999999',
      'diff --git a/src/secrets.ts b/src/secrets.ts',
      'DATABASE_PASSWORD=hunter2',
      'Fix prod checkout bug on customer SSN table',
      '/etc/shadow',
      'token=leaked',
      'secret-diary.md',
    ];

    const approval = buildApnsNotification(
      {
        title: `PocketAgent — approval needed: ${secrets[0]}`,
        body: `Run ${secrets[0]} with ${secrets[1]} (${secrets[2]}) ${secrets[3]}`,
        url: '/#/s/sess-42',
        tag: `approval-sess-42-${secrets[5]}`,
        approvalId: 'perm-99',
      },
      { serverId: 'srv_0123456789abcdef' },
    );
    expect(approval.kind).toBe('approval');
    expect(approval.priority).toBe(10);
    expect(approval.payload.aps.category).toBe(APNS_APPROVAL_CATEGORY);
    expect(approval.payload.aps['interruption-level']).toBe('time-sensitive');
    expect(approval.payload.aps.alert.title).toBe('Approval needed');
    expect(approval.payload.url).toBe('/#/s/sess-42');
    expect(approval.payload.serverId).toBe('srv_0123456789abcdef');
    expect(approval.payload.sessionId).toBe('sess-42');
    expect(approval.payload.approvalId).toBe('perm-99');

    // Approval without `approvalId` (e.g. AskUserQuestion) uses the open-only foreground category,
    // and non-opaque `serverId` values are stripped so no path/command leaks.
    const approvalNoId = buildApnsNotification(
      {
        title: 'PocketAgent — approval needed',
        body: secrets[0]!,
        url: '/#/s/sess-42',
        tag: 'approval-sess-42',
      },
      { serverId: '../etc/passwd' },
    );
    expect(approvalNoId.payload.aps.category).toBe(APNS_APPROVAL_OPEN_CATEGORY);
    expect(approvalNoId.payload.serverId).toBeUndefined();

    const serializedApproval = JSON.stringify(approval);
    for (const secret of secrets) {
      expect(serializedApproval).not.toContain(secret);
    }

    const ciFail = buildApnsNotification(
      {
        title: `Build failed · ${secrets[4]}`,
        body: `feature/secret-branch — ${secrets[3]}`,
        url: '/#/breakout/notes/v1/secret-diary.md?token=leaked',
        tag: 'ci-watch-7',
      },
      { hostId: 'dev02' },
    );
    expect(ciFail.kind).toBe('build-failed');
    expect(ciFail.payload.aps.alert.title).toBe('Build failed');
    expect(ciFail.payload.aps.category).toBeUndefined();
    expect(ciFail.payload.aps['interruption-level']).toBe('active');
    // Unsafe / non-allowlisted path with query string collapses to '/'.
    expect(ciFail.payload.url).toBe('/');
    expect(ciFail.payload.hostId).toBe('dev02');
    const serializedCi = JSON.stringify(ciFail);
    for (const secret of secrets) {
      expect(serializedCi).not.toContain(secret);
    }

    const turnDone = buildApnsNotification({
      title: 'PocketAgent — turn complete',
      body: `${secrets[4]} finished`,
      url: '/#/h/mac01/s/sess-9',
      tag: 'turn-complete-sess-9',
    });
    expect(turnDone.kind).toBe('turn-complete');
    expect(turnDone.payload.aps.alert.title).toBe('Turn complete');
    expect(turnDone.payload.aps['interruption-level']).toBe('active');
    expect(turnDone.payload.hostId).toBe('mac01');
    expect(turnDone.payload.sessionId).toBe('sess-9');
    expect(JSON.stringify(turnDone)).not.toContain(secrets[4]);
  });

  it('signs valid ES256 (IEEE P1363) APNs JWTs and caches them for 50 minutes', () => {
    const { privatePem, publicKey } = generateTestApnsKeyPair();
    const key = loadApnsPrivateKeyFromPem(privatePem);
    let nowMs = 1_700_000_000_000;
    const provider = new ApnsTokenProvider('KEYID12345', 'TEAMID6789', key, () => nowMs);

    const jwt1 = provider.getToken();
    const parts = jwt1.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
      alg: string;
      kid: string;
    };
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      iss: string;
      iat: number;
    };
    expect(header).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(claims).toEqual({ iss: 'TEAMID6789', iat: Math.floor(nowMs / 1000) });

    const sig = Buffer.from(parts[2]!, 'base64url');
    expect(sig.length).toBe(64); // raw IEEE P1363 r || s for P-256
    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      sig,
    );
    expect(verified).toBe(true);

    // Cached within 50-minute window.
    nowMs += APNS_TOKEN_REFRESH_MS - 1_000;
    expect(provider.getToken()).toBe(jwt1);

    // Rotated once refresh window elapses.
    nowMs += 2_000;
    const jwt2 = provider.getToken();
    expect(jwt2).not.toBe(jwt1);
  });

  it('rejects non-P-256 keys (e.g. RSA) and missing .p8 files without leaking contents', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => loadApnsPrivateKeyFromPem(rsaPem)).toThrow(ApnsConfigError);
    expect(() => loadApnsPrivateKeyFromPem('NOT-A-KEY')).toThrow(ApnsConfigError);
  });
});

describe('PA-337: server native push routes, auth boundaries, and delivery', () => {
  let testApp: TestApp | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    await testApp?.cleanup();
    testApp = undefined;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('enforces auth, CSRF, and principal boundaries and supports CRUD + logout cleanup', async () => {
    testApp = await createTestApp();
    const body = {
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'sandbox',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    };

    // Unauthenticated -> 401
    expect(
      (await testApp.app.inject({ method: 'POST', url: '/api/push/native/register', payload: body }))
        .statusCode,
    ).toBe(401);

    // Cross-origin CSRF -> 403
    expect(
      (
        await testApp.app.inject({
          method: 'POST',
          url: '/api/push/native/register',
          headers: { cookie: testApp.cookie, origin: 'https://evil.example.com' },
          payload: body,
        })
      ).statusCode,
    ).toBe(403);

    // External bearer classes (`pam_`, `pax_`, `phm_`, master token) -> 401
    const pam = testApp.context.mcpTokens.mint('mcp-client', [...MCP_SCOPES]);
    const pax = testApp.context.pageWatchTokens.mint('ext-client');
    for (const token of [pam.token, pax.token, 'phm_fake_hub_mcp_token', TEST_TOKEN]) {
      const res = await testApp.app.inject({
        method: 'POST',
        url: '/api/push/native/register',
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      });
      expect(res.statusCode, token.slice(0, 4)).toBe(401);
    }

    // In-process MCP principal (`InternalApiClient`) -> 403
    const internalApi = (
      testApp.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpRes = await internalApi.request(
      { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
      'POST',
      '/api/push/native/register',
      body,
    );
    expect(mcpRes.status).toBe(403);

    // Cookie session -> 200 and normalized lowercase token stored in `native_push_devices`
    const regRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/register',
      headers: { cookie: testApp.cookie },
      payload: body,
    });
    expect(regRes.statusCode).toBe(200);
    expect(regRes.json()).toEqual({ ok: true });
    expect(testApp.context.nativePush.count()).toBe(1);
    expect(testApp.context.nativePush.get('ios', VALID_TOKEN_A_LOWER)).toMatchObject({
      deviceToken: VALID_TOKEN_A_LOWER,
      environment: 'sandbox',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });

    // Upsert updates environment and relayUrl
    const upsertRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/register',
      headers: { cookie: testApp.cookie },
      payload: {
        ...body,
        environment: 'production',
        relayUrl: 'https://relay.example.com/push',
      },
    });
    expect(upsertRes.statusCode).toBe(200);
    expect(testApp.context.nativePush.count()).toBe(1);
    expect(testApp.context.nativePush.get('ios', VALID_TOKEN_A_LOWER)).toMatchObject({
      environment: 'production',
      relayUrl: 'https://relay.example.com/push',
    });

    // Status exposes native count and mode without leaking token
    const statusRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/push/status',
      headers: { cookie: testApp.cookie },
    });
    expect(statusRes.statusCode).toBe(200);
    const expectedServerId = testApp.context.nativePush.getServerId();
    expect(expectedServerId).toMatch(/^[0-9a-f]{32}$/);
    expect(statusRes.json().native).toEqual({
      enabled: true,
      mode: 'relay',
      devices: 1,
      liveActivities: 0,
      serverId: expectedServerId,
    });
    // Server ID persists across a fresh NativePushService on the same DB.
    expect(new NativePushService(testApp.db, null).getServerId()).toBe(expectedServerId);
    expect(statusRes.body).not.toContain(VALID_TOKEN_A_LOWER);

    // Bound Hub `pah_` credential is also allowed on direct server registration
    const hubCred = testApp.context.hubCredentials.mint('hub-1');
    const hubReg = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/register',
      headers: { authorization: `Bearer ${hubCred.token}` },
      payload: {
        platform: 'ios',
        deviceToken: VALID_TOKEN_B,
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      },
    });
    expect(hubReg.statusCode).toBe(200);
    expect(testApp.context.nativePush.count()).toBe(2);

    // Explicit unregister removes TOKEN_B
    const unregRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/unregister',
      headers: { cookie: testApp.cookie },
      payload: { platform: 'ios', deviceToken: VALID_TOKEN_B },
    });
    expect(unregRes.statusCode).toBe(200);
    expect(testApp.context.nativePush.count()).toBe(1);

    // Logging out the cookie session automatically removes its registered device (TOKEN_A)
    const logoutRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: testApp.cookie },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(testApp.context.nativePush.count()).toBe(0);
  });

  it('delivers direct APNs over stubbed HTTP/2 with JWT, headers, and prunes 410 / BadDeviceToken', async () => {
    const { privatePem } = generateTestApnsKeyPair();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-apns-test-'));
    const keyPath = path.join(tempDir, 'AuthKey_TEST123456.p8');
    fs.writeFileSync(keyPath, privatePem, { mode: 0o600 });

    const requests: ApnsHttp2Request[] = [];
    const sendStub = vi.fn(async (req: ApnsHttp2Request) => {
      requests.push(req);
      if (req.path.endsWith(VALID_TOKEN_A_LOWER)) {
        return { status: 410, reason: 'Unregistered' };
      }
      if (req.path.endsWith(VALID_TOKEN_B)) {
        return { status: 400, reason: 'BadDeviceToken' };
      }
      return { status: 200 };
    });

    testApp = await createTestApp(
      {
        POCKETAGENT_APNS_KEY_PATH: keyPath,
        POCKETAGENT_APNS_KEY_ID: 'TEST123456',
        POCKETAGENT_APNS_TEAM_ID: 'TEAM654321',
        POCKETAGENT_APNS_BUNDLE_ID: DEFAULT_IOS_BUNDLE_ID,
      },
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
      { nativePushOptions: { apnsHttp2Send: sendStub } },
    );

    const tokenC = '0123456789abcdef'.repeat(4);
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'sandbox',
      bundleId: 'com.spoofed.other', // Direct mode must pin operator's `apns-topic`.
    });
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_B,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: tokenC,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });

    const result = await testApp.context.push.send({
      title: 'PocketAgent — approval needed',
      body: 'Secret session title with sudo rm -rf /',
      url: '/#/s/sess-1',
      tag: 'approval-sess-1',
      approvalId: 'req-77',
    });

    expect(result).toEqual({ sent: 1, pruned: 2 });
    expect(requests).toHaveLength(3);

    const sandboxReq = requests.find((r) => r.path === `/3/device/${VALID_TOKEN_A_LOWER}`)!;
    expect(sandboxReq.origin).toBe(APNS_SANDBOX_ORIGIN);
    expect(sandboxReq.headers['apns-topic']).toBe(DEFAULT_IOS_BUNDLE_ID);
    expect(sandboxReq.headers['apns-push-type']).toBe('alert');
    expect(sandboxReq.headers['apns-priority']).toBe('10');
    expect(sandboxReq.headers.authorization).toMatch(/^bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(sandboxReq.body).not.toContain('sudo rm -rf');

    const prodReq = requests.find((r) => r.path === `/3/device/${tokenC}`)!;
    expect(prodReq.origin).toBe(APNS_PRODUCTION_ORIGIN);
    const parsedBody = JSON.parse(prodReq.body) as Record<string, unknown>;
    expect(parsedBody).toMatchObject({
      kind: 'approval',
      url: '/#/s/sess-1',
      serverId: testApp.context.nativePush.getServerId(),
      sessionId: 'sess-1',
      approvalId: 'req-77',
      aps: {
        category: APNS_APPROVAL_CATEGORY,
        'interruption-level': 'time-sensitive',
      },
    });

    // Only tokenC survives pruning.
    expect(testApp.context.nativePush.list().map((d) => d.deviceToken)).toEqual([tokenC]);

    // APNs key path/secrets are never exposed in GET /api/settings.
    const settingsRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: { cookie: testApp.cookie },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.body).not.toContain('AuthKey_TEST123456');
    expect(settingsRes.body).not.toContain('TEAM654321');
    expect(settingsRes.body).not.toContain(privatePem.slice(0, 30));
  });

  it('forwards minimal envelopes in relay mode and keeps tokens on transient 5xx', async () => {
    const relayCalls: { url: string; body: unknown }[] = [];
    const relayFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      relayCalls.push({ url: url.toString(), body: parsed });
      if (parsed.deviceToken === VALID_TOKEN_A_LOWER) {
        return new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410 });
      }
      return new Response(JSON.stringify({ reason: 'InternalServerError' }), { status: 500 });
    }) as unknown as typeof fetch;

    testApp = await createTestApp(
      { POCKETAGENT_APNS_RELAY_URL: 'https://relay.pocketagent.example/v1/apns' },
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
      { nativePushOptions: { fetchImpl: relayFetch } },
    );

    expect(testApp.context.nativePush.mode()).toBe('relay');
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_B,
      environment: 'sandbox',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });

    const result = await testApp.context.push.send({
      title: 'Build failed · secret-repo',
      body: 'branch with private prompt',
      url: '/#/s/sess-2',
      tag: 'ci-9',
    });
    expect(result).toEqual({ sent: 0, pruned: 1 });
    expect(relayCalls).toHaveLength(2);
    for (const call of relayCalls) {
      expect(call.url).toBe('https://relay.pocketagent.example/v1/apns');
      const parsed = NativePushRelayEnvelope.parse(call.body);
      expect(parsed.serverId).toBe(testApp.context.nativePush.getServerId());
      expect(parsed.payload.serverId).toBe(testApp.context.nativePush.getServerId());
      expect(JSON.stringify(call.body)).not.toContain('secret-repo');
      expect(JSON.stringify(call.body)).not.toContain('private prompt');
    }
    // 410 pruned, 500 kept.
    expect(testApp.context.nativePush.list().map((d) => d.deviceToken)).toEqual([VALID_TOKEN_B]);
  });

  it('resolves pending structured session permissions over HTTP and rejects MCP / AskUserQuestion', async () => {
    testApp = await createTestApp();
    const session = await testApp.context.sessions.create({
      agent: 'claude',
      cwd: testApp.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'Approval HTTP test',
    });

    let resolvedDecision: unknown = null;
    (session as unknown as { pending: Map<string, unknown> }).pending.set('perm-1', {
      event: {
        kind: 'permission_request',
        id: 'perm-1',
        toolName: 'Bash',
        displayName: 'Bash',
        filePath: null,
        reason: null,
        description: 'echo hi',
        canAllowForSession: true,
        questions: null,
      },
      resolve: (val: unknown) => {
        resolvedDecision = val;
      },
    });
    (session as unknown as { pending: Map<string, unknown> }).pending.set('perm-q', {
      event: {
        kind: 'permission_request',
        id: 'perm-q',
        toolName: 'AskUserQuestion',
        displayName: null,
        filePath: null,
        reason: null,
        description: 'Pick one',
        canAllowForSession: false,
        questions: [{ question: 'Pick?', header: 'Q', options: [{ label: 'A', description: 'a' }], multiSelect: false }],
      },
      resolve: () => {},
    });

    // MCP principal cannot resolve permissions -> 403
    const internalApi = (
      testApp.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpDeny = await internalApi.request(
      { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
      'POST',
      `/api/sessions/${session.id}/permissions/perm-1`,
      { decision: 'allow' },
    );
    expect(mcpDeny.status).toBe(403);
    expect(resolvedDecision).toBeNull();

    // AskUserQuestion returns 409 so client opens in-app UI
    const qRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/permissions/perm-q`,
      headers: { cookie: testApp.cookie },
      payload: { decision: 'allow' },
    });
    expect(qRes.statusCode).toBe(409);

    // Cookie session resolves perm-1
    const okRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/permissions/perm-1`,
      headers: { cookie: testApp.cookie },
      payload: { decision: 'allow' },
    });
    expect(okRes.statusCode).toBe(200);
    expect(resolvedDecision).not.toBeNull();

    // Second resolve returns 404 (no longer pending)
    const againRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/permissions/perm-1`,
      headers: { cookie: testApp.cookie },
      payload: { decision: 'deny' },
    });
    expect(againRes.statusCode).toBe(404);
  });

  it('lists pending structured session permissions over GET /api/sessions/:id/permissions with cookie auth and rejects MCP/unauthenticated/unknown', async () => {
    testApp = await createTestApp();
    const session = await testApp.context.sessions.create({
      agent: 'claude',
      cwd: testApp.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'Pending permissions read test',
    });

    (session as unknown as { pending: Map<string, unknown> }).pending.set('perm-read-1', {
      event: {
        kind: 'permission_request',
        id: 'perm-read-1',
        toolName: 'Bash',
        input: { command: 'git status && pnpm test' },
        title: 'Run shell command',
        displayName: 'Bash',
        filePath: null,
        reason: 'Verify test suite',
        canAllowForSession: true,
        questions: null,
      },
      resolve: () => {},
    });

    // Unauthenticated caller -> 401
    const unauthRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/permissions`,
    });
    expect(unauthRes.statusCode).toBe(401);

    // MCP principal -> 403
    const internalApi = (
      testApp.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpRes = await internalApi.request(
      { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
      'GET',
      `/api/sessions/${session.id}/permissions`,
    );
    expect(mcpRes.status).toBe(403);

    // Unknown session -> 404
    const missingRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/nonexistent-session/permissions',
      headers: { cookie: testApp.cookie },
    });
    expect(missingRes.statusCode).toBe(404);

    // Cookie session receives validated permissions list with Cache-Control: no-store
    const okRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/permissions`,
      headers: { cookie: testApp.cookie },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.headers['cache-control']).toBe('no-store');
    const body = okRes.json() as { permissions: Array<{ id: string; toolName: string; input: Record<string, unknown> }> };
    expect(body.permissions).toHaveLength(1);
    expect(body.permissions[0]).toMatchObject({
      kind: 'permission_request',
      id: 'perm-read-1',
      toolName: 'Bash',
      input: { command: 'git status && pnpm test' },
      canAllowForSession: true,
      questions: null,
    });
  });

  it('hardens client-supplied relayUrl at send time (DNS resolution, private IPs, redirects) while preserving operator env relay behavior', async () => {
    const blockedAddresses = [
      '127.0.0.1',
      '10.0.0.5',
      '169.254.169.254',
      '100.64.0.1',
      '172.16.0.1',
      '192.168.1.2',
      'fc00::1',
      'fe80::1',
      '::1',
      '::ffff:127.0.0.1',
    ];
    for (const addr of blockedAddresses) {
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
      const dnsSpy = vi.fn(async () => [
        { address: '93.184.216.34', family: 4 },
        { address: addr, family: addr.includes(':') ? 6 : 4 },
      ]);
      const app = await createTestApp(
        {},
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
        { nativePushOptions: { fetchImpl: fetchSpy, dnsLookup: dnsSpy } },
      );
      try {
        app.context.nativePush.register({
          platform: 'ios',
          deviceToken: VALID_TOKEN_A,
          environment: 'production',
          bundleId: DEFAULT_IOS_BUNDLE_ID,
          relayUrl: 'https://relay.example.com/apns',
        });
        const res = await app.context.push.send({
          title: 'PocketAgent — turn complete',
          body: 'done',
          url: '/#/s/1',
          tag: 'turn-complete-1',
        });
        expect(res, addr).toEqual({ sent: 0, pruned: 0 });
        expect(fetchSpy, addr).not.toHaveBeenCalled();
        expect(dnsSpy, addr).toHaveBeenCalledWith('relay.example.com', { all: true, verbatim: true });
        expect(app.context.nativePush.count(), addr).toBe(1);
      } finally {
        await app.cleanup();
      }
    }

    // Trailing-dot hostname persisted in DB is also refused at send time.
    const trailingFetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const trailingDns = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    testApp = await createTestApp(
      {},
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
      { nativePushOptions: { fetchImpl: trailingFetch, dnsLookup: trailingDns } },
    );
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
      relayUrl: 'https://localhost./apns',
    });
    expect(
      await testApp.context.push.send({ title: 'T', body: 'B', url: '/' }),
    ).toEqual({ sent: 0, pruned: 0 });
    expect(trailingFetch).not.toHaveBeenCalled();
    expect(trailingDns).not.toHaveBeenCalled();

    // Public IP resolution succeeds and passes `redirect: 'error'`; 302 redirects are refused.
    const seenInits: (RequestInit | undefined)[] = [];
    const okThenRedirectFetch = vi
      .fn(async (_url: string | URL | Request, init?: RequestInit) => {
        seenInits.push(init);
        if (seenInits.length === 1) return new Response('{}', { status: 200 });
        return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/evil' } });
      }) as unknown as typeof fetch;
    await testApp.cleanup();
    testApp = await createTestApp(
      {},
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
      {
        nativePushOptions: {
          fetchImpl: okThenRedirectFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        },
      },
    );
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
      relayUrl: 'https://relay.example.com/apns',
    });
    expect(await testApp.context.push.send({ title: 'T', body: 'B', url: '/' })).toEqual({ sent: 1, pruned: 0 });
    expect(seenInits[0]?.redirect).toBe('error');
    expect(await testApp.context.push.send({ title: 'T', body: 'B', url: '/' })).toEqual({ sent: 0, pruned: 0 });
    expect(seenInits[1]?.redirect).toBe('error');
    expect(testApp.context.nativePush.count()).toBe(1);

    // Operator-configured POCKETAGENT_APNS_RELAY_URL keeps private-network reachability (no DNS block),
    // while still refusing redirects.
    const opInits: (RequestInit | undefined)[] = [];
    const opDns = vi.fn(async () => [{ address: '10.0.0.99', family: 4 }]);
    const opFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      opInits.push(init);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    await testApp.cleanup();
    testApp = await createTestApp(
      { POCKETAGENT_APNS_RELAY_URL: 'https://internal-relay.local/apns' },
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
      { nativePushOptions: { fetchImpl: opFetch, dnsLookup: opDns } },
    );
    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });
    expect(await testApp.context.push.send({ title: 'T', body: 'B', url: '/' })).toEqual({ sent: 1, pruned: 0 });
    expect(opDns).not.toHaveBeenCalled();
    expect(opInits[0]?.redirect).toBe('error');
  });

  it('throws ApnsConfigError when POCKETAGENT_APNS_KEY_PATH points to a missing file', () => {
    const fakeDb = { prepare: () => ({ run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }) };
    expect(
      () =>
        new NativePushService(fakeDb, {
          direct: {
            keyPath: '/nonexistent/path/AuthKey.p8',
            keyId: 'TEST123456',
            teamId: 'TEAM654321',
            bundleId: DEFAULT_IOS_BUNDLE_ID,
          },
          relayUrl: null,
          bundleId: DEFAULT_IOS_BUNDLE_ID,
        }),
    ).toThrow(ApnsConfigError);
  });
});

function generateTestFcmServiceAccountJson(projectId = 'pocketagent-demo-1'): {
  json: string;
  publicKey: crypto.KeyObject;
} {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    json: JSON.stringify({
      type: 'service_account',
      project_id: projectId,
      private_key_id: 'fcmkey123',
      private_key: privatePem,
      client_email: `fcm-sender@${projectId}.iam.gserviceaccount.com`,
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
    publicKey,
  };
}

describe('PA-371: Android push (FCM HTTP v1, UnifiedPush/ntfy relay, pluggable sender)', () => {
  let testApp: TestApp | undefined;
  let tempDir: string | undefined;

  const FCM_TOKEN_A = 'cAb12_34-56:APA91bF9xYzAbCdEfGhIjKlMnOpQrStUvWx';
  const FCM_TOKEN_B = 'zXy98_76-54:APA91bG0aBcDeFgHiJkLmNoPqRsTuVwXyZa';

  afterEach(async () => {
    await testApp?.cleanup();
    testApp = undefined;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('validates boot-time Android FCM and relay env config and signs RS256 OAuth2 JWTs', async () => {
    expect(parseAndroidPushEnvConfig({}, 'POCKETAGENT_')).toBeNull();

    const { json: saJson, publicKey } = generateTestFcmServiceAccountJson('pa-android-prod');
    const fcmCfg = parseAndroidPushEnvConfig(
      { POCKETAGENT_FCM_SERVICE_ACCOUNT_JSON: saJson },
      'POCKETAGENT_',
    );
    expect(fcmCfg?.fcm?.serviceAccountJson).toBe(saJson);
    expect(fcmCfg?.packageId).toBe(DEFAULT_ANDROID_PACKAGE_ID);

    // Rejects mutually exclusive path+json, orphan projectId, non-HTTPS relay, orphan relay token.
    expect(() =>
      parseAndroidPushEnvConfig(
        {
          POCKETAGENT_FCM_SERVICE_ACCOUNT_PATH: '/run/secrets/fcm.json',
          POCKETAGENT_FCM_SERVICE_ACCOUNT_JSON: saJson,
        },
        'POCKETAGENT_',
      ),
    ).toThrow(AndroidPushConfigError);
    expect(() =>
      parseAndroidPushEnvConfig({ POCKETAGENT_FCM_PROJECT_ID: 'pa-only' }, 'POCKETAGENT_'),
    ).toThrow(AndroidPushConfigError);
    expect(() =>
      parseAndroidPushEnvConfig(
        { POCKETAGENT_ANDROID_PUSH_RELAY_URL: 'http://insecure.example.com/up' },
        'POCKETAGENT_',
      ),
    ).toThrow(AndroidPushConfigError);
    expect(() =>
      parseAndroidPushEnvConfig(
        { POCKETAGENT_ANDROID_PUSH_RELAY_TOKEN: 'secret-token-without-url' },
        'POCKETAGENT_',
      ),
    ).toThrow(AndroidPushConfigError);
    expect(() =>
      makeConfig({ POCKETAGENT_ANDROID_PUSH_RELAY_URL: 'http://bad.example.com/relay' }),
    ).toThrow(ConfigError);

    // Service-account parser validates RSA key and rejects EC / malformed JSON without leaking secrets.
    const { privateKey: ecKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    expect(() =>
      parseFcmServiceAccountJson(
        JSON.stringify({
          project_id: 'pa-android-prod',
          client_email: 'fcm@pa-android-prod.iam.gserviceaccount.com',
          private_key: ecKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        }),
      ),
    ).toThrow(AndroidPushConfigError);

    // RS256 JWT assertion verifies with the service-account public key and caches access token.
    const parsedSa = parseFcmServiceAccountJson(saJson);
    let nowMs = 1_750_000_000_000;
    const tokenCalls: string[] = [];
    const tokenFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const assertion = form.get('assertion') ?? '';
      tokenCalls.push(assertion);
      const parts = assertion.split('.');
      expect(parts).toHaveLength(3);
      const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
        alg: string;
        kid: string;
      };
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
        iss: string;
        scope: string;
        aud: string;
      };
      expect(header).toMatchObject({ alg: 'RS256', kid: 'fcmkey123' });
      expect(claims.iss).toBe(parsedSa.clientEmail);
      expect(claims.scope).toBe(FCM_MESSAGING_SCOPE);
      expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
      const ok = crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
        publicKey,
        Buffer.from(parts[2]!, 'base64url'),
      );
      expect(ok).toBe(true);
      return new Response(
        JSON.stringify({ access_token: `ya29.tok-${tokenCalls.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new FcmAccessTokenProvider(parsedSa, tokenFetch, () => nowMs);
    expect(await provider.getAccessToken()).toBe('ya29.tok-1');
    nowMs += 3600 * 1000 - FCM_TOKEN_REFRESH_MARGIN_MS - 10_000;
    expect(await provider.getAccessToken()).toBe('ya29.tok-1');
    expect(tokenCalls).toHaveLength(1);

    nowMs += 20_000;
    expect(await provider.getAccessToken()).toBe('ya29.tok-2');
    expect(tokenCalls).toHaveLength(2);
  });

  it('enforces generic-only privacy sanitization on Android push payloads across all kinds', () => {
    const secrets = [
      'sudo rm -rf /var/lib/prod-db',
      'sk-secret-key-999999',
      'feature/confidential-payroll',
      '/home/alice/.ssh/id_ed25519',
    ];
    const approval = buildAndroidPushNotification(
      {
        title: `Approval needed: ${secrets[0]}`,
        body: `Run ${secrets[0]} using ${secrets[1]} on ${secrets[3]}`,
        url: '/#/h/dev01/s/sess-88',
        tag: 'approval-sess-88',
        approvalId: 'perm-55',
      },
      { serverId: 'srv_abcdef0123456789' },
    );
    expect(approval.priority).toBe('high');
    expect(approval.payload).toMatchObject({
      title: 'Approval needed',
      body: 'Open PocketAgent to allow or deny.',
      url: '/#/h/dev01/s/sess-88',
      kind: 'approval',
      channelId: ANDROID_PUSH_CHANNEL_APPROVALS,
      serverId: 'srv_abcdef0123456789',
      hostId: 'dev01',
      sessionId: 'sess-88',
      approvalId: 'perm-55',
    });
    const ci = buildAndroidPushNotification({
      title: `Build failed · ${secrets[2]}`,
      body: secrets[1]!,
      url: '/#/breakout/notes/v1/private.md?token=abc',
      tag: 'ci-watch-9',
    });
    expect(ci.priority).toBe('normal');
    expect(ci.payload.channelId).toBe(ANDROID_PUSH_CHANNEL_CI);
    expect(ci.payload.url).toBe('/');
    expect(ci.payload.approvalId).toBeUndefined();

    const combined = JSON.stringify({ approval, ci });
    for (const secret of secrets) {
      expect(combined).not.toContain(secret);
    }
  });

  it('delivers FCM HTTP v1 pushes, preserves case-sensitive Android tokens, prunes UNREGISTERED, and clears on logout', async () => {
    const { json: saJson } = generateTestFcmServiceAccountJson('pa-fcm-server');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-fcm-test-'));
    const saPath = path.join(tempDir, 'fcm-sa.json');
    fs.writeFileSync(saPath, saJson, { mode: 0o600 });

    const fcmRequests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fcmFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = url.toString();
      if (urlStr === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.fcm-test-bearer', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        message: { token: string; data: Record<string, string>; android: Record<string, string> };
      };
      const headers = new Headers(init?.headers);
      fcmRequests.push({ url: urlStr, auth: headers.get('authorization'), body: parsed });
      if (parsed.message.token === FCM_TOKEN_B) {
        return new Response(
          JSON.stringify({
            error: {
              code: 404,
              message: 'Requested entity was not found.',
              status: 'NOT_FOUND',
              details: [
                {
                  '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                  errorCode: 'UNREGISTERED',
                },
              ],
            },
          }),
          { status: 404 },
        );
      }
      return new Response(JSON.stringify({ name: 'projects/pa-fcm-server/messages/1' }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    testApp = await createTestApp(
      { POCKETAGENT_FCM_SERVICE_ACCOUNT_PATH: saPath },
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
      { nativePushOptions: { fetchImpl: fcmFetch } },
    );

    expect(testApp.context.nativePush.mode()).toBe('direct');

    // Register Android devices over HTTP cookie session (case-sensitive tokens preserved!)
    const regA = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/register',
      headers: { cookie: testApp.cookie },
      payload: {
        platform: 'android',
        deviceToken: FCM_TOKEN_A,
        environment: 'production',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      },
    });
    expect(regA.statusCode).toBe(200);
    expect(testApp.context.nativePush.get('android', FCM_TOKEN_A)?.deviceToken).toBe(FCM_TOKEN_A);
    expect(testApp.context.nativePush.get('android', FCM_TOKEN_A.toLowerCase())).toBeNull();

    const regB = await testApp.app.inject({
      method: 'POST',
      url: '/api/push/native/register',
      headers: { cookie: testApp.cookie },
      payload: {
        platform: 'android',
        deviceToken: FCM_TOKEN_B,
        environment: 'production',
        bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      },
    });
    expect(regB.statusCode).toBe(200);
    expect(testApp.context.nativePush.count()).toBe(2);

    const res = await testApp.context.push.send({
      title: 'PocketAgent — approval needed',
      body: 'Secret command: cat ~/.ssh/id_rsa',
      url: '/#/s/sess-android-1',
      tag: 'approval-sess-android-1',
      approvalId: 'perm-android-9',
    });
    expect(res).toEqual({ sent: 1, pruned: 1 });
    expect(fcmRequests).toHaveLength(2);
    expect(fcmRequests[0]!.url).toBe('https://fcm.googleapis.com/v1/projects/pa-fcm-server/messages:send');
    expect(fcmRequests[0]!.auth).toBe('Bearer ya29.fcm-test-bearer');

    const sentMsg = fcmRequests.find((r) => (r.body.message as { token: string }).token === FCM_TOKEN_A)!;
    const msgObj = sentMsg.body.message as {
      token: string;
      data: Record<string, string>;
      android: Record<string, string>;
    };
    expect(msgObj.android.priority).toBe('HIGH');
    expect(msgObj.data).toMatchObject({
      title: 'Approval needed',
      body: 'Open PocketAgent to allow or deny.',
      url: '/#/s/sess-android-1',
      kind: 'approval',
      channelId: ANDROID_PUSH_CHANNEL_APPROVALS,
      serverId: testApp.context.nativePush.getServerId(),
      sessionId: 'sess-android-1',
      approvalId: 'perm-android-9',
    });
    expect(JSON.stringify(sentMsg.body)).not.toContain('id_rsa');

    // UNREGISTERED FCM_TOKEN_B pruned; FCM_TOKEN_A survives until logout.
    expect(testApp.context.nativePush.list().map((d) => d.deviceToken)).toEqual([FCM_TOKEN_A]);

    // FCM service-account credentials are never exposed in GET /api/settings.
    const settingsRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: { cookie: testApp.cookie },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.body).not.toContain('fcm-sa.json');
    expect(settingsRes.body).not.toContain('fcmkey123');
    expect(settingsRes.body).not.toContain('pa-fcm-server');

    // Logout removes the session's Android device automatically.
    const logoutRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: testApp.cookie },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(testApp.context.nativePush.count()).toBe(0);
  });

  it('delivers Android UnifiedPush/ntfy webhook relay with DNS SSRF guard and supports pluggable custom AndroidPushSender alongside APNs', async () => {
    const relayCalls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const relayFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      relayCalls.push({
        url: url.toString(),
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    // 1. Per-device UnifiedPush relayUrl with SSRF guard: private DNS resolution blocked, public succeeds.
    testApp = await createTestApp(
      {},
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
      {
        nativePushOptions: {
          fetchImpl: relayFetch,
          dnsLookup: async (host) =>
            host === 'evil-private.example'
              ? [{ address: '10.0.0.5', family: 4 }]
              : [{ address: '93.184.216.34', family: 4 }],
        },
      },
    );
    testApp.context.nativePush.register({
      platform: 'android',
      deviceToken: FCM_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      relayUrl: 'https://ntfy.example.com/up-topic-1',
    });
    testApp.context.nativePush.register({
      platform: 'android',
      deviceToken: FCM_TOKEN_B,
      environment: 'production',
      bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      relayUrl: 'https://evil-private.example/up-topic-2',
    });

    const relayRes = await testApp.context.push.send({
      title: 'PocketAgent — turn complete',
      body: 'Secret diff summary',
      url: '/#/s/sess-up-1',
      tag: 'turn-complete-sess-up-1',
    });
    expect(relayRes).toEqual({ sent: 1, pruned: 0 });
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]!.url).toBe('https://ntfy.example.com/up-topic-1');
    expect(relayCalls[0]!.auth).toBeNull();
    const parsedEnvelope = NativePushAndroidRelayEnvelope.parse(relayCalls[0]!.body);
    expect(parsedEnvelope.deviceToken).toBe(FCM_TOKEN_A);
    expect(JSON.stringify(parsedEnvelope)).not.toContain('Secret diff summary');

    // 2. Mixed iOS APNs + pluggable AndroidPushSender fan-out sharing `native_push_devices`.
    await testApp.cleanup();
    const apnsSent: ApnsHttp2Request[] = [];
    const customAndroidSent: Array<{ token: string; approvalId?: string }> = [];
    const customSender: AndroidPushSender = {
      mode: 'direct',
      async send(device, notification) {
        customAndroidSent.push({
          token: device.deviceToken,
          ...(notification.payload.approvalId ? { approvalId: notification.payload.approvalId } : {}),
        });
        return { status: 200 };
      },
    };
    const { privatePem } = generateTestApnsKeyPair();
    testApp = await createTestApp(
      {
        POCKETAGENT_APNS_KEY_PATH: '/unused-via-privateKeyPem.p8',
        POCKETAGENT_APNS_KEY_ID: 'TEST123456',
        POCKETAGENT_APNS_TEAM_ID: 'TEAM654321',
      },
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
      {
        nativePushOptions: {
          privateKeyPem: privatePem,
          apnsHttp2Send: async (req) => {
            apnsSent.push(req);
            return { status: 200 };
          },
          androidSender: customSender,
        },
      },
    );

    testApp.context.nativePush.register({
      platform: 'ios',
      deviceToken: VALID_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_IOS_BUNDLE_ID,
    });
    testApp.context.nativePush.register({
      platform: 'android',
      deviceToken: FCM_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_ANDROID_PACKAGE_ID,
    });

    const mixedRes = await testApp.context.push.send({
      title: 'PocketAgent — approval needed',
      body: 'Deploy secret key',
      url: '/#/s/sess-mixed',
      tag: 'approval-sess-mixed',
      approvalId: 'perm-mixed-1',
    });
    expect(mixedRes).toEqual({ sent: 2, pruned: 0 });
    expect(apnsSent).toHaveLength(1);
    expect(customAndroidSent).toEqual([{ token: FCM_TOKEN_A, approvalId: 'perm-mixed-1' }]);
  });

  it('PA-371 review fix: routes UnifiedPush relayUrl devices to relay sender (never FCM) when both FCM and relay are configured, without pruning them', async () => {
    const db = openDatabase(':memory:');
    const { json: saJson } = generateTestFcmServiceAccountJson('pa-both-senders');
    const unifiedPushToken = 'up_7f8e9d0c1b2a3f4e5d6c7b8a9f0e1d2c3b4a5f6e';
    const unifiedPushEndpoint = 'https://ntfy.example.com/up-pocketagent-device?up=1';
    const operatorRelayUrl = 'https://operator-relay.example.com/android-push';

    const fcmTokensSeen: string[] = [];
    const relayCalls: Array<{ url: string; auth: string | null; deviceToken: string; payload: unknown }> = [];

    const stubFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = url.toString();
      if (urlStr === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.both-test', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.startsWith('https://fcm.googleapis.com/')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { message: { token: string } };
        fcmTokensSeen.push(parsed.message.token);
        // Real FCM rejects non-FCM UnifiedPush tokens with 404 UNREGISTERED.
        if (parsed.message.token === unifiedPushToken) {
          return new Response(
            JSON.stringify({
              error: {
                code: 404,
                status: 'NOT_FOUND',
                details: [{ errorCode: 'UNREGISTERED' }],
              },
            }),
            { status: 404 },
          );
        }
        return new Response(JSON.stringify({ name: 'projects/pa-both-senders/messages/1' }), {
          status: 200,
        });
      }
      const headers = new Headers(init?.headers);
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { deviceToken: string; payload: unknown };
      relayCalls.push({
        url: urlStr,
        auth: headers.get('authorization'),
        deviceToken: parsed.deviceToken,
        payload: parsed.payload,
      });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const service = new NativePushService(db, null, {
      androidPush: {
        fcm: {
          serviceAccountPath: null,
          serviceAccountJson: saJson,
          projectIdOverride: null,
        },
        relayUrl: operatorRelayUrl,
        relayAuthToken: 'operator-secret-bearer',
        packageId: DEFAULT_ANDROID_PACKAGE_ID,
      },
      fetchImpl: stubFetch,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // Register one direct FCM device (no relayUrl) and one UnifiedPush device (with relayUrl).
    service.register({
      platform: 'android',
      deviceToken: FCM_TOKEN_A,
      environment: 'production',
      bundleId: DEFAULT_ANDROID_PACKAGE_ID,
    });
    service.register({
      platform: 'android',
      deviceToken: unifiedPushToken,
      environment: 'production',
      bundleId: DEFAULT_ANDROID_PACKAGE_ID,
      relayUrl: unifiedPushEndpoint,
    });

    const result = await service.send({
      title: 'PocketAgent — approval needed',
      body: 'Secret command: rm -rf /prod',
      url: '/#/s/sess-both-1',
      tag: 'approval-sess-both-1',
      approvalId: 'perm-both-1',
    });

    expect(result).toEqual({ sent: 2, pruned: 0 });
    // FCM saw ONLY the FCM token, never the UnifiedPush token.
    expect(fcmTokensSeen).toEqual([FCM_TOKEN_A]);
    // UnifiedPush device routed directly to its registered endpoint WITHOUT leaking operator bearer auth.
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]).toMatchObject({
      url: unifiedPushEndpoint,
      auth: null,
      deviceToken: unifiedPushToken,
    });
    expect(JSON.stringify(relayCalls[0]!.payload)).not.toContain('rm -rf');
    // Both devices survive — UnifiedPush device was NOT pruned!
    expect(service.list().map((d) => d.deviceToken).sort()).toEqual(
      [FCM_TOKEN_A, unifiedPushToken].sort(),
    );

    service.close();
    db.close();
  });
});

describe('PA-429: macOS PaidRelease APNs topic support alongside iOS', () => {
  let tempDir: string | undefined;
  let testApp: TestApp | undefined;

  afterEach(async () => {
    await testApp?.cleanup();
    testApp = undefined;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('defaults macosBundleId to <bundleId>.macos, allows custom override, and rejects invalid bundle IDs', () => {
    const defaultCfg = parseApnsEnvConfig(
      {
        POCKETAGENT_APNS_KEY_PATH: '/tmp/AuthKey.p8',
        POCKETAGENT_APNS_KEY_ID: 'TEST123456',
        POCKETAGENT_APNS_TEAM_ID: 'TEAM654321',
      },
      'POCKETAGENT_APNS_',
    );
    expect(defaultCfg?.bundleId).toBe(DEFAULT_IOS_BUNDLE_ID);
    expect(defaultCfg?.macosBundleId).toBe(DEFAULT_MACOS_BUNDLE_ID);
    expect(defaultCfg?.direct?.allowedBundleIds).toEqual([
      DEFAULT_IOS_BUNDLE_ID,
      DEFAULT_MACOS_BUNDLE_ID,
    ]);

    const customCfg = parseApnsEnvConfig(
      {
        POCKETAGENT_APNS_KEY_PATH: '/tmp/AuthKey.p8',
        POCKETAGENT_APNS_KEY_ID: 'TEST123456',
        POCKETAGENT_APNS_TEAM_ID: 'TEAM654321',
        POCKETAGENT_APNS_BUNDLE_ID: 'com.acme.pocketagent',
        POCKETAGENT_APNS_MACOS_BUNDLE_ID: 'com.acme.pocketagent.desktop',
      },
      'POCKETAGENT_APNS_',
    );
    expect(customCfg?.direct?.allowedBundleIds).toEqual([
      'com.acme.pocketagent',
      'com.acme.pocketagent.desktop',
    ]);
    expect(resolveDirectApnsTopic('com.acme.pocketagent.desktop', customCfg!.direct!)).toBe(
      'com.acme.pocketagent.desktop',
    );
    expect(resolveDirectApnsTopic('com.spoofed.other', customCfg!.direct!)).toBe(
      'com.acme.pocketagent',
    );

    expect(() =>
      parseApnsEnvConfig(
        {
          POCKETAGENT_APNS_KEY_PATH: '/tmp/AuthKey.p8',
          POCKETAGENT_APNS_KEY_ID: 'TEST123456',
          POCKETAGENT_APNS_TEAM_ID: 'TEAM654321',
          POCKETAGENT_APNS_MACOS_BUNDLE_ID: 'bad bundle id!',
        },
        'POCKETAGENT_APNS_',
      ),
    ).toThrow(ApnsConfigError);
  });

  it('delivers iOS and macOS APNs topics simultaneously under one .p8 key while pinning spoofed topics', async () => {
    const { privatePem } = generateTestApnsKeyPair();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-macos-apns-test-'));
    const keyPath = path.join(tempDir, 'AuthKey_MAC1234567.p8');
    fs.writeFileSync(keyPath, privatePem, { mode: 0o600 });

    const requests: ApnsHttp2Request[] = [];
    const sendStub = vi.fn(async (req: ApnsHttp2Request) => {
      requests.push(req);
      return { status: 200 };
    });

    testApp = await createTestApp(
      {
        POCKETAGENT_APNS_KEY_PATH: keyPath,
        POCKETAGENT_APNS_KEY_ID: 'MAC1234567',
        POCKETAGENT_APNS_TEAM_ID: 'TEAM654321',
        POCKETAGENT_APNS_BUNDLE_ID: DEFAULT_IOS_BUNDLE_ID,
      },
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
      { nativePushOptions: { apnsHttp2Send: sendStub } },
    );

    const iosToken = '1122334455667788'.repeat(4);
    const macToken = 'aabbccddeeff0011'.repeat(4);
    const spoofedToken = 'deadbeefcafebabe'.repeat(4);

    // Register via existing POST /api/push/native/register (zero new endpoints)
    for (const body of [
      {
        platform: 'ios',
        deviceToken: iosToken,
        environment: 'production',
        bundleId: DEFAULT_IOS_BUNDLE_ID,
      },
      {
        platform: 'ios',
        deviceToken: macToken,
        environment: 'production',
        bundleId: DEFAULT_MACOS_BUNDLE_ID,
      },
      {
        platform: 'ios',
        deviceToken: spoofedToken,
        environment: 'production',
        bundleId: 'com.spoofed.other',
      },
    ]) {
      const regRes = await testApp.app.inject({
        method: 'POST',
        url: '/api/push/native/register',
        headers: { cookie: testApp.cookie },
        payload: body,
      });
      expect(regRes.statusCode).toBe(200);
    }

    const result = await testApp.context.push.send({
      title: 'PocketAgent — approval needed',
      body: 'NEVER-LEAK-SECRET-CMD',
      url: '/#/s/sess-mac-1',
      tag: 'approval-sess-mac-1',
      approvalId: 'req-mac-1',
    });

    expect(result).toEqual({ sent: 3, pruned: 0 });
    const iosReq = requests.find((r) => r.path === `/3/device/${iosToken}`)!;
    const macReq = requests.find((r) => r.path === `/3/device/${macToken}`)!;
    const spoofedReq = requests.find((r) => r.path === `/3/device/${spoofedToken}`)!;

    expect(iosReq.headers['apns-topic']).toBe(DEFAULT_IOS_BUNDLE_ID);
    expect(macReq.headers['apns-topic']).toBe(DEFAULT_MACOS_BUNDLE_ID);
    expect(spoofedReq.headers['apns-topic']).toBe(DEFAULT_IOS_BUNDLE_ID);
    expect(macReq.body).not.toContain('NEVER-LEAK-SECRET-CMD');

    const macParsed = JSON.parse(macReq.body) as Record<string, unknown>;
    expect(macParsed).toMatchObject({
      kind: 'approval',
      url: '/#/s/sess-mac-1',
      sessionId: 'sess-mac-1',
      approvalId: 'req-mac-1',
      aps: {
        category: APNS_APPROVAL_CATEGORY,
        'interruption-level': 'time-sensitive',
      },
    });
  });
});
