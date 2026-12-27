import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ADMIN_SESSION_COOKIE_NAME,
  buildAdminSessionCookie,
  buildClearAdminSessionCookie,
  extractBearerToken,
  generateSessionToken,
  hashSessionToken,
  isAllowedAdminOrigin,
  parseCookies,
  resolveClientIp,
  resolveFeedRequestOrigin,
  resolveRequestOrigin,
  safeTokenEqual,
} from './auth.js';
import { renderAdminAppHtml, renderLoginHtml } from './auth-ui.js';
import {
  isAllowedZhihuInteractiveUrl,
  type BridgeBrowserManager,
  type ManagedBrowserInstance,
  type PointerInputKind,
} from './browser.js';
import type { BridgeConfig, BridgeLogger } from './config.js';
import { decodeFeedCursor, type BridgeDatabase } from './db.js';
import { buildJsonFeed11, buildRss20 } from './feeds.js';
import type { MediaOptimizer } from './media.js';
import { AuthRequiredError, type SyncEngine } from './sync.js';

export interface BridgeServerDeps {
  config: BridgeConfig;
  db: BridgeDatabase;
  media: MediaOptimizer;
  sync: SyncEngine;
  browserManager: BridgeBrowserManager;
  logger?: BridgeLogger;
  now?: () => number;
  loginRateLimitMaxAttempts?: number;
  loginRateLimitWindowMs?: number;
}

const MAX_JSON_BODY_BYTES = 64 * 1024;
const DEFAULT_FEED_LIMIT = 25;
const MAX_FEED_LIMIT = 50;
const DEFAULT_LOGIN_MAX_ATTEMPTS = 10;
const DEFAULT_LOGIN_WINDOW_MS = 5 * 60_000;
const MAX_RATE_LIMIT_BUCKETS = 10_000;

/**
 * Safely parses an HTTP request-target into a URL without throwing on malformed
 * or protocol-relative inputs such as `//`.
 */
export function parseRequestUrl(rawUrl: string | undefined): URL | null {
  const input = rawUrl ?? '/';
  if (!input.startsWith('/') || input.startsWith('//')) {
    return null;
  }
  try {
    return new URL(input, 'http://localhost');
  } catch {
    return null;
  }
}

const AUTH_CSP_HEADER =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'";

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': AUTH_CSP_HEADER,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    ...(extraHeaders ?? {}),
  });
  res.end(html);
}

async function readBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total).toString('utf8')));
    req.on('error', reject);
  });
}

function parseLoginToken(contentType: string, rawBody: string): string {
  const ct = contentType.toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    return (params.get('token') ?? '').trim();
  }
  try {
    const parsed = JSON.parse(rawBody) as { token?: unknown };
    return typeof parsed.token === 'string' ? parsed.token.trim() : '';
  } catch {
    return '';
  }
}

export class BridgeServer {
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly now: () => number;
  private readonly loginMaxAttempts: number;
  private readonly loginWindowMs: number;
  private readonly loginFailures = new Map<string, number[]>();
  private listeningPort: number | null = null;

  constructor(private readonly deps: BridgeServerDeps) {
    this.now = deps.now ?? Date.now;
    this.loginMaxAttempts = deps.loginRateLimitMaxAttempts ?? DEFAULT_LOGIN_MAX_ATTEMPTS;
    this.loginWindowMs = deps.loginRateLimitWindowMs ?? DEFAULT_LOGIN_WINDOW_MS;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        this.deps.logger?.error('Unhandled request error', {
          error: err instanceof Error ? err.name : 'unknown',
        });
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'internal_error' });
        }
      });
    });
    this.server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head).catch((err) => {
        this.deps.logger?.warn('Upgrade handling failed', {
          error: err instanceof Error ? err.name : 'unknown',
        });
        if (!socket.destroyed) {
          try {
            socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          } catch {
            // ignore write error on closing socket
          }
          socket.destroy();
        }
      });
    });
  }

  get address(): { host: string; port: number } | null {
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') return null;
    return { host: addr.address, port: addr.port };
  }

  async start(host = this.deps.config.host, port = this.deps.config.port): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        const addr = this.server.address();
        const boundPort = addr && typeof addr !== 'string' ? addr.port : port;
        this.listeningPort = boundPort;
        resolve(boundPort);
      });
    });
  }

  async close(): Promise<void> {
    this.deps.sync.stopScheduler();
    for (const client of this.wss.clients) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    await this.deps.browserManager.shutdown();
  }

  private resolveAdminOrigin(req: IncomingMessage): string {
    return resolveRequestOrigin(req.headers, {
      trustProxy: this.deps.config.trustProxy,
      defaultPort: this.listeningPort ?? this.deps.config.port,
      configuredPublicUrl: this.deps.config.publicUrl,
    });
  }

  private resolveFeedOrigin(req: IncomingMessage): string {
    return resolveFeedRequestOrigin(req.headers, {
      trustProxy: this.deps.config.trustProxy,
      defaultPort: this.listeningPort ?? this.deps.config.port,
    });
  }

  private checkLoginRateLimit(clientIp: string, nowMs: number): number {
    const windowStart = nowMs - this.loginWindowMs;
    const recent = (this.loginFailures.get(clientIp) ?? []).filter((ts) => ts > windowStart);
    if (recent.length === 0) {
      this.loginFailures.delete(clientIp);
      return 0;
    }
    this.loginFailures.set(clientIp, recent);
    if (recent.length >= this.loginMaxAttempts) {
      const oldest = recent[0]!;
      return Math.max(1, Math.ceil((oldest + this.loginWindowMs - nowMs) / 1000));
    }
    return 0;
  }

  private recordLoginFailure(clientIp: string, nowMs: number): void {
    const windowStart = nowMs - this.loginWindowMs;
    if (!this.loginFailures.has(clientIp) && this.loginFailures.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [ip, timestamps] of this.loginFailures) {
        const kept = timestamps.filter((ts) => ts > windowStart);
        if (kept.length === 0) this.loginFailures.delete(ip);
        else this.loginFailures.set(ip, kept);
      }
      if (this.loginFailures.size >= MAX_RATE_LIMIT_BUCKETS) {
        const firstKey = this.loginFailures.keys().next().value;
        if (firstKey !== undefined) this.loginFailures.delete(firstKey);
      }
    }
    const recent = (this.loginFailures.get(clientIp) ?? []).filter((ts) => ts > windowStart);
    recent.push(nowMs);
    this.loginFailures.set(clientIp, recent);
  }

  private isValidFeedBearer(req: IncomingMessage): boolean {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return false;
    return safeTokenEqual(token, this.deps.config.feedToken);
  }

  private authenticateAdmin(req: IncomingMessage): {
    ok: boolean;
    via: 'bearer' | 'cookie' | null;
    hadAuthAttempt: boolean;
    sessionTokenHash?: string;
  } {
    const bearer = extractBearerToken(req.headers.authorization);
    if (req.headers.authorization !== undefined) {
      if (bearer && safeTokenEqual(bearer, this.deps.config.adminToken)) {
        return { ok: true, via: 'bearer', hadAuthAttempt: true };
      }
      return { ok: false, via: null, hadAuthAttempt: true };
    }

    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[ADMIN_SESSION_COOKIE_NAME];
    if (sid) {
      const hash = hashSessionToken(sid);
      if (this.deps.db.verifyAdminSession(hash, this.now())) {
        return { ok: true, via: 'cookie', hadAuthAttempt: true, sessionTokenHash: hash };
      }
      return { ok: false, via: null, hadAuthAttempt: true };
    }

    return { ok: false, via: null, hadAuthAttempt: false };
  }

  private checkCookieCsrf(req: IncomingMessage): boolean {
    const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
    if (secFetchSite === 'cross-site') return false;
    if (req.headers.origin !== undefined || req.headers.referer !== undefined) {
      const expectedAdmin = this.resolveAdminOrigin(req);
      const expectedRequest = this.resolveFeedOrigin(req);
      return (
        isAllowedAdminOrigin(req.headers, expectedAdmin, this.deps.config.allowedOrigins) ||
        isAllowedAdminOrigin(req.headers, expectedRequest, this.deps.config.allowedOrigins)
      );
    }
    return true;
  }

  private authRequiredHeaders(): Record<string, string> {
    const syncState = this.deps.db.getSyncState();
    return syncState.state === 'auth_required' ? { 'X-Bridge-Auth-Required': '1' } : {};
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = parseRequestUrl(req.url);
    if (!url) {
      sendJson(res, 400, { error: 'invalid_url' });
      return;
    }
    const pathname = url.pathname;

    // 1. Public liveness endpoint — zero private data.
    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // 2. Admin /auth surface (protected by ZHIHU_BRIDGE_ADMIN_TOKEN + HttpOnly session cookie).
    if (pathname === '/auth' || pathname.startsWith('/auth/')) {
      await this.handleAuthRoutes(req, res, method, pathname);
      return;
    }

    // 3. Machine feed & media endpoints (protected by ZHIHU_BRIDGE_FEED_TOKEN Bearer auth).
    if (
      pathname === '/status' ||
      pathname.startsWith('/feeds/') ||
      pathname.startsWith('/media/')
    ) {
      if (!this.isValidFeedBearer(req)) {
        sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }

      if (method === 'GET' && pathname === '/status') {
        const snapshot = this.deps.db.getStatusSnapshot();
        sendJson(res, 200, snapshot, this.authRequiredHeaders());
        return;
      }

      if (method === 'GET' && pathname.startsWith('/feeds/')) {
        this.handleFeedRoute(req, res, url, pathname);
        return;
      }

      if (method === 'GET' && pathname.startsWith('/media/')) {
        await this.handleMediaRoute(res, pathname);
        return;
      }

      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  }

  private handleFeedRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
  ): void {
    const limitParam = url.searchParams.get('limit');
    let limit = DEFAULT_FEED_LIMIT;
    if (limitParam !== null && limitParam !== '') {
      const parsed = Number(limitParam);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_FEED_LIMIT) {
        sendJson(res, 400, { error: 'invalid_limit' });
        return;
      }
      limit = parsed;
    }

    const cursorParam = url.searchParams.get('cursor');
    let cursor = null;
    if (cursorParam !== null && cursorParam !== '') {
      cursor = decodeFeedCursor(cursorParam);
      if (!cursor) {
        sendJson(res, 400, { error: 'invalid_cursor' });
        return;
      }
    }

    let collectionId: string | undefined;
    let format: 'json' | 'xml';
    let feedTitle = 'Zhihu Collections';
    let homePageUrl = 'https://www.zhihu.com/collections/mine';
    let description = 'Synced Zhihu collections via Zhihu Bridge';

    if (pathname === '/feeds/all.json') {
      format = 'json';
    } else if (pathname === '/feeds/all.xml') {
      format = 'xml';
    } else {
      const match = pathname.match(/^\/feeds\/collection\/([^/]+)\.(json|xml)$/);
      if (!match) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      let decodedId: string;
      try {
        decodedId = decodeURIComponent(match[1]!);
      } catch {
        sendJson(res, 400, { error: 'invalid_collection_id' });
        return;
      }
      const collection = this.deps.db.getCollection(decodedId);
      if (!collection) {
        sendJson(res, 404, { error: 'collection_not_found' });
        return;
      }
      collectionId = collection.id;
      format = match[2] as 'json' | 'xml';
      feedTitle = `Zhihu Collection: ${collection.title}`;
      homePageUrl = `https://www.zhihu.com/collection/${encodeURIComponent(collection.id)}`;
      description = collection.description || `Synced Zhihu collection "${collection.title}"`;
    }

    const { items, nextCursor } = this.deps.db.queryFeedItems({
      ...(collectionId ? { collectionId } : {}),
      cursor,
      limit,
    });
    const syncState = this.deps.db.getSyncState();
    const origin = this.resolveFeedOrigin(req);
    const extraHeaders = this.authRequiredHeaders();

    const ctx = {
      origin,
      feedPath: pathname,
      title: feedTitle,
      homePageUrl,
      description,
      limit,
      items,
      nextCursor,
      syncState: syncState.state,
      authReason: syncState.authReason,
      lastSyncAt: syncState.lastSyncAt,
    };

    if (format === 'json') {
      const doc = buildJsonFeed11(ctx);
      res.writeHead(200, {
        'Content-Type': 'application/feed+json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
      });
      res.end(JSON.stringify(doc));
      return;
    }

    const xml = buildRss20(ctx);
    res.writeHead(200, {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    res.end(xml);
  }

  private async handleMediaRoute(res: ServerResponse, pathname: string): Promise<void> {
    const rawKey = pathname.slice('/media/'.length);
    if (!rawKey || rawKey.includes('/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const result = await this.deps.media.resolveMedia(rawKey);
    if (result.kind === 'ok') {
      res.writeHead(200, {
        'Content-Type': result.contentType,
        'Content-Length': String(result.data.byteLength),
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'X-Media-Cache': result.cacheHit ? 'HIT' : 'MISS',
      });
      res.end(result.data);
      return;
    }
    if (result.kind === 'skipped_gif') {
      sendJson(
        res,
        413,
        {
          error: 'gif_too_large',
          skipped: true,
          maxBytes: result.maxBytes,
          actualBytes: result.actualBytes,
        },
        { 'X-Media-Skipped': 'oversized-gif' },
      );
      return;
    }
    if (result.kind === 'forbidden_host') {
      sendJson(res, 403, { error: 'forbidden_media_host' });
      return;
    }
    if (result.kind === 'too_large') {
      sendJson(res, 413, { error: 'media_too_large' });
      return;
    }
    if (result.kind === 'not_found') {
      sendJson(res, 404, { error: 'media_not_found' });
      return;
    }
    sendJson(res, 502, { error: 'upstream_media_error', upstreamStatus: result.status });
  }

  private async handleAuthRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
  ): Promise<void> {
    // Login endpoint: validates ZHIHU_BRIDGE_ADMIN_TOKEN with constant-time compare
    // and enforces a per-IP sliding-window rate limit.
    if (method === 'POST' && pathname === '/auth/login') {
      const nowMs = this.now();
      const clientIp = resolveClientIp(
        req.headers,
        req.socket.remoteAddress,
        this.deps.config.trustProxy,
      );
      const retryAfterSec = this.checkLoginRateLimit(clientIp, nowMs);
      if (retryAfterSec > 0) {
        sendJson(
          res,
          429,
          { error: 'too_many_attempts', retryAfterSeconds: retryAfterSec },
          { 'Retry-After': String(retryAfterSec) },
        );
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBody(req);
      } catch {
        sendJson(res, 413, { error: 'payload_too_large' });
        return;
      }
      const ct = String(req.headers['content-type'] ?? '');
      const token = parseLoginToken(ct, rawBody);
      if (!token || !safeTokenEqual(token, this.deps.config.adminToken)) {
        this.recordLoginFailure(clientIp, nowMs);
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      this.loginFailures.delete(clientIp);
      this.deps.db.pruneExpiredAdminSessions(nowMs);
      const sessionToken = generateSessionToken();
      const tokenHash = hashSessionToken(sessionToken);
      this.deps.db.createAdminSession(tokenHash, nowMs, this.deps.config.adminSessionTtlMs);
      const cookie = buildAdminSessionCookie(sessionToken, {
        secure: this.deps.config.cookieSecure,
        maxAgeSeconds: Math.floor(this.deps.config.adminSessionTtlMs / 1000),
      });

      if (ct.toLowerCase().includes('application/x-www-form-urlencoded')) {
        res.writeHead(303, {
          Location: '/auth',
          'Set-Cookie': cookie,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      return;
    }

    // Logout endpoint.
    if (method === 'POST' && pathname === '/auth/logout') {
      const auth = this.authenticateAdmin(req);
      if (auth.via === 'cookie' && !this.checkCookieCsrf(req)) {
        sendJson(res, 403, { error: 'csrf_origin_mismatch' });
        return;
      }
      if (auth.sessionTokenHash) {
        this.deps.db.deleteAdminSession(auth.sessionTokenHash);
      }
      sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': buildClearAdminSessionCookie(this.deps.config.cookieSecure) },
      );
      return;
    }

    // Root `/auth` UI page.
    if (method === 'GET' && (pathname === '/auth' || pathname === '/auth/')) {
      const auth = this.authenticateAdmin(req);
      if (auth.ok) {
        sendHtml(res, 200, renderAdminAppHtml());
        return;
      }
      const accept = String(req.headers.accept ?? '');
      // Explicit failed Authorization attempt or JSON client gets strict 401.
      if (req.headers.authorization !== undefined || (accept.includes('application/json') && !accept.includes('text/html'))) {
        sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      const extraHeaders: Record<string, string> = {};
      if (auth.hadAuthAttempt) {
        extraHeaders['Set-Cookie'] = buildClearAdminSessionCookie(this.deps.config.cookieSecure);
      }
      sendHtml(res, 200, renderLoginHtml(), extraHeaders);
      return;
    }

    // All `/auth/api/*` endpoints require valid admin auth.
    const auth = this.authenticateAdmin(req);
    if (!auth.ok) {
      sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    if (auth.via === 'cookie' && method !== 'GET' && method !== 'HEAD') {
      if (!this.checkCookieCsrf(req)) {
        sendJson(res, 403, { error: 'csrf_origin_mismatch' });
        return;
      }
    }

    if (method === 'GET' && pathname === '/auth/api/status') {
      sendJson(res, 200, {
        ...this.deps.db.getStatusSnapshot(),
        browserRunning: this.deps.browserManager.isRunning(),
      });
      return;
    }

    if (method === 'POST' && pathname === '/auth/api/collections/refresh') {
      try {
        const collections = await this.deps.sync.discoverCollections();
        sendJson(res, 200, { ok: true, count: collections.length });
      } catch (err) {
        if (err instanceof AuthRequiredError) {
          sendJson(
            res,
            401,
            { error: 'auth_required', reason: err.reason },
            { 'X-Bridge-Auth-Required': '1' },
          );
          return;
        }
        sendJson(res, 502, { error: 'collection_refresh_failed' });
      }
      return;
    }

    if (method === 'PUT' && pathname === '/auth/api/collections/selection') {
      let rawBody: string;
      try {
        rawBody = await readBody(req);
      } catch {
        sendJson(res, 413, { error: 'payload_too_large' });
        return;
      }
      let parsed: { collectionIds?: unknown };
      try {
        parsed = JSON.parse(rawBody) as { collectionIds?: unknown };
      } catch {
        sendJson(res, 400, { error: 'invalid_json' });
        return;
      }
      if (parsed.collectionIds === 'all') {
        this.deps.db.setSelectedCollections('all');
        sendJson(res, 200, { ok: true });
        return;
      }
      if (
        Array.isArray(parsed.collectionIds) &&
        parsed.collectionIds.every((id) => typeof id === 'string')
      ) {
        this.deps.db.setSelectedCollections(parsed.collectionIds);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 400, { error: 'invalid_selection' });
      return;
    }

    if (method === 'POST' && pathname === '/auth/api/sync/backfill') {
      if (this.deps.sync.isRunning()) {
        sendJson(res, 409, { error: 'sync_already_running' });
        return;
      }
      let reset = false;
      try {
        const body = await readBody(req);
        if (body.trim()) {
          const parsed = JSON.parse(body) as { reset?: unknown };
          reset = parsed.reset === true;
        }
      } catch {
        // ignore empty/non-JSON body
      }
      void this.deps.sync.runBackfill({ reset });
      sendJson(res, 202, { ok: true, mode: 'backfill' });
      return;
    }

    if (method === 'POST' && pathname === '/auth/api/sync/incremental') {
      if (this.deps.sync.isRunning()) {
        sendJson(res, 409, { error: 'sync_already_running' });
        return;
      }
      void this.deps.sync.runIncremental();
      sendJson(res, 202, { ok: true, mode: 'incremental' });
      return;
    }

    if (method === 'POST' && pathname === '/auth/api/sync/resume') {
      if (this.deps.sync.isRunning()) {
        sendJson(res, 409, { error: 'sync_already_running' });
        return;
      }
      void this.deps.sync.resume();
      sendJson(res, 202, { ok: true, action: 'resume' });
      return;
    }

    if (method === 'POST' && pathname === '/auth/api/browser/stop') {
      await this.deps.browserManager.closeBrowser();
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const url = parseRequestUrl(req.url);
    if (!url) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/auth/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = this.authenticateAdmin(req);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (auth.via === 'cookie' && !this.checkCookieCsrf(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.attachInteractiveWs(ws);
    });
  }

  private async attachInteractiveWs(ws: WebSocket): Promise<void> {
    const send = (payload: Record<string, unknown>): void => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    let releaseLease: (() => void) | null = null;
    let stopScreencast: (() => Promise<void>) | null = null;
    let removeNavListener: (() => void) | null = null;
    let readyBrowser: ManagedBrowserInstance | null = null;
    let closed = false;
    let pointerDownStart: { x: number; y: number } | null = null;
    let pointerLastPos: { x: number; y: number } | null = null;
    let pointerMoved = false;
    let pointerKind: PointerInputKind = 'mouse';
    const pendingMessages: string[] = [];
    const MAX_PENDING_WS_MESSAGES = 32;
    let actionChain: Promise<void> = Promise.resolve();

    const cleanup = async (): Promise<void> => {
      closed = true;
      pendingMessages.length = 0;
      const releasePos = pointerLastPos;
      const hadPointerDown = pointerDownStart !== null;
      const releaseKind = pointerKind;
      pointerDownStart = null;
      pointerLastPos = null;
      pointerMoved = false;
      pointerKind = 'mouse';
      if (hadPointerDown && releasePos && readyBrowser && !readyBrowser.isClosed()) {
        if (typeof readyBrowser.pointerCancel === 'function') {
          await readyBrowser
            .pointerCancel(releasePos.x, releasePos.y, releaseKind)
            .catch(() => undefined);
        } else if (typeof readyBrowser.pointerUp === 'function') {
          await readyBrowser
            .pointerUp(releasePos.x, releasePos.y, releaseKind)
            .catch(() => undefined);
        }
      }
      if (removeNavListener) {
        const off = removeNavListener;
        removeNavListener = null;
        off();
      }
      if (stopScreencast) {
        const stop = stopScreencast;
        stopScreencast = null;
        await stop().catch(() => undefined);
      }
      if (releaseLease) {
        const rel = releaseLease;
        releaseLease = null;
        rel();
      }
    };

    const sendFreshFrame = async (browser: ManagedBrowserInstance): Promise<void> => {
      if (closed || ws.readyState !== ws.OPEN) return;
      const snap = await browser.captureScreenshot().catch(() => null);
      if (snap && !closed && ws.readyState === ws.OPEN) {
        send({
          type: 'frame',
          data: snap.data,
          width: snap.width,
          height: snap.height,
        });
      }
    };

    const handleClientMessage = async (
      browser: ManagedBrowserInstance,
      rawText: string,
    ): Promise<void> => {
      if (closed || ws.readyState !== ws.OPEN) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = msg.type;
      try {
        if (type === 'navigate' && typeof msg.url === 'string') {
          if (!isAllowedZhihuInteractiveUrl(msg.url)) {
            send({ type: 'error', message: 'Only https://*.zhihu.com URLs are allowed.' });
            return;
          }
          const current = await browser.navigate(msg.url);
          send({ type: 'url', url: current });
          await sendFreshFrame(browser);
        } else if (type === 'reload') {
          await browser.reload();
          send({ type: 'url', url: browser.getCurrentUrl() });
          await sendFreshFrame(browser);
        } else if (type === 'back') {
          await browser.goBack();
          send({ type: 'url', url: browser.getCurrentUrl() });
          await sendFreshFrame(browser);
        } else if (
          type === 'tap' &&
          typeof msg.x === 'number' &&
          typeof msg.y === 'number'
        ) {
          await browser.tap(msg.x, msg.y);
          send({ type: 'url', url: browser.getCurrentUrl() });
          if (typeof browser.isFocusedEditable === 'function') {
            const editable = await browser.isFocusedEditable().catch(() => false);
            send({ type: 'editable', editable });
          }
          await sendFreshFrame(browser);
        } else if (
          type === 'pointerDown' &&
          typeof msg.x === 'number' &&
          typeof msg.y === 'number' &&
          Number.isFinite(msg.x) &&
          Number.isFinite(msg.y) &&
          typeof browser.pointerDown === 'function'
        ) {
          const nextKind: PointerInputKind = msg.pointerType === 'touch' ? 'touch' : 'mouse';
          if (pointerDownStart && pointerLastPos) {
            if (typeof browser.pointerCancel === 'function') {
              await browser
                .pointerCancel(pointerLastPos.x, pointerLastPos.y, pointerKind)
                .catch(() => undefined);
            } else if (typeof browser.pointerUp === 'function') {
              await browser
                .pointerUp(pointerLastPos.x, pointerLastPos.y, pointerKind)
                .catch(() => undefined);
            }
          }
          pointerDownStart = { x: msg.x, y: msg.y };
          pointerLastPos = { x: msg.x, y: msg.y };
          pointerMoved = false;
          pointerKind = nextKind;
          await browser.pointerDown(msg.x, msg.y, pointerKind);
        } else if (
          type === 'pointerMove' &&
          typeof msg.x === 'number' &&
          typeof msg.y === 'number' &&
          Number.isFinite(msg.x) &&
          Number.isFinite(msg.y) &&
          typeof browser.pointerMove === 'function'
        ) {
          if (!pointerDownStart) return;
          if (Math.hypot(msg.x - pointerDownStart.x, msg.y - pointerDownStart.y) > 8) {
            pointerMoved = true;
          }
          pointerLastPos = { x: msg.x, y: msg.y };
          await browser.pointerMove(msg.x, msg.y, pointerKind);
        } else if (
          type === 'pointerUp' &&
          typeof msg.x === 'number' &&
          typeof msg.y === 'number' &&
          Number.isFinite(msg.x) &&
          Number.isFinite(msg.y) &&
          typeof browser.pointerUp === 'function'
        ) {
          if (!pointerDownStart) return;
          const kind = pointerKind;
          const wasDrag =
            pointerMoved ||
            Math.hypot(msg.x - pointerDownStart.x, msg.y - pointerDownStart.y) > 8;
          if (
            pointerLastPos &&
            typeof browser.pointerMove === 'function' &&
            (Math.abs(msg.x - pointerLastPos.x) >= 0.5 || Math.abs(msg.y - pointerLastPos.y) >= 0.5)
          ) {
            await browser.pointerMove(msg.x, msg.y, kind);
          }
          pointerDownStart = null;
          pointerLastPos = null;
          pointerMoved = false;
          await browser.pointerUp(msg.x, msg.y, kind);
          send({ type: 'url', url: browser.getCurrentUrl() });
          if (!wasDrag && typeof browser.isFocusedEditable === 'function') {
            const editable = await browser.isFocusedEditable().catch(() => false);
            send({ type: 'editable', editable });
          }
          await sendFreshFrame(browser);
        } else if (
          type === 'pointerCancel' &&
          typeof msg.x === 'number' &&
          typeof msg.y === 'number' &&
          Number.isFinite(msg.x) &&
          Number.isFinite(msg.y)
        ) {
          if (!pointerDownStart) return;
          const kind = pointerKind;
          pointerDownStart = null;
          pointerLastPos = null;
          pointerMoved = false;
          if (typeof browser.pointerCancel === 'function') {
            await browser.pointerCancel(msg.x, msg.y, kind);
          } else if (typeof browser.pointerUp === 'function') {
            await browser.pointerUp(msg.x, msg.y, kind);
          }
          await sendFreshFrame(browser);
        } else if (
          type === 'scroll' &&
          typeof msg.x === 'number' &&
          typeof msg.y === 'number' &&
          typeof msg.deltaX === 'number' &&
          typeof msg.deltaY === 'number'
        ) {
          await browser.scroll(msg.x, msg.y, msg.deltaX, msg.deltaY);
          await sendFreshFrame(browser);
        } else if (type === 'type' && typeof msg.text === 'string') {
          // Never log typed text (may contain credentials/SMS OTPs).
          await browser.typeText(msg.text);
          await sendFreshFrame(browser);
        } else if (type === 'key' && typeof msg.key === 'string') {
          await browser.pressKey(msg.key);
          await sendFreshFrame(browser);
        }
      } catch {
        send({ type: 'error', message: 'Action failed.' });
      }
    };

    const enqueueClientMessage = (rawText: string): void => {
      if (closed) return;
      if (!readyBrowser) {
        if (pendingMessages.length >= MAX_PENDING_WS_MESSAGES) {
          pendingMessages.shift();
        }
        pendingMessages.push(rawText);
        return;
      }
      const browser = readyBrowser;
      actionChain = actionChain.then(() => handleClientMessage(browser, rawText));
    };

    // Register message listener synchronously BEFORE awaiting Chromium launch so
    // early messages sent on `ws.onopen` (like initial `navigate` to /signin) are
    // queued rather than dropped while the browser boots.
    ws.on('message', (raw) => {
      enqueueClientMessage(raw.toString('utf8'));
    });

    ws.once('close', () => {
      void cleanup();
    });
    ws.once('error', () => {
      void cleanup();
    });

    try {
      const lease = await this.deps.browserManager.acquireLease();
      if (closed || ws.readyState !== ws.OPEN) {
        lease.release();
        return;
      }
      releaseLease = lease.release;
      const browser = lease.browser;

      stopScreencast = await browser.startScreencast((frame) => {
        // Skip frame if socket backpressure is high (latest-wins).
        if (ws.bufferedAmount > 512 * 1024) return;
        send({
          type: 'frame',
          data: frame.data,
          width: frame.width,
          height: frame.height,
        });
      });

      try {
        const page = browser.getPage();
        if (
          page &&
          typeof page.on === 'function' &&
          typeof page.off === 'function' &&
          typeof page.mainFrame === 'function'
        ) {
          const onFrameNavigated = (frame: unknown): void => {
            if (frame === page.mainFrame()) {
              send({ type: 'url', url: browser.getCurrentUrl() });
            }
          };
          page.on('framenavigated', onFrameNavigated);
          removeNavListener = () => {
            page.off('framenavigated', onFrameNavigated);
          };
        }
      } catch {
        // Optional page event hook (fake browsers in tests may not implement getPage()).
      }

      send({ type: 'url', url: browser.getCurrentUrl() });
      await sendFreshFrame(browser);

      readyBrowser = browser;
      while (pendingMessages.length > 0 && !closed) {
        const queued = pendingMessages.shift()!;
        actionChain = actionChain.then(() => handleClientMessage(browser, queued));
      }
    } catch {
      send({ type: 'error', message: 'Failed to launch browser.' });
      await cleanup();
      ws.close();
    }
  }
}
