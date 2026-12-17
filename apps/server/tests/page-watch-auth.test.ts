import { afterEach, describe, expect, it } from 'vitest';
import { PAGE_WATCH_TOKEN_PREFIX_LENGTH, PAGE_WATCH_TOKEN_SCHEME_PREFIX } from '@pocketagent/protocol';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

const PINNED_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER_EXT_ID = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const PINNED_ORIGIN = `chrome-extension://${PINNED_EXT_ID}`;
const OTHER_ORIGIN = `chrome-extension://${OTHER_EXT_ID}`;

describe('Page Watch pax_ credential class & pairing (PA-215)', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.cleanup();
    }
  });

  async function boot(overrides: Record<string, string> = {}): Promise<TestApp> {
    const t = await createTestApp({ POCKETAGENT_EXTENSION_ID: PINNED_EXT_ID, ...overrides });
    apps.push(t);
    return t;
  }

  async function pairViaSettings(t: TestApp, label = 'Work Chrome'): Promise<{ id: string; token: string; prefix: string }> {
    const codeRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/page-watch/pair-code',
      headers: { cookie: t.cookie },
      payload: { label },
    });
    expect(codeRes.statusCode).toBe(201);
    const { code } = codeRes.json() as { code: string; expiresAt: number };
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const exchangeRes = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: PINNED_ORIGIN },
      payload: { code },
    });
    expect(exchangeRes.statusCode).toBe(201);
    const exchanged = exchangeRes.json() as {
      token: string;
      client: { id: string; label: string; tokenPrefix: string };
    };
    expect(exchanged.token.startsWith(PAGE_WATCH_TOKEN_SCHEME_PREFIX)).toBe(true);
    expect(exchanged.client.tokenPrefix).toBe(exchanged.token.slice(0, PAGE_WATCH_TOKEN_PREFIX_LENGTH));
    expect(exchanged.client.label).toBe(label);
    return { id: exchanged.client.id, token: exchanged.token, prefix: exchanged.client.tokenPrefix };
  }

  it('mints pairing codes ONLY via a real cookie session (refuses Hub credential, unauth, and pax_)', async () => {
    const t = await boot();

    // Unauthenticated -> 401
    const unauth = await t.app.inject({
      method: 'POST',
      url: '/api/auth/page-watch/pair-code',
      payload: { label: 'Unauth' },
    });
    expect(unauth.statusCode).toBe(401);

    // Hub credential -> 403 (must be a browser cookie session)
    const hubBind = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'Test Hub' },
    });
    expect(hubBind.statusCode).toBe(200);
    const hubToken = (hubBind.json() as { token: string }).token;

    const viaHub = await t.app.inject({
      method: 'POST',
      url: '/api/auth/page-watch/pair-code',
      headers: { authorization: `Bearer ${hubToken}` },
      payload: { label: 'From Hub' },
    });
    expect(viaHub.statusCode).toBe(403);
    expect((viaHub.json() as { error: { code: string } }).error.code).toBe('cookie_session_required');

    // Existing pax_ token -> 401 outside /api/page-watch/*
    const paired = await pairViaSettings(t);
    const viaPax = await t.app.inject({
      method: 'POST',
      url: '/api/auth/page-watch/pair-code',
      headers: { authorization: `Bearer ${paired.token}` },
      payload: { label: 'Self-mint' },
    });
    expect(viaPax.statusCode).toBe(401);
  });

  it('enforces pinned extension Origin and single-use / expiry on pairing exchange', async () => {
    const t = await boot();

    const codeRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/page-watch/pair-code',
      headers: { cookie: t.cookie },
      payload: { label: 'Chrome' },
    });
    const { code } = codeRes.json() as { code: string };

    // Missing Origin -> 403
    const noOrigin = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      payload: { code },
    });
    expect(noOrigin.statusCode).toBe(403);

    // Wrong extension Origin -> 403
    const wrongExt = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: OTHER_ORIGIN },
      payload: { code },
    });
    expect(wrongExt.statusCode).toBe(403);

    // Web origin -> 403
    const webOrigin = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: 'http://127.0.0.1:8787' },
      payload: { code },
    });
    expect(webOrigin.statusCode).toBe(403);

    // Valid pinned extension Origin -> 201
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: PINNED_ORIGIN },
      payload: { code },
    });
    expect(ok.statusCode).toBe(201);

    // Single-use: second exchange with the same code -> 401
    const replay = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: PINNED_ORIGIN },
      payload: { code },
    });
    expect(replay.statusCode).toBe(401);

    // Expired code -> rejected
    const expired = t.context.pageWatchTokens.createPairingCode('Expired', 1_000, 100);
    expect(t.context.pageWatchTokens.exchangePairingCode(expired.code, '127.0.0.1', undefined, 2_000)).toBeNull();
  });

  it('fails closed on /api/page-watch/* when POCKETAGENT_EXTENSION_ID is unset', async () => {
    const t = await createTestApp({});
    apps.push(t);

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/page-watch/config',
      headers: { origin: PINNED_ORIGIN },
    });
    expect(res.statusCode).toBe(403);
    expect((res.json() as { error: { code: string } }).error.code).toBe('extension_not_configured');
  });

  it('accepts pax_ ONLY on /api/page-watch/* with pinned Origin and rejects pax_ with 401 everywhere else', async () => {
    const t = await boot();
    const paired = await pairViaSettings(t);

    // Accepted on /api/page-watch/* with pinned Origin
    const ok = await t.app.inject({
      method: 'GET',
      url: '/api/page-watch/config',
      headers: { origin: PINNED_ORIGIN, authorization: `Bearer ${paired.token}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe(PINNED_ORIGIN);

    // Refused on /api/page-watch/* with wrong Origin -> 403 (even on GET)
    const badOrigin = await t.app.inject({
      method: 'GET',
      url: '/api/page-watch/config',
      headers: { origin: OTHER_ORIGIN, authorization: `Bearer ${paired.token}` },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Refused on state-changing POST /api/page-watch/* when Origin is missing -> 403
    const missingOriginPost = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/coderpad/sync',
      headers: { authorization: `Bearer ${paired.token}` },
      payload: {},
    });
    expect(missingOriginPost.statusCode).toBe(403);

    // Cookie session alone is NOT accepted on /api/page-watch/*
    const cookieOnPw = await t.app.inject({
      method: 'GET',
      url: '/api/page-watch/config',
      headers: { origin: PINNED_ORIGIN, cookie: t.cookie },
    });
    expect(cookieOnPw.statusCode).toBe(401);

    // A pax_ token on ANY other route is strictly 401 (even if a cookie were present)
    const forbiddenRoutes: Array<{ method: 'GET' | 'POST'; url: string }> = [
      { method: 'GET', url: '/api/projects' },
      { method: 'GET', url: '/api/sessions' },
      { method: 'GET', url: '/api/settings' },
      { method: 'GET', url: '/api/planner/chats' },
      { method: 'GET', url: '/api/auth/page-watch/tokens' },
      { method: 'GET', url: '/api/browser-context/status' },
      { method: 'GET', url: '/api/mcp/tokens' },
      { method: 'POST', url: '/mcp' },
    ];
    for (const r of forbiddenRoutes) {
      const res = await t.app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it('stores only sha256 + prefix (no reveal) and enforces immediate revocation', async () => {
    const t = await boot();
    const paired = await pairViaSettings(t, 'Laptop Chrome');

    // SQLite row has digest and prefix only — raw token never stored
    const row = t.db
      .prepare('SELECT id, label, token_sha256, token_prefix FROM page_watch_tokens WHERE id = ?')
      .get(paired.id) as { id: string; label: string; token_sha256: string; token_prefix: string };
    expect(row.token_prefix).toBe(paired.prefix);
    expect(row.token_sha256).not.toBe(paired.token);
    expect(row.token_sha256).toHaveLength(64);
    expect(JSON.stringify(row)).not.toContain(paired.token);

    // Settings listing returns prefix only, never the raw token
    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/auth/page-watch/tokens',
      headers: { cookie: t.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(paired.token);
    const listed = listRes.json() as { tokens: Array<{ id: string; tokenPrefix: string }>; extensionId: string };
    expect(listed.extensionId).toBe(PINNED_EXT_ID);
    expect(listed.tokens).toHaveLength(1);
    expect(listed.tokens[0]?.tokenPrefix).toBe(paired.prefix);

    // Revoke -> immediate 401 on very next request (read fresh per request)
    const delRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/auth/page-watch/tokens/${paired.id}`,
      headers: { cookie: t.cookie },
    });
    expect(delRes.statusCode).toBe(204);

    const afterRevoke = await t.app.inject({
      method: 'GET',
      url: '/api/page-watch/config',
      headers: { origin: PINNED_ORIGIN, authorization: `Bearer ${paired.token}` },
    });
    expect(afterRevoke.statusCode).toBe(401);
  });
});
