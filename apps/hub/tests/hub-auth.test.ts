import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { HUB_AUTH_COOKIE_NAME } from '../src/auth.js';
import { loadHubConfig } from '../src/config.js';
import type { HubSessionRow } from '../src/db.js';
import {
  HUB_TOKEN,
  createTestHub,
  registerHost,
  startStubBackend,
  testEncKey,
  type StubBackend,
  type TestHub,
} from './helpers.js';
import { createFakeHubPasskey } from './helpers-webauthn.js';

describe('single sign-on', () => {
  let hub: TestHub;
  let a: StubBackend;
  let b: StubBackend;

  beforeEach(async () => {
    a = await startStubBackend();
    b = await startStubBackend();
    hub = await createTestHub();
    registerHost(hub, { id: 'dev01', baseUrl: a.baseUrl });
    registerHost(hub, { id: 'dev02', baseUrl: b.baseUrl });
  });

  afterEach(async () => {
    await hub.cleanup();
    await a.close();
    await b.close();
  });

  it('reaches every bound host from one login, with no second prompt', async () => {
    // Acceptance criterion 1. The cookie came from one `POST
    // /api/auth/login` in the helper; nothing else was authenticated.
    for (const id of ['dev01', 'dev02']) {
      const response = await fetch(`${hub.baseUrl}/h/${id}/api/sessions`, {
        headers: { cookie: hub.cookie },
      });
      expect(response.status, id).toBe(200);
    }
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(1);
  });

  it('uses the shapes the shipped bundle already posts to', async () => {
    // The whole of SSO on the client side is that there is no client side:
    // `LoginPage` and `App.tsx` speak these three routes unmodified.
    const me = await fetch(`${hub.baseUrl}/api/auth/me`, { headers: { cookie: hub.cookie } });
    expect(await me.json()).toMatchObject({ authenticated: true });

    const anonymous = await fetch(`${hub.baseUrl}/api/auth/me`);
    expect(await anonymous.json()).toMatchObject({ authenticated: false });

    const logout = await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: hub.cookie },
    });
    expect(logout.status).toBe(200);
    const after = await fetch(`${hub.baseUrl}/api/auth/me`, { headers: { cookie: hub.cookie } });
    expect(await after.json()).toMatchObject({ authenticated: false });
  });

  it('uses its own cookie name, because cookies are not port-scoped', async () => {
    // A Hub on one port and a backend on another share a cookie jar, so a
    // shared name would have them silently overwrite each other's session.
    const login = await fetch(`${hub.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: HUB_TOKEN }),
    });
    const setCookie = login.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${HUB_AUTH_COOKIE_NAME}=`);
    expect(setCookie).not.toContain('pocketagent_sid=');
    expect(setCookie.toLowerCase()).toContain('httponly');
    expect(setCookie.toLowerCase()).toContain('samesite=strict');
  });

  it('answers /api/auth/me itself rather than proxying it', async () => {
    // Proxied, the backend would report cookie sessions only and tell a
    // per-host `me()` the operator is signed out of a host they can reach.
    const response = await fetch(`${hub.baseUrl}/h/dev01/api/auth/me`, {
      headers: { cookie: hub.cookie },
    });
    expect(response.status).toBe(404);
    expect(a.requests).toHaveLength(0);
  });

  it('refuses everything under /h/ without a session', async () => {
    for (const path of ['/h/dev01/api/sessions', '/h/dev01/health']) {
      const response = await fetch(`${hub.baseUrl}${path}`);
      expect(response.status, path).toBe(401);
    }
    // Not even a reachability probe: the Hub must not become an
    // unauthenticated port scanner for whoever can reach it.
    expect(a.requests).toHaveLength(0);
  });

  it('keeps the Hub session when one backend rejects its credential', async () => {
    // PA-66 D21, from the browser's point of view: the operator stays signed
    // in to the Hub and to every other host.
    a.respondWith((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end('{}');
    });
    const rejected = await fetch(`${hub.baseUrl}/h/dev01/api/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(rejected.status).toBe(502);

    const me = await fetch(`${hub.baseUrl}/api/auth/me`, { headers: { cookie: hub.cookie } });
    expect(await me.json()).toMatchObject({ authenticated: true });
    const other = await fetch(`${hub.baseUrl}/h/dev02/api/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(other.status).toBe(200);
  });

  it('rate-limits login and rejects a wrong token', async () => {
    const bad = await fetch(`${hub.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-but-long-enough-to-be-a-token' }),
    });
    expect(bad.status).toBe(401);

    let sawLimit = false;
    for (let i = 0; i < 12; i += 1) {
      const response = await fetch(`${hub.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-but-long-enough-to-be-a-token' }),
      });
      if (response.status === 429) sawLimit = true;
    }
    expect(sawLimit).toBe(true);
  });

  it('enforces the Origin check on the Hub, where the cookie is', async () => {
    const response = await fetch(`${hub.baseUrl}/h/dev01/api/sessions`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin: 'http://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(response.status).toBe(403);
    expect(a.requests).toHaveLength(0);
  });
});

describe('the Hub’s own unauthenticated surface', () => {
  let hub: TestHub;

  beforeEach(async () => {
    hub = await createTestHub();
  });

  afterEach(async () => {
    await hub.cleanup();
  });

  it('is /health plus the two login routes, and nothing else', async () => {
    const health = await fetch(`${hub.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(Object.keys((await health.json()) as object).sort()).toEqual([
      'protocol',
      'status',
      'uptimeSeconds',
      'version',
    ]);

    for (const path of ['/api/hub/hosts', '/api/auth/logout']) {
      const response = await fetch(`${hub.baseUrl}${path}`, { method: 'POST' });
      expect(response.status, path).not.toBe(200);
    }
    expect((await fetch(`${hub.baseUrl}/api/hub/hosts`)).status).toBe(401);
  });

  it('does not accept a bearer credential of its own', async () => {
    // A Hub presents credentials; it does not accept them. Adding a bearer
    // branch would make the Hub itself something that can be fronted, which
    // would need its own revocation story and nothing asks for it.
    const response = await fetch(`${hub.baseUrl}/api/hub/hosts`, {
      headers: { authorization: `Bearer ${HUB_TOKEN}` },
    });
    expect(response.status).toBe(401);
  });
});

describe('Hub sliding login session expiry (PA-223)', () => {
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const hubs: TestHub[] = [];
  const backends: StubBackend[] = [];

  afterEach(async () => {
    while (hubs.length > 0) await hubs.pop()!.cleanup();
    while (backends.length > 0) await backends.pop()!.close();
  });

  function extractSid(cookieHeader: string): string {
    const prefix = `${HUB_AUTH_COOKIE_NAME}=`;
    return cookieHeader.startsWith(prefix) ? cookieHeader.slice(prefix.length) : cookieHeader;
  }

  function hubRow(hub: TestHub, sid: string): HubSessionRow | undefined {
    return hub.context.db.prepare('SELECT * FROM hub_sessions WHERE id = ?').get(sid) as
      | HubSessionRow
      | undefined;
  }

  function parseMaxAge(setCookie: string | null): number | null {
    if (!setCookie) return null;
    const m = /Max-Age=(\d+)/i.exec(setCookie);
    return m ? Number(m[1]) : null;
  }

  it('parses POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS with default 8760, 0 = uncapped, blank = default, and rejects invalid values', () => {
    const baseEnv = {
      POCKETAGENT_HUB_AUTH_TOKEN: HUB_TOKEN,
      POCKETAGENT_SETTINGS_ENC_KEY: testEncKey().toString('base64'),
    };
    expect(loadHubConfig(baseEnv).sessionMaxLifetimeMs).toBe(8760 * HOUR);
    expect(
      loadHubConfig({ ...baseEnv, POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS: '   ' })
        .sessionMaxLifetimeMs,
    ).toBe(8760 * HOUR);
    expect(
      loadHubConfig({ ...baseEnv, POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS: '0' })
        .sessionMaxLifetimeMs,
    ).toBe(0);
    expect(
      loadHubConfig({ ...baseEnv, POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS: '48' })
        .sessionMaxLifetimeMs,
    ).toBe(48 * HOUR);
    for (const bad of ['-1', '1.5', '999999', 'forever']) {
      expect(() =>
        loadHubConfig({ ...baseEnv, POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS: bad }),
      ).toThrow(/POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS/);
    }
  });

  it('slides expiry across proxied /h/* requests and /api/auth/me, survives past 30 days, and expires after idle window', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    let clock = T0;
    const backend = await startStubBackend();
    backends.push(backend);
    // Backend tries to send a stray Set-Cookie; the Hub must strip it and emit ONLY its own refreshed cookie.
    backend.respondWith((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'backend_evil=1; Path=/',
      });
      res.end(JSON.stringify({ ok: true }));
    });
    const hub = await createTestHub({
      config: {
        sessionTtlMs: 30 * DAY,
        sessionMaxLifetimeMs: 365 * DAY,
        cookieSecure: true,
      },
      authClock: () => clock,
    });
    hubs.push(hub);
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });
    const sid = extractSid(hub.cookie);

    // Day 20 via proxied request -> Hub DB slides to Day 50 and hijacked proxy response emits ONLY Hub Set-Cookie.
    clock += 20 * DAY;
    const proxied = await fetch(`${hub.baseUrl}/h/dev01/api/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(proxied.status).toBe(200);
    const proxiedSetCookie = proxied.headers.get('set-cookie') ?? '';
    expect(proxiedSetCookie).toContain(`${HUB_AUTH_COOKIE_NAME}=${sid}`);
    expect(proxiedSetCookie).not.toContain('backend_evil');
    expect(proxiedSetCookie).toContain('HttpOnly');
    expect(proxiedSetCookie).toContain('SameSite=Strict');
    expect(proxiedSetCookie).toContain('Path=/');
    expect(proxiedSetCookie).toContain('Secure');
    expect(parseMaxAge(proxiedSetCookie)).toBe(720 * 3600);
    expect(hubRow(hub, sid)?.expires_at).toBe(T0 + 50 * DAY);

    // Day 40 (past 30 days from login!) via /api/auth/me -> still authenticated, reports updated expiresAt, refreshes cookie.
    clock += 20 * DAY;
    const me = await fetch(`${hub.baseUrl}/api/auth/me`, { headers: { cookie: hub.cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      authenticated: true,
      expiresAt: T0 + 70 * DAY,
    });
    const meSetCookie = me.headers.get('set-cookie') ?? '';
    expect(meSetCookie).toContain(`${HUB_AUTH_COOKIE_NAME}=${sid}`);
    expect(parseMaxAge(meSetCookie)).toBe(720 * 3600);

    // Idle 30 days + 1s -> expires with 401 and row deleted.
    clock += 30 * DAY + 1000;
    const expired = await fetch(`${hub.baseUrl}/h/dev01/api/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(expired.status).toBe(401);
    expect(expired.headers.get('set-cookie')).toBeNull();
    expect(hubRow(hub, sid)).toBeUndefined();
  });

  it('throttles Hub DB writes and Set-Cookie headers, and enforces the absolute cap even while active', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    let clock = T0;
    const backend = await startStubBackend();
    backends.push(backend);
    const hub = await createTestHub({
      config: {
        sessionTtlMs: 24 * HOUR,
        sessionMaxLifetimeMs: 48 * HOUR,
        cookieSecure: false,
      },
      authClock: () => clock,
    });
    hubs.push(hub);
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });
    const sid = extractSid(hub.cookie);

    let updateCount = 0;
    const origPrepare = hub.context.db.prepare.bind(hub.context.db);
    hub.context.db.prepare = ((sql: string) => {
      if (sql.includes('UPDATE hub_sessions')) updateCount += 1;
      return origPrepare(sql);
    }) as typeof hub.context.db.prepare;

    // 5 requests within 50s -> 0 DB writes, 0 Set-Cookie headers (both native and proxied).
    for (let i = 0; i < 5; i++) {
      clock += 10_000;
      const res = await fetch(`${hub.baseUrl}/h/dev01/api/sessions`, {
        headers: { cookie: hub.cookie },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    expect(updateCount).toBe(0);

    // Past 60s -> 1 DB write, 1 Set-Cookie without Secure.
    clock += 15_000; // +65s
    const touched = await fetch(`${hub.baseUrl}/api/hub/hosts`, {
      headers: { cookie: hub.cookie },
    });
    expect(touched.status).toBe(200);
    expect(updateCount).toBe(1);
    const sc = touched.headers.get('set-cookie') ?? '';
    expect(sc).toContain(`${HUB_AUTH_COOKIE_NAME}=${sid}`);
    expect(sc).not.toContain('Secure');
    expect(parseMaxAge(sc)).toBe(24 * 3600);

    // Advance to +36h (in two steps within idle TTL) -> hits 48h cap, cookie Max-Age clamped to 12h.
    clock = T0 + 18 * HOUR;
    expect(
      (await fetch(`${hub.baseUrl}/api/hub/hosts`, { headers: { cookie: hub.cookie } })).status,
    ).toBe(200);
    clock = T0 + 36 * HOUR;
    const capped = await fetch(`${hub.baseUrl}/api/hub/hosts`, { headers: { cookie: hub.cookie } });
    expect(capped.status).toBe(200);
    expect(hubRow(hub, sid)?.expires_at).toBe(T0 + 48 * HOUR);
    expect(parseMaxAge(capped.headers.get('set-cookie'))).toBe(12 * 3600);

    // At +48h -> expired even though active.
    clock = T0 + 48 * HOUR;
    const atCap = await fetch(`${hub.baseUrl}/api/hub/hosts`, { headers: { cookie: hub.cookie } });
    expect(atCap.status).toBe(401);
    expect(hubRow(hub, sid)).toBeUndefined();
  });

  it('supports Hub sessionMaxLifetimeMs=0 (uncapped), passkey & device-approved sliding, self-revoke/logout without refresh cookies, and WS cap check', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    let clock = T0;
    const backend = await startStubBackend();
    backends.push(backend);
    const hub = await createTestHub({
      config: {
        sessionTtlMs: 30 * DAY,
        sessionMaxLifetimeMs: 0,
      },
      authClock: () => clock,
    });
    hubs.push(hub);
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });

    // 1. Mint a session via PA-224 device approval on Hub.
    const start = await fetch(`${hub.baseUrl}/api/auth/device/start`, {
      method: 'POST',
      headers: { 'user-agent': 'HubPhone/1.0' },
    });
    const { userCode, deviceSecret } = (await start.json()) as {
      userCode: string;
      deviceSecret: string;
    };
    const approve = await fetch(`${hub.baseUrl}/api/auth/device/approve`, {
      method: 'POST',
      headers: { cookie: hub.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userCode }),
    });
    expect(approve.status).toBe(200);
    const poll = await fetch(`${hub.baseUrl}/api/auth/device/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceSecret }),
    });
    expect(poll.status).toBe(200);
    const phoneSetCookie = poll.headers.get('set-cookie') ?? '';
    const phoneCookie = phoneSetCookie.split(';')[0]!;
    const phoneSid = extractSid(phoneCookie);

    // 2. Mint a session via PA-225 passkey login on Hub.
    const port = new URL(hub.baseUrl).port;
    const localhostBase = `http://localhost:${port}`;
    const regStart = await fetch(`${localhostBase}/api/auth/passkeys/register/start`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin: localhostBase,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ label: 'HubKey' }),
    });
    expect(regStart.status).toBe(200);
    const regStartBody = (await regStart.json()) as {
      challengeId: string;
      options: { challenge: string };
    };
    const fake = createFakeHubPasskey({ rpId: 'localhost', origin: localhostBase });
    const regVerify = await fetch(`${localhostBase}/api/auth/passkeys/register/verify`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin: localhostBase,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        challengeId: regStartBody.challengeId,
        label: 'HubKey',
        response: fake.createRegistration({ challenge: regStartBody.options.challenge }),
      }),
    });
    expect(regVerify.status).toBe(201);

    const pkStart = await fetch(`${localhostBase}/api/auth/passkeys/login/start`, {
      method: 'POST',
      headers: { origin: localhostBase, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(pkStart.status).toBe(200);
    const pkStartBody = (await pkStart.json()) as {
      challengeId: string;
      options: { challenge: string };
    };
    const pkVerify = await fetch(`${localhostBase}/api/auth/passkeys/login/verify`, {
      method: 'POST',
      headers: {
        origin: localhostBase,
        'user-agent': 'HubPasskey/1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        challengeId: pkStartBody.challengeId,
        response: fake.createAssertion({ challenge: pkStartBody.options.challenge }),
      }),
    });
    expect(pkVerify.status).toBe(200);
    const pkCookie = (pkVerify.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Slide both sessions past 400 days (past the default 1-year cap, since maxLifetimeMs === 0).
    for (let i = 0; i < 20; i++) {
      clock += 20 * DAY;
      expect(
        (await fetch(`${hub.baseUrl}/api/hub/hosts`, { headers: { cookie: phoneCookie } })).status,
      ).toBe(200);
      expect(
        (await fetch(`${hub.baseUrl}/api/hub/hosts`, { headers: { cookie: pkCookie } })).status,
      ).toBe(200);
    }

    // Active sessions list reflects slid expiresAt and omits the idle initial session.
    const listRes = await fetch(`${hub.baseUrl}/api/auth/sessions`, {
      headers: { cookie: pkCookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      sessions: { id: string; current: boolean; expiresAt: number }[];
    };
    expect(listed.sessions).toHaveLength(2);
    for (const s of listed.sessions) {
      expect(s.expiresAt).toBe(clock + 30 * DAY);
    }
    const pkPublicId = listed.sessions.find((s) => s.current)!.id;

    // Self-revocation via DELETE /api/auth/sessions/:id past throttle emits ONLY clearing cookie.
    clock += 5 * 60 * 1000;
    const selfRevoke = await fetch(`${hub.baseUrl}/api/auth/sessions/${pkPublicId}`, {
      method: 'DELETE',
      headers: { cookie: pkCookie },
    });
    expect(selfRevoke.status).toBe(200);
    const revokeCookies = selfRevoke.headers.getSetCookie();
    expect(revokeCookies).toHaveLength(1);
    expect(revokeCookies[0]).toContain(`${HUB_AUTH_COOKIE_NAME}=;`);
    expect(parseMaxAge(revokeCookies[0] ?? null)).toBe(0);
    expect(
      (await fetch(`${hub.baseUrl}/api/hub/hosts`, { headers: { cookie: pkCookie } })).status,
    ).toBe(401);

    // WebSocket upgrade succeeds while active and does NOT slide the DB ahead of the cookie.
    const beforeWs = hubRow(hub, phoneSid)!;
    clock += 5 * 60 * 1000;
    const wsUrl = hub.baseUrl.replace('http://', 'ws://') + '/h/dev01/api/ws';
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { cookie: phoneCookie } });
      ws.on('open', () => {
        ws.close();
        resolve();
      });
      ws.on('error', reject);
    });
    expect(hubRow(hub, phoneSid)?.expires_at).toBe(beforeWs.expires_at);
    expect(hubRow(hub, phoneSid)?.last_seen_at).toBe(beforeWs.last_seen_at);

    // Logout past throttle emits ONLY clearing cookie (Max-Age=0, empty value), never a refresh cookie.
    const logout = await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: phoneCookie },
    });
    expect(logout.status).toBe(200);
    const logoutCookies = logout.headers.getSetCookie();
    expect(logoutCookies).toHaveLength(1);
    expect(logoutCookies[0]).toContain(`${HUB_AUTH_COOKIE_NAME}=;`);
    expect(parseMaxAge(logoutCookies[0] ?? null)).toBe(0);

    // WebSocket upgrade rejects the revoked session with 401.
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { cookie: phoneCookie } });
        ws.on('open', () => {
          ws.close();
          resolve();
        });
        ws.on('unexpected-response', (_req, res) => {
          reject(new Error(`status:${res.statusCode}`));
        });
        ws.on('error', reject);
      }),
    ).rejects.toThrow('status:401');
  });
});
