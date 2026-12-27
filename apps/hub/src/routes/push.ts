import type { FastifyPluginAsync } from 'fastify';
import {
  NativeLiveActivityRegisterBody,
  NativeLiveActivityUnregisterBody,
  NativePushRegisterBody,
  NativePushUnregisterBody,
  SubscribePushBody,
  UnsubscribePushBody,
} from '@pocketagent/protocol';
import {
  authCookieOptions,
  cookieMaxAgeSeconds,
  deviceTokenPrefix,
  sessionPublicId,
} from '@pocketagent/node-kit';
import { HUB_AUTH_COOKIE_NAME } from '../auth.js';

interface HubSseStream {
  write(payload: unknown): void;
  writeEvent(event: string, payload: unknown): void;
  end(): void;
}

export const hubPushRoutes: FastifyPluginAsync = async (app) => {
  const { auth, push, nativePush, pushRelay } = app.hub;

  const activeStreams = new Set<HubSseStream>();
  const streamsBySession = new Map<string, Set<HubSseStream>>();

  const closeStreamsForSession = (sessionId: string): void => {
    const set = streamsBySession.get(sessionId);
    if (!set) return;
    for (const stream of Array.from(set)) {
      stream.end();
    }
  };

  const unsubSessionRevoked = auth.onSessionRevoked(closeStreamsForSession);
  const unsubAllSessionsRevoked = auth.onAllSessionsRevoked(() => {
    for (const stream of Array.from(activeStreams)) {
      stream.end();
    }
  });

  app.addHook('preClose', async () => {
    unsubSessionRevoked();
    unsubAllSessionsRevoked();
    for (const stream of Array.from(activeStreams)) {
      stream.end();
    }
    activeStreams.clear();
    streamsBySession.clear();
  });

  /** The VAPID public key the browser needs to create a subscription for the Hub origin. */
  app.get('/api/push/key', async () => ({
    publicKey: push.isEnabled() ? push.getPublicKey() : null,
  }));

  app.post('/api/push/subscribe', async (request, reply) => {
    const parsed = SubscribePushBody.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: 'Invalid subscription.' } });
    }
    if (!push.subscribe(parsed.data.subscription)) {
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: 'Subscription is malformed.' } });
    }
    return reply.send({ ok: true });
  });

  app.post('/api/push/unsubscribe', async (request, reply) => {
    const parsed = UnsubscribePushBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'bad_request', message: 'Invalid endpoint.' } });
    }
    push.unsubscribe(parsed.data.endpoint);
    return reply.send({ ok: true });
  });

  /**
   * PA-337: Register an iOS/iPadOS APNs device token for the Hub origin.
   *
   * Requires an authenticated Hub browser cookie session; never proxied to
   * backends (`/api/push/` is Hub-owned in `proxy/allowlist.ts`) and refused
   * for `phm_` MCP tokens and unauthenticated callers.
   */
  app.post(
    '/api/push/native/register',
    {
      bodyLimit: 8192,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const session = request.hubSession;
      if (!session || request.hubMcpPrincipal) {
        return reply.code(403).send({
          error: {
            code: 'cookie_session_required',
            message: 'Native push registration requires an authenticated Hub session.',
          },
        });
      }
      const parsed = NativePushRegisterBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid native push registration.',
          },
        });
      }
      nativePush.register(parsed.data, {
        sessionPublicId: sessionPublicId(session.id),
      });
      request.log.info(
        {
          platform: parsed.data.platform,
          environment: parsed.data.environment,
          bundleId: parsed.data.bundleId,
          tokenPrefix: deviceTokenPrefix(parsed.data.deviceToken, parsed.data.platform),
          hasRelayUrl: Boolean(parsed.data.relayUrl),
        },
        'hub native push device registered',
      );
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /** PA-337: Unregister an iOS/iPadOS APNs device token from the Hub origin. */
  app.post(
    '/api/push/native/unregister',
    {
      bodyLimit: 4096,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const session = request.hubSession;
      if (!session || request.hubMcpPrincipal) {
        return reply.code(403).send({
          error: {
            code: 'cookie_session_required',
            message: 'Native push registration requires an authenticated Hub session.',
          },
        });
      }
      const parsed = NativePushUnregisterBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid native push unregister request.',
          },
        });
      }
      nativePush.unregister(parsed.data.platform, parsed.data.deviceToken);
      request.log.info(
        {
          platform: parsed.data.platform,
          tokenPrefix: deviceTokenPrefix(parsed.data.deviceToken, parsed.data.platform),
        },
        'hub native push device unregistered',
      );
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /**
   * PA-338: Register an iOS/iPadOS ActivityKit push-to-update token on the Hub.
   *
   * Requires an authenticated Hub browser cookie session; never proxied to
   * backends and refused for `phm_` MCP tokens and unauthenticated callers.
   */
  app.post(
    '/api/push/native/live-activity/register',
    {
      bodyLimit: 8192,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const session = request.hubSession;
      if (!session || request.hubMcpPrincipal) {
        return reply.code(403).send({
          error: {
            code: 'cookie_session_required',
            message: 'Live Activity push registration requires an authenticated Hub session.',
          },
        });
      }
      const parsed = NativeLiveActivityRegisterBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid Live Activity registration.',
          },
        });
      }
      let resolvedHostId = parsed.data.hostId;
      if (!resolvedHostId || resolvedHostId === 'local') {
        resolvedHostId = app.hub.registry.listRows().find((r) => r.is_default === 1)?.id ?? resolvedHostId;
      }
      nativePush.registerLiveActivity(
        {
          ...parsed.data,
          ...(resolvedHostId ? { hostId: resolvedHostId } : {}),
        },
        {
          sessionPublicId: sessionPublicId(session.id),
        },
      );
      request.log.info(
        {
          platform: parsed.data.platform,
          activityKind: parsed.data.activityKind,
          environment: parsed.data.environment,
          bundleId: parsed.data.bundleId,
          tokenPrefix: deviceTokenPrefix(parsed.data.pushToken),
          hasRelayUrl: Boolean(parsed.data.relayUrl),
        },
        'hub native live activity push token registered',
      );
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /** PA-338: Unregister an iOS/iPadOS ActivityKit push-to-update token on the Hub. */
  app.post(
    '/api/push/native/live-activity/unregister',
    {
      bodyLimit: 4096,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const session = request.hubSession;
      if (!session || request.hubMcpPrincipal) {
        return reply.code(403).send({
          error: {
            code: 'cookie_session_required',
            message: 'Live Activity push registration requires an authenticated Hub session.',
          },
        });
      }
      const parsed = NativeLiveActivityUnregisterBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid Live Activity unregister request.',
          },
        });
      }
      nativePush.unregisterLiveActivity(parsed.data.platform, parsed.data.pushToken);
      request.log.info(
        {
          platform: parsed.data.platform,
          tokenPrefix: deviceTokenPrefix(parsed.data.pushToken),
        },
        'hub native live activity push token unregistered',
      );
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /**
   * Push status on the Hub: reports whether push is enabled, how many device
   * subscriptions are active, and the per-host push stream connection health.
   */
  app.get('/api/push/status', async () => ({
    enabled: push.isEnabled(),
    subscriptions: push.count(),
    hosts: pushRelay.getStatus(),
    native: nativePush.status(),
  }));

  app.post('/api/push/test', async (_request, reply) => {
    const result = await push.send({
      title: 'PocketAgent Hub',
      body: 'Push notifications are working across hosts.',
      url: '/',
      tag: 'pocketagent-test',
    });
    return reply.send(result);
  });

  /**
   * PA-371: Cookie-authenticated SSE push event stream on the Hub origin.
   *
   * Lets zero-cloud native clients (Android Background Live Connection) subscribe
   * directly to the Hub over LAN/Tailscale and receive rewritten multi-host alert
   * events (`data: ...`) and generic Live Activity transitions (`event: live-activity`)
   * without Firebase or a cloud relay. Strictly requires a Hub cookie session
   * (never reachable with `phm_` Hub MCP tokens or unauthenticated callers).
   */
  app.get('/api/push/events', async (request, reply) => {
    const session = request.hubSession;
    if (!session || request.hubMcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message: 'Hub push event streaming requires an authenticated Hub session.',
        },
      });
    }

    const headers: Record<string, string> = {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    };
    if (session.extended) {
      headers['set-cookie'] = app.serializeCookie(HUB_AUTH_COOKIE_NAME, session.id, {
        ...authCookieOptions(app.hub.config.cookieSecure),
        maxAge: cookieMaxAgeSeconds(session.expiresAt, app.hub.auth.now()),
      });
    }

    reply.hijack();
    reply.raw.writeHead(200, headers);
    reply.raw.flushHeaders?.();

    let closed = false;
    let heartbeat: NodeJS.Timeout | undefined;
    const sessionId = session.id;

    const cleanup = (): void => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      activeStreams.delete(stream);
      const bucket = streamsBySession.get(sessionId);
      if (bucket) {
        bucket.delete(stream);
        if (bucket.size === 0) {
          streamsBySession.delete(sessionId);
        }
      }
      unsubscribeAlerts();
      unsubscribeLiveActivities();
    };

    const ensureSessionValid = (): boolean => {
      if (closed || reply.raw.destroyed) return false;
      if (auth.validateSession(sessionId, auth.now(), { slide: false }) === null) {
        stream.end();
        return false;
      }
      return true;
    };

    const stream: HubSseStream = {
      write(payload: unknown): void {
        if (closed || reply.raw.destroyed) return;
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      },
      writeEvent(event: string, payload: unknown): void {
        if (closed || reply.raw.destroyed) return;
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      },
      end(): void {
        if (closed) return;
        closed = true;
        cleanup();
        if (!reply.raw.destroyed) {
          reply.raw.end();
        }
      },
    };

    reply.raw.on('close', () => {
      if (closed) return;
      closed = true;
      cleanup();
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        reply.raw.destroy();
      }
    });

    heartbeat = setInterval(() => {
      if (!ensureSessionValid()) return;
      reply.raw.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    const unsubscribeAlerts = push.subscribeEvents((payload, context) => {
      if (!ensureSessionValid()) return;
      stream.write({
        ...payload,
        ...(context?.hostId && !payload.hostId ? { hostId: context.hostId } : {}),
      });
    });
    const unsubscribeLiveActivities = push.subscribeLiveActivities((update, context) => {
      if (!ensureSessionValid()) return;
      stream.writeEvent('live-activity', {
        ...update,
        ...(context?.hostId ? { hostId: context.hostId } : {}),
      });
    });

    activeStreams.add(stream);
    let sessionBucket = streamsBySession.get(sessionId);
    if (!sessionBucket) {
      sessionBucket = new Set();
      streamsBySession.set(sessionId, sessionBucket);
    }
    sessionBucket.add(stream);

    stream.writeEvent('ready', { serverId: nativePush.getServerId() });

    // PA-371 review fix: Replay deduplicated pending approvals immediately on
    // connect (mirroring standalone server `/api/push/events`) so approvals
    // raised during a reconnect or App Lock pause are never missed.
    for (const pending of push.getPendingApprovals()) {
      stream.write(pending);
    }
  });
};
