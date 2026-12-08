import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_COOKIE_NAME } from '@pocketagent/protocol';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';
import { createFakePasskey } from './helpers-webauthn.js';
import { isOriginAllowed, safeTokenEqual } from '../src/auth/index.js';
import type { AuthSessionRow } from '../src/db/index.js';

describe('safeTokenEqual', () => {
  it('matches identical tokens and rejects everything else', () => {
    expect(safeTokenEqual('abc123', 'abc123')).toBe(true);
    expect(safeTokenEqual('abc123', 'abc124')).toBe(false);
    // Must not throw on a length mismatch — that was the classic timingSafeEqual bug.
    expect(safeTokenEqual('abc123', '')).toBe(false);
    expect(safeTokenEqual('abc123', 'a'.repeat(5000))).toBe(false);
  });
});

describe('isOriginAllowed', () => {
  it('allows same-origin requests', () => {
    expect(isOriginAllowed('http://127.0.0.1:8787', null, '127.0.0.1:8787')).toBe(true);
  });

  it('blocks a cross-site origin', () => {
    expect(isOriginAllowed('https://evil.example', null, '127.0.0.1:8787')).toBe(false);
  });

  it('allows non-browser clients that send no Origin', () => {
    expect(isOriginAllowed(undefined, null, '127.0.0.1:8787')).toBe(true);
  });

  it('honours an explicit allowlist', () => {
    expect(isOriginAllowed('https://pocket.ts.net', ['https://pocket.ts.net'], 'other')).toBe(true);
    expect(isOriginAllowed('https://evil.example', ['https://pocket.ts.net'], 'other')).toBe(false);
  });
});

describe('authentication routes', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await createTestApp();
  });
  afterEach(() => t.cleanup());

  it('issues an HttpOnly SameSite cookie on a correct token', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });

    const cookie = res.cookies[0];
    expect(cookie?.name).toBe(AUTH_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Strict');
    expect(cookie?.path).toBe('/');
    // The master token must never come back to the client.
    expect(res.body).not.toContain(TEST_TOKEN);
    expect(cookie?.value).not.toBe(TEST_TOKEN);
  });

  it('rejects a wrong token with 401 and no cookie', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: 'wrong-token-wrong-token-wrong-token' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('invalid_token');
    expect(res.cookies).toHaveLength(0);
  });

  it('rejects a malformed login body', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { nope: 1 } });
    expect(res.statusCode).toBe(400);
  });

  it('rate-limits repeated login attempts', async () => {
    const attempts = [];
    for (let i = 0; i < 12; i++) {
      attempts.push(
        await t.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { token: 'bad-token-bad-token-bad-token-bad' },
        }),
      );
    }
    expect(attempts.some((r) => r.statusCode === 429)).toBe(true);
  });

  it('protects every API route except health and the auth endpoints', async () => {
    for (const url of ['/api/sessions', '/api/workspaces', '/api/agents']) {
      const res = await t.app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
      expect(res.json().error.code).toBe('unauthorized');
    }

    const health = await t.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().status).toBe('ok');
  });

  it('accepts a valid cookie', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a forged cookie', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: `${AUTH_COOKIE_NAME}=not-a-real-session-id` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('invalidates the session on logout', async () => {
    const before = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(before.statusCode).toBe(200);

    await t.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: t.cookie } });

    const after = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(after.statusCode).toBe(401);
  });

  it('expires sessions', async () => {
    const { auth } = t.context;
    const session = auth.createSession(null, Date.now() - 1000 * 60 * 60 * 24 * 400);
    expect(auth.validateSession(session.id)).toBeNull();
  });

  it('reports authentication state via /api/auth/me without requiring auth', async () => {
    const anon = await t.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(anon.statusCode).toBe(200);
    expect(anon.json().authenticated).toBe(false);

    const authed = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: t.cookie },
    });
    expect(authed.json().authenticated).toBe(true);
  });

  it('blocks state-changing requests from a foreign origin (CSRF)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie, origin: 'https://evil.example', host: '127.0.0.1:8787' },
      payload: { agent: 'shell', cwd: t.projectDir },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden_origin');
  });

  it('sets hardening headers', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});

describe('sliding login session expiry (PA-223)', () => {
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.cleanup();
    }
  });

  async function bootWithClock(
    initialNow: number,
    configOverrides: Record<string, string> = {},
    sessionTouchIntervalMs?: number,
  ): Promise<{ t: TestApp; advance: (ms: number) => void; now: () => number }> {
    let clock = initialNow;
    const t = await createTestApp(
      configOverrides,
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
        authClock: () => clock,
        ...(sessionTouchIntervalMs === undefined ? {} : { sessionTouchIntervalMs }),
      },
    );
    apps.push(t);
    return {
      t,
      advance: (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    };
  }

  function extractSid(cookieHeader: string): string {
    const prefix = `${AUTH_COOKIE_NAME}=`;
    return cookieHeader.startsWith(prefix) ? cookieHeader.slice(prefix.length) : cookieHeader;
  }

  function sessionRow(t: TestApp, sid: string): AuthSessionRow | undefined {
    return t.db.prepare('SELECT * FROM auth_sessions WHERE id = ?').get(sid) as
      | AuthSessionRow
      | undefined;
  }

  it('survives past 30 days when used within the idle window, and expires once idle longer than the window', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance, now } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '720', // 30 days
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '8760', // 365 days
    });

    // Day 20: still within 30d idle window -> slides expiry to Day 50.
    advance(20 * DAY);
    const day20 = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(day20.statusCode).toBe(200);
    expect(day20.cookies).toHaveLength(1);
    expect(day20.cookies[0]?.name).toBe(AUTH_COOKIE_NAME);
    expect(day20.cookies[0]?.maxAge).toBe(720 * 3600);

    // Day 40 (past original 30-day fixed expiry from login!): still valid, slides to Day 70.
    advance(20 * DAY);
    const day40Me = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: t.cookie },
    });
    expect(day40Me.statusCode).toBe(200);
    expect(day40Me.json()).toMatchObject({
      authenticated: true,
      expiresAt: now() + 30 * DAY,
    });
    expect(day40Me.cookies).toHaveLength(1);
    expect(day40Me.cookies[0]?.maxAge).toBe(720 * 3600);

    // Now stay idle for 30 days + 1 second -> expires.
    advance(30 * DAY + 1000);
    const expired = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.cookies).toHaveLength(0);

    const expiredMe = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: t.cookie },
    });
    expect(expiredMe.json()).toMatchObject({ authenticated: false, expiresAt: null });
    expect(sessionRow(t, extractSid(t.cookie))).toBeUndefined();
  });

  it('expires an active session once it reaches POCKETAGENT_SESSION_MAX_LIFETIME_HOURS and clamps cookie Max-Age to the cap', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '24', // 1 day idle
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '48', // 2 day absolute cap
    });
    const sid = extractSid(t.cookie);

    // At +18h: slides to +42h (within 48h cap).
    advance(18 * HOUR);
    const at18 = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(at18.statusCode).toBe(200);
    expect(sessionRow(t, sid)?.expires_at).toBe(T0 + 42 * HOUR);
    expect(at18.cookies[0]?.maxAge).toBe(24 * 3600);

    // At +36h (past original 24h TTL): candidate is +60h, clamped to cap +48h (12h left).
    advance(18 * HOUR);
    const at36 = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(at36.statusCode).toBe(200);
    expect(sessionRow(t, sid)?.expires_at).toBe(T0 + 48 * HOUR);
    expect(at36.cookies).toHaveLength(1);
    expect(at36.cookies[0]?.maxAge).toBe(12 * 3600);

    // At +40h: already sitting on the cap (+48h) -> last_seen_at updates, expires_at unchanged, no redundant Set-Cookie.
    advance(4 * HOUR);
    const at40 = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(at40.statusCode).toBe(200);
    expect(sessionRow(t, sid)?.last_seen_at).toBe(T0 + 40 * HOUR);
    expect(sessionRow(t, sid)?.expires_at).toBe(T0 + 48 * HOUR);
    expect(at40.cookies).toHaveLength(0);

    // At +47h 55m: still active right before cap.
    advance(7 * HOUR + 55 * 60 * 1000);
    const beforeCap = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(beforeCap.statusCode).toBe(200);

    // At +48h: absolute cap reached despite activity 5 minutes ago -> 401 and row deleted.
    advance(5 * 60 * 1000);
    const atCap = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(atCap.statusCode).toBe(401);
    expect(sessionRow(t, sid)).toBeUndefined();
  });

  it('allows unbounded active sliding when POCKETAGENT_SESSION_MAX_LIFETIME_HOURS=0', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance, now } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '720', // 30d
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '0', // uncapped
    });

    // Keep touching every 20 days for 400 days (past the default 1-year cap).
    for (let step = 0; step < 20; step++) {
      advance(20 * DAY);
      const res = await t.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { cookie: t.cookie },
      });
      expect(res.statusCode).toBe(200);
    }

    const me = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: t.cookie },
    });
    expect(me.json()).toMatchObject({ authenticated: true, expiresAt: now() + 30 * DAY });
  });

  it('clamps initial login expiry and Set-Cookie Max-Age when max lifetime is shorter than idle TTL', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '720',
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '12',
    });
    const login = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().expiresAt).toBe(T0 + 12 * HOUR);
    expect(login.cookies[0]?.maxAge).toBe(12 * 3600);
  });

  it('re-issues Set-Cookie with HttpOnly, SameSite=Strict, and Secure per cookieSecure, and throttles DB writes', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '24',
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '8760',
      POCKETAGENT_COOKIE_SECURE: 'true',
    });
    const sid = extractSid(t.cookie);
    const initialRow = sessionRow(t, sid)!;

    // Count actual SQLite UPDATE statements on auth_sessions.
    let updateCount = 0;
    const origPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = ((sql: string) => {
      if (sql.includes('UPDATE auth_sessions')) updateCount += 1;
      return origPrepare(sql);
    }) as typeof t.db.prepare;

    // 10 rapid requests within the 60s throttle window -> 0 DB writes, 0 Set-Cookie headers.
    for (let i = 0; i < 10; i++) {
      advance(5_000); // total +50s < 60s
      const res = await t.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { cookie: t.cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.cookies).toHaveLength(0);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(updateCount).toBe(0);
    expect(sessionRow(t, sid)?.last_seen_at).toBe(initialRow.last_seen_at);
    expect(sessionRow(t, sid)?.expires_at).toBe(initialRow.expires_at);

    // Crossing the 60s throttle triggers exactly 1 DB write and 1 Set-Cookie with all security flags.
    advance(15_000); // now +65s since login
    const extended = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(extended.statusCode).toBe(200);
    expect(updateCount).toBe(1);
    expect(sessionRow(t, sid)?.last_seen_at).toBe(T0 + 65_000);
    expect(sessionRow(t, sid)?.expires_at).toBe(T0 + 65_000 + 24 * HOUR);

    const setCookieHeader = String(extended.headers['set-cookie'] ?? '');
    expect(setCookieHeader).toContain(`${AUTH_COOKIE_NAME}=${sid}`);
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('SameSite=Strict');
    expect(setCookieHeader).toContain('Path=/');
    expect(setCookieHeader).toContain('Secure');
    expect(extended.cookies[0]?.maxAge).toBe(24 * 3600);
    expect(extended.cookies[0]?.httpOnly).toBe(true);
    expect(extended.cookies[0]?.sameSite).toBe('Strict');
    expect(extended.cookies[0]?.secure).toBe(true);

    // Immediately afterwards (inside the new 60s throttle window) -> no DB write, no Set-Cookie.
    advance(20_000);
    const throttledAgain = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(throttledAgain.statusCode).toBe(200);
    expect(updateCount).toBe(1);
    expect(throttledAgain.cookies).toHaveLength(0);
  });

  it('omits Secure on refreshed Set-Cookie when cookieSecure is false', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '24',
      POCKETAGENT_COOKIE_SECURE: 'false',
    });
    advance(5 * 60 * 1000);
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.cookies).toHaveLength(1);
    expect(res.cookies[0]?.secure).toBeFalsy();
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain('Secure');
  });

  it('never emits a refresh cookie on logout or self-revocation, and ends sessions immediately on destroyAllSessions', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '24',
    });

    // Advance well past the throttle window before logging out.
    advance(10 * 60 * 1000);
    const logout = await t.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: t.cookie },
    });
    expect(logout.statusCode).toBe(200);
    // Only the clearing cookie (Max-Age=0, empty value) — never a refreshed session cookie.
    expect(logout.cookies).toHaveLength(1);
    expect(logout.cookies[0]?.value).toBe('');
    expect(logout.cookies[0]?.maxAge).toBe(0);

    // Mint a fresh session, slide it, then verify self-revocation via DELETE /api/auth/sessions/:id.
    const login2 = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    const cookie2 = `${login2.cookies[0]!.name}=${login2.cookies[0]!.value}`;
    advance(10 * 60 * 1000);
    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie: cookie2 },
    });
    expect(listRes.statusCode).toBe(200);
    const currentId = (listRes.json().sessions as { id: string; current: boolean }[]).find(
      (s) => s.current,
    )!.id;

    // Advance past throttle again and self-revoke -> must emit ONLY clearing cookie.
    advance(10 * 60 * 1000);
    const selfRevoke = await t.app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${currentId}`,
      headers: { cookie: cookie2 },
    });
    expect(selfRevoke.statusCode).toBe(200);
    expect(selfRevoke.json()).toEqual({ ok: true, revokedCurrent: true });
    expect(selfRevoke.cookies).toHaveLength(1);
    expect(selfRevoke.cookies[0]?.value).toBe('');
    expect(selfRevoke.cookies[0]?.maxAge).toBe(0);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: cookie2 } }))
        .statusCode,
    ).toBe(401);

    // destroyAllSessions ends a freshly slid session immediately.
    const login3 = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TEST_TOKEN },
    });
    const cookie3 = `${login3.cookies[0]!.name}=${login3.cookies[0]!.value}`;
    advance(10 * 60 * 1000);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: cookie3 } }))
        .statusCode,
    ).toBe(200);
    t.context.auth.destroyAllSessions();
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: cookie3 } }))
        .statusCode,
    ).toBe(401);
  });

  it('applies sliding expiry, absolute cap, and session-list tracking to passkey and device-approved sessions (PA-224/PA-225)', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance, now } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '24',
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '48',
    });

    // 1. Mint a session via PA-224 device approval.
    const startDev = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/start',
      headers: { 'user-agent': 'PhoneDevice/1.0' },
    });
    expect(startDev.statusCode).toBe(200);
    const { userCode, deviceSecret } = startDev.json() as {
      userCode: string;
      deviceSecret: string;
    };
    const approveDev = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/approve',
      headers: { cookie: t.cookie },
      payload: { userCode },
    });
    expect(approveDev.statusCode).toBe(200);
    const pollDev = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      payload: { deviceSecret },
    });
    expect(pollDev.statusCode).toBe(200);
    const devCookie = `${pollDev.cookies[0]!.name}=${pollDev.cookies[0]!.value}`;
    expect(pollDev.cookies[0]?.maxAge).toBe(24 * 3600);

    // 2. Mint a session via PA-225 passkey login.
    const origin = 'https://agents.example.test';
    const host = 'agents.example.test';
    const regStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/start',
      headers: { cookie: t.cookie, origin, host },
      payload: { label: 'Laptop' },
    });
    const fake = createFakePasskey({ rpId: host, origin });
    const regVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/register/verify',
      headers: { cookie: t.cookie, origin, host },
      payload: {
        challengeId: regStart.json().challengeId,
        label: 'Laptop',
        response: fake.createRegistration({ challenge: regStart.json().options.challenge }),
      },
    });
    expect(regVerify.statusCode).toBe(201);

    const authStart = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/start',
      headers: { origin, host },
      payload: {},
    });
    const authVerify = await t.app.inject({
      method: 'POST',
      url: '/api/auth/passkeys/login/verify',
      headers: { origin, host, 'user-agent': 'PasskeyLaptop/1.0' },
      payload: {
        challengeId: authStart.json().challengeId,
        response: fake.createAssertion({ challenge: authStart.json().options.challenge }),
      },
    });
    expect(authVerify.statusCode).toBe(200);
    const pkCookie = `${authVerify.cookies[0]!.name}=${authVerify.cookies[0]!.value}`;
    expect(authVerify.cookies[0]?.maxAge).toBe(24 * 3600);

    // Advance 18h, then 12h (30h total — past 24h fixed TTL!) keeping both active.
    for (const delta of [18 * HOUR, 12 * HOUR]) {
      advance(delta);
      const rDev = await t.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { cookie: devCookie },
      });
      expect(rDev.statusCode).toBe(200);
      expect(rDev.cookies).toHaveLength(1);

      const rPk = await t.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { cookie: pkCookie },
      });
      expect(rPk.statusCode).toBe(200);
      expect(rPk.cookies).toHaveLength(1);
    }

    // Active sessions list reports the updated sliding expiresAt (capped at T0 + 48h) and omits the idle initial session.
    const listed = await t.app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie: pkCookie },
    });
    expect(listed.statusCode).toBe(200);
    const sessions = listed.json().sessions as {
      id: string;
      userAgent: string | null;
      expiresAt: number;
      lastSeenAt: number;
    }[];
    // Original t.cookie sat idle for 30h > 24h -> automatically pruned from list.
    expect(sessions).toHaveLength(2);
    for (const s of sessions) {
      expect(s.expiresAt).toBe(T0 + 48 * HOUR);
      expect(s.lastSeenAt).toBe(now());
    }

    // Reaching the 48h absolute cap expires both sessions even though they were active.
    advance(18 * HOUR);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: devCookie } }))
        .statusCode,
    ).toBe(401);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: pkCookie } }))
        .statusCode,
    ).toBe(401);
  });

  it('does not expire or emit Set-Cookie for hub credentials', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { t, advance } = await bootWithClock(T0, {
      POCKETAGENT_SESSION_TTL_HOURS: '24',
      POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '48',
    });
    const minted = t.context.hubCredentials.mint('Main Hub');
    advance(400 * DAY);
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
