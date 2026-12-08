import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { passkeyCredentialPrefix } from '@pocketagent/node-kit';
import { HUB_AUTH_COOKIE_NAME } from '../src/auth.js';
import {
  HUB_TOKEN,
  createTestHub,
  registerHost,
  startStubBackend,
  type StubBackend,
  type TestHub,
} from './helpers.js';
import { createFakeHubPasskey } from './helpers-webauthn.js';

describe('Hub passkeys & /h/** isolation (PA-225)', () => {
  const hubs: TestHub[] = [];
  const backends: StubBackend[] = [];

  afterEach(async () => {
    while (hubs.length > 0) await hubs.pop()?.cleanup();
    while (backends.length > 0) await backends.pop()?.close();
  });

  async function bootHub(opts?: {
    allowedOrigins?: string[] | null;
    passkeyChallengeTtlMs?: number;
    loggerStream?: NodeJS.WritableStream;
  }) {
    const backend = await startStubBackend();
    backends.push(backend);
    const hub = await createTestHub({
      config: {
        ...(opts?.allowedOrigins !== undefined ? { allowedOrigins: opts.allowedOrigins } : {}),
      },
      ...(opts?.passkeyChallengeTtlMs === undefined
        ? {}
        : { passkeyChallengeTtlMs: opts.passkeyChallengeTtlMs }),
      ...(opts?.loggerStream ? { loggerStream: opts.loggerStream } : {}),
    });
    hubs.push(hub);
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });
    const port = new URL(hub.baseUrl).port;
    const localhostBase = `http://localhost:${port}`;
    return { hub, backend, localhostBase, origin: localhostBase, rpId: 'localhost' };
  }

  it('registers, logs in, renames, and deletes Hub passkeys using hub_passkeys and pocketagent_hub_sid', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(chunk.toString('utf8')));

    const { hub, backend, localhostBase, origin, rpId } = await bootHub({ loggerStream: logStream });

    // Start registration using real Hub cookie session
    const regStartRes = await fetch(`${localhostBase}/api/auth/passkeys/register/start`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ label: 'Hub MacBook' }),
    });
    expect(regStartRes.status).toBe(200);
    const regStart = (await regStartRes.json()) as {
      challengeId: string;
      options: { challenge: string; rp: { id: string; name: string } };
    };
    expect(regStart.options.rp.id).toBe(rpId);
    expect(regStart.options.rp.name).toBe('PocketAgent Hub');

    const fake = createFakeHubPasskey({ rpId, origin, initialCounter: 2 });
    const attestation = fake.createRegistration({ challenge: regStart.options.challenge });
    const regVerifyRes = await fetch(`${localhostBase}/api/auth/passkeys/register/verify`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        challengeId: regStart.challengeId,
        label: 'Hub MacBook',
        response: attestation,
      }),
    });
    expect(regVerifyRes.status).toBe(201);
    const { passkey } = (await regVerifyRes.json()) as {
      passkey: { id: string; label: string; credentialIdPrefix: string; rpId: string };
    };
    expect(passkey.label).toBe('Hub MacBook');
    expect(passkey.credentialIdPrefix).toBe(passkeyCredentialPrefix(fake.credentialId));
    expect(passkey.rpId).toBe(rpId);
    // Backend was NEVER dialed — Hub passkeys stay on the Hub.
    expect(backend.requests).toHaveLength(0);

    // /api/auth/me reports passkey availability for this Hub hostname
    const meRes = await fetch(`${localhostBase}/api/auth/me`);
    expect(await meRes.json()).toMatchObject({
      authenticated: false,
      hasPasskeys: true,
      hasPasskeysOtherHost: false,
    });

    // Passkey login sets pocketagent_hub_sid and reaches proxied hosts
    const loginStartRes = await fetch(`${localhostBase}/api/auth/passkeys/login/start`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(loginStartRes.status).toBe(200);
    const loginStart = (await loginStartRes.json()) as {
      challengeId: string;
      options: { challenge: string };
    };
    const assertion = fake.createAssertion({ challenge: loginStart.options.challenge, counter: 3 });
    const loginVerifyRes = await fetch(`${localhostBase}/api/auth/passkeys/login/verify`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: loginStart.challengeId, response: assertion }),
    });
    expect(loginVerifyRes.status).toBe(200);
    const setCookie = loginVerifyRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${HUB_AUTH_COOKIE_NAME}=`);
    const passkeyCookie = setCookie.split(';')[0]!;

    const proxied = await fetch(`${localhostBase}/h/dev01/api/sessions`, {
      headers: { cookie: passkeyCookie },
    });
    expect(proxied.status).toBe(200);
    expect(backend.requests).toHaveLength(1);

    // Replay of the same login challenge is refused
    const replay = await fetch(`${localhostBase}/api/auth/passkeys/login/verify`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: loginStart.challengeId, response: assertion }),
    });
    expect(replay.status).toBe(401);

    // Counter regression on Hub is refused and logged
    const regressedStartRes = await fetch(`${localhostBase}/api/auth/passkeys/login/start`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const regressedStart = (await regressedStartRes.json()) as {
      challengeId: string;
      options: { challenge: string };
    };
    const regressedRes = await fetch(`${localhostBase}/api/auth/passkeys/login/verify`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: regressedStart.challengeId,
        response: fake.createAssertion({ challenge: regressedStart.options.challenge, counter: 2 }),
      }),
    });
    expect(regressedRes.status).toBe(401);
    expect(((await regressedRes.json()) as { error: { code: string } }).error.code).toBe(
      'counter_regression',
    );

    // Rename & delete
    const renameRes = await fetch(`${localhostBase}/api/auth/passkeys/${passkey.id}`, {
      method: 'PATCH',
      headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Primary MacBook' }),
    });
    expect(renameRes.status).toBe(200);
    expect(((await renameRes.json()) as { passkey: { label: string } }).passkey.label).toBe(
      'Primary MacBook',
    );

    const delRes = await fetch(`${localhostBase}/api/auth/passkeys/${passkey.id}`, {
      method: 'DELETE',
      headers: { cookie: hub.cookie, origin },
    });
    expect(delRes.status).toBe(200);

    // Deleted passkey is gone immediately
    const afterDelStart = await fetch(`${localhostBase}/api/auth/passkeys/login/start`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(afterDelStart.status).toBe(404);

    // Audit log check: label + prefix present, NEVER challenge/assertion/full credential id
    const allLogs = logChunks.join('');
    expect(allLogs).toContain('hub passkey registered');
    expect(allLogs).toContain('hub passkey login succeeded');
    expect(allLogs).toContain('hub passkey sign counter regression detected');
    expect(allLogs).toContain(passkey.credentialIdPrefix);
    for (const sensitive of [
      regStart.challengeId,
      regStart.options.challenge,
      loginStart.challengeId,
      loginStart.options.challenge,
      assertion.response.signature,
      assertion.response.clientDataJSON,
      fake.credentialId,
    ]) {
      expect(allLogs).not.toContain(sensitive);
    }
  });

  it('refuses Hub passkey management for every non-cookie principal (unauth, phm_, pam_, pax_, hub token)', async () => {
    const { hub, localhostBase, origin } = await bootHub();
    const phm = hub.context.mcpTokens.mint('fleet:test');

    const nonCookieHeaders: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${HUB_TOKEN}` },
      { authorization: `Bearer ${phm.token}` },
      { authorization: 'Bearer pam_fake-backend-mcp-token' },
      { authorization: 'Bearer pax_fake-extension-token' },
      { authorization: 'Bearer pah_fake-hub-cred' },
    ];

    for (const extraHeaders of nonCookieHeaders) {
      const list = await fetch(`${localhostBase}/api/auth/passkeys`, { headers: extraHeaders });
      expect(list.status).toBe(401);

      const start = await fetch(`${localhostBase}/api/auth/passkeys/register/start`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify({ label: 'Nope' }),
      });
      expect(start.status).toBe(401);
    }
  });

  it('blocks EVERY passkey route under /h/<id>/ without ever dialing the backend', async () => {
    const { hub, backend, localhostBase, origin } = await bootHub();

    const blockedPaths: { method: string; path: string; body?: string }[] = [
      { method: 'GET', path: '/h/dev01/api/auth/passkeys' },
      { method: 'POST', path: '/h/dev01/api/auth/passkeys/register/start', body: '{"label":"x"}' },
      { method: 'POST', path: '/h/dev01/api/auth/passkeys/register/verify', body: '{}' },
      { method: 'POST', path: '/h/dev01/api/auth/passkeys/login/start', body: '{}' },
      { method: 'POST', path: '/h/dev01/api/auth/passkeys/login/verify', body: '{}' },
      { method: 'PATCH', path: '/h/dev01/api/auth/passkeys/pk-1', body: '{"label":"y"}' },
      { method: 'DELETE', path: '/h/dev01/api/auth/passkeys/pk-1' },
      { method: 'POST', path: '/h/dev01/api/auth/PASSKEYS/login/start', body: '{}' },
      { method: 'POST', path: '/h/dev01/api/auth/%70asskeys/login/start', body: '{}' },
    ];

    for (const item of blockedPaths) {
      const res = await fetch(`${localhostBase}${item.path}`, {
        method: item.method,
        headers: {
          cookie: hub.cookie,
          origin,
          ...(item.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(item.body ? { body: item.body } : {}),
      });
      expect(res.status, `${item.method} ${item.path}`).toBe(404);
    }
    expect(backend.requests).toHaveLength(0);
  });

  it('rate-limits Hub passkey login/start and login/verify like login', async () => {
    const { hub, localhostBase, origin, rpId } = await bootHub();

    // Register one passkey so login/start succeeds until rate-limited
    const regStartRes = await fetch(`${localhostBase}/api/auth/passkeys/register/start`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Phone' }),
    });
    const regStart = (await regStartRes.json()) as { challengeId: string; options: { challenge: string } };
    const fake = createFakeHubPasskey({ rpId, origin });
    await fetch(`${localhostBase}/api/auth/passkeys/register/verify`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: regStart.challengeId,
        label: 'Phone',
        response: fake.createRegistration({ challenge: regStart.options.challenge }),
      }),
    });

    let sawStartLimit = false;
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${localhostBase}/api/auth/passkeys/login/start`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (res.status === 429) sawStartLimit = true;
    }
    expect(sawStartLimit).toBe(true);

    let sawVerifyLimit = false;
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${localhostBase}/api/auth/passkeys/login/verify`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ challengeId: 'nope', response: {} }),
      });
      if (res.status === 429) sawVerifyLimit = true;
    }
    expect(sawVerifyLimit).toBe(true);
  });
});
