import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { sessionPublicId } from '@pocketagent/node-kit';
import { rewriteCodeServerProxyLocation } from '../src/proxy/headers.js';
import { createTestApp, TEST_TOKEN, type TestApp } from '../../server/tests/helpers.js';
import {
  HUB_TOKEN,
  createTestHub,
  registerHost,
  startStubBackend,
  type StubBackend,
  type TestHub,
} from './helpers.js';

function wsUrl(hub: TestHub, reqPath: string): string {
  return `${hub.baseUrl.replace('http://', 'ws://')}${reqPath}`;
}

function onceWs<T>(socket: WebSocket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.once(event, (value: T) => resolve(value));
    socket.once('error', reject);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function loginHubSession(baseUrl: string): Promise<{ cookie: string; sessionId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: HUB_TOKEN }),
  });
  expect(res.status).toBe(200);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const sessionId = cookie.slice('pocketagent_hub_sid='.length);
  return { cookie, sessionId };
}

function rawHttpGet(
  baseUrl: string,
  reqPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: 'GET',
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('rewriteCodeServerProxyLocation (PA-238)', () => {
  const opts = { baseUrl: 'http://dev01.tail:8787', basePath: '/h/dev01' };

  it('keeps redirects under /h/<id>/code/ and preserves relative and off-site redirects', () => {
    expect(rewriteCodeServerProxyLocation('/code/?folder=%2Frepo', opts)).toBe(
      '/h/dev01/code/?folder=%2Frepo',
    );
    expect(rewriteCodeServerProxyLocation('/code/static/app.js', opts)).toBe(
      '/h/dev01/code/static/app.js',
    );
    expect(rewriteCodeServerProxyLocation('/code', opts)).toBe('/h/dev01/code');
    expect(rewriteCodeServerProxyLocation('/code?a=1', opts)).toBe('/h/dev01/code?a=1');
    expect(rewriteCodeServerProxyLocation('/?folder=%2Frepo', opts)).toBe(
      '/h/dev01/code/?folder=%2Frepo',
    );
    expect(rewriteCodeServerProxyLocation('/login', opts)).toBe('/h/dev01/code/login');
    expect(rewriteCodeServerProxyLocation('/h/dev01/code/absproxy/3000/', opts)).toBe(
      '/h/dev01/code/absproxy/3000/',
    );
    expect(rewriteCodeServerProxyLocation('http://dev01.tail:8787/code/?folder=%2Frepo', opts)).toBe(
      '/h/dev01/code/?folder=%2Frepo',
    );
    expect(rewriteCodeServerProxyLocation('https://dev01.tail:8787/login?x=1#h', opts)).toBe(
      '/h/dev01/code/login?x=1#h',
    );
    expect(rewriteCodeServerProxyLocation('./static/app.js', opts)).toBe('./static/app.js');
    expect(rewriteCodeServerProxyLocation('https://github.com/login', opts)).toBe(
      'https://github.com/login',
    );
    expect(rewriteCodeServerProxyLocation('//evil.example/x', opts)).toBe('//evil.example/x');
  });
});

describe('Hub /h/<id>/code/* auth gate, header hygiene, and dumb-pipe WS splice (PA-238)', () => {
  let hub: TestHub | null = null;
  let backend: StubBackend | null = null;

  afterEach(async () => {
    if (hub) await hub.cleanup();
    hub = null;
    if (backend) await backend.close();
    backend = null;
  });

  it('refuses unauthenticated requests (302 for top-level nav, 401 for fetch/subresources/WS) and phm_ tokens everywhere without dialing any backend', async () => {
    backend = await startStubBackend();
    hub = await createTestHub();
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl, credential: 'pah_secret-token' });

    // Mint real Hub MCP tokens (`phm_`) through the Hub's token store (both client and coordinator kinds).
    const phm = hub.context.mcpTokens.mintClient('Test Hub MCP', ['read', 'dispatch'], ['dev01']);
    const phmCoord = hub.context.mcpTokens.mint('Coordinator');

    // 1. Top-level browser navigation (Sec-Fetch-Mode: navigate) -> 302 to / (Cache-Control: no-store)
    const navModern = await rawHttpGet(hub.baseUrl, '/h/dev01/code/?folder=%2Frepo', {
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      accept: 'text/html',
    });
    expect(navModern.status).toBe(302);
    expect(navModern.headers.location).toBe('/');
    expect(navModern.headers['cache-control']).toBe('no-store');

    // Plain-HTTP top-level navigation (no Fetch Metadata, Accept: text/html) -> 302 to /
    const navPlain = await rawHttpGet(hub.baseUrl, '/h/dev01/code', {
      accept: 'text/html,application/xhtml+xml',
    });
    expect(navPlain.status).toBe(302);
    expect(navPlain.headers.location).toBe('/');
    expect(navPlain.headers['cache-control']).toBe('no-store');

    // 2. Non-navigation HTTP requests (subresource, fetch, POST) -> 401
    const subresource = await rawHttpGet(hub.baseUrl, '/h/dev01/code/static/app.js', {
      accept: '*/*',
    });
    expect(subresource.status).toBe(401);

    const noCors = await rawHttpGet(hub.baseUrl, '/h/dev01/code/', {
      'sec-fetch-mode': 'no-cors',
      accept: 'text/html',
    });
    expect(noCors.status).toBe(401);

    const postUnauth = await fetch(`${hub.baseUrl}/h/dev01/code/api`, {
      method: 'POST',
      headers: { origin: hub.baseUrl, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(postUnauth.status).toBe(401);

    // 3. Unauthenticated WS upgrades -> 401
    for (const p of ['/h/dev01/code', '/h/dev01/code/', '/h/dev01/code/ws']) {
      const ws = new WebSocket(wsUrl(hub, p));
      await expect(onceWs(ws, 'open'), p).rejects.toThrow(/401/);
    }

    // 4. phm_ Hub MCP tokens (client + coordinator) AND Hub master token as Bearer refused everywhere (HTTP + WS)
    for (const [label, bearer] of [
      ['phm_ Hub MCP client token', phm.token],
      ['phm_ Hub MCP coordinator token', phmCoord.token],
      ['Hub master token as bearer', HUB_TOKEN],
    ] as const) {
      // GET with Accept: text/html + Authorization MUST return 401 (never 302 or 200)
      const getRes = await fetch(`${hub.baseUrl}/h/dev01/code/`, {
        headers: { authorization: `Bearer ${bearer}`, accept: 'text/html' },
        redirect: 'manual',
      });
      expect(getRes.status, `GET with ${label}`).toBe(401);

      const postRes = await fetch(`${hub.baseUrl}/h/dev01/code/api`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bearer}`,
          origin: hub.baseUrl,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      expect(postRes.status, `POST with ${label}`).toBe(401);

      const wsRes = new WebSocket(wsUrl(hub, '/h/dev01/code/ws'), {
        headers: { authorization: `Bearer ${bearer}`, origin: hub.baseUrl },
      });
      await expect(onceWs(wsRes, 'open'), `WS with ${label}`).rejects.toThrow(/401/);
    }

    // phm_ is refused EVEN alongside a valid Hub browser cookie (HTTP + WS)
    const phmWithCookieHttp = await fetch(`${hub.baseUrl}/h/dev01/code/`, {
      headers: { cookie: hub.cookie, authorization: `Bearer ${phm.token}` },
    });
    expect(phmWithCookieHttp.status).toBe(401);

    const phmWithCookieWs = new WebSocket(wsUrl(hub, '/h/dev01/code/ws'), {
      headers: { cookie: hub.cookie, authorization: `Bearer ${phm.token}`, origin: hub.baseUrl },
    });
    await expect(onceWs(phmWithCookieWs, 'open')).rejects.toThrow(/401/);

    // 5. Cross-site Origin on non-GET/HEAD HTTP and WS upgrades -> 403
    const badOriginPost = await fetch(`${hub.baseUrl}/h/dev01/code/api`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(badOriginPost.status).toBe(403);

    const badOriginWs = new WebSocket(wsUrl(hub, '/h/dev01/code/ws'), {
      headers: { cookie: hub.cookie, origin: 'https://evil.example' },
    });
    await expect(onceWs(badOriginWs, 'open')).rejects.toThrow(/403/);

    // Crucial invariant: backend was NEVER dialed!
    expect(backend.requests).toHaveLength(0);
    expect(backend.wsConnections).toHaveLength(0);
  });

  it('strips Hub cookie & client auth, drops upstream Set-Cookie on HTTP and WS 101, rewrites Location, prevents smuggling, and logs only errCode', async () => {
    const logLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(String(chunk));
        cb();
      },
    });
    backend = await startStubBackend();
    hub = await createTestHub({
      config: { trustProxy: true },
      loggerStream,
    });
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl, credential: 'pah_hub-secret-99' });

    // Upstream sends rogue Set-Cookie and root-relative Location redirect
    backend.respondWith((req, res) => {
      if (req.url === '/code/redir') {
        res.writeHead(302, {
          location: '/code/?folder=%2Frepo',
          'set-cookie': 'pocketagent_hub_sid=hijack; Path=/',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': 'code_server_rogue=1; Path=/',
      });
      res.end('ok');
    });

    const getRes = await fetch(`${hub.baseUrl}/h/dev01/code/?folder=%2Frepo`, {
      headers: {
        cookie: hub.cookie,
        authorization: 'Bearer smuggled-client-bearer',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '198.51.100.7',
      },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('set-cookie')).toBeNull();
    const recorded = backend.requests[0]!;
    expect(recorded.url).toBe('/code/?folder=%2Frepo');
    expect(recorded.headers.cookie).toBeUndefined();
    expect(recorded.headers.authorization).toBe('Bearer pah_hub-secret-99');
    expect(recorded.headers['x-forwarded-proto']).toBe('https');
    expect(recorded.headers['x-forwarded-for']).toBe('198.51.100.7');

    // Location redirect stays under /h/dev01/code/ and strips Set-Cookie
    const redirRes = await fetch(`${hub.baseUrl}/h/dev01/code/redir`, {
      headers: { cookie: hub.cookie },
      redirect: 'manual',
    });
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get('location')).toBe('/h/dev01/code/?folder=%2Frepo');
    expect(redirRes.headers.get('set-cookie')).toBeNull();

    // Explicit bodyFramingFor prevents request smuggling on DELETE with body
    const smuggled = 'POST /api/hooks/evil HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n';
    await fetch(`${hub.baseUrl}/h/dev01/code/api`, {
      method: 'DELETE',
      headers: { cookie: hub.cookie, origin: hub.baseUrl, 'content-type': 'text/plain' },
      body: smuggled,
    });
    await fetch(`${hub.baseUrl}/h/dev01/code/ping`, { headers: { cookie: hub.cookie } });
    await new Promise((r) => setTimeout(r, 80));
    expect(backend.requests.map((r) => r.url)).not.toContain('/api/hooks/evil');

    // WebSocket 101 Set-Cookie stripping (raw upstream server emitting Set-Cookie on 101)
    const rogueWsServer = http.createServer();
    const rogueWss = new WebSocketServer({ noServer: true });
    rogueWss.on('headers', (headers) => {
      headers.push('Set-Cookie: ws_rogue=should_drop; Path=/');
    });
    rogueWsServer.on('upgrade', (req, sock, head) => {
      rogueWss.handleUpgrade(req, sock, head, (ws) => {
        ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
      });
    });
    await new Promise<void>((r) => rogueWsServer.listen(0, '127.0.0.1', r));
    const roguePort = (rogueWsServer.address() as AddressInfo).port;
    try {
      registerHost(hub, {
        id: 'rogue',
        baseUrl: `http://127.0.0.1:${roguePort}`,
        credential: 'pah_rogue-cred',
      });
      let upgradeSetCookie: string | string[] | undefined;
      const ws = new WebSocket(wsUrl(hub, '/h/rogue/code/ws'), {
        headers: {
          cookie: hub.cookie,
          origin: hub.baseUrl,
          'x-forwarded-proto': 'https',
        },
        perMessageDeflate: true,
      });
      ws.on('upgrade', (res) => {
        upgradeSetCookie = res.headers['set-cookie'];
      });
      await onceWs(ws, 'open');
      expect(upgradeSetCookie).toBeUndefined();

      const secretFrame = `editor-secret-${crypto.randomUUID()}`;
      ws.send(secretFrame);
      expect((await onceWs<Buffer>(ws, 'message')).toString()).toBe(secretFrame);
      ws.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(logLines.join('')).not.toContain(secretFrame);
    } finally {
      rogueWss.close();
      await new Promise<void>((r) => rogueWsServer.close(() => r()));
    }

    // Dial failure logs errCode, never err.message
    registerHost(hub, { id: 'dead', baseUrl: 'http://127.0.0.1:1', credential: 'pah_dead' });
    const deadHttp = await fetch(`${hub.baseUrl}/h/dead/code/`, {
      headers: { cookie: hub.cookie },
    });
    expect(deadHttp.status).toBe(502);
    const deadWs = new WebSocket(wsUrl(hub, '/h/dead/code/ws'), {
      headers: { cookie: hub.cookie, origin: hub.baseUrl },
    });
    await expect(onceWs(deadWs, 'open')).rejects.toThrow(/502/);

    const parsedLogs = logLines
      .flatMap((line) => line.trim().split('\n'))
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const errorLogs = parsedLogs.filter(
      (l) => l.msg === 'proxy request failed' || l.msg === 'websocket dial failed',
    );
    expect(errorLogs.length).toBeGreaterThanOrEqual(2);
    for (const entry of errorLogs) {
      expect(typeof entry.errCode).toBe('string');
      expect(entry.err).toBeUndefined();
    }
  });

  it('survives a client TCP RST during an unauthenticated upgrade without crashing', async () => {
    backend = await startStubBackend();
    hub = await createTestHub();
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });

    const addr = new URL(hub.baseUrl);
    await new Promise<void>((resolve) => {
      const sock = net.connect(Number(addr.port), addr.hostname, () => {
        sock.write(
          'GET /h/dev01/code/ws HTTP/1.1\r\n' +
            `Host: ${addr.host}\r\n` +
            'Connection: Upgrade\r\n' +
            'Upgrade: websocket\r\n' +
            'Sec-WebSocket-Version: 13\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
        );
        // Reset abruptly before the refusal flushes
        sock.resetAndDestroy();
        setTimeout(resolve, 60);
      });
      sock.on('error', () => resolve());
    });

    // Hub is still healthy and responsive
    const health = await fetch(`${hub.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(backend.wsConnections).toHaveLength(0);
  });

  it('preserves PA-223 sliding-session Set-Cookie on proxied HTTP while validating WS with { slide: false }', async () => {
    let now = 1_700_000_000_000;
    backend = await startStubBackend();
    hub = await createTestHub({
      config: { sessionTtlMs: 3_600_000, sessionMaxLifetimeMs: 24 * 3_600_000 },
      authClock: () => now,
      sessionTouchIntervalMs: 60_000,
    });
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });

    const { cookie, sessionId } = await loginHubSession(hub.baseUrl);
    const initialRow = hub.context.db
      .prepare('SELECT expires_at, last_seen_at FROM hub_sessions WHERE id = ?')
      .get(sessionId) as { expires_at: number; last_seen_at: number };

    // Advance 5 minutes and open a WS -> { slide: false } must NOT touch DB
    now += 5 * 60_000;
    const ws = new WebSocket(wsUrl(hub, '/h/dev01/code/ws'), {
      headers: { cookie, origin: hub.baseUrl },
    });
    await onceWs(ws, 'open');
    ws.close();
    const afterWsRow = hub.context.db
      .prepare('SELECT expires_at, last_seen_at FROM hub_sessions WHERE id = ?')
      .get(sessionId) as { expires_at: number; last_seen_at: number };
    expect(afterWsRow.expires_at).toBe(initialRow.expires_at);
    expect(afterWsRow.last_seen_at).toBe(initialRow.last_seen_at);

    // Proxied HTTP request slides expires_at and re-issues Set-Cookie
    const res = await fetch(`${hub.baseUrl}/h/dev01/code/`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`pocketagent_hub_sid=${sessionId}`);
    const afterHttpRow = hub.context.db
      .prepare('SELECT expires_at, last_seen_at FROM hub_sessions WHERE id = ?')
      .get(sessionId) as { expires_at: number; last_seen_at: number };
    expect(afterHttpRow.expires_at).toBe(now + 3_600_000);
  });
});

describe('Hub /h/<id>/code/* live WebSocket teardown (PA-238)', () => {
  let hub: TestHub | null = null;
  let backendA: StubBackend | null = null;
  let backendB: StubBackend | null = null;

  afterEach(async () => {
    if (hub) await hub.cleanup();
    hub = null;
    if (backendA) await backendA.close();
    backendA = null;
    if (backendB) await backendB.close();
    backendB = null;
  });

  it('closes live sockets immediately on Hub logout, per-session revocation, and host disable/removal without disturbing siblings', async () => {
    backendA = await startStubBackend();
    backendB = await startStubBackend();
    hub = await createTestHub();
    registerHost(hub, { id: 'host-a', baseUrl: backendA.baseUrl });
    registerHost(hub, { id: 'host-b', baseUrl: backendB.baseUrl });

    const sess1 = await loginHubSession(hub.baseUrl);
    const sess2 = await loginHubSession(hub.baseUrl);

    const ws1A = new WebSocket(wsUrl(hub, '/h/host-a/code/ws'), {
      headers: { cookie: sess1.cookie, origin: hub.baseUrl },
    });
    const ws1B = new WebSocket(wsUrl(hub, '/h/host-b/code/ws'), {
      headers: { cookie: sess1.cookie, origin: hub.baseUrl },
    });
    const ws2A = new WebSocket(wsUrl(hub, '/h/host-a/code/ws'), {
      headers: { cookie: sess2.cookie, origin: hub.baseUrl },
    });
    await Promise.all([onceWs(ws1A, 'open'), onceWs(ws1B, 'open'), onceWs(ws2A, 'open')]);

    // 1. Revoking sess2 from sess1 closes ws2A immediately, leaving ws1A and ws1B alive.
    const ws2AClosed = new Promise<void>((r) => ws2A.once('close', () => r()));
    const revokeRes = await fetch(
      `${hub.baseUrl}/api/auth/sessions/${sessionPublicId(sess2.sessionId)}`,
      {
        method: 'DELETE',
        headers: { cookie: sess1.cookie, origin: hub.baseUrl },
      },
    );
    expect(revokeRes.status).toBe(200);
    await ws2AClosed;
    await waitFor(() => hub!.context.sockets.countForSession(sess2.sessionId) === 0);

    ws1A.send('1a-alive');
    expect((await onceWs<Buffer>(ws1A, 'message')).toString()).toBe('1a-alive');
    ws1B.send('1b-alive');
    expect((await onceWs<Buffer>(ws1B, 'message')).toString()).toBe('1b-alive');

    // 2. Removing host-b closes ws1B immediately, leaving ws1A alive.
    const ws1BClosed = new Promise<void>((r) => ws1B.once('close', () => r()));
    const removeRes = await fetch(`${hub.baseUrl}/api/hub/hosts/host-b`, {
      method: 'DELETE',
      headers: { cookie: sess1.cookie, origin: hub.baseUrl },
    });
    expect(removeRes.status).toBe(200);
    await ws1BClosed;
    await waitFor(() => hub!.context.sockets.countFor('host-b') === 0);

    ws1A.send('1a-still-alive');
    expect((await onceWs<Buffer>(ws1A, 'message')).toString()).toBe('1a-still-alive');

    // 3. Logging out sess1 closes ws1A immediately.
    const ws1AClosed = new Promise<void>((r) => ws1A.once('close', () => r()));
    const logoutRes = await fetch(`${hub.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: sess1.cookie, origin: hub.baseUrl },
    });
    expect(logoutRes.status).toBe(200);
    await ws1AClosed;
    await waitFor(() => hub!.context.sockets.countForSession(sess1.sessionId) === 0);
  });

  it('closes live sockets immediately when a host is disabled (enabled: false)', async () => {
    backendA = await startStubBackend();
    hub = await createTestHub();
    registerHost(hub, { id: 'host-a', baseUrl: backendA.baseUrl });

    const ws = new WebSocket(wsUrl(hub, '/h/host-a/code/ws'), {
      headers: { cookie: hub.cookie, origin: hub.baseUrl },
    });
    await onceWs(ws, 'open');

    const closed = new Promise<void>((r) => ws.once('close', () => r()));
    const patchRes = await fetch(`${hub.baseUrl}/api/hub/hosts/host-a`, {
      method: 'PATCH',
      headers: {
        cookie: hub.cookie,
        origin: hub.baseUrl,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    await closed;
    await waitFor(() => hub!.context.sockets.countFor('host-a') === 0);
  });

  it('closes live /h/<id>/code/* WebSockets automatically on idle TTL and absolute lifetime cap expiry via periodic sweep', async () => {
    let now = 1_700_000_000_000;
    backendA = await startStubBackend();
    hub = await createTestHub({
      config: {
        sessionTtlMs: 60 * 60_000, // 1h idle TTL
        sessionMaxLifetimeMs: 2 * 60 * 60_000, // 2h absolute cap
      },
      authClock: () => now,
      sessionTouchIntervalMs: 60_000,
      sessionExpirySweepIntervalMs: 25,
    });
    registerHost(hub, { id: 'host-a', baseUrl: backendA.baseUrl });

    const sessA = await loginHubSession(hub.baseUrl);
    const wsA = new WebSocket(wsUrl(hub, '/h/host-a/code/ws'), {
      headers: { cookie: sessA.cookie, origin: hub.baseUrl },
    });
    await onceWs(wsA, 'open');

    now += 30 * 60_000;
    const sessB = await loginHubSession(hub.baseUrl);
    const wsB = new WebSocket(wsUrl(hub, '/h/host-a/code/ws'), {
      headers: { cookie: sessB.cookie, origin: hub.baseUrl },
    });
    await onceWs(wsB, 'open');

    // 1. Idle TTL expiry for sessA with zero HTTP traffic
    const closedA = new Promise<void>((r) => wsA.once('close', () => r()));
    now += 31 * 60_000; // t = 61m > 60m
    await closedA;
    await waitFor(() => hub!.context.sockets.countForSession(sessA.sessionId) === 0);

    wsB.send('b-alive');
    expect((await onceWs<Buffer>(wsB, 'message')).toString()).toBe('b-alive');

    // 2. Slide sessB twice, then cross its 2h absolute cap (30m + 120m = 150m)
    now += 25 * 60_000; // t = 86m
    expect((await fetch(`${hub.baseUrl}/h/host-a/code/ping`, { headers: { cookie: sessB.cookie } })).status).toBe(200);
    now += 54 * 60_000; // t = 140m
    expect((await fetch(`${hub.baseUrl}/h/host-a/code/ping`, { headers: { cookie: sessB.cookie } })).status).toBe(200);

    const closedB = new Promise<void>((r) => wsB.once('close', () => r()));
    now += 11 * 60_000; // t = 151m > 150m absolute cap (only 11m idle)
    await closedB;
    await waitFor(() => hub!.context.sockets.countForSession(sessB.sessionId) === 0);

    const afterCap = await fetch(`${hub.baseUrl}/h/host-a/code/`, { headers: { cookie: sessB.cookie } });
    expect(afterCap.status).toBe(401);
  });
});

// PA-276: binds a POSIX filesystem Unix domain socket (`code-server.sock`), which is unsupported on Windows.
describe.skipIf(process.platform === 'win32')(
  'End-to-end 2-hop Hub -> real Backend -> Unix-socket code-server (PA-238; POSIX Unix socket)',
  () => {
  let hub: TestHub | null = null;
  let backend: TestApp | null = null;
  let csServer: http.Server | null = null;
  let csWss: WebSocketServer | null = null;
  let tmpDir: string | null = null;

  afterEach(async () => {
    if (hub) await hub.cleanup();
    hub = null;
    if (backend) await backend.cleanup();
    backend = null;
    csWss?.close();
    csWss = null;
    if (csServer) {
      const srv = csServer;
      csServer = null;
      await new Promise<void>((r) => srv.close(() => r()));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('proxies HTTP + WS across Hub -> bound Backend -> Unix-socket code-server with full secret isolation and backend credential revocation teardown', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-238-e2e-'));
    const sockPath = path.join(tmpDir, 'code-server.sock');

    const csRequests: { url: string; headers: http.IncomingHttpHeaders }[] = [];
    const csWsHeaders: http.IncomingHttpHeaders[] = [];

    csServer = http.createServer((req, res) => {
      csRequests.push({ url: req.url ?? '/', headers: { ...req.headers } });
      if (req.url === '/redir-root') {
        res.writeHead(302, {
          location: '/?folder=%2Fdata%2Frepo',
          'set-cookie': 'cs_rogue=1; Path=/',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'cs_rogue=2; Path=/',
      });
      res.end('<h1>fake-code-server</h1>');
    });
    csWss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
    csWss.on('headers', (headers) => {
      headers.push('Set-Cookie: cs_ws_rogue=3; Path=/');
    });
    csServer.on('upgrade', (req, sock, head) => {
      csWss!.handleUpgrade(req, sock, head, (ws) => {
        csWsHeaders.push({ ...req.headers });
        ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
      });
    });
    await new Promise<void>((r) => csServer!.listen(sockPath, r));

    // Real backend with POCKETAGENT_CODE_SERVER_SOCKET pointing to Unix socket
    backend = await createTestApp({ POCKETAGENT_CODE_SERVER_SOCKET: sockPath });
    await backend.app.listen({ host: '127.0.0.1', port: 0 });
    const backendPort = (backend.app.server.address() as AddressInfo).port;
    const backendUrl = `http://127.0.0.1:${backendPort}`;

    // Real Hub bound to the real backend via the real POST /api/hub/hosts/:id/bind handshake
    hub = await createTestHub({ config: { trustProxy: true } });
    const addRes = await fetch(`${hub.baseUrl}/api/hub/hosts`, {
      method: 'POST',
      headers: { cookie: hub.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'alpha', label: 'Alpha', baseUrl: backendUrl }),
    });
    expect(addRes.status).toBe(200);
    const bindRes = await fetch(`${hub.baseUrl}/api/hub/hosts/alpha/bind`, {
      method: 'POST',
      headers: { cookie: hub.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ token: TEST_TOKEN, label: 'E2E Hub' }),
    });
    expect(bindRes.status).toBe(200);

    // 1. Bare `/h/alpha/code?folder=...` redirects through Backend & Hub to `/h/alpha/code/?folder=...`
    const bareRes = await fetch(`${hub.baseUrl}/h/alpha/code?folder=%2Frepo`, {
      headers: { cookie: hub.cookie },
      redirect: 'manual',
    });
    expect(bareRes.status).toBe(302);
    expect(bareRes.headers.get('location')).toBe('/h/alpha/code/?folder=%2Frepo');
    expect(bareRes.headers.get('set-cookie')).toBeNull();

    // 2. Proxied GET reaches Unix-socket code-server with NO Hub cookie, NO pah_, and HTTPS proto propagated
    const pageRes = await fetch(`${hub.baseUrl}/h/alpha/code/?folder=%2Frepo`, {
      headers: { cookie: hub.cookie, 'x-forwarded-proto': 'https' },
    });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain('fake-code-server');
    expect(pageRes.headers.get('set-cookie')).toBeNull();
    expect(csRequests[0]?.url).toBe('/?folder=%2Frepo');
    expect(csRequests[0]?.headers.cookie).toBeUndefined();
    expect(csRequests[0]?.headers.authorization).toBeUndefined();
    expect(csRequests[0]?.headers['x-forwarded-proto']).toBe('https');

    // 3. Root-relative redirect from code-server (`/?folder=...`) rewrites across both hops to `/h/alpha/code/?folder=...`
    const redirRes = await fetch(`${hub.baseUrl}/h/alpha/code/redir-root`, {
      headers: { cookie: hub.cookie },
      redirect: 'manual',
    });
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get('location')).toBe('/h/alpha/code/?folder=%2Fdata%2Frepo');
    expect(redirRes.headers.get('set-cookie')).toBeNull();

    // 4. WebSocket across both hops (with permessage-deflate), Set-Cookie stripped, no secrets forwarded
    let wsUpgradeCookie: string | string[] | undefined;
    const ws = new WebSocket(wsUrl(hub, '/h/alpha/code/ws?reconnectionToken=tok1'), {
      headers: {
        cookie: hub.cookie,
        origin: hub.baseUrl,
        'x-forwarded-proto': 'https',
      },
      perMessageDeflate: true,
    });
    ws.on('upgrade', (res) => {
      wsUpgradeCookie = res.headers['set-cookie'];
    });
    await onceWs(ws, 'open');
    expect(wsUpgradeCookie).toBeUndefined();
    expect(csWsHeaders[0]?.cookie).toBeUndefined();
    expect(csWsHeaders[0]?.authorization).toBeUndefined();
    expect(csWsHeaders[0]?.['x-forwarded-proto']).toBe('https');

    ws.send('two-hop-hello');
    expect((await onceWs<Buffer>(ws, 'message')).toString()).toBe('two-hop-hello');

    // 5. Revoking the Hub credential on the Backend immediately closes the 2-hop WS
    //    and turns subsequent Hub requests to alpha into 502 host_credential_rejected
    //    (keeping the operator's Hub session alive).
    const hubsRes = await fetch(`${backendUrl}/api/auth/hubs`, {
      headers: { cookie: backend.cookie },
    });
    const hubsJson = (await hubsRes.json()) as { hubs: { id: string }[] };
    const credId = hubsJson.hubs[0]!.id;

    const wsClosed = new Promise<void>((r) => ws.once('close', () => r()));
    const revokeRes = await fetch(`${backendUrl}/api/auth/hubs/${credId}`, {
      method: 'DELETE',
      headers: { cookie: backend.cookie, origin: backendUrl },
    });
    expect(revokeRes.status).toBe(200);
    await wsClosed;

    const afterRevoke = await fetch(`${hub.baseUrl}/h/alpha/code/`, {
      headers: { cookie: hub.cookie },
    });
    expect(afterRevoke.status).toBe(502);
    const afterBody = (await afterRevoke.json()) as { error: { code: string } };
    expect(afterBody.error.code).toBe('host_credential_rejected');
  });
});
