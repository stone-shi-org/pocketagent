import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeDeviceCode, sessionIdPrefix, sessionPublicId } from '@pocketagent/node-kit';
import { HUB_AUTH_COOKIE_NAME } from '../src/auth.js';
import {
  HUB_TOKEN,
  createTestHub,
  registerHost,
  startStubBackend,
  type StubBackend,
  type TestHub,
} from './helpers.js';

describe('Hub device approval, active login sessions & /h/** isolation (PA-224)', () => {
  const hubs: TestHub[] = [];
  const backends: StubBackend[] = [];

  afterEach(async () => {
    while (hubs.length > 0) await hubs.pop()?.cleanup();
    while (backends.length > 0) await backends.pop()?.close();
  });

  async function bootHub(opts?: {
    deviceAuthTtlMs?: number;
    deviceAuthMaxPending?: number;
    loggerStream?: NodeJS.WritableStream;
  }) {
    const backend = await startStubBackend();
    backends.push(backend);
    const hub = await createTestHub({
      ...(opts?.deviceAuthTtlMs === undefined ? {} : { deviceAuthTtlMs: opts.deviceAuthTtlMs }),
      ...(opts?.deviceAuthMaxPending === undefined
        ? {}
        : { deviceAuthMaxPending: opts.deviceAuthMaxPending }),
      ...(opts?.loggerStream ? { loggerStream: opts.loggerStream } : {}),
    });
    hubs.push(hub);
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });
    return { hub, backend, origin: hub.baseUrl };
  }

  it('approves a new browser on the Hub over plain HTTP, proxies hosts, audits safely, and revokes sessions', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(chunk.toString('utf8')));

    const { hub, backend, origin } = await bootHub({ loggerStream: logStream });
    const approverRawSid = hub.cookie.split('=')[1]!;
    const approverPrefix = sessionIdPrefix(approverRawSid);
    const phoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1) Safari/604.1';

    // 1. Start device login on Hub (plain HTTP 127.0.0.1 — works without HTTPS or hostname!)
    const startRes = await fetch(`${origin}/api/auth/device/start`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'user-agent': phoneUa },
      body: '{}',
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      userCode: string;
      deviceSecret: string;
      expiresAt: number;
      pollIntervalMs: number;
    };
    expect(started.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(backend.requests).toHaveLength(0);

    // 2. Poll before approval -> pending, no cookie
    const pendingRes = await fetch(`${origin}/api/auth/device/poll`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'user-agent': phoneUa },
      body: JSON.stringify({ deviceSecret: started.deviceSecret }),
    });
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toMatchObject({ status: 'pending' });
    expect(pendingRes.headers.get('set-cookie')).toBeNull();

    // 3. Lookup & approve from logged-in Hub browser session
    const lookupRes = await fetch(`${origin}/api/auth/device/lookup`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ userCode: started.userCode }),
    });
    expect(lookupRes.status).toBe(200);
    expect(await lookupRes.json()).toMatchObject({
      request: { userCode: started.userCode, userAgent: phoneUa },
    });

    const approveRes = await fetch(`${origin}/api/auth/device/approve`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ userCode: started.userCode }),
    });
    expect(approveRes.status).toBe(200);

    // Second approve with reused code fails and logs warn
    const reuseRes = await fetch(`${origin}/api/auth/device/approve`, {
      method: 'POST',
      headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ userCode: started.userCode }),
    });
    expect(reuseRes.status).toBe(404);

    // 4. Poll mints pocketagent_hub_sid cookie and grants access to bound backends
    const approvedPoll = await fetch(`${origin}/api/auth/device/poll`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'user-agent': phoneUa },
      body: JSON.stringify({ deviceSecret: started.deviceSecret }),
    });
    expect(approvedPoll.status).toBe(200);
    expect(await approvedPoll.json()).toMatchObject({ status: 'approved', ok: true });
    const setCookie = approvedPoll.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${HUB_AUTH_COOKIE_NAME}=`);
    const phoneCookie = setCookie.split(';')[0]!;
    const phoneRawSid = phoneCookie.split('=')[1]!;

    // Second poll with same secret grants nothing
    const replayPoll = await fetch(`${origin}/api/auth/device/poll`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceSecret: started.deviceSecret }),
    });
    expect(await replayPoll.json()).toEqual({ status: 'expired' });
    expect(replayPoll.headers.get('set-cookie')).toBeNull();

    // New browser reaches proxied backend host through Hub
    const proxied = await fetch(`${origin}/h/dev01/api/sessions`, {
      headers: { cookie: phoneCookie },
    });
    expect(proxied.status).toBe(200);
    expect(backend.requests).toHaveLength(1);

    // 5. Active Hub sessions list + per-session revocation
    const sessionsRes = await fetch(`${origin}/api/auth/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(sessionsRes.status).toBe(200);
    const sessionsText = await sessionsRes.text();
    expect(sessionsText).not.toContain(approverRawSid);
    expect(sessionsText).not.toContain(phoneRawSid);
    const { sessions } = JSON.parse(sessionsText) as {
      sessions: { id: string; idPrefix: string; userAgent: string | null; current: boolean }[];
    };
    expect(sessions).toHaveLength(2);
    const phoneSession = sessions.find((s) => !s.current);
    expect(phoneSession?.id).toBe(sessionPublicId(phoneRawSid));
    expect(phoneSession?.userAgent).toBe(phoneUa);

    const revokeRes = await fetch(`${origin}/api/auth/sessions/${phoneSession!.id}`, {
      method: 'DELETE',
      headers: { cookie: hub.cookie, origin },
    });
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ ok: true, revokedCurrent: false });

    // Revoked Hub session immediately gets 401 on proxied and Hub routes
    const afterRevokeProxy = await fetch(`${origin}/h/dev01/api/sessions`, {
      headers: { cookie: phoneCookie },
    });
    expect(afterRevokeProxy.status).toBe(401);
    const afterRevokeHosts = await fetch(`${origin}/api/hub/hosts`, {
      headers: { cookie: phoneCookie },
    });
    expect(afterRevokeHosts.status).toBe(401);

    // Audit log check
    const allLogs = logChunks.join('');
    expect(allLogs).toContain('hub device login approved');
    expect(allLogs).toContain('hub device login succeeded');
    expect(allLogs).toContain('failed hub device approval attempt');
    expect(allLogs).toContain('hub auth session revoked');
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

  it('refuses Hub device approval and session routes for every non-cookie principal', async () => {
    const { hub, origin } = await bootHub();
    const phm = hub.context.mcpTokens.mint('fleet:test');

    const nonCookieHeaders: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${HUB_TOKEN}` },
      { authorization: `Bearer ${phm.token}` },
      { authorization: 'Bearer pam_fake-backend-mcp-token' },
      { authorization: 'Bearer pax_fake-extension-token' },
      { authorization: 'Bearer pah_fake-hub-cred' },
    ];

    for (const extra of nonCookieHeaders) {
      for (const ep of [
        { method: 'POST', path: '/api/auth/device/lookup', body: '{"userCode":"AAAA-AAAA"}' },
        { method: 'POST', path: '/api/auth/device/approve', body: '{"userCode":"AAAA-AAAA"}' },
        { method: 'POST', path: '/api/auth/device/deny', body: '{"userCode":"AAAA-AAAA"}' },
        { method: 'GET', path: '/api/auth/sessions' },
        { method: 'DELETE', path: '/api/auth/sessions/abc' },
      ]) {
        const res = await fetch(`${origin}${ep.path}`, {
          method: ep.method,
          headers: {
            origin,
            ...(ep.body ? { 'content-type': 'application/json' } : {}),
            ...extra,
          },
          ...(ep.body ? { body: ep.body } : {}),
        });
        expect(res.status, `${ep.method} ${ep.path}`).toBe(401);
      }
    }
  });

  it('blocks EVERY device-auth and auth-session route under /h/<id>/ without dialing the backend', async () => {
    const { hub, backend, origin } = await bootHub();

    const blocked: { method: string; path: string; body?: string }[] = [
      { method: 'POST', path: '/h/dev01/api/auth/device/start', body: '{}' },
      { method: 'POST', path: '/h/dev01/api/auth/device/poll', body: '{"deviceSecret":"x"}' },
      { method: 'POST', path: '/h/dev01/api/auth/device/lookup', body: '{"userCode":"AAAA-AAAA"}' },
      { method: 'POST', path: '/h/dev01/api/auth/device/approve', body: '{"userCode":"AAAA-AAAA"}' },
      { method: 'POST', path: '/h/dev01/api/auth/device/deny', body: '{"userCode":"AAAA-AAAA"}' },
      { method: 'POST', path: '/h/dev01/api/auth/DEVICE/start', body: '{}' },
      { method: 'POST', path: '/h/dev01/api/auth/%64evice/start', body: '{}' },
      { method: 'GET', path: '/h/dev01/api/auth/sessions' },
      { method: 'DELETE', path: '/h/dev01/api/auth/sessions/abc' },
      { method: 'GET', path: '/h/dev01/api/auth/SESSIONS' },
      { method: 'GET', path: '/h/dev01/api/auth/%73essions' },
    ];

    for (const item of blocked) {
      const res = await fetch(`${origin}${item.path}`, {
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

  it('enforces Hub Origin checks, pending cap, and rate limits', async () => {
    const { hub, origin } = await bootHub({ deviceAuthMaxPending: 2 });

    // Foreign Origin refused on start & poll
    for (const path of ['/api/auth/device/start', '/api/auth/device/poll']) {
      const res = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ deviceSecret: 'x'.repeat(32) }),
      });
      expect(res.status, path).toBe(403);
    }

    // Pending cap holds at 2
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${origin}/api/auth/device/start`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(r.status).toBe(200);
    }
    const third = await fetch(`${origin}/api/auth/device/start`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: { code: string } }).error.code).toBe('too_many_pending');

    // Rate limit on approve
    let sawApproveLimit = false;
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${origin}/api/auth/device/approve`, {
        method: 'POST',
        headers: { cookie: hub.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ userCode: 'AAAA-AAAA' }),
      });
      if (r.status === 429) sawApproveLimit = true;
    }
    expect(sawApproveLimit).toBe(true);
  });
});
