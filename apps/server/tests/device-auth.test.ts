import { PassThrough } from 'node:stream';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DeviceApprovalStore,
  normalizeDeviceCode,
  sessionIdPrefix,
  sessionPublicId,
} from '@pocketagent/node-kit';
import { AUTH_COOKIE_NAME } from '@pocketagent/protocol';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { createTestApp, makeConfig, makeWorkspace, TEST_TOKEN, type TestApp } from './helpers.js';

const LAN_HTTP_ORIGIN = 'http://192.168.1.50:8787';
const LAN_HTTP_HOST = '192.168.1.50:8787';
const PINNED_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

describe('node-kit DeviceApprovalStore & session IDs (PA-224)', () => {
  it('enforces single-use, secret binding, deny, expiry, and non-evicting pending cap', () => {
    const store = new DeviceApprovalStore({ ttlMs: 1_000, maxPending: 3, pollIntervalMs: 500 });

    const started = store.start({
      ip: '192.168.1.99',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1',
      now: 10_000,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(started.deviceSecret.length).toBeGreaterThanOrEqual(32);

    // Code alone cannot poll a session
    expect(store.poll(started.userCode, 10_050)).toEqual({ status: 'expired' });
    expect(store.poll(normalizeDeviceCode(started.userCode), 10_050)).toEqual({ status: 'expired' });

    // Valid secret polls pending
    expect(store.poll(started.deviceSecret, 10_100)).toEqual({
      status: 'pending',
      expiresAt: 11_000,
    });

    // Lookup accepts lowercase without hyphen and returns requesting device metadata
    const preview = store.lookup(started.userCode.replace('-', '').toLowerCase(), 10_200);
    expect(preview).toEqual({
      userCode: started.userCode,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1',
      ip: '192.168.1.99',
      createdAt: 10_000,
      expiresAt: 11_000,
    });

    // Approve consumes the user code immediately
    const approved = store.approve(started.userCode, 'approver1234', 10_300);
    expect(approved).not.toBeNull();
    expect(store.lookup(started.userCode, 10_350)).toBeNull();
    expect(store.approve(started.userCode, 'approver1234', 10_350)).toBeNull();

    // First poll with device secret yields approved and consumes the entry
    const firstPoll = store.poll(started.deviceSecret, 10_400);
    expect(firstPoll).toEqual({
      status: 'approved',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1',
      ip: '192.168.1.99',
      approvedBySessionIdPrefix: 'approver1234',
    });
    expect(store.size).toBe(0);

    // Reused device secret grants nothing
    expect(store.poll(started.deviceSecret, 10_450)).toEqual({ status: 'expired' });

    // Deny invalidates code and reports denied once to the polling device
    const toDeny = store.start({ ip: '10.0.0.5', userAgent: 'BadBot/1.0', now: 20_000 });
    expect(toDeny.ok).toBe(true);
    if (!toDeny.ok) return;
    expect(store.deny(toDeny.userCode, 20_100)).toEqual({ ip: '10.0.0.5', userAgent: 'BadBot/1.0' });
    expect(store.lookup(toDeny.userCode, 20_150)).toBeNull();
    expect(store.approve(toDeny.userCode, 'approver1234', 20_150)).toBeNull();
    expect(store.poll(toDeny.deviceSecret, 20_200)).toEqual({ status: 'denied' });
    expect(store.poll(toDeny.deviceSecret, 20_250)).toEqual({ status: 'expired' });

    // Expiry: unapproved request never decays into approval
    const expiring = store.start({ ip: '10.0.0.9', userAgent: 'Phone', now: 30_000 });
    expect(expiring.ok).toBe(true);
    if (!expiring.ok) return;
    expect(store.lookup(expiring.userCode, 31_000)).toBeNull();
    expect(store.approve(expiring.userCode, 'approver1234', 31_000)).toBeNull();
    expect(store.poll(expiring.deviceSecret, 31_000)).toEqual({ status: 'expired' });

    // Pending cap holds without evicting existing entries
    const s1 = store.start({ ip: '10.0.0.1', userAgent: 'A', now: 40_000 });
    const s2 = store.start({ ip: '10.0.0.2', userAgent: 'B', now: 40_001 });
    const s3 = store.start({ ip: '10.0.0.3', userAgent: 'C', now: 40_002 });
    const s4 = store.start({ ip: '10.0.0.4', userAgent: 'D', now: 40_003 });
    expect(s1.ok && s2.ok && s3.ok).toBe(true);
    expect(s4).toEqual({ ok: false, reason: 'too_many_pending' });
    expect(store.size).toBe(3);
    // First entry is still intact
    if (s1.ok) {
      expect(store.lookup(s1.userCode, 40_010)).not.toBeNull();
    }
    // After expiry, new start succeeds again
    const s5 = store.start({ ip: '10.0.0.5', userAgent: 'E', now: 42_000 });
    expect(s5.ok).toBe(true);
  });

  it('derives non-reversible public session IDs and prefixes', () => {
    const raw = 'secret-cookie-value-abcdefghijklmnopqrstuvwxyz';
    const pub = sessionPublicId(raw);
    const prefix = sessionIdPrefix(raw);
    expect(pub).toMatch(/^[0-9a-f]{24}$/);
    expect(prefix).toBe(pub.slice(0, 12));
    expect(pub).not.toContain('secret');
    expect(raw).not.toContain(pub);
    expect(sessionPublicId(raw)).toBe(pub);
    expect(sessionPublicId(`${raw}-other`)).not.toBe(pub);
  });
});

describe('server device approval & active login sessions (PA-224)', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.cleanup();
    }
  });

  async function boot(opts?: {
    config?: Record<string, string>;
    deviceAuthTtlMs?: number;
    deviceAuthMaxPending?: number;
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
        ...(opts?.deviceAuthTtlMs === undefined ? {} : { deviceAuthTtlMs: opts.deviceAuthTtlMs }),
        ...(opts?.deviceAuthMaxPending === undefined
          ? {}
          : { deviceAuthMaxPending: opts.deviceAuthMaxPending }),
      },
    );
    apps.push(t);
    return t;
  }

  it('approves a new browser over plain HTTP with no master token, audits safely, and revokes sessions', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(chunk.toString('utf8')));

    const t = await boot({ loggerStream: logStream });
    const approverRawSid = t.cookie.split('=')[1]!;
    const approverPrefix = sessionIdPrefix(approverRawSid);
    const phoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1';

    // 1. New browser starts device approval over plain HTTP LAN address (no master token)
    const startRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/start',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST, 'user-agent': phoneUa },
      payload: {},
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json() as {
      userCode: string;
      deviceSecret: string;
      expiresAt: number;
      pollIntervalMs: number;
    };
    expect(started.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(started.deviceSecret.length).toBeGreaterThanOrEqual(32);

    // 2. Poll before approval -> pending, no cookie
    const pendingPoll = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST, 'user-agent': phoneUa },
      payload: { deviceSecret: started.deviceSecret },
    });
    expect(pendingPoll.statusCode).toBe(200);
    expect(pendingPoll.json()).toMatchObject({ status: 'pending', expiresAt: started.expiresAt });
    expect(pendingPoll.cookies).toHaveLength(0);

    // 3. Logged-in browser previews the device details before approving
    const lookupRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/lookup',
      headers: { cookie: t.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { userCode: started.userCode.toLowerCase().replace('-', ' ') },
    });
    expect(lookupRes.statusCode).toBe(200);
    expect(lookupRes.json()).toEqual({
      request: {
        userCode: started.userCode,
        userAgent: phoneUa,
        ip: '127.0.0.1',
        createdAt: expect.any(Number),
        expiresAt: started.expiresAt,
      },
    });

    // 4. Logged-in browser approves the code
    const approveRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/approve',
      headers: { cookie: t.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { userCode: started.userCode },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json()).toMatchObject({ ok: true, userAgent: phoneUa, ip: '127.0.0.1' });

    // Reusing the code for a second lookup or approve fails and logs a warning
    const reuseApprove = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/approve',
      headers: { cookie: t.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { userCode: started.userCode },
    });
    expect(reuseApprove.statusCode).toBe(404);

    // Shoulder-surfed code alone without deviceSecret grants nothing
    const codeOnlyPoll = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { deviceSecret: started.userCode },
    });
    expect(codeOnlyPoll.statusCode).toBe(200);
    expect(codeOnlyPoll.json()).toEqual({ status: 'expired' });
    expect(codeOnlyPoll.cookies).toHaveLength(0);

    // 5. Next poll by the holder of deviceSecret mints a real session cookie
    const approvedPoll = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST, 'user-agent': phoneUa },
      payload: { deviceSecret: started.deviceSecret },
    });
    expect(approvedPoll.statusCode).toBe(200);
    expect(approvedPoll.json()).toMatchObject({ status: 'approved', ok: true });
    const mintedCookie = approvedPoll.cookies.find((c) => c.name === AUTH_COOKIE_NAME);
    expect(mintedCookie).toBeDefined();
    expect(mintedCookie?.httpOnly).toBe(true);
    expect(mintedCookie?.sameSite).toBe('Strict');
    const phoneCookieHeader = `${mintedCookie!.name}=${mintedCookie!.value}`;
    const phoneRawSid = mintedCookie!.value;

    // Second poll with same deviceSecret grants nothing (single-use)
    const replayPoll = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST, 'user-agent': phoneUa },
      payload: { deviceSecret: started.deviceSecret },
    });
    expect(replayPoll.statusCode).toBe(200);
    expect(replayPoll.json()).toEqual({ status: 'expired' });
    expect(replayPoll.cookies).toHaveLength(0);

    // 6. Phone browser is now signed in and can call authenticated endpoints
    const phoneProjects = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: phoneCookieHeader },
    });
    expect(phoneProjects.statusCode).toBe(200);

    // 7. Settings active sessions list shows both sessions and NEVER leaks raw cookie values
    const sessionsRes = await t.app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie: t.cookie },
    });
    expect(sessionsRes.statusCode).toBe(200);
    expect(sessionsRes.body).not.toContain(approverRawSid);
    expect(sessionsRes.body).not.toContain(phoneRawSid);
    const { sessions } = sessionsRes.json() as {
      sessions: {
        id: string;
        idPrefix: string;
        userAgent: string | null;
        createdAt: number;
        lastSeenAt: number;
        expiresAt: number;
        current: boolean;
      }[];
    };
    expect(sessions).toHaveLength(2);
    const currentRow = sessions.find((s) => s.current);
    const phoneRow = sessions.find((s) => !s.current);
    expect(currentRow?.idPrefix).toBe(approverPrefix);
    expect(phoneRow?.userAgent).toBe(phoneUa);
    expect(phoneRow?.id).toBe(sessionPublicId(phoneRawSid));

    // 8. Revoking the phone session immediately causes 401 on its next request
    const revokeRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${phoneRow!.id}`,
      headers: { cookie: t.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json()).toEqual({ ok: true, revokedCurrent: false });

    const phoneAfterRevoke = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: phoneCookieHeader },
    });
    expect(phoneAfterRevoke.statusCode).toBe(401);

    const phoneMeAfterRevoke = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: phoneCookieHeader },
    });
    expect(phoneMeAfterRevoke.json()).toMatchObject({ authenticated: false });

    // Approver session still works
    const approverStillOk = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: t.cookie },
    });
    expect(approverStillOk.statusCode).toBe(200);

    // 9. Self-revocation returns revokedCurrent: true, clears cookie, and subsequent requests 401
    const selfRevoke = await t.app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${currentRow!.id}`,
      headers: { cookie: t.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
    });
    expect(selfRevoke.statusCode).toBe(200);
    expect(selfRevoke.json()).toEqual({ ok: true, revokedCurrent: true });
    const approverAfterSelfRevoke = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: t.cookie },
    });
    expect(approverAfterSelfRevoke.statusCode).toBe(401);

    // 10. Audit log verification: metadata logged, NEVER code, secret, or raw cookies!
    const allLogs = logChunks.join('');
    expect(allLogs).toContain('device login approved');
    expect(allLogs).toContain('device login succeeded');
    expect(allLogs).toContain('failed device approval attempt');
    expect(allLogs).toContain('auth session revoked');
    expect(allLogs).toContain(approverPrefix);
    expect(allLogs).toContain(sessionIdPrefix(phoneRawSid));
    expect(allLogs).toContain(phoneUa);
    for (const sensitive of [
      started.userCode,
      normalizeDeviceCode(started.userCode),
      started.deviceSecret,
      approverRawSid,
      phoneRawSid,
    ]) {
      expect(allLogs).not.toContain(sensitive);
    }
  });

  it('refuses device approval and session management for EVERY non-cookie principal class', async () => {
    const t = await boot();
    const startedRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/start',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: {},
    });
    const started = startedRes.json() as { userCode: string; deviceSecret: string };
    const sessionsRes = await t.app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie: t.cookie },
    });
    const sessionId = (sessionsRes.json() as { sessions: { id: string }[] }).sessions[0]!.id;

    // Mint every non-cookie principal class:
    const hubBind = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'Test Hub' },
    });
    const hubToken = (hubBind.json() as { token: string }).token;
    const pamMinted = t.context.mcpTokens.mint('MCP Client', ['read', 'sessions', 'planner', 'admin']);
    const pwCode = t.context.pageWatchTokens.createPairingCode('Chrome Ext');
    const pwExchanged = t.context.pageWatchTokens.exchangePairingCode(pwCode.code, '127.0.0.1');
    expect(pwExchanged).not.toBeNull();
    const paxToken = pwExchanged!.minted.token;
    const phmToken = 'phm_fake-hub-mcp-token-for-principal-class-test';
    const notesIssued = t.context.notesMcpAttach.issue('sess-test', 'Vault');

    const endpoints: { method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: object }[] = [
      { method: 'POST', url: '/api/auth/device/lookup', payload: { userCode: started.userCode } },
      { method: 'POST', url: '/api/auth/device/approve', payload: { userCode: started.userCode } },
      { method: 'POST', url: '/api/auth/device/deny', payload: { userCode: started.userCode } },
      { method: 'GET', url: '/api/auth/sessions' },
      { method: 'DELETE', url: `/api/auth/sessions/${sessionId}` },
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
          headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST, ...principal.headers },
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

    // Confirm the pending device code was NEVER approved by any of those calls
    const stillPending = await t.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { deviceSecret: started.deviceSecret },
    });
    expect(stillPending.json()).toMatchObject({ status: 'pending' });
    expect(stillPending.cookies).toHaveLength(0);

    // In-process MCP principal (`request.mcpPrincipal`, even if a cookie is also present)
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
      const start2 = await mcpApp.inject({
        method: 'POST',
        url: '/api/auth/device/start',
        headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: {},
      });
      const code2 = (start2.json() as { userCode: string }).userCode;
      for (const ep of [
        { method: 'POST' as const, url: '/api/auth/device/lookup', payload: { userCode: code2 } },
        { method: 'POST' as const, url: '/api/auth/device/approve', payload: { userCode: code2 } },
        { method: 'POST' as const, url: '/api/auth/device/deny', payload: { userCode: code2 } },
        { method: 'GET' as const, url: '/api/auth/sessions' },
        { method: 'DELETE' as const, url: '/api/auth/sessions/nonexistent' },
      ]) {
        const res = await mcpApp.inject({
          method: ep.method,
          url: ep.url,
          headers: {
            cookie: mcpCookie,
            origin: LAN_HTTP_ORIGIN,
            host: LAN_HTTP_HOST,
            'x-test-mcp-principal': '1',
          },
          ...(ep.payload ? { payload: ep.payload } : {}),
        });
        expect(res.statusCode, `MCP principal on ${ep.method} ${ep.url}`).toBe(403);
        expect(res.json().error.code).toBe('cookie_session_required');
      }
    } finally {
      await mcpApp.close();
      mcpDb.close();
      ws.cleanup();
    }
  });

  it('enforces expiry, deny, Origin checks, pending cap, rate limits, and in-memory-only restart clearing', async () => {
    // 1. Short TTL expiry: unapproved request expires cleanly (never decays into approval)
    const tExp = await boot({ deviceAuthTtlMs: 30 });
    const startExp = await tExp.app.inject({
      method: 'POST',
      url: '/api/auth/device/start',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: {},
    });
    const expData = startExp.json() as { userCode: string; deviceSecret: string };
    await new Promise((r) => setTimeout(r, 50));

    expect(
      (
        await tExp.app.inject({
          method: 'POST',
          url: '/api/auth/device/approve',
          headers: { cookie: tExp.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
          payload: { userCode: expData.userCode },
        })
      ).statusCode,
    ).toBe(404);
    const pollExp = await tExp.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { deviceSecret: expData.deviceSecret },
    });
    expect(pollExp.json()).toEqual({ status: 'expired' });
    expect(pollExp.cookies).toHaveLength(0);

    // 2. Deny path
    const startDeny = await tExp.app.inject({
      method: 'POST',
      url: '/api/auth/device/start',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: {},
    });
    const denyData = startDeny.json() as { userCode: string; deviceSecret: string };
    // Boot fresh app with normal TTL for deny, Origin, pending cap, and rate-limit tests
    expect(denyData.userCode).toBeTruthy();

    const tCap = await boot({ deviceAuthMaxPending: 3 });
    // Foreign Origin refused on unauthenticated start & poll
    for (const url of ['/api/auth/device/start', '/api/auth/device/poll']) {
      const badOrigin = await tCap.app.inject({
        method: 'POST',
        url,
        headers: { origin: 'https://evil.example', host: LAN_HTTP_HOST },
        payload: { deviceSecret: 'x'.repeat(32) },
      });
      expect(badOrigin.statusCode, url).toBe(403);
      expect(badOrigin.json().error.code).toBe('forbidden_origin');
    }

    // Pending cap holds at 3
    const codes: { userCode: string; deviceSecret: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await tCap.app.inject({
        method: 'POST',
        url: '/api/auth/device/start',
        headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: {},
      });
      expect(r.statusCode).toBe(200);
      codes.push(r.json() as { userCode: string; deviceSecret: string });
    }
    const fourth = await tCap.app.inject({
      method: 'POST',
      url: '/api/auth/device/start',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: {},
    });
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().error.code).toBe('too_many_pending');

    // Deny one pending entry and verify poll returns denied with no cookie
    const denyRes = await tCap.app.inject({
      method: 'POST',
      url: '/api/auth/device/deny',
      headers: { cookie: tCap.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { userCode: codes[0]!.userCode },
    });
    expect(denyRes.statusCode).toBe(200);
    const deniedPoll = await tCap.app.inject({
      method: 'POST',
      url: '/api/auth/device/poll',
      headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
      payload: { deviceSecret: codes[0]!.deviceSecret },
    });
    expect(deniedPoll.json()).toEqual({ status: 'denied' });
    expect(deniedPoll.cookies).toHaveLength(0);

    // 3. Rate limits on start, poll, lookup, approve
    const tRate = await boot();
    const startStatuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await tRate.app.inject({
        method: 'POST',
        url: '/api/auth/device/start',
        headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: {},
      });
      startStatuses.push(r.statusCode);
    }
    expect(startStatuses).toContain(429);

    const pollStatuses: number[] = [];
    for (let i = 0; i < 65; i++) {
      const r = await tRate.app.inject({
        method: 'POST',
        url: '/api/auth/device/poll',
        headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: { deviceSecret: 'a'.repeat(32) },
      });
      pollStatuses.push(r.statusCode);
    }
    expect(pollStatuses).toContain(429);

    const lookupStatuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await tRate.app.inject({
        method: 'POST',
        url: '/api/auth/device/lookup',
        headers: { cookie: tRate.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: { userCode: 'AAAA-AAAA' },
      });
      lookupStatuses.push(r.statusCode);
    }
    expect(lookupStatuses).toContain(429);

    const approveStatuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await tRate.app.inject({
        method: 'POST',
        url: '/api/auth/device/approve',
        headers: { cookie: tRate.cookie, origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: { userCode: 'AAAA-AAAA' },
      });
      approveStatuses.push(r.statusCode);
    }
    expect(approveStatuses).toContain(429);

    // 4. In-memory only: restarting the server clears all pending codes
    const ws = makeWorkspace();
    const sharedDb = openDatabase(':memory:');
    const bootShared = () =>
      buildApp({
        config: makeConfig({ POCKETAGENT_WORKSPACE_ROOTS: ws.root }),
        db: sharedDb,
        plannerWorkspacesRoot: path.join(ws.root, 'planner-workspaces'),
        plannerSkillsRoot: path.join(ws.root, 'planner-skills'),
        attachmentStagingDir: path.join(ws.root, 'attachment-staging'),
        browserOptions: { findExecutable: () => null },
        enableNotesSync: false,
        legacyProviderEnv: {},
        serveStatic: false,
      });
    const firstBoot = await bootShared();
    await firstBoot.app.ready();
    let restartSecret = '';
    try {
      const res = await firstBoot.app.inject({
        method: 'POST',
        url: '/api/auth/device/start',
        headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: {},
      });
      restartSecret = (res.json() as { deviceSecret: string }).deviceSecret;
    } finally {
      await firstBoot.app.close();
    }
    const secondBoot = await bootShared();
    await secondBoot.app.ready();
    try {
      const afterRestart = await secondBoot.app.inject({
        method: 'POST',
        url: '/api/auth/device/poll',
        headers: { origin: LAN_HTTP_ORIGIN, host: LAN_HTTP_HOST },
        payload: { deviceSecret: restartSecret },
      });
      expect(afterRestart.json()).toEqual({ status: 'expired' });
    } finally {
      await secondBoot.app.close();
      sharedDb.close();
      ws.cleanup();
    }
  });
});
