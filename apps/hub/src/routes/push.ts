import type { FastifyPluginAsync } from 'fastify';
import {
  NativeLiveActivityRegisterBody,
  NativeLiveActivityUnregisterBody,
  NativePushRegisterBody,
  NativePushUnregisterBody,
  SubscribePushBody,
  UnsubscribePushBody,
} from '@pocketagent/protocol';
import { deviceTokenPrefix, sessionPublicId } from '@pocketagent/node-kit';

export const hubPushRoutes: FastifyPluginAsync = async (app) => {
  const { push, nativePush, pushRelay } = app.hub;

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
          tokenPrefix: deviceTokenPrefix(parsed.data.deviceToken),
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
          tokenPrefix: deviceTokenPrefix(parsed.data.deviceToken),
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
};
