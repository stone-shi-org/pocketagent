import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Duplex, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { AUTH_COOKIE_NAME, MCP_SCOPES, PROTOCOL_VERSION } from '@pocketagent/protocol';
import { sessionPublicId } from '@pocketagent/node-kit';
import { buildApp } from '../src/app.js';
import {
  isCodeServerPath,
  refuseCodeServerUpgrade,
  rewriteCodeServerLocation,
  stripCodeServerPrefix,
} from '../src/code-server/index.js';
import { openDatabase } from '../src/db/index.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { createTestApp, makeConfig, makeWorkspace, TEST_TOKEN, waitFor, type TestApp } from './helpers.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface RecordedWs {
  url: string;
  headers: http.IncomingHttpHeaders;
  socket: WebSocket;
}

interface FakeCodeServer {
  readonly targetEnv: string;
  readonly origin: string | null;
  readonly requests: RecordedRequest[];
  readonly wsConnections: RecordedWs[];
  respondWith(handler: ((req: http.IncomingMessage, res: http.ServerResponse) => void) | null): void;
  onWsSocket(handler: ((ws: WebSocket, req: http.IncomingMessage) => void) | null): void;
  setUpgradeExtraHeaders(headers: string[]): void;
  close(): Promise<void>;
}

async function startFakeCodeServer(mode: 'unix' | 'http'): Promise<FakeCodeServer> {
  const requests: RecordedRequest[] = [];
  const wsConnections: RecordedWs[] = [];
  let customHttp: ((req: http.IncomingMessage, res: http.ServerResponse) => void) | null = null;
  let customWs: ((ws: WebSocket, req: http.IncomingMessage) => void) | null = null;
  let upgradeExtraHeaders: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        body: Buffer.concat(chunks),
      });
      if (customHttp) {
        customHttp(req, res);
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-fake-code-server': '1',
      });
      res.end(`<html><body>fake-code-server:${req.url ?? '/'}</body></html>`);
    });
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  wss.on('headers', (headers) => {
    for (const extra of upgradeExtraHeaders) headers.push(extra);
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsConnections.push({
        url: req.url ?? '/',
        headers: { ...req.headers },
        socket: ws,
      });
      if (customWs) {
        customWs(ws, req);
        return;
      }
      ws.on('message', (data, isBinary) => {
        ws.send(data, { binary: isBinary });
      });
    });
  });

  let tempDir: string | null = null;
  let targetEnv: string;
  let origin: string | null = null;

  if (mode === 'unix') {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-cs-sock-'));
    fs.chmodSync(tempDir, 0o700);
    const socketPath = path.join(tempDir, 'code-server.sock');
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    targetEnv = socketPath;
  } else {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    targetEnv = origin;
  }

  return {
    targetEnv,
    origin,
    requests,
    wsConnections,
    respondWith(handler) {
      customHttp = handler;
    },
    onWsSocket(handler) {
      customWs = handler;
    },
    setUpgradeExtraHeaders(headers) {
      upgradeExtraHeaders = headers;
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function onceWs<T>(ws: WebSocket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    ws.once(event, (value: T) => resolve(value));
    ws.once('error', reject);
  });
}

async function loginCookie(baseUrl: string): Promise<{ cookie: string; sessionId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: TEST_TOKEN }),
  });
  expect(res.status).toBe(200);
  const raw = res.headers.get('set-cookie') ?? '';
  const pair = raw.split(';')[0] ?? '';
  const sessionId = pair.startsWith(`${AUTH_COOKIE_NAME}=`)
    ? pair.slice(`${AUTH_COOKIE_NAME}=`.length)
    : '';
  expect(sessionId.length).toBeGreaterThan(10);
  return { cookie: pair, sessionId };
}

describe('code-server path matching and prefix stripping (PA-228)', () => {
  it('gates /code and /code/* (plus encoded /%63ode) while leaving /codex and /codefoo alone', () => {
    for (const p of ['/code', '/code/', '/code/x', '/code/?folder=%2Ftmp', '/%63ode', '/%63ode/x']) {
      expect(isCodeServerPath(p), p).toBe(true);
    }
    for (const p of ['/', '/codex', '/codefoo', '/code-server', '/code.js', '/api/code']) {
      expect(isCodeServerPath(p), p).toBe(false);
    }
  });

  it('strips /code prefix cleanly and rejects traversal or encoded separators', () => {
    expect(stripCodeServerPrefix('/code')).toBe('/');
    expect(stripCodeServerPrefix('/code/')).toBe('/');
    expect(stripCodeServerPrefix('/code/?folder=%2Fdata%2Frepo')).toBe('/?folder=%2Fdata%2Frepo');
    expect(stripCodeServerPrefix('/code/static/out/app.js?v=1')).toBe('/static/out/app.js?v=1');

    for (const bad of [
      '/%63ode/',
      '/code/../api/projects',
      '/code/./x',
      '/code/a%2Fb',
      '/code\\x',
      '/code/%ZZ',
      '/codex',
    ]) {
      expect(stripCodeServerPrefix(bad), bad).toBeNull();
    }
  });

  it('rewrites Location headers targeting root or loopback target origin into /code/', () => {
    const httpTarget = {
      kind: 'http' as const,
      origin: 'http://127.0.0.1:8080',
      host: '127.0.0.1:8080',
      hostname: '127.0.0.1',
      port: 8080,
    };
    const unixTarget = { kind: 'unix' as const, socketPath: '/tmp/code.sock' };

    expect(rewriteCodeServerLocation('/login?to=%2F', unixTarget)).toBe('/code/login?to=%2F');
    expect(rewriteCodeServerLocation('/?folder=%2Frepo', unixTarget)).toBe('/code/?folder=%2Frepo');
    expect(rewriteCodeServerLocation('/code/absproxy/3000', unixTarget)).toBe('/code/absproxy/3000');
    expect(rewriteCodeServerLocation('./static/x', unixTarget)).toBe('./static/x');
    expect(rewriteCodeServerLocation('http://127.0.0.1:8080/foo?a=1', httpTarget)).toBe('/code/foo?a=1');
    expect(rewriteCodeServerLocation('http://127.0.0.1:8080/code/bar', httpTarget)).toBe('/code/bar');
    expect(rewriteCodeServerLocation('https://example.com/elsewhere', httpTarget)).toBe(
      'https://example.com/elsewhere',
    );
    expect(rewriteCodeServerLocation('//evil.example/x', unixTarget)).toBe('//evil.example/x');
  });
});

describe('code-server auth gate, SPA boundary, and bearer refusal (PA-228)', () => {
  let fake: FakeCodeServer | null = null;
  let cleanupApp: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanupApp) {
      await cleanupApp();
      cleanupApp = null;
    }
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it('gates /code/* without dialing code-server and keeps /codex and /codefoo on the public SPA shell', async () => {
    fake = await startFakeCodeServer('unix');
    const ws = makeWorkspace();
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-webdist-'));
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>PA-SPA-SHELL</body></html>');

    const db = openDatabase(':memory:');
    const config = makeConfig({
      POCKETAGENT_WORKSPACE_ROOTS: ws.root,
      POCKETAGENT_WEB_DIST: webDist,
      POCKETAGENT_CODE_SERVER_SOCKET: fake.targetEnv,
      POCKETAGENT_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
    });
    const { app, context } = await buildApp({
      config,
      db,
      plannerWorkspacesRoot: path.join(ws.root, 'planner-workspaces'),
      plannerSkillsRoot: path.join(ws.root, 'planner-skills'),
      attachmentStagingDir: path.join(ws.root, 'attachment-staging'),
      enableNotesSync: false,
      browserOptions: { findExecutable: () => null },
      legacyProviderEnv: {},
      serveStatic: true,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    cleanupApp = async () => {
      app.server.closeAllConnections?.();
      await app.close();
      db.close();
      ws.cleanup();
      fs.rmSync(webDist, { recursive: true, force: true });
    };

    // 1. Sibling non-/code/ paths stay on the public SPA shell even when signed out.
    for (const spaPath of ['/codex', '/codefoo', '/code-server']) {
      const res = await fetch(`${baseUrl}${spaPath}`);
      expect(res.status, spaPath).toBe(200);
      expect(await res.text()).toContain('PA-SPA-SHELL');
    }

    // 2. Unauthenticated non-navigation requests under /code/* get 401 and never dial code-server.
    for (const gatedPath of ['/code', '/code/', '/code/x', '/code/static/app.js', '/%63ode/x']) {
      const res = await fetch(`${baseUrl}${gatedPath}`, {
        headers: { accept: '*/*' },
        redirect: 'manual',
      });
      expect(res.status, gatedPath).toBe(401);
    }

    // 3. Unauthenticated top-level browser navigations redirect 302 to login (/) — both with
    //    Sec-Fetch-Mode: navigate (HTTPS/localhost) and plain HTTP LAN (Accept: text/html only).
    //    Use raw `http.request` so Node/undici's Fetch forbidden-header policy doesn't overwrite
    //    `sec-fetch-mode` with `cors`.
    const rawGet = (reqPath: string, headers: http.OutgoingHttpHeaders) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = http.request(
          `${baseUrl}${reqPath}`,
          { method: 'GET', headers },
          (res) => {
            res.resume();
            resolve({ status: res.statusCode ?? 0, headers: res.headers });
          },
        );
        req.on('error', reject);
        req.end();
      });

    const navFetchMeta = await rawGet('/code/?folder=%2Ftmp%2Fproj', {
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      accept: 'text/html',
    });
    expect(navFetchMeta.status).toBe(302);
    expect(navFetchMeta.headers.location).toBe('/');
    expect(navFetchMeta.headers['cache-control']).toBe('no-store');

    // A browser fetch() with Sec-Fetch-Mode: cors gets 401 even if Accept includes text/html.
    const fetchCorsHtml = await rawGet('/code/?folder=%2Ftmp%2Fproj', {
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      accept: 'text/html',
    });
    expect(fetchCorsHtml.status).toBe(401);

    const navPlainHttp = await rawGet('/code/', {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    expect(navPlainHttp.status).toBe(302);
    expect(navPlainHttp.headers.location).toBe('/');
    expect(navPlainHttp.headers['cache-control']).toBe('no-store');

    // Subresource over plain HTTP (no Sec-Fetch-*, Accept: text/css) gets 401, not a redirect.
    const subresource = await rawGet('/code/static/style.css', {
      accept: 'text/css,*/*;q=0.1',
    });
    expect(subresource.status).toBe(401);

    // 4. Unauthenticated WebSocket upgrade under /code/ gets 401 and never dials code-server.
    for (const wsPath of ['/code', '/code/', '/code/ws']) {
      const sock = new WebSocket(`${baseUrl.replace('http://', 'ws://')}${wsPath}`);
      await expect(onceWs(sock, 'open')).rejects.toThrow(/401/);
    }

    // 5. Mint every non-Hub bearer credential class (plus a revoked & forged `pah_`)
    //    and assert EVERY ONE is refused on HTTP & WS under /code/.
    //    (A valid bound `pah_` Hub credential IS accepted since PA-238 — tested below.)
    const revokedHubMinted = context.hubCredentials.mint('Revoked Hub');
    context.hubCredentials.revoke(revokedHubMinted.id);
    const pamMinted = context.mcpTokens.mint('Test MCP', ['read', 'sessions', 'planner']);
    const notesMinted = context.notesMcpAttach.issue('sess-notes', 'Vault');
    const paxMinted = context.pageWatchTokens.mint('Test Ext');
    const phmToken = 'phm_fake-hub-mcp-token-for-code-server-test';

    const bearerCases = [
      { name: 'revoked hub credential (pah_)', token: revokedHubMinted.token },
      { name: 'forged hub credential (pah_)', token: 'pah_not-a-valid-hub-credential' },
      { name: 'MCP client token (pam_)', token: pamMinted.token },
      { name: 'Hub MCP token (phm_)', token: phmToken },
      { name: 'Notes MCP token (pan_)', token: notesMinted.token },
      { name: 'Page Watch token (pax_)', token: paxMinted.token },
      { name: 'master token as bearer', token: TEST_TOKEN },
    ];

    for (const c of bearerCases) {
      // GET with Accept: text/html + Authorization must still get 401 (never 302 or 200).
      const getRes = await fetch(`${baseUrl}/code/`, {
        headers: {
          authorization: `Bearer ${c.token}`,
          accept: 'text/html',
        },
        redirect: 'manual',
      });
      expect(getRes.status, `GET /code/ with ${c.name}`).toBe(401);

      // POST to subpath
      const postRes = await fetch(`${baseUrl}/code/api/test`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${c.token}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      expect(postRes.status, `POST /code/api/test with ${c.name}`).toBe(401);

      // WebSocket upgrade
      const wsSock = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
        headers: { authorization: `Bearer ${c.token}` },
      });
      await expect(onceWs(wsSock, 'open'), `WS /code/ws with ${c.name}`).rejects.toThrow(/401/);
    }

    // `pax_` is refused even alongside a valid browser cookie (HTTP + WS).
    const { cookie } = await loginCookie(baseUrl);
    const paxWithCookie = await fetch(`${baseUrl}/code/`, {
      headers: { cookie, authorization: `Bearer ${paxMinted.token}` },
    });
    expect(paxWithCookie.status).toBe(401);
    const paxWsWithCookie = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie, authorization: `Bearer ${paxMinted.token}` },
    });
    await expect(onceWs(paxWsWithCookie, 'open')).rejects.toThrow(/401/);

    // 6. Verify fake code-server was NEVER dialed by any unauthenticated or bearer attempt!
    expect(fake.requests).toHaveLength(0);
    expect(fake.wsConnections).toHaveLength(0);
  });

  it('refuses in-process MCP principals even through InternalApiClient on /code/*', async () => {
    fake = await startFakeCodeServer('unix');
    const t = await createTestApp({ POCKETAGENT_CODE_SERVER_SOCKET: fake.targetEnv });
    cleanupApp = t.cleanup;

    // Exercise the real `InternalApiClient` wired into `McpServerService`.
    const internalApi = (t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } })
      .opts.deps.api;
    const mcpPrincipal = {
      id: 'mcp-test-client',
      label: 'mcp-test',
      scopes: [...MCP_SCOPES],
    };

    for (const url of ['/code', '/code/', '/code/?folder=%2Ftmp', '/code/static/app.js']) {
      const res = await internalApi.request<{ error: { code: string } }>(mcpPrincipal, 'GET', url);
      expect(res.status, url).toBe(403);
      expect(res.body.error.code, url).toBe('cookie_session_required');
    }
    expect(fake.requests).toHaveLength(0);
  });
});

describe.each(['unix', 'http'] as const)('code-server proxy over %s target (PA-228)', (mode) => {
  let fake: FakeCodeServer | null = null;
  let t: TestApp | null = null;
  let baseUrl = '';
  let logLines: string[] = [];

  async function boot(extraEnv: Record<string, string> = {}, extraOpts: Parameters<typeof createTestApp>[11] = {}) {
    fake = await startFakeCodeServer(mode);
    logLines = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(String(chunk));
        cb();
      },
    });
    t = await createTestApp(
      {
        LOG_LEVEL: 'info',
        POCKETAGENT_CODE_SERVER_SOCKET: fake.targetEnv,
        // Even if a legacy external URL is present, the local SSO proxy takes precedence.
        POCKETAGENT_CODE_SERVER_URL: 'https://legacy.example.com/code/',
        ...extraEnv,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      extraOpts,
    );
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it('advertises /code/ on HostInfo, redirects bare /code to /code/, and proxies HTTP with cookie/header hygiene', async () => {
    await boot();
    const { cookie } = await loginCookie(baseUrl);

    // HostInfo advertises `/code/` overriding legacy external URL.
    const projectsRes = await fetch(`${baseUrl}/api/projects`, { headers: { cookie } });
    expect(projectsRes.status).toBe(200);
    const projects = (await projectsRes.json()) as { host: { codeServerBaseUrl: string | null } };
    expect(projects.host.codeServerBaseUrl).toBe('/code/');

    // Settings reports `fixed.codeServerProxyEnabled === true`.
    const settingsRes = await fetch(`${baseUrl}/api/settings`, { headers: { cookie } });
    expect(settingsRes.status).toBe(200);
    const settings = (await settingsRes.json()) as { fixed: { codeServerProxyEnabled?: boolean } };
    expect(settings.fixed.codeServerProxyEnabled).toBe(true);

    // Bare `/code?folder=...` redirects 302 to `/code/?folder=...` so relative assets resolve.
    const bareRes = await fetch(`${baseUrl}/code?folder=%2Ftmp%2Fproj`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(bareRes.status).toBe(302);
    expect(bareRes.headers.get('location')).toBe('/code/?folder=%2Ftmp%2Fproj');
    expect(bareRes.headers.get('cache-control')).toBe('no-store');

    // Upstream returns a rogue Set-Cookie and a custom header; PocketAgent must drop Set-Cookie
    // and NOT overwrite code-server's response with APP_CSP.
    fake!.respondWith((req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'pocketagent_sid=hijacked; Path=/',
        'x-upstream-url': req.url ?? '',
      });
      res.end('<html><body><script>window.__ok = true;</script></body></html>');
    });

    const pageRes = await fetch(`${baseUrl}/code/?folder=%2Ftmp%2Fproj`, {
      headers: {
        cookie,
        authorization: 'Bearer stray-client-auth',
        'x-forwarded-for': '203.0.113.99',
        'x-forwarded-proto': 'https',
      },
    });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain('window.__ok = true;');
    // Code-server's Set-Cookie was stripped; PocketAgent's APP_CSP was not imposed.
    expect(pageRes.headers.get('set-cookie')).toBeNull();
    expect(pageRes.headers.get('content-security-policy')).toBeNull();
    expect(pageRes.headers.get('x-upstream-url')).toBe('/?folder=%2Ftmp%2Fproj');

    // Verify what code-server actually received: stripped cookie/auth, replaced x-forwarded-*.
    const received = fake!.requests[0];
    expect(received?.url).toBe('/?folder=%2Ftmp%2Fproj');
    expect(received?.headers.cookie).toBeUndefined();
    expect(received?.headers.authorization).toBeUndefined();
    expect(received?.headers.host).toBe(new URL(baseUrl).host);
    expect(received?.headers['x-forwarded-host']).toBe(new URL(baseUrl).host);
    expect(received?.headers['x-forwarded-for']).not.toBe('203.0.113.99');
    expect(received?.headers['x-forwarded-proto']).toBe('http');

    // Rewrites Location redirects targeting root or loopback target origin into /code/.
    fake!.respondWith((req, res) => {
      const loc =
        req.url === '/ext'
          ? 'https://example.com/out'
          : req.url === '/orig' && fake!.origin
            ? `${fake!.origin}/workspace?a=1`
            : '/workspace?a=1';
      res.writeHead(302, { location: loc });
      res.end();
    });
    const redir1 = await fetch(`${baseUrl}/code/go`, { headers: { cookie }, redirect: 'manual' });
    expect(redir1.headers.get('location')).toBe('/code/workspace?a=1');
    if (fake!.origin) {
      const redirOrig = await fetch(`${baseUrl}/code/orig`, { headers: { cookie }, redirect: 'manual' });
      expect(redirOrig.headers.get('location')).toBe('/code/workspace?a=1');
    }
    const redirExt = await fetch(`${baseUrl}/code/ext`, { headers: { cookie }, redirect: 'manual' });
    expect(redirExt.headers.get('location')).toBe('https://example.com/out');
  });

  it('enforces Origin on non-GET HTTP requests and WebSocket upgrades, and prevents request smuggling', async () => {
    await boot();
    const { cookie } = await loginCookie(baseUrl);

    // Bad Origin on POST -> 403, never dialed.
    const badPost = await fetch(`${baseUrl}/code/api/save`, {
      method: 'POST',
      headers: {
        cookie,
        origin: 'https://evil.example',
        'content-type': 'text/plain',
      },
      body: 'payload',
    });
    expect(badPost.status).toBe(403);
    expect(fake!.requests).toHaveLength(0);

    // Bad Origin on WebSocket upgrade -> 403, never dialed.
    const badWs = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie, origin: 'https://evil.example' },
    });
    await expect(onceWs(badWs, 'open')).rejects.toThrow(/403/);
    expect(fake!.wsConnections).toHaveLength(0);

    // Explicit body framing prevents smuggling a second request on DELETE.
    const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n';
    const delRes = await fetch(`${baseUrl}/code/item`, {
      method: 'DELETE',
      headers: { cookie, origin: baseUrl, 'content-type': 'text/plain' },
      body: smuggled,
    });
    expect(delRes.status).toBe(200);
    await fetch(`${baseUrl}/code/after`, { headers: { cookie } });
    await new Promise((r) => setTimeout(r, 80));

    const urls = fake!.requests.map((r) => r.url);
    expect(urls).not.toContain('/smuggled');
    expect(urls).toEqual(['/item', '/after']);
    expect(fake!.requests[0]?.body.toString()).toBe(smuggled);
    // GET with no body sends no framing headers.
    expect(fake!.requests[1]?.headers['content-length']).toBeUndefined();
    expect(fake!.requests[1]?.headers['transfer-encoding']).toBeUndefined();

    // Sibling `/api/*` JSON body parsing stays unaffected by `/code`'s raw parser scope.
    const siblingRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { cookie, origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ maxSessions: 12 }),
    });
    expect(siblingRes.status).toBe(200);
    expect(((await siblingRes.json()) as { settings: { maxSessions: number } }).settings.maxSessions).toBe(12);
  });

  it('splices WebSockets at TCP level (binary, deflate, close codes, zero frame logging, Set-Cookie stripped) and keeps /api/ws working', async () => {
    await boot();
    const { cookie } = await loginCookie(baseUrl);
    fake!.setUpgradeExtraHeaders(['Set-Cookie: pocketagent_sid=ws-hijack; Path=/']);

    // Text + permessage-deflate + 1 MiB binary frame + zero payload logging.
    const secretFrame = `editor-secret-${crypto.randomUUID()}`;
    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/stable-123/ws?reconnection=false`, {
      headers: { cookie, origin: baseUrl, authorization: 'Bearer stray-ws-auth' },
      perMessageDeflate: true,
    });
    let upgradeSetCookie: string | string[] | undefined;
    ws.once('upgrade', (res) => {
      upgradeSetCookie = res.headers['set-cookie'];
    });
    await onceWs(ws, 'open');

    // Upstream Set-Cookie on 101 was dropped.
    expect(upgradeSetCookie).toBeUndefined();
    // Upstream received stripped cookie/auth, matching host/origin, and permessage-deflate offer.
    const conn = fake!.wsConnections[0];
    expect(conn?.url).toBe('/stable-123/ws?reconnection=false');
    expect(conn?.headers.cookie).toBeUndefined();
    expect(conn?.headers.authorization).toBeUndefined();
    expect(conn?.headers.origin).toBe(baseUrl);
    expect(conn?.headers.host).toBe(new URL(baseUrl).host);
    expect(conn?.headers['sec-websocket-extensions']).toContain('permessage-deflate');

    ws.send(secretFrame);
    expect((await onceWs<Buffer>(ws, 'message')).toString()).toBe(secretFrame);

    const bigBinary = crypto.randomBytes(1024 * 1024);
    ws.send(bigBinary, { binary: true });
    expect((await onceWs<Buffer>(ws, 'message')).equals(bigBinary)).toBe(true);
    ws.close();
    await new Promise((r) => setTimeout(r, 50));

    // Close code & reason relay verbatim.
    fake!.onWsSocket((upstreamWs) => {
      upstreamWs.close(4001, 'custom code-server close');
    });
    const wsCloseTest = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie, origin: baseUrl },
    });
    const closed = await new Promise<{ code: number; reason: string }>((resolve) => {
      wsCloseTest.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    expect(closed).toEqual({ code: 4001, reason: 'custom code-server close' });

    // No frame content or raw session cookie was written to logs.
    const allLogs = logLines.join('');
    expect(allLogs).not.toContain(secretFrame);
    expect(allLogs).not.toContain(cookie.split('=')[1] ?? '');

    // PocketAgent's own `/api/ws` still upgrades cleanly through `@fastify/websocket`.
    const paWs = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie, origin: baseUrl },
    });
    await onceWs(paWs, 'open');
    paWs.close();
  });

  it('closes live code-server WebSockets immediately on logout and on cross-device session revocation', async () => {
    await boot();
    const sessA = await loginCookie(baseUrl);
    const sessB = await loginCookie(baseUrl);
    const sessC = await loginCookie(baseUrl);

    const wsA = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie: sessA.cookie, origin: baseUrl },
    });
    const wsB = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie: sessB.cookie, origin: baseUrl },
    });
    const wsC = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie: sessC.cookie, origin: baseUrl },
    });
    await Promise.all([onceWs(wsA, 'open'), onceWs(wsB, 'open'), onceWs(wsC, 'open')]);

    // 1. Session A logs out -> wsA closes immediately; wsB and wsC remain live.
    const closedA = new Promise<void>((resolve) => wsA.once('close', () => resolve()));
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: sessA.cookie, origin: baseUrl },
    });
    expect(logoutRes.status).toBe(200);
    await closedA;
    expect(t!.context.codeServerSockets.countFor(sessA.sessionId)).toBe(0);

    // Session B is completely unaffected.
    wsB.send('still-alive-after-A-logout');
    expect((await onceWs<Buffer>(wsB, 'message')).toString()).toBe('still-alive-after-A-logout');

    // 2. Session B revokes Session C via Settings > Active login sessions -> wsC closes immediately!
    const closedC = new Promise<void>((resolve) => wsC.once('close', () => resolve()));
    const revokeRes = await fetch(
      `${baseUrl}/api/auth/sessions/${encodeURIComponent(sessionPublicId(sessC.sessionId))}`,
      {
        method: 'DELETE',
        headers: { cookie: sessB.cookie, origin: baseUrl },
      },
    );
    expect(revokeRes.status).toBe(200);
    await closedC;
    await waitFor(() => t!.context.codeServerSockets.countFor(sessC.sessionId) === 0);

    // Session B is still alive and working.
    wsB.send('still-alive-after-C-revoke');
    expect((await onceWs<Buffer>(wsB, 'message')).toString()).toBe('still-alive-after-C-revoke');

    wsB.close();
  });

  it('refreshes sliding session cookies on proxied HTTP responses and disables sliding on WebSocket upgrades (PA-223)', async () => {
    let now = 1_700_000_000_000;
    await boot(
      { POCKETAGENT_SESSION_TTL_HOURS: '24' },
      { authClock: () => now, sessionTouchIntervalMs: 60_000 },
    );
    const { cookie, sessionId } = await loginCookie(baseUrl);
    const readRow = () =>
      t!.db.prepare('SELECT expires_at, last_seen_at FROM auth_sessions WHERE id = ?').get(sessionId) as {
        expires_at: number;
        last_seen_at: number;
      };
    const initial = readRow();

    // Advance clock past touchIntervalMs, open WS -> slide MUST be disabled.
    now += 120_000;
    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie, origin: baseUrl },
    });
    await onceWs(ws, 'open');
    expect(readRow()).toEqual(initial);
    ws.close();

    // Proxied HTTP request after touchIntervalMs slides expires_at and emits PocketAgent's
    // refreshed Set-Cookie while still dropping any Set-Cookie from code-server.
    fake!.respondWith((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'set-cookie': 'code_server_evil=1; Path=/',
      });
      res.end('ok');
    });
    const httpRes = await fetch(`${baseUrl}/code/ping`, { headers: { cookie } });
    expect(httpRes.status).toBe(200);
    const afterHttp = readRow();
    expect(afterHttp.expires_at).toBeGreaterThan(initial.expires_at);
    expect(afterHttp.last_seen_at).toBe(now);
    const setCookie = httpRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${AUTH_COOKIE_NAME}=${sessionId}`);
    expect(setCookie).not.toContain('code_server_evil');
  });

  it('honors X-Forwarded-Proto when trustProxy is enabled (HTTPS via Traefik)', async () => {
    await boot({ POCKETAGENT_TRUST_PROXY: 'true' });
    const { cookie } = await loginCookie(baseUrl);

    const httpRes = await fetch(`${baseUrl}/code/`, {
      headers: {
        cookie,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '198.51.100.7',
      },
    });
    expect(httpRes.status).toBe(200);
    expect(fake!.requests[0]?.headers['x-forwarded-proto']).toBe('https');
    expect(fake!.requests[0]?.headers['x-forwarded-for']).toBe('198.51.100.7');

    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: {
        cookie,
        origin: baseUrl,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '198.51.100.7',
      },
    });
    await onceWs(ws, 'open');
    expect(fake!.wsConnections[0]?.headers['x-forwarded-proto']).toBe('https');
    expect(fake!.wsConnections[0]?.headers['x-forwarded-for']).toBe('198.51.100.7');
    ws.close();
  });
});

describe('code-server unconfigured and unreachable handling (PA-228)', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('returns 503 when authenticated and POCKETAGENT_CODE_SERVER_SOCKET is unset, and 401/302 when signed out', async () => {
    t = await createTestApp();
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    // Signed out still hits auth gate first (never leaks configuration state).
    const unauth = await fetch(`${baseUrl}/code/`);
    expect(unauth.status).toBe(401);

    const { cookie } = await loginCookie(baseUrl);
    const authRes = await fetch(`${baseUrl}/code/`, { headers: { cookie } });
    expect(authRes.status).toBe(503);
    expect(((await authRes.json()) as { error: { code: string } }).error.code).toBe(
      'code_server_not_configured',
    );

    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie, origin: baseUrl },
    });
    await expect(onceWs(ws, 'open')).rejects.toThrow(/503/);
  });

  it('returns hardened 502 when configured unix socket is unreachable and logs only stable errCode', async () => {
    const missingSocket = path.join(os.tmpdir(), `pa-missing-${crypto.randomUUID()}.sock`);
    const logLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(String(chunk));
        cb();
      },
    });
    t = await createTestApp(
      { LOG_LEVEL: 'warn', POCKETAGENT_CODE_SERVER_SOCKET: missingSocket },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
    );
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
    const { cookie } = await loginCookie(baseUrl);

    const res = await fetch(`${baseUrl}/code/`, { headers: { cookie } });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'code_server_unreachable',
    );

    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie, origin: baseUrl },
    });
    await expect(onceWs(ws, 'open')).rejects.toThrow(/502/);

    const logs = logLines.join('');
    expect(logs).toContain('"errCode":"ENOENT"');
    expect(logs).not.toContain(missingSocket);
  });
});

describe('code-server upgrade reset safety and expiry teardown (PA-228 rework)', () => {
  let fake: FakeCodeServer | null = null;
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it('survives a socket ECONNRESET/EPIPE during refused /code WebSocket upgrades without crashing', async () => {
    // 1. Direct unit check: `refuseCodeServerUpgrade` attaches an error handler
    //    before writing, so a reset/broken pipe emitted during the write is
    //    caught and destroys the socket rather than becoming an uncaught error.
    const uncaught: Error[] = [];
    const onUncaught = (err: Error): void => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      const brokenSocket = new Duplex({
        read() {},
        write(_chunk, _enc, cb) {
          const err = Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' });
          cb(err);
        },
      });
      refuseCodeServerUpgrade(brokenSocket, 401, 'Unauthorized');
      await new Promise((r) => setTimeout(r, 20));
      expect(brokenSocket.destroyed).toBe(true);
      expect(uncaught).toHaveLength(0);

      // 2. Integration check against a real listening server: an unauthenticated
      //    client opens raw TCP sockets, sends `GET /code/ws` with `Upgrade: websocket`,
      //    and immediately resets the TCP connection (RST) while the 401 is written.
      fake = await startFakeCodeServer('unix');
      t = await createTestApp({ POCKETAGENT_CODE_SERVER_SOCKET: fake.targetEnv });
      await t.app.listen({ port: 0, host: '127.0.0.1' });
      const port = (t.app.server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const resetUpgrade = (reqPath: string, extraHeaders = ''): Promise<void> =>
        new Promise((resolve) => {
          const client = net.connect(port, '127.0.0.1', () => {
            client.write(
              `GET ${reqPath} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${port}\r\n` +
                `Upgrade: websocket\r\n` +
                `Connection: Upgrade\r\n` +
                `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
                `Sec-WebSocket-Version: 13\r\n` +
                extraHeaders +
                `\r\n`,
              () => {
                // Force an immediate TCP RST so the server's 401/403/400 write
                // hits ECONNRESET/EPIPE on the upgraded socket.
                client.resetAndDestroy();
                resolve();
              },
            );
          });
          client.on('error', () => resolve());
        });

      const { cookie } = await loginCookie(baseUrl);
      await Promise.all([
        ...Array.from({ length: 12 }, () => resetUpgrade('/code/ws')),
        resetUpgrade('/code/ws', `Cookie: ${cookie}\r\nOrigin: https://evil.example\r\n`),
        resetUpgrade('/code/../api/ws', `Cookie: ${cookie}\r\nOrigin: ${baseUrl}\r\n`),
      ]);
      await new Promise((r) => setTimeout(r, 60));

      expect(uncaught).toHaveLength(0);
      expect(fake.wsConnections).toHaveLength(0);

      // Server is completely healthy and still serves `/health` and authenticated `/code/`.
      const health = await fetch(`${baseUrl}/health`);
      expect(health.status).toBe(200);
      const authed = await fetch(`${baseUrl}/code/`, { headers: { cookie } });
      expect(authed.status).toBe(200);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('closes live /code/ws sockets automatically on idle TTL expiry and absolute lifetime cap without HTTP traffic', async () => {
    let now = 1_700_000_000_000;
    fake = await startFakeCodeServer('unix');
    t = await createTestApp(
      {
        POCKETAGENT_CODE_SERVER_SOCKET: fake.targetEnv,
        POCKETAGENT_SESSION_TTL_HOURS: '1',
        POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '2',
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
        authClock: () => now,
        sessionTouchIntervalMs: 60_000,
        sessionExpirySweepIntervalMs: 25,
      },
    );
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    // Session A logs in at t = 0 (idle deadline t = 1h, absolute cap t = 2h).
    const sessA = await loginCookie(baseUrl);
    const wsA = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie: sessA.cookie, origin: baseUrl },
    });
    await onceWs(wsA, 'open');

    // Session B logs in at t = 30m (idle deadline t = 1h30m, absolute cap t = 2h30m).
    now += 30 * 60_000;
    const sessB = await loginCookie(baseUrl);
    const wsB = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { cookie: sessB.cookie, origin: baseUrl },
    });
    await onceWs(wsB, 'open');

    // 1. Idle TTL expiry with zero HTTP traffic: advance clock to t = 61m.
    //    Session A is past its 1h idle TTL and MUST close automatically; Session B stays alive.
    const closedA = new Promise<void>((resolve) => wsA.once('close', () => resolve()));
    now += 31 * 60_000; // t = 61m
    await closedA;
    await waitFor(() => t!.context.codeServerSockets.countFor(sessA.sessionId) === 0);

    // Session B is still open and exchanging frames.
    wsB.send('b-alive-after-a-idle-expiry');
    expect((await onceWs<Buffer>(wsB, 'message')).toString()).toBe('b-alive-after-a-idle-expiry');

    // 2. Slide Session B's idle TTL via HTTP requests at t = 86m (slides to 146m)
    //    and again at t = 140m (uncapped idle would be 200m, capped by absolute
    //    2h lifetime at 30m + 120m = 150m).
    now += 25 * 60_000; // t = 86m (before B's 90m idle deadline)
    const slide1 = await fetch(`${baseUrl}/code/ping`, { headers: { cookie: sessB.cookie } });
    expect(slide1.status).toBe(200);

    now += 54 * 60_000; // t = 140m (past B's original 90m deadline, before 146m)
    const slide2 = await fetch(`${baseUrl}/code/ping`, { headers: { cookie: sessB.cookie } });
    expect(slide2.status).toBe(200);

    // At t = 149m (only 9m idle, 1m before B's 150m absolute cap), wsB stays open.
    now += 9 * 60_000; // t = 149m
    await new Promise((r) => setTimeout(r, 60));
    wsB.send('b-alive-before-cap');
    expect((await onceWs<Buffer>(wsB, 'message')).toString()).toBe('b-alive-before-cap');

    // 3. Absolute lifetime cap with zero HTTP traffic: advance to t = 151m
    //    (only 11m since last HTTP activity — well inside 1h idle TTL — yet past
    //    the 2h absolute cap). wsB MUST close automatically.
    const closedB = new Promise<void>((resolve) => wsB.once('close', () => resolve()));
    now += 2 * 60_000; // t = 151m > 30m + 2h
    await closedB;
    await waitFor(() => t!.context.codeServerSockets.countFor(sessB.sessionId) === 0);

    // Confirm Session B is purged and rejected on subsequent HTTP requests.
    const afterCap = await fetch(`${baseUrl}/code/`, { headers: { cookie: sessB.cookie } });
    expect(afterCap.status).toBe(401);
  });
});

describe('Hub-proxied /code/ access via bound pah_ credential (PA-238)', () => {
  let fake: FakeCodeServer | null = null;
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) await t.cleanup();
    t = null;
    if (fake) await fake.close();
    fake = null;
  });

  it('accepts a valid bound pah_ credential on HTTP & WS, strips pah_ upstream, enforces Origin, propagates forwarding headers, preserves Hub Location redirects, and tears down WS on revoke', async () => {
    fake = await startFakeCodeServer('unix');
    t = await createTestApp({
      POCKETAGENT_CODE_SERVER_SOCKET: fake.targetEnv,
      POCKETAGENT_TRUST_PROXY: 'false',
    });
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    const hubCred = t.context.hubCredentials.mint('Bound Hub');
    const localSession = await loginCookie(baseUrl);

    // 1. Bare `/code?folder=...` normalizes to `/code/?folder=...`.
    const bareRes = await fetch(`${baseUrl}/code?folder=%2Frepo`, {
      headers: { authorization: `Bearer ${hubCred.token}` },
      redirect: 'manual',
    });
    expect(bareRes.status).toBe(302);
    expect(bareRes.headers.get('location')).toBe('/code/?folder=%2Frepo');
    expect(bareRes.headers.get('set-cookie')).toBeNull();

    // 2. Proxied GET with trusted Hub X-Forwarded-Proto/For (even when backend
    //    has trustProxy=false), ensuring `pah_` NEVER reaches code-server.
    const getRes = await fetch(`${baseUrl}/code/?folder=%2Frepo`, {
      headers: {
        authorization: `Bearer ${hubCred.token}`,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.42',
      },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('set-cookie')).toBeNull();
    const firstReq = fake.requests[0]!;
    expect(firstReq.url).toBe('/?folder=%2Frepo');
    expect(firstReq.headers.authorization).toBeUndefined();
    expect(firstReq.headers.cookie).toBeUndefined();
    expect(firstReq.headers['x-forwarded-proto']).toBe('https');
    expect(firstReq.headers['x-forwarded-for']).toBe('203.0.113.42');

    // 3. Location redirect from code-server configured with `--abs-proxy-base-path /h/<id>/code`
    //    is preserved without double-prefixing `/code/h/...` when arriving via Hub.
    fake.respondWith((_req, res) => {
      res.writeHead(302, { location: '/h/dev01/code/absproxy/3000/' });
      res.end();
    });
    const hubLocRes = await fetch(`${baseUrl}/code/redir`, {
      headers: { authorization: `Bearer ${hubCred.token}` },
      redirect: 'manual',
    });
    expect(hubLocRes.status).toBe(302);
    expect(hubLocRes.headers.get('location')).toBe('/h/dev01/code/absproxy/3000/');

    // 4. Origin check still blocks cross-site browser requests even with pah_.
    const badPost = await fetch(`${baseUrl}/code/api/test`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hubCred.token}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(badPost.status).toBe(403);

    const badWs = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: {
        authorization: `Bearer ${hubCred.token}`,
        origin: 'https://evil.example',
      },
    });
    await expect(onceWs(badWs, 'open')).rejects.toThrow(/403/);

    // 5. Open a Hub-authenticated `/code/ws` (no Origin, as Hub sends) alongside
    //    a local browser cookie `/code/ws`.
    const hubWs = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws?t=1`, {
      headers: {
        authorization: `Bearer ${hubCred.token}`,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.42',
      },
    });
    await onceWs(hubWs, 'open');
    hubWs.send('via-hub');
    expect((await onceWs<Buffer>(hubWs, 'message')).toString()).toBe('via-hub');
    const hubWsReq = fake.wsConnections[0]!;
    expect(hubWsReq.headers.authorization).toBeUndefined();
    expect(hubWsReq.headers.cookie).toBeUndefined();
    expect(hubWsReq.headers['x-forwarded-proto']).toBe('https');

    const localWs = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws?t=2`, {
      headers: { cookie: localSession.cookie, origin: baseUrl },
    });
    await onceWs(localWs, 'open');

    // 6. Revoking the Hub credential via `DELETE /api/auth/hubs/:id` immediately
    //    tears down the Hub-proxied code-server WS without disturbing localWs.
    const hubWsClosed = new Promise<void>((resolve) => hubWs.once('close', () => resolve()));
    const revokeRes = await fetch(`${baseUrl}/api/auth/hubs/${hubCred.id}`, {
      method: 'DELETE',
      headers: { cookie: localSession.cookie, origin: baseUrl },
    });
    expect(revokeRes.status).toBe(200);
    await hubWsClosed;
    await waitFor(() => t!.context.codeServerSockets.countFor(`hub:${hubCred.id}`) === 0);

    // Local browser cookie session's WS is completely undisturbed.
    localWs.send('local-still-open');
    expect((await onceWs<Buffer>(localWs, 'message')).toString()).toBe('local-still-open');
    localWs.close();

    // Subsequent HTTP & WS calls with the revoked pah_ return 401 without dialing code-server.
    const reqCountBefore = fake.requests.length;
    const wsCountBefore = fake.wsConnections.length;
    const afterRevokeHttp = await fetch(`${baseUrl}/code/`, {
      headers: { authorization: `Bearer ${hubCred.token}` },
    });
    expect(afterRevokeHttp.status).toBe(401);
    const afterRevokeWs = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/code/ws`, {
      headers: { authorization: `Bearer ${hubCred.token}` },
    });
    await expect(onceWs(afterRevokeWs, 'open')).rejects.toThrow(/401/);
    expect(fake.requests.length).toBe(reqCountBefore);
    expect(fake.wsConnections.length).toBe(wsCountBefore);
  });
});
