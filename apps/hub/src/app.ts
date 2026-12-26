import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import zlib from 'node:zlib';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import {
  CACHE_CONTROL_NO_STORE,
  ClientErrorStore,
  DeviceApprovalStore,
  HTTP_COMPRESS_ENCODINGS,
  HTTP_COMPRESS_THRESHOLD_BYTES,
  authCookieOptions,
  bearerTokenFrom,
  cookieMaxAgeSeconds,
  errorCodeOf,
  hasSetCookieForName,
  isCompressibleContentType,
  isOriginAllowed,
  isTopLevelNavigation,
  resolveClientIp,
  resolveClientProto,
  sessionIdPrefix,
  sessionPublicId,
  shouldBypassCompressionForRoute,
  shouldDefaultNoStorePath,
  staticAssetCacheControl,
  type MdnsTransport,
  type NativePushService,
  type NativePushServiceOptions,
  type PasskeyService,
} from '@pocketagent/node-kit';
import {
  HUB_MCP_TOKEN_SCHEME_PREFIX,
  MCP_SERVER_PATH,
  SERVER_PROTOCOL_RANGE,
  type HealthResponse,
} from '@pocketagent/protocol';
import { HubAuthService, HUB_AUTH_COOKIE_NAME, type HubSession } from './auth.js';
import { createHubPasskeyService } from './passkeys.js';
import type { HubConfig } from './config.js';
import { openHubDatabase, purgeExpiredHubSessions, type HubDb } from './db.js';
import { HealthPoller } from './registry/health.js';
import { HostRegistry } from './registry/store.js';
import { hubAuthRoutes } from './routes/auth.js';
import { hubHostRoutes } from './routes/hosts.js';
import { hubTemplateRoutes } from './routes/templates.js';
import { hubPushRoutes } from './routes/push.js';
import { hubDiscoveryRoutes } from './routes/discovery.js';
import { DiscoveryService } from './discovery/service.js';
import { FleetService } from './fleet/service.js';
import { BackendMcpClient } from './mcp/backend-client.js';
import { HubMcpAttachService } from './mcp/attach.js';
import { WebhookRoutingService } from './mcp/webhook-routing.js';
import { HubMcpServer } from './mcp/server.js';
import { HubMcpTokenStore } from './mcp/tokens.js';
import {
  createNotesSearchLimiter,
  createTranscriptSearchLimiter,
  DispatchLimiter,
} from './mcp/tools.js';
import { hubFleetRoutes } from './routes/fleet.js';
import { hubAgentSummaryRoutes } from './routes/agents-summary.js';
import { hubCiBuildsRoutes } from './routes/ci-builds.js';
import { hubMcpTokenRoutes } from './routes/mcp-tokens.js';
import { hubNotesRoutes } from './routes/notes.js';
import { hubTranscriptRoutes } from './routes/transcripts.js';
import { hubClientErrorsRoutes } from './routes/client-errors.js';
import { HubPushService } from './push/service.js';
import { createHubNativePush, wireHubNativePush } from './push/native.js';
import { PushNotificationRelay } from './push/relay.js';
import { Provisioner } from './templates/provisioner.js';
import { TemplateStore } from './templates/store.js';
import { resolveProxyTarget } from './proxy/allowlist.js';
import { proxyHttp } from './proxy/http.js';
import { SocketRegistry } from './proxy/sockets.js';
import { refuseUpgrade, spliceWebSocket } from './proxy/ws.js';
import { HUB_VERSION } from './version.js';

/**
 * Copied verbatim from `apps/server/src/app.ts`, not re-derived.
 *
 * `authorization` is the important one here and it is already present: the Hub
 * *presents* a backend credential on every proxied request, so "nothing logs
 * the credential" has to hold on this side too — and it holds by construction
 * rather than by a rule someone has to remember, which is the same property
 * PA-63 arranged on the backend.
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.body.token',
  'req.headers["x-hub-signature"]',
  'req.headers["x-hub-signature-256"]',
  'req.body',
];

/**
 * The Hub's unauthenticated surface, and it is deliberately smaller than the
 * backend's.
 *
 * Seven entries: `/health`, `/api/auth/login`, `/api/auth/me`, PA-225's
 * `/api/auth/passkeys/login/start` and `/api/auth/passkeys/login/verify`, and
 * PA-224's `/api/auth/device/start` and `/api/auth/device/poll` (all four
 * login endpoints rate-limited and Origin-checked in-handler like `login`).
 * There is no `hub-bind` here, because binding is something the *operator* does
 * from inside an authenticated session. Like the backend's, this stays an
 * exact-string `Set` — turning it into a prefix set is how `/api/auth/logout`,
 * `/api/auth/passkeys/register/*`, or `/api/auth/device/approve` accidentally
 * becomes public.
 *
 * Note what is absent and must stay absent: nothing under `/h/`. A proxied
 * request always requires a Hub session, including `/h/<id>/health`, so the
 * Hub never becomes an unauthenticated reachability scanner for whoever can
 * reach the port.
 */
const PUBLIC_API_PATHS = new Set([
  '/health',
  '/api/auth/login',
  '/api/auth/me',
  '/api/auth/passkeys/login/start',
  '/api/auth/passkeys/login/verify',
  '/api/auth/device/start',
  '/api/auth/device/poll',
]);

export interface HubContext {
  readonly config: HubConfig;
  readonly db: HubDb;
  readonly auth: HubAuthService;
  /** PA-225: WebAuthn passkeys for the Hub's own login (`hub_passkeys`). */
  readonly passkeys: PasskeyService;
  /** PA-224: In-memory short-lived device sign-in approval codes for the Hub's own login. */
  readonly deviceAuth: DeviceApprovalStore;
  readonly registry: HostRegistry;
  readonly health: HealthPoller;
  readonly sockets: SocketRegistry;
  /** PA-70: config templates, and the ledger of what was provisioned where. */
  readonly templates: TemplateStore;
  readonly provisioner: Provisioner;
  readonly fetchImpl: typeof fetch;
  /** PA-73 / PA-337: Hub Web Push service, native APNs service, and bound backend notification relay. */
  readonly push: HubPushService;
  readonly nativePush: NativePushService;
  readonly pushRelay: PushNotificationRelay;
  /** PA-110: backends heard advertising on mDNS — suggestions, never registry rows. */
  readonly discovery: DiscoveryService;
  /** PA-134: the Hub's own `/mcp`, its `phm_` tokens, and the Fleet agent. */
  readonly mcpTokens: HubMcpTokenStore;
  readonly mcpServer: HubMcpServer;
  readonly backendMcp: BackendMcpClient;
  readonly limiter: DispatchLimiter;
  /** PA-196: separate, smaller limiter for Notes search fan-out so dispatch/wait slots are never starved. */
  readonly notesSearchLimiter: DispatchLimiter;
  /** PA-324: dedicated limiter for chat transcript search fan-out, isolated from dispatch/wait and Notes search. */
  readonly transcriptSearchLimiter: DispatchLimiter;
  readonly fleet: FleetService;
  /** PA-169: the Hub's `/mcp` offered to sessions on each backend. */
  readonly mcpAttach: HubMcpAttachService;
  /** PA-171: backends whose webhooks may dispatch remote runs through this Hub. */
  readonly webhookRouting: WebhookRoutingService;
  /** Frontend crash & unhandled error logs collected from Hub browser clients. */
  readonly clientErrors: ClientErrorStore;
}

declare module 'fastify' {
  interface FastifyInstance {
    hub: HubContext;
  }

  interface FastifyRequest {
    /**
     * PA-223: set by the Hub auth gate (and `GET /api/auth/me`) when a valid
     * browser cookie session authenticated this request. Read by `onSend` and
     * `proxyHttp` to re-issue `Set-Cookie` when sliding expiry updated the DB.
     */
    hubSession?: HubSession;
  }
}

export interface BuildHubOptions {
  readonly config: HubConfig;
  readonly db?: HubDb;
  /** Injected so a test never makes a real outbound call. */
  readonly fetchImpl?: typeof fetch;
  readonly serveStatic?: boolean;
  /** Disabled in tests that assert on the registry without a live poller. */
  readonly startHealthPoller?: boolean;
  /** PA-250: override the per-host `/api/agents/summary` poll cadence in tests. */
  readonly healthSummaryIntervalMs?: number;
  /** Disabled in tests that assert without a live push relay. */
  readonly startPushRelay?: boolean;
  /**
   * PA-110. `config.mdnsDiscovery` decides whether discovery exists at all;
   * this only defers opening the socket. Test configs turn the former off
   * (`makeHubConfig`), because port 5353 is shared machine state and a test
   * must not depend on — or answer — whatever else is advertising on the LAN
   * it happens to run on; a discovery suite injects `mdnsTransport` instead.
   */
  readonly startDiscovery?: boolean;
  /** The mDNS socket, injected so a test can use an in-memory bus. */
  readonly mdnsTransport?: () => Promise<MdnsTransport>;
  /** How long `POST /api/hub/discovery/refresh` waits for answers. */
  readonly discoveryRefreshWaitMs?: number;
  /** PA-196: override for the per-host Notes search short timeout (default 5s). */
  readonly notesSearchTimeoutMs?: number;
  /** PA-324: override for the per-host chat transcript search short timeout (default 5s). */
  readonly transcriptSearchTimeoutMs?: number;
  /** PA-225: override WebAuthn challenge TTL in tests. */
  readonly passkeyChallengeTtlMs?: number;
  /** PA-224: override device approval TTL/cap/poll cadence in tests. */
  readonly deviceAuthTtlMs?: number;
  readonly deviceAuthMaxPending?: number;
  readonly deviceAuthPollIntervalMs?: number;
  /** PA-223: override HubAuthService clock / write-throttle interval in tests. */
  readonly authClock?: () => number;
  readonly sessionTouchIntervalMs?: number;
  /**
   * PA-238: periodic interval (ms) for sweeping expired Hub browser sessions
   * so live `/h/<id>/code/*` WebSockets close on idle TTL or absolute lifetime
   * cap even without HTTP activity. Defaults to 30_000 ms; `0` disables in
   * unit tests that don't need background ticks.
   */
  readonly sessionExpirySweepIntervalMs?: number;
  /** Injected in tests to capture audit log lines through the real redactor. */
  readonly loggerStream?: NodeJS.WritableStream;
  /** PA-337: injectable APNs transport, relay fetch, PEM key, and clock for tests. */
  readonly nativePushOptions?: Omit<NativePushServiceOptions, 'logger'>;
}

export interface BuiltHub {
  readonly app: FastifyInstance;
  readonly context: HubContext;
}

export async function buildHubApp(options: BuildHubOptions): Promise<BuiltHub> {
  const { config } = options;
  const ownsDb = options.db === undefined;
  const db = options.db ?? openHubDatabase(config.databasePath);
  purgeExpiredHubSessions(db, (options.authClock ?? Date.now)(), config.sessionMaxLifetimeMs);

  const app = Fastify({
    logger: {
      level: options.loggerStream ? 'info' : config.logLevel,
      redact: { paths: [...REDACT_PATHS], censor: '[redacted]' },
      ...(options.loggerStream
        ? { stream: options.loggerStream }
        : {
            transport: config.isProduction
              ? undefined
              : { target: 'pino/file', options: { destination: 1 } },
          }),
    },
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    // No per-request access log, as on the backend. `/h/*` gets one open and
    // one close line per socket from the splice instead — and by construction
    // there is no code path that could log a frame.
    logController: new LogController({ disableRequestLogging: true }),
  });

  const fetchImpl = options.fetchImpl ?? fetch;
  const registry = new HostRegistry(db, config.settingsEncKey);
  const sockets = new SocketRegistry();
  const health = new HealthPoller({
    registry,
    fetchImpl,
    ...(options.healthSummaryIntervalMs === undefined
      ? {}
      : { summaryIntervalMs: options.healthSummaryIntervalMs }),
    log: app.log,
  });
  const auth = new HubAuthService(db, config.authToken, config.sessionTtlMs, {
    maxLifetimeMs: config.sessionMaxLifetimeMs,
    ...(options.authClock ? { now: options.authClock } : {}),
    ...(options.sessionTouchIntervalMs === undefined
      ? {}
      : { touchIntervalMs: options.sessionTouchIntervalMs }),
  });
  // PA-238: Live spliced `/h/<id>/code/*` WebSockets tracked per Hub browser
  // session (as well as per host). Logout, per-session revocation, or passing
  // idle TTL / absolute lifetime cap tears down that session's open code-server
  // sockets immediately without disturbing sibling sessions.
  auth.onSessionRevoked((sessionId) => {
    sockets.closeSession(sessionId);
  });
  auth.onAllSessionsRevoked(() => {
    sockets.closeAllSessions();
  });
  const sessionExpirySweepMs = options.sessionExpirySweepIntervalMs ?? 30_000;
  let sessionExpirySweepTimer: NodeJS.Timeout | null = null;
  const stopSessionExpirySweep = (): void => {
    if (sessionExpirySweepTimer !== null) {
      clearInterval(sessionExpirySweepTimer);
      sessionExpirySweepTimer = null;
    }
  };
  if (sessionExpirySweepMs > 0) {
    sessionExpirySweepTimer = setInterval(() => {
      try {
        if (!db.open) {
          stopSessionExpirySweep();
          return;
        }
        auth.purgeExpired();
      } catch (err) {
        app.log.warn({ errCode: errorCodeOf(err) }, 'hub session expiry sweep failed');
      }
    }, sessionExpirySweepMs);
    sessionExpirySweepTimer.unref();
  }
  const passkeys = createHubPasskeyService(
    db,
    options.passkeyChallengeTtlMs === undefined
      ? undefined
      : { challengeTtlMs: options.passkeyChallengeTtlMs },
  );
  const deviceAuth = new DeviceApprovalStore({
    ...(options.deviceAuthTtlMs === undefined ? {} : { ttlMs: options.deviceAuthTtlMs }),
    ...(options.deviceAuthMaxPending === undefined ? {} : { maxPending: options.deviceAuthMaxPending }),
    ...(options.deviceAuthPollIntervalMs === undefined
      ? {}
      : { pollIntervalMs: options.deviceAuthPollIntervalMs }),
  });
  const templates = new TemplateStore(db);
  const provisioner = new Provisioner({ registry, store: templates, fetchImpl, log: app.log });
  const push = new HubPushService(db, app.log);
  push.init(config.pushContact);
  const nativePush = createHubNativePush(db, config.apns, {
    logger: app.log,
    androidPush: config.androidPush ?? null,
    ...(options.nativePushOptions ?? {}),
  });
  const unwireNativePush = wireHubNativePush(push, nativePush);
  auth.onSessionRevoked((sessionId) => {
    nativePush.unregisterBySession(sessionPublicId(sessionId));
  });
  auth.onAllSessionsRevoked(() => {
    nativePush.unregisterAll();
  });
  const pushRelay = new PushNotificationRelay({
    registry,
    pushService: push,
    onLiveActivityUpdate: (update, ctx) => {
      push.emitLiveActivity(update, ctx);
      void nativePush
        .sendLiveActivityUpdate({
          activityKind: update.activityKind,
          targetId: update.targetId,
          hostId: ctx.hostId,
          phase: update.phase,
          ...(update.pendingApprovals !== undefined ? { pendingApprovals: update.pendingApprovals } : {}),
          ...(update.progressPct !== undefined ? { progressPct: update.progressPct } : {}),
          ...(update.startedAtMs !== undefined ? { startedAtMs: update.startedAtMs } : {}),
          ...(update.labelKind !== undefined ? { labelKind: update.labelKind } : {}),
        })
        .catch(() => undefined);
    },
    fetchImpl,
    log: app.log,
  });
  const discovery = new DiscoveryService({
    enabled: config.mdnsDiscovery,
    registeredHosts: () => registry.list(),
    ...(options.mdnsTransport ? { transport: options.mdnsTransport } : {}),
    log: app.log,
  });

  const mcpTokens = new HubMcpTokenStore(db);
  const backendMcp = new BackendMcpClient(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {});
  const limiter = new DispatchLimiter();
  const notesSearchLimiter = createNotesSearchLimiter();
  const transcriptSearchLimiter = createTranscriptSearchLimiter();
  const fleetRef: { current?: FleetService } = {};
  const webhookRoutingRef: { current?: WebhookRoutingService } = {};
  const mcpServer = new HubMcpServer({
    deps: {
      registry,
      client: backendMcp,
      limiter,
      notesSearchLimiter,
      transcriptSearchLimiter,
      latestRelease: config.latestRelease,
      pushRelay,
      templates,
      ensureAdminToken: (host) => fleetRef.current!.ensureAdminToken(host),
      ensureDispatchToken: (host) => fleetRef.current!.ensureDispatchTokenFor(host),
      // PA-171: only a webhook-routing token resolves to an origin.
      dispatchOriginFor: (principalId) => webhookRoutingRef.current?.originFor(principalId) ?? null,
      ...(options.notesSearchTimeoutMs === undefined ? {} : { notesSearchTimeoutMs: options.notesSearchTimeoutMs }),
      ...(options.transcriptSearchTimeoutMs === undefined
        ? {}
        : { transcriptSearchTimeoutMs: options.transcriptSearchTimeoutMs }),
      log: app.log,
    },
    version: HUB_VERSION,
    resolve: (id) => mcpTokens.resolve(id),
    log: app.log,
  });
  const fleet = new FleetService({
    db,
    registry,
    templates,
    provisioner,
    tokens: mcpTokens,
    mcpServer,
    backendClient: backendMcp,
    fetchImpl,
    log: app.log,
  });
  fleetRef.current = fleet;
  const mcpAttach = new HubMcpAttachService({ db, registry, tokens: mcpTokens, mcpServer, fetchImpl, log: app.log });
  const webhookRouting = new WebhookRoutingService({
    db,
    registry,
    tokens: mcpTokens,
    mcpServer,
    fetchImpl,
    log: app.log,
    ensureDispatchProvenance: (host) => fleet.ensureDispatchProvenance(host),
  });
  webhookRoutingRef.current = webhookRouting;
  const clientErrors = new ClientErrorStore(db);

  const context: HubContext = {
    config,
    db,
    auth,
    passkeys,
    deviceAuth,
    registry,
    health,
    sockets,
    templates,
    provisioner,
    fetchImpl,
    push,
    nativePush,
    pushRelay,
    discovery,
    mcpTokens,
    mcpServer,
    backendMcp,
    limiter,
    notesSearchLimiter,
    transcriptSearchLimiter,
    fleet,
    mcpAttach,
    webhookRouting,
    clientErrors,
  };
  app.decorate('hub', context);

  await app.register(cookie);
  await app.register(rateLimit, { global: false, max: 300, timeWindow: '1 minute' });

  // PA-346: Exclude SSE streams, WebSockets, Hub `/h/*` & `/api/*` reverse-proxy
  // pipes, and `/mcp` before `@fastify/compress` attaches its `onRoute` hooks.
  app.addHook('onRoute', (routeOptions) => {
    if (shouldBypassCompressionForRoute(routeOptions.url)) {
      routeOptions.compress = false;
    }
  });
  await app.register(compress, {
    globalCompression: true,
    globalDecompression: false,
    encodings: [...HTTP_COMPRESS_ENCODINGS],
    threshold: HTTP_COMPRESS_THRESHOLD_BYTES,
    customTypes: isCompressibleContentType,
    brotliOptions: {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
      },
    },
  });

  // ---- Security headers -----------------------------------------------------
  // Identical to the backend's, because the Hub serves the identical bundle:
  // the same xterm inline styles, the same `ws:`/`wss:` connect-src.
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; '),
    );
    // PA-346: Keep dynamic API, Hub proxy, health, `/` and `/sw.js` responses
    // strictly `no-store` unless the route opted into an explicit Cache-Control.
    const reqPath = request.url.split('?')[0] ?? '';
    if (
      shouldDefaultNoStorePath(reqPath) &&
      reply.getHeader('cache-control') === undefined &&
      reply.raw.getHeader('cache-control') === undefined
    ) {
      reply.header('Cache-Control', CACHE_CONTROL_NO_STORE);
    }
    // PA-223: re-issue the Hub auth cookie whenever sliding expiry updated the
    // DB row, so the browser's cookie deadline moves with `hub_sessions`.
    if (
      request.hubSession?.extended &&
      !hasSetCookieForName(reply.getHeader('set-cookie'), HUB_AUTH_COOKIE_NAME)
    ) {
      reply.setCookie(HUB_AUTH_COOKIE_NAME, request.hubSession.id, {
        ...authCookieOptions(config.cookieSecure),
        maxAge: cookieMaxAgeSeconds(request.hubSession.expiresAt, auth.now()),
      });
    }
    return payload;
  });

  // ---- Authentication -------------------------------------------------------
  /**
   * One gate, exactly as the backend has one, and for the sharper version of
   * the same reason: `/h/**` is a wildcard onto someone else's whole API, so a
   * route here that could acquire its own auth path is a route that could
   * acquire a weaker one. The upgrade handler below calls the same helpers
   * rather than repeating the logic.
   *
   * There is exactly **one** bearer branch, and it is PA-134's deliberate,
   * scoped exception to "a Hub presents credentials, it does not accept them":
   * a `phm_` token, on the exact path `/mcp`, and nowhere else. It is checked
   * *before* the early return below, because `/mcp` is outside `/api/` and
   * would otherwise be served the SPA shell with a 200 (the trap PA-118 found
   * on the backend). The match is exact — `/mcp/x` and `/mcpx` stay the shell
   * — and on `/mcp` the session cookie counts for nothing: an MCP client holds
   * no cookie, and an ambient credential on an endpoint that dispatches work
   * to other machines is CSRF surface for nothing. Everywhere else a `phm_`
   * bearer is simply not looked at, so `/api/hub/*`, `/h/**`, the WebSocket
   * upgrade and push all answer it 401.
   */
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0] ?? '';
    if (url === MCP_SERVER_PATH) {
      const principal = mcpTokens.validate(bearerTokenFrom(request.headers.authorization));
      if (principal) {
        request.hubMcpPrincipal = principal;
        return;
      }
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer')
        .send({ error: { code: 'unauthorized', message: 'A Hub MCP token is required.' } });
    }
    if (!url.startsWith('/api/') && !url.startsWith('/h/') && url !== '/health') return;
    if (PUBLIC_API_PATHS.has(url)) return;

    const isCodeProxy =
      url.startsWith('/h/') && resolveProxyTarget(request.url).kind === 'code-proxy';

    // PA-238: refuse Hub MCP tokens (`phm_`) everywhere under `/h/<id>/code/*`,
    // even if a browser session cookie is also attached.
    if (isCodeProxy) {
      const presentedBearer = bearerTokenFrom(request.headers.authorization);
      if (presentedBearer?.startsWith(HUB_MCP_TOKEN_SCHEME_PREFIX)) {
        return reply
          .code(401)
          .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
      }
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      // The CSRF boundary lives here now. A proxied request reaches its
      // backend with `Origin` stripped (see `proxy/headers.ts`), so this is
      // the only place an ambient-cookie request is checked — the check did
      // not disappear when the header did, it moved to where the cookie is.
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }
    }

    const skipSlide = url === '/api/auth/logout';
    const session = auth.validateSession(
      request.cookies[HUB_AUTH_COOKIE_NAME],
      undefined,
      skipSlide ? { slide: false } : undefined,
    );
    if (session) {
      request.hubSession = session;
      return;
    }

    // PA-238: unauthenticated top-level browser navigations to `/h/<id>/code/*`
    // redirect to `/` so the operator sees the Hub login screen; all other
    // unauthenticated requests return `401` and no backend is dialed.
    if (isCodeProxy && isTopLevelNavigation(request)) {
      return reply.header('cache-control', 'no-store').redirect('/', 302);
    }

    return reply
      .code(401)
      .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  });

  // ---- The Hub's own routes -------------------------------------------------
  const startedAt = Date.now();
  app.get('/health', async (): Promise<HealthResponse> => ({
    status: 'ok',
    version: HUB_VERSION,
    // The Hub speaks no wire protocol of its own — it forwards frames it never
    // parses — so what it can honestly advertise is the range of the protocol
    // package it was built against. Reported so a monitor can see this process
    // is alive; a browser negotiates against each *host*, never against this.
    protocol: SERVER_PROTOCOL_RANGE,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
  }));

  await app.register(hubAuthRoutes);
  await app.register(hubHostRoutes);
  await app.register(hubTemplateRoutes);
  await app.register(hubPushRoutes);
  await app.register(hubFleetRoutes);
  await app.register(hubAgentSummaryRoutes);
  await app.register(hubCiBuildsRoutes);
  await app.register(hubClientErrorsRoutes);
  await app.register(hubMcpTokenRoutes);
  await app.register(hubNotesRoutes, {
    ...(options.notesSearchTimeoutMs === undefined ? {} : { timeoutMs: options.notesSearchTimeoutMs }),
  });
  await app.register(hubTranscriptRoutes, {
    ...(options.transcriptSearchTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.transcriptSearchTimeoutMs }),
  });
  // PA-134: the Hub's own MCP endpoint. Authenticated by the gate above
  // (`request.hubMcpPrincipal`), served by `HubMcpServer`.
  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: MCP_SERVER_PATH,
    handler: async (request, reply) => {
      await mcpServer.handle(request, reply);
      return reply;
    },
  });
  await app.register(hubDiscoveryRoutes, {
    ...(options.discoveryRefreshWaitMs === undefined ? {} : { refreshWaitMs: options.discoveryRefreshWaitMs }),
  });

  // ---- The proxy ------------------------------------------------------------
  /**
   * Its own plugin scope for the same reason `routes/webhook-delivery.ts` is
   * one on the backend: content-type parsers are encapsulated per scope, so
   * removing them here leaves every sibling route — including the registry
   * CRUD above, which takes JSON bodies — parsing exactly as before. What it
   * buys is different, though. There the point was to *verify* a signature
   * over the received bytes; here it is to *re-send* them, and a body that has
   * been through `JSON.parse` and back is not the body that arrived.
   */
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => {
      done(null, payload);
    });

    const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const target = resolveProxyTarget(request.url);
      if (target.kind !== 'proxy' && target.kind !== 'code-proxy') {
        // Everything that is not a live proxy route answers one 404. A
        // rejected path, an unknown host and a disabled host are deliberately
        // indistinguishable — the same posture the backend takes for an
        // unknown slug, so that being able to reach the Hub does not let
        // someone enumerate which machines are behind it.
        return void reply
          .code(404)
          .send({ error: { code: 'not_found', message: 'Not found.' } });
      }
      // Defense-in-depth for `/h/<id>/code/*`: must hold a real Hub browser
      // cookie session and never an MCP principal.
      if (target.kind === 'code-proxy' && (!request.hubSession || request.hubMcpPrincipal)) {
        return void reply
          .code(401)
          .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
      }
      const resolved = registry.resolve(target.hostId);
      if (resolved === null) {
        return void reply
          .code(404)
          .send({ error: { code: 'not_found', message: 'Not found.' } });
      }
      if (resolved.credential === null) {
        // Never dial without a credential: the backend would answer 401 and
        // the failure would read as the backend's fault rather than as "this
        // host was never bound, or the encryption key was rotated".
        return void reply.code(409).send({
          error: {
            code: 'host_not_bound',
            message: `${resolved.row.label} has no usable credential. Bind it again from the Hub.`,
          },
        });
      }
      const setCookieHeader = request.hubSession?.extended
        ? app.serializeCookie(HUB_AUTH_COOKIE_NAME, request.hubSession.id, {
            ...authCookieOptions(config.cookieSecure),
            maxAge: cookieMaxAgeSeconds(request.hubSession.expiresAt, auth.now()),
          })
        : undefined;
      await proxyHttp(request, reply, {
        baseUrl: resolved.row.base_url,
        credential: resolved.credential,
        upstreamPath: target.upstreamPath,
        hostId: resolved.row.id,
        // The bare-root mount (D6b) has no prefix, so a rewritten `Location`
        // there is the backend's own path unchanged — which is right: that is
        // exactly how the unmodified single-host bundle addresses it.
        basePath: target.hostId === null ? '' : `/h/${target.hostId}`,
        ...(target.kind === 'code-proxy' ? { codeServer: true } : {}),
        ...(setCookieHeader === undefined ? {} : { setCookieHeader }),
      });
    };

    scope.all('/h/*', handler);
    // PA-66 D6b: the default host is also mounted at the bare root, so the
    // unmodified single-host bundle — whose `DEFAULT_HOST.basePath` is `''` —
    // works through the Hub with no client change at all. That is what makes
    // this service shippable before PA-67's picker has anything to pick, and
    // it is the broadest regression test the proxy has: every existing browser
    // demo can be pointed at the Hub and must behave identically.
    scope.all('/api/*', handler);
  });

  // ---- The WebSocket upgrade ------------------------------------------------
  /**
   * Attached to the raw server rather than registered as a route, because the
   * splice must happen below Fastify: there is no `@fastify/websocket` here
   * and deliberately no WebSocket library at all. See `proxy/ws.ts`.
   */
  const onHubUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // Node's `http.Server` removes its default socket `'error'` listener when
    // emitting `'upgrade'`. Attach a defensive handler before ANY validation or
    // refusal write so a client TCP reset (`ECONNRESET`/`EPIPE`) can never
    // become an uncaught exception.
    const onPreSpliceError = (): void => {
      socket.destroy();
    };
    socket.on('error', onPreSpliceError);

    const target = resolveProxyTarget(request.url ?? '/');
    if (target.kind !== 'proxy' && target.kind !== 'code-proxy') {
      return refuseUpgrade(socket, 404, 'Not Found');
    }
    if (target.kind === 'code-proxy') {
      const presentedBearer = bearerTokenFrom(request.headers.authorization);
      if (presentedBearer?.startsWith(HUB_MCP_TOKEN_SCHEME_PREFIX)) {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
    }
    // The same gate the HTTP path runs, called rather than re-derived. An
    // upgrade carries a cookie like any other request, so there is no reason
    // for it to be checked differently — and every reason for it not to be.
    const cookies = app.parseCookie(request.headers.cookie ?? '');
    const session = auth.validateSession(cookies[HUB_AUTH_COOKIE_NAME], undefined, { slide: false });
    if (!session) {
      return refuseUpgrade(socket, 401, 'Unauthorized');
    }
    if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
      return refuseUpgrade(socket, 403, 'Forbidden');
    }
    const resolved = registry.resolve(target.hostId);
    if (resolved === null) return refuseUpgrade(socket, 404, 'Not Found');
    if (resolved.credential === null) return refuseUpgrade(socket, 409, 'Host Not Bound');

    spliceWebSocket(request, socket, head, {
      baseUrl: resolved.row.base_url,
      credential: resolved.credential,
      upstreamPath: target.upstreamPath,
      hostId: resolved.row.id,
      ...(target.kind === 'code-proxy'
        ? { sessionId: session.id, sessionIdPrefix: sessionIdPrefix(session.id) }
        : {}),
      clientIp: resolveClientIp(request, config.trustProxy),
      clientProto: resolveClientProto(request, config.trustProxy),
      sockets,
      log: app.log,
    });
    // `spliceWebSocket` attaches its own `clientSocket` `'error'` listener
    // synchronously at entry, so detaching `onPreSpliceError` leaves zero gap.
    socket.off('error', onPreSpliceError);
  };
  app.server.on('upgrade', onHubUpgrade);

  // ---- Static frontend ------------------------------------------------------
  // The same bundle the backend serves, served the same way — including the
  // read-index-once rule, which means the Hub inherits CLAUDE.md's "rebuild
  // *then* restart" caveat verbatim.
  const shouldServeStatic = options.serveStatic ?? fs.existsSync(config.webDistPath);
  if (shouldServeStatic && fs.existsSync(config.webDistPath)) {
    const staticRoot = path.resolve(config.webDistPath);
    await app.register(fastifyStatic, {
      root: staticRoot,
      index: false,
      // Disable `@fastify/static`'s default `public, max-age=0` so `setHeaders`
      // governs Cache-Control per asset class without being overwritten.
      cacheControl: false,
      setHeaders: (res, filePath) => {
        res.setHeader('Cache-Control', staticAssetCacheControl(staticRoot, filePath));
      },
    });
    const indexHtml = fs.readFileSync(path.join(config.webDistPath, 'index.html'));
    const sendIndex = (reply: FastifyReply): FastifyReply =>
      reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(indexHtml);
    app.get('/', async (_request, reply) => sendIndex(reply));
    app.setNotFoundHandler(async (request, reply) => {
      // `/h/` joins `/api/` here: a path under a host prefix that reached the
      // not-found handler is a *refused proxy path*, and answering it with the
      // SPA shell and a 200 would make a refusal indistinguishable from a
      // route that exists — the exact oracle the backend avoids by keeping
      // `/api/hooks/` under `/api/`.
      if (
        request.url.startsWith('/api/') ||
        request.url.startsWith('/h/') ||
        request.url.startsWith('/assets/') ||
        request.url.startsWith('/excalidraw-assets/') ||
        request.url.startsWith('/icon-packs/') ||
        request.url.startsWith('/pdfjs-assets/')
      ) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'Not found.' } });
      }
      return sendIndex(reply);
    });
  } else {
    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith('/api/') || request.url.startsWith('/h/')) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'Not found.' } });
      }
      return reply
        .code(404)
        .type('text/plain')
        .send('The web UI has not been built.\n\nRun `pnpm build`.\n');
    });
  }

  // Not awaited: boot must not block on a backend that is down. The first
  // sweep lands within a moment and the list simply reads "never checked"
  // until it does.
  if (options.startHealthPoller !== false) void health.start();
  if (options.startPushRelay !== false) void pushRelay.start();
  if (options.startDiscovery !== false) await discovery.start();

  // `preClose`, not `onClose`: Fastify's internal shutdown calls the
  // underlying `http.Server.close()`, which does not resolve while a
  // connection is open and non-idle — and a spliced WS proxy connection is
  // exactly that, by design, for as long as a terminal is attached through
  // this Hub. `onClose` hooks only run *after* that call resolves, so closing
  // the sockets there never gets a turn to run and the shutdown hangs until
  // the peer disconnects or (in production) systemd's `TimeoutStopSec`
  // SIGKILLs the process — the same defect `apps/server`'s own push/WS
  // `preClose` hooks fix, and more exposed here, since a live proxied
  // connection is the Hub's normal steady state rather than an edge case.
  app.addHook('preClose', async () => {
    stopSessionExpirySweep();
    app.server.removeListener('upgrade', onHubUpgrade);
    sockets.closeAll();
    await mcpServer.closeAll();
  });

  app.addHook('onClose', async () => {
    stopSessionExpirySweep();
    health.stop();
    pushRelay.stop();
    unwireNativePush();
    nativePush.close();
    await discovery.stop();
    if (ownsDb) db.close();
  });

  return { app, context };
}
