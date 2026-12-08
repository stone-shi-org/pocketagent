import { PassThrough } from 'node:stream';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PasskeyChallengeStore,
  isIpHostname,
  isSignCounterRegression,
  passkeyCredentialPrefix,
  resolveWebAuthnOriginContext,
} from '@pocketagent/node-kit';
import { AUTH_COOKIE_NAME } from '@pocketagent/protocol';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { createTestApp, makeConfig, makeWorkspace, TEST_TOKEN, type TestApp } from './helpers.js';
import { createFakePasskey } from './helpers-webauthn.js';

const HTTPS_ORIGIN = 'https://agents.local.shifamily.com';
const HTTPS_HOST = 'agents.local.shifamily.com';
const LOCALHOST_ORIGIN = 'http://localhost:8787';
const LOCALHOST_HOST = 'localhost:8787';
const PINNED_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

describe('node-kit WebAuthn helpers (PA-225)', () => {
  it('validates WebAuthn-eligible origins and refuses insecure HTTP or IP addresses', () => {
    expect(resolveWebAuthnOriginContext(HTTPS_ORIGIN, null, HTTPS_HOST)).toEqual({
      ok: true,
      origin: HTTPS_ORIGIN,
      rpId: 'agents.local.shifamily.com',
    });
    expect(resolveWebAuthnOriginContext(LOCALHOST_ORIGIN, null, LOCALHOST_HOST)).toEqual({
      ok: true,
      origin: LOCALHOST_ORIGIN,
      rpId: 'localhost',
    });
    expect(resolveWebAuthnOriginContext('http://dev.localhost:5173', null, 'dev.localhost:5173')).toEqual({
      ok: true,
      origin: 'http://dev.localhost:5173',
      rpId: 'dev.localhost',
    });

    // Missing Origin -> 403
    expect(resolveWebAuthnOriginContext(undefined, null, HTTPS_HOST)).toMatchObject({
      ok: false,
      status: 403,
      code: 'forbidden_origin',
    });
    // Cross-site Origin -> 403
    expect(resolveWebAuthnOriginContext('https://evil.example', null, HTTPS_HOST)).toMatchObject({
      ok: false,
      status: 403,
      code: 'forbidden_origin',
    });
    // Explicit allowlist honoured
    expect(resolveWebAuthnOriginContext(HTTPS_ORIGIN, [HTTPS_ORIGIN], 'internal:8787')).toEqual({
      ok: true,
      origin: HTTPS_ORIGIN,
      rpId: 'agents.local.shifamily.com',
    });
    // Plain HTTP on LAN IP, Tailscale IP, or non-localhost hostname -> 400 insecure_origin
    for (const [origin, host] of [
      ['http://192.168.1.25:8787', '192.168.1.25:8787'],
      ['http://100.64.0.12:8787', '100.64.0.12:8787'],
      ['http://dev01.local:8787', 'dev01.local:8787'],
      ['http://127.0.0.1:8787', '127.0.0.1:8787'],
      ['https://192.168.1.25', '192.168.1.25'],
      ['http://[::1]:8787', '[::1]:8787'],
    ]) {
      expect(resolveWebAuthnOriginContext(origin, null, host), origin).toMatchObject({
        ok: false,
        status: 400,
        code: 'insecure_origin',
      });
    }
    expect(isIpHostname('127.0.0.1')).toBe(true);
    expect(isIpHostname('[::1]')).toBe(true);
    expect(isIpHostname('localhost')).toBe(false);
    expect(isIpHostname('agents.local.shifamily.com')).toBe(false);
  });

  it('enforces W3C sign-counter regression rules (0->0 ok for synced passkeys, non-zero must increase)', () => {
    expect(isSignCounterRegression(0, 0)).toBe(false);
    expect(isSignCounterRegression(0, 1)).toBe(false);
    expect(isSignCounterRegression(1, 2)).toBe(false);
    expect(isSignCounterRegression(2, 2)).toBe(true);
    expect(isSignCounterRegression(5, 4)).toBe(true);
    expect(isSignCounterRegression(5, 0)).toBe(true);
  });

  it('enforces single-use, TTL, kind/origin/session binding, and capacity cap on challenges', () => {
    const store = new PasskeyChallengeStore({ ttlMs: 1_000, maxPending: 3 });

    // Single-use: second consume fails even with valid binding
    const issued = store.issue({
      kind: 'registration',
      expectedOrigin: HTTPS_ORIGIN,
      expectedRpId: HTTPS_HOST,
      sessionId: 'sess-1',
      now: 10_000,
    });
    expect(
      store.consume(
        issued.challengeId,
        { kind: 'registration', origin: HTTPS_ORIGIN, rpId: HTTPS_HOST, sessionId: 'sess-1' },
        10_500,
      ),
    ).toEqual({ ok: true, challenge: issued.challenge });
    expect(
      store.consume(
        issued.challengeId,
        { kind: 'registration', origin: HTTPS_ORIGIN, rpId: HTTPS_HOST, sessionId: 'sess-1' },
        10_500,
      ),
    ).toEqual({ ok: false, reason: 'unknown_or_used_challenge' });

    // Single-use even on failure (session mismatch consumes and discards it)
    const reg2 = store.issue({
      kind: 'registration',
      expectedOrigin: HTTPS_ORIGIN,
      expectedRpId: HTTPS_HOST,
      sessionId: 'sess-1',
      now: 10_000,
    });
    expect(
      store.consume(
        reg2.challengeId,
        { kind: 'registration', origin: HTTPS_ORIGIN, rpId: HTTPS_HOST, sessionId: 'sess-2' },
        10_100,
      ),
    ).toEqual({ ok: false, reason: 'session_mismatch' });
    expect(
      store.consume(
        reg2.challengeId,
        { kind: 'registration', origin: HTTPS_ORIGIN, rpId: HTTPS_HOST, sessionId: 'sess-1' },
        10_100,
      ),
    ).toEqual({ ok: false, reason: 'unknown_or_used_challenge' });

    // Expiry
    const exp = store.issue({
      kind: 'authentication',
      expectedOrigin: HTTPS_ORIGIN,
      expectedRpId: HTTPS_HOST,
      sessionId: null,
      now: 10_000,
    });
    expect(
      store.consume(
        exp.challengeId,
        { kind: 'authentication', origin: HTTPS_ORIGIN, rpId: HTTPS_HOST },
        11_000,
      ),
    ).toEqual({ ok: false, reason: 'expired_challenge' });

    // Bounded capacity evicts oldest
    const a = store.issue({ kind: 'authentication', expectedOrigin: HTTPS_ORIGIN, expectedRpId: HTTPS_HOST, sessionId: null, now: 20_000 });
    store.issue({ kind: 'authentication', expectedOrigin: HTTPS_ORIGIN, expectedRpId: HTTPS_HOST, sessionId: null, now: 20_001 });
    store.issue({ kind: 'authentication', expectedOrigin: HTTPS_ORIGIN, expectedRpId: HTTPS_HOST, sessionId: null, now: 20_002 });
    store.issue({ kind: 'authentication', expectedOrigin: HTTPS_ORIGIN, expectedRpId: HTTPS_HOST, sessionId: null, now: 20_003 });
    expect(store.size).toBe(3);
    expect(
      store.consume(a.challengeId, { kind: 'authentication', origin: HTTPS_ORIGIN, rpId: HTTPS_HOST }, 20_004),
    ).toEqual({ ok: false, reason: 'unknown_or_used_challenge' });
  });
});

describe('server passkey routes (PA-225)', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.cleanup();
    }
  });

  async function boot(opts?: {
    config?: Record<string, string>;
    passkeyChallengeTtlMs?: number;
    loggerStream?: NodeJS.WritableStream;
  }): Promise<TestApp> {
    const t = await createTestApp(
      { POCKETAGENT_EXTENSION_ID: PINNED_EXT_ID, ...(opts?.config ?? {}) },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts?.loggerStream,
      undefined,
      undefined,
      undefined,
      {
        ...(opts?.passkeyChallengeTtlMs === undefined
          ? {}
          : { passkeyChallengeTtlMs: opts.passkeyChallengeTtlMs }),
      },
    );
    apps.push(t);
    return t;
  }

  async function registerPasskey(
    t: TestApp,
    opts?: {
      label?: string;
      origin?: string;
      host?: string;
      cookie?: string;
      initialCounter?: number;
      be?: boolean;
      bs?: boolean;
    },
  ) {
    const origin = opts?.origin ?? HTTPS_ORIGIN;
    const host = opts?.host ?? HTTPS_HOST;
    const rpId = new URL(origin).hostname;
    const label = opts?.label ?? 'MacBook';
    const cookie = opts?.cookie ?? t.cookie;

    const startRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/start',
      headers: { cookie, origin, host },
      payload: { label },
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json() as {
      challengeId: string;
      options: { challenge: string; rp: { id: string } };
    };
    expect(started.options.rp.id).toBe(rpId);

    const fake = createFakePasskey({
      rpId,
      origin,
      ...(opts?.initialCounter === undefined ? {} : { initialCounter: opts.initialCounter }),
    });
    const attestation = fake.createRegistration({
      challenge: started.options.challenge,
      ...(opts?.be === undefined ? {} : { be: opts.be }),
      ...(opts?.bs === undefined ? {} : { bs: opts.bs }),
    });

    const verifyRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/verify',
      headers: { cookie, origin, host },
      payload: {
        challengeId: started.challengeId,
        label,
        response: attestation,
      },
    });
    expect(verifyRes.statusCode).toBe(201);
    const verified = verifyRes.json() as {
      passkey: {
        id: string;
        label: string;
        credentialIdPrefix: string;
        rpId: string;
        backedUp: boolean;
        lastUsedAt: number | null;
      };
    };
    return { fake, passkey: verified.passkey, started, attestation };
  }

  it('registers, logs in (standard & conditional), renames, and deletes a passkey while token login keeps working', async () => {
    const t = await boot();

    // Fresh install: no passkeys yet
    const meBefore = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { host: HTTPS_HOST },
    });
    expect(meBefore.statusCode).toBe(200);
    expect(meBefore.json()).toMatchObject({
      authenticated: false,
      hasPasskeys: false,
      hasPasskeysOtherHost: false,
    });

    const emptyStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/start',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {},
    });
    expect(emptyStart.statusCode).toBe(404);
    expect(emptyStart.json().error.code).toBe('no_passkeys');

    // Register a synced passkey (counter = 0)
    const { fake, passkey } = await registerPasskey(t, {
      label: 'iPhone',
      initialCounter: 0,
      be: true,
      bs: true,
    });
    expect(passkey.label).toBe('iPhone');
    expect(passkey.rpId).toBe(HTTPS_HOST);
    expect(passkey.credentialIdPrefix).toBe(passkeyCredentialPrefix(fake.credentialId));
    expect(passkey.backedUp).toBe(true);
    expect(passkey.lastUsedAt).toBeNull();

    // List omits raw public key and full credential ID
    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/auth/passkeys',
      headers: { cookie: t.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(fake.credentialId);
    expect(listRes.json().passkeys).toHaveLength(1);

    // /api/auth/me reflects hostname binding
    const meSameHost = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { host: HTTPS_HOST },
    });
    expect(meSameHost.json()).toMatchObject({
      authenticated: false,
      hasPasskeys: true,
      hasPasskeysOtherHost: false,
    });
    const meOtherHost = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { host: 'other.local.shifamily.com' },
    });
    expect(meOtherHost.json()).toMatchObject({
      authenticated: false,
      hasPasskeys: false,
      hasPasskeysOtherHost: true,
    });

    // Standard passkey login (button click)
    const loginStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/start',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { conditional: false },
    });
    expect(loginStart.statusCode).toBe(200);
    const loginOpts = loginStart.json() as {
      challengeId: string;
      options: { challenge: string; userVerification: string; allowCredentials: { id: string }[] };
    };
    expect(loginOpts.options.userVerification).toBe('required');
    expect(loginOpts.options.allowCredentials.map((c) => c.id)).toEqual([fake.credentialId]);

    const assertion = fake.createAssertion({ challenge: loginOpts.options.challenge, counter: 0, be: true, bs: true });
    const loginVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { challengeId: loginOpts.challengeId, response: assertion },
    });
    expect(loginVerify.statusCode).toBe(200);
    expect(loginVerify.json()).toMatchObject({ ok: true });
    const cookie = loginVerify.cookies[0];
    expect(cookie?.name).toBe(AUTH_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Strict');

    // Session issued by passkey reaches authenticated routes
    const sessionsRes = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: `${cookie!.name}=${cookie!.value}` },
    });
    expect(sessionsRes.statusCode).toBe(200);

    // Conditional UI login returns empty allowCredentials and succeeds for synced 0->0 passkey
    const condStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/start',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { conditional: true },
    });
    expect(condStart.statusCode).toBe(200);
    const condOpts = condStart.json() as {
      challengeId: string;
      options: { challenge: string; allowCredentials: unknown[] };
    };
    expect(condOpts.options.allowCredentials).toEqual([]);
    const condVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: condOpts.challengeId,
        response: fake.createAssertion({ challenge: condOpts.options.challenge, counter: 0, be: true, bs: true }),
      },
    });
    expect(condVerify.statusCode).toBe(200);

    // Master token login still works
    const tokenLogin = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    expect(tokenLogin.statusCode).toBe(200);

    // Rename passkey
    const renameRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/auth/passkeys/${passkey.id}`,
      headers: { cookie: t.cookie, origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { label: 'Work iPhone' },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().passkey.label).toBe('Work iPhone');
    expect(renameRes.json().passkey.lastUsedAt).not.toBeNull();

    // Delete passkey takes effect immediately on next login (even for an in-flight challenge!)
    const preDeleteStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/start',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {},
    });
    expect(preDeleteStart.statusCode).toBe(200);
    const preDeleteOpts = preDeleteStart.json() as { challengeId: string; options: { challenge: string } };

    const deleteRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/auth/passkeys/${passkey.id}`,
      headers: { cookie: t.cookie, origin: HTTPS_ORIGIN, host: HTTPS_HOST },
    });
    expect(deleteRes.statusCode).toBe(200);

    const deletedVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: preDeleteOpts.challengeId,
        response: fake.createAssertion({ challenge: preDeleteOpts.options.challenge, counter: 0 }),
      },
    });
    expect(deletedVerify.statusCode).toBe(401);
    expect(deletedVerify.cookies).toHaveLength(0);
  });

  it('refuses passkey registration and management for EVERY non-cookie principal class', async () => {
    const t = await boot();
    const { passkey } = await registerPasskey(t, { label: 'Existing' });

    // Mint every non-cookie principal class:
    // 1. Hub credential (`pah_`)
    const hubBind = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'Test Hub' },
    });
    expect(hubBind.statusCode).toBe(200);
    const hubToken = (hubBind.json() as { token: string }).token;

    // 2. MCP client token (`pam_`)
    const pamMinted = t.context.mcpTokens.mint('MCP Client', ['read', 'sessions', 'planner', 'admin']);

    // 3. Page Watch extension token (`pax_`)
    const pwCode = t.context.pageWatchTokens.createPairingCode('Chrome Ext');
    const pwExchanged = t.context.pageWatchTokens.exchangePairingCode(pwCode.code, '127.0.0.1');
    expect(pwExchanged).not.toBeNull();
    const paxToken = pwExchanged!.token;

    // 4. Hub MCP token format (`phm_`)
    const phmToken = 'phm_fake-hub-mcp-token-for-principal-class-test';

    // 5. Ephemeral Notes MCP token (`pan_`)
    const notesIssued = t.context.notesMcpAttach.issue('sess-test', 'Vault');

    const endpoints: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: object }[] = [
      { method: 'GET', url: '/api/auth/passkeys' },
      { method: 'POST', url: '/api/auth/passkeys/register/start', payload: { label: 'Bad' } },
      { method: 'POST', url: '/api/auth/passkeys/register/verify', payload: { challengeId: 'x', label: 'Bad', response: {} } },
      { method: 'PATCH', url: `/api/auth/passkeys/${passkey.id}`, payload: { label: 'Hijacked' } },
      { method: 'DELETE', url: `/api/auth/passkeys/${passkey.id}` },
    ];

    const nonCookieCases: { name: string; headers: Record<string, string>; expectedStatus: number }[] = [
      { name: 'unauthenticated', headers: {}, expectedStatus: 401 },
      { name: 'master token as Bearer', headers: { authorization: `Bearer ${TEST_TOKEN}` }, expectedStatus: 401 },
      { name: 'hub credential (pah_)', headers: { authorization: `Bearer ${hubToken}` }, expectedStatus: 403 },
      { name: 'MCP client token (pam_)', headers: { authorization: `Bearer ${pamMinted.token}` }, expectedStatus: 401 },
      { name: 'Page Watch token (pax_)', headers: { authorization: `Bearer ${paxToken}` }, expectedStatus: 401 },
      { name: 'Hub MCP token (phm_)', headers: { authorization: `Bearer ${phmToken}` }, expectedStatus: 401 },
      { name: 'Notes MCP token (pan_)', headers: { authorization: `Bearer ${notesIssued.token}` }, expectedStatus: 401 },
    ];

    for (const principal of nonCookieCases) {
      for (const ep of endpoints) {
        const res = await t.app.inject({
          method: ep.method,
          url: ep.url,
          headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST, ...principal.headers },
          ...(ep.payload ? { payload: ep.payload } : {}),
        });
        expect(res.statusCode, `${principal.name} on ${ep.method} ${ep.url}`).toBe(
          principal.expectedStatus,
        );
        if (principal.expectedStatus === 403) {
          expect(res.json().error.code).toBe('cookie_session_required');
        }
      }
    }

    // 6. In-process MCP principal (`request.mcpPrincipal`, even if a cookie were also present)
    const ws = makeWorkspace();
    const mcpDb = openDatabase(':memory:');
    const { app: mcpApp } = await buildApp({
      config: makeConfig({ POCKETAGENT_WORKSPACE_ROOTS: ws.root }),
      db: mcpDb,
      plannerWorkspacesRoot: path.join(ws.root, 'planner-workspaces'),
      plannerSkillsRoot: path.join(ws.root, 'planner-skills'),
      attachmentStagingDir: path.join(ws.root, 'attachment-staging'),
      browserOptions: { findExecutable: () => null },
      enableNotesSync: false,
      legacyProviderEnv: {},
      serveStatic: false,
    });
    mcpApp.addHook('preHandler', async (req) => {
      if (req.headers['x-test-mcp-principal'] === '1') {
        req.mcpPrincipal = { id: 'mcp-1', label: 'MCP', scopes: ['read', 'sessions', 'planner', 'admin'] };
      }
    });
    await mcpApp.ready();
    try {
      const mcpLogin = await mcpApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { token: TEST_TOKEN },
      });
      const mcpCookie = `${mcpLogin.cookies[0]!.name}=${mcpLogin.cookies[0]!.value}`;
      for (const ep of endpoints) {
        const viaMcpPrincipal = await mcpApp.inject({
          method: ep.method,
          url: ep.url,
          headers: {
            cookie: mcpCookie,
            origin: HTTPS_ORIGIN,
            host: HTTPS_HOST,
            'x-test-mcp-principal': '1',
          },
          ...(ep.payload ? { payload: ep.payload } : {}),
        });
        expect(viaMcpPrincipal.statusCode, `MCP principal on ${ep.method} ${ep.url}`).toBe(403);
        expect(viaMcpPrincipal.json().error.code).toBe('cookie_session_required');
      }
    } finally {
      await mcpApp.close();
      mcpDb.close();
      ws.cleanup();
    }
  });

  it('refuses replayed challenge, expired challenge, wrong origin, wrong RP ID, missing UV, tampered signature, and counter regression', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(chunk.toString('utf8')));

    const t = await boot({ loggerStream: logStream });
    const { fake, passkey, started: regStarted, attestation: regAttestation } = await registerPasskey(t, {
      label: 'YubiKey',
      initialCounter: 5,
    });

    // 1. Registration with missing UV is refused
    const noUvStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/start',
      headers: { cookie: t.cookie, origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { label: 'NoUV' },
    });
    const noUvOpts = noUvStart.json() as { challengeId: string; options: { challenge: string } };
    const noUvFake = createFakePasskey({ rpId: HTTPS_HOST, origin: HTTPS_ORIGIN });
    const noUvVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/verify',
      headers: { cookie: t.cookie, origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: noUvOpts.challengeId,
        label: 'NoUV',
        response: noUvFake.createRegistration({ challenge: noUvOpts.options.challenge, uv: false }),
      },
    });
    expect(noUvVerify.statusCode).toBe(400);
    expect(noUvVerify.json().error.code).toBe('user_verification_required');

    // 2. Session mismatch on registration verify is refused (session B cannot verify session A's challenge)
    const login2 = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    const cookie2 = `${login2.cookies[0]!.name}=${login2.cookies[0]!.value}`;
    const sessStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/start',
      headers: { cookie: t.cookie, origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { label: 'CrossSession' },
    });
    const sessOpts = sessStart.json() as { challengeId: string; options: { challenge: string } };
    const sessFake = createFakePasskey({ rpId: HTTPS_HOST, origin: HTTPS_ORIGIN });
    const crossSessionVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/verify',
      headers: { cookie: cookie2, origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: sessOpts.challengeId,
        label: 'CrossSession',
        response: sessFake.createRegistration({ challenge: sessOpts.options.challenge }),
      },
    });
    expect(crossSessionVerify.statusCode).toBe(400);
    expect(crossSessionVerify.json().error.code).toBe('session_mismatch');

    const startLogin = async () => {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/auth/passkeys/login/start',
        headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { challengeId: string; options: { challenge: string } };
    };

    // 3. Valid login advances counter from 5 -> 6
    const goodStart = await startLogin();
    const goodAssertion = fake.createAssertion({ challenge: goodStart.options.challenge, counter: 6 });
    const goodVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { challengeId: goodStart.challengeId, response: goodAssertion },
    });
    expect(goodVerify.statusCode).toBe(200);

    // 4. Replayed challenge (same challengeId + same valid assertion) -> 401
    const replay = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: { challengeId: goodStart.challengeId, response: goodAssertion },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.cookies).toHaveLength(0);

    // 5. Wrong origin inside clientDataJSON -> 401
    const originStart = await startLogin();
    const wrongOriginRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: originStart.challengeId,
        response: fake.createAssertion({
          challenge: originStart.options.challenge,
          origin: 'https://evil.example',
          counter: 7,
        }),
      },
    });
    expect(wrongOriginRes.statusCode).toBe(401);

    // 6. Wrong RP ID inside authenticatorData -> 401
    const rpStart = await startLogin();
    const wrongRpRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: rpStart.challengeId,
        response: fake.createAssertion({
          challenge: rpStart.options.challenge,
          rpId: 'other.example.com',
          counter: 7,
        }),
      },
    });
    expect(wrongRpRes.statusCode).toBe(401);

    // 7. Missing UV flag on login -> 401
    const uvStart = await startLogin();
    const missingUvRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: uvStart.challengeId,
        response: fake.createAssertion({
          challenge: uvStart.options.challenge,
          uv: false,
          counter: 7,
        }),
      },
    });
    expect(missingUvRes.statusCode).toBe(401);

    // 8. Tampered signature -> 401
    const sigStart = await startLogin();
    const badSigRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
      payload: {
        challengeId: sigStart.challengeId,
        response: fake.createAssertion({
          challenge: sigStart.options.challenge,
          tamperSignature: true,
          counter: 7,
        }),
      },
    });
    expect(badSigRes.statusCode).toBe(401);

    // 9. Counter regression (stored counter is 6; send 6, 4, and 0) -> 401 counter_regression + warn logged!
    // Use fresh IP header? No, boot a second app or test within rate limit (so far we've done 6 login/start + 6 login/verify;
    // wait: rate limit is 8/min! We have 2 slots left: test counter=6 and counter=4!).
    for (const regressed of [6, 4]) {
      const regStart = await startLogin();
      const regRes = await t.app.inject({
        method: 'POST',
        url: '/api/auth/passkeys/login/verify',
        headers: { origin: HTTPS_ORIGIN, host: HTTPS_HOST },
        payload: {
          challengeId: regStart.challengeId,
          response: fake.createAssertion({
            challenge: regStart.options.challenge,
            counter: regressed,
          }),
        },
      });
      expect(regRes.statusCode, `regressed counter ${regressed}`).toBe(401);
      expect(regRes.json().error.code).toBe('counter_regression');
    }

    // 10. Audit log checks: label + credentialIdPrefix logged; NEVER challenge, challengeId, signature, or raw credentialId!
    const allLogs = logChunks.join('');
    expect(allLogs).toContain('passkey registered');
    expect(allLogs).toContain('passkey login succeeded');
    expect(allLogs).toContain('passkey sign counter regression detected');
    expect(allLogs).toContain(passkey.label);
    expect(allLogs).toContain(passkey.credentialIdPrefix);

    for (const sensitive of [
      regStarted.challengeId,
      regStarted.options.challenge,
      regAttestation.response.attestationObject,
      regAttestation.response.clientDataJSON,
      goodStart.challengeId,
      goodStart.options.challenge,
      goodAssertion.response.signature,
      goodAssertion.response.clientDataJSON,
      goodAssertion.response.authenticatorData,
      fake.credentialId,
    ]) {
      expect(allLogs).not.toContain(sensitive);
    }
  });

  it('refuses expired challenges and enforces rate limits and Origin checks on public login routes', async () => {
    const t = await boot({ passkeyChallengeTtlMs: 25 });
    const { fake } = await registerPasskey(t, { label: 'Desktop', origin: LOCALHOST_ORIGIN, host: LOCALHOST_HOST });

    // Expired challenge
    const expStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/start',
      headers: { origin: LOCALHOST_ORIGIN, host: LOCALHOST_HOST },
      payload: {},
    });
    expect(expStart.statusCode).toBe(200);
    const expOpts = expStart.json() as { challengeId: string; options: { challenge: string } };
    await new Promise((r) => setTimeout(r, 40));
    const expVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin: LOCALHOST_ORIGIN, host: LOCALHOST_HOST },
      payload: {
        challengeId: expOpts.challengeId,
        response: fake.createAssertion({ challenge: expOpts.options.challenge }),
      },
    });
    expect(expVerify.statusCode).toBe(401);

    // Foreign Origin -> 403 on login/start and login/verify
    for (const url of ['/api/auth/passkeys/login/start', '/api/auth/passkeys/login/verify']) {
      const foreign = await t.app.inject({
        method: 'POST',
        url,
        headers: { origin: 'https://evil.example', host: LOCALHOST_HOST },
        payload: {},
      });
      expect(foreign.statusCode, url).toBe(403);
      expect(foreign.json().error.code).toBe('forbidden_origin');

      const missing = await t.app.inject({
        method: 'POST',
        url,
        headers: { host: LOCALHOST_HOST },
        payload: {},
      });
      expect(missing.statusCode, `${url} missing origin`).toBe(403);

      const plainHttp = await t.app.inject({
        method: 'POST',
        url,
        headers: { origin: 'http://192.168.1.50:8787', host: '192.168.1.50:8787' },
        payload: {},
      });
      expect(plainHttp.statusCode, `${url} plain http`).toBe(400);
      expect(plainHttp.json().error.code).toBe('insecure_origin');
    }

    // Rate limiting on login/start (max 8/min)
    const startStatuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await t.app.inject({
        method: 'POST',
        url: '/api/auth/passkeys/login/start',
        headers: { origin: LOCALHOST_ORIGIN, host: LOCALHOST_HOST },
        payload: {},
      });
      startStatuses.push(r.statusCode);
    }
    expect(startStatuses).toContain(429);

    // Rate limiting on login/verify (max 8/min)
    const verifyStatuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await t.app.inject({
        method: 'POST',
        url: '/api/auth/passkeys/login/verify',
        headers: { origin: LOCALHOST_ORIGIN, host: LOCALHOST_HOST },
        payload: { challengeId: 'nope', response: {} },
      });
      verifyStatuses.push(r.statusCode);
    }
    expect(verifyStatuses).toContain(429);
  });
});
