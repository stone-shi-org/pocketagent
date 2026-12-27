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
import { pendingBrowserHelpPayloads, pendingPlannerApprovalPayloads } from '../push/planner-approvals.js';
import { auditConfigChange, refuseDisallowedPrincipal } from './shared.js';
import { openSseStream } from './sse.js';

export const pushRoutes: FastifyPluginAsync = async (app) => {
  const { auth, hubCredentials, push, nativePush, sessions } = app.pocket;

  const activeStreamClosers = new Set<() => void>();
  const cookieStreamsBySession = new Map<string, Set<() => void>>();
  const hubStreamsByCredential = new Map<string, Set<() => void>>();

  const closeCookieStreamsForSession = (sessionId: string): void => {
    const set = cookieStreamsBySession.get(sessionId);
    if (!set) return;
    for (const close of Array.from(set)) {
      close();
    }
  };

  const closeAllCookieStreams = (): void => {
    for (const set of Array.from(cookieStreamsBySession.values())) {
      for (const close of Array.from(set)) {
        close();
      }
    }
  };

  const closeHubStreamsForCredential = (credentialId: string): void => {
    const set = hubStreamsByCredential.get(credentialId);
    if (!set) return;
    for (const close of Array.from(set)) {
      close();
    }
  };

  const unsubSessionRevoked = auth.onSessionRevoked(closeCookieStreamsForSession);
  const unsubAllSessionsRevoked = auth.onAllSessionsRevoked(closeAllCookieStreams);
  const unsubHubCredentialRevoked = hubCredentials.onCredentialRevoked(closeHubStreamsForCredential);

  // `preClose`, not `onClose`: Fastify's own shutdown ends by calling the
  // underlying `http.Server.close()`, which does not resolve while a
  // connection is open and non-idle — exactly what a held-open SSE stream (the
  // Hub's `/api/push/events`, heartbeat every 15s) is. `onClose` hooks only
  // run *after* that call resolves, so ending the stream there never gets a
  // chance to run — the shutdown just hangs until the peer disconnects or
  // (in production) systemd's `TimeoutStopSec` SIGKILLs the process. `preClose`
  // runs first, for exactly this reason (see the Fastify docs' own worked
  // example: "Close all WebSocket connections so that server.close() can
  // complete").
  app.addHook('preClose', async () => {
    unsubSessionRevoked();
    unsubAllSessionsRevoked();
    unsubHubCredentialRevoked();
    for (const close of Array.from(activeStreamClosers)) {
      close();
    }
    activeStreamClosers.clear();
    cookieStreamsBySession.clear();
    hubStreamsByCredential.clear();
  });

  /** The VAPID public key the browser needs to create a subscription. */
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
   * PA-337: Register an iOS/iPadOS APNs device token.
   *
   * Restricted to authenticated cookie sessions and bound Hub credentials;
   * refused for unauthenticated callers, external bearer tokens (`pam_`,
   * `pan_`, `phm_`, `pax_`, master token), and in-process MCP principals.
   * Raw device tokens are never logged.
   */
  app.post(
    '/api/push/native/register',
    {
      bodyLimit: 8192,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Native push registration')) return;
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
        sessionPublicId: request.authSession ? sessionPublicId(request.authSession.id) : null,
      });
      auditConfigChange(request, 'native push device registered', {
        platform: parsed.data.platform,
        environment: parsed.data.environment,
        bundleId: parsed.data.bundleId,
        tokenPrefix: deviceTokenPrefix(parsed.data.deviceToken, parsed.data.platform),
        hasRelayUrl: Boolean(parsed.data.relayUrl),
      });
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /** PA-337: Unregister an iOS/iPadOS APNs device token. */
  app.post(
    '/api/push/native/unregister',
    {
      bodyLimit: 4096,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Native push registration')) return;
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
      auditConfigChange(request, 'native push device unregistered', {
        platform: parsed.data.platform,
        tokenPrefix: deviceTokenPrefix(parsed.data.deviceToken, parsed.data.platform),
      });
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /**
   * PA-338: Register an iOS/iPadOS ActivityKit push-to-update token.
   *
   * Same trust boundary as device registration: cookie session or bound Hub
   * credential only (refused for external tokens and `/mcp`). Raw push tokens
   * are never logged.
   */
  app.post(
    '/api/push/native/live-activity/register',
    {
      bodyLimit: 8192,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Live Activity push registration')) return;
      const parsed = NativeLiveActivityRegisterBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid Live Activity registration.',
          },
        });
      }
      nativePush.registerLiveActivity(parsed.data, {
        sessionPublicId: request.authSession ? sessionPublicId(request.authSession.id) : null,
      });
      auditConfigChange(request, 'native live activity push token registered', {
        platform: parsed.data.platform,
        activityKind: parsed.data.activityKind,
        environment: parsed.data.environment,
        bundleId: parsed.data.bundleId,
        tokenPrefix: deviceTokenPrefix(parsed.data.pushToken),
        hasRelayUrl: Boolean(parsed.data.relayUrl),
      });
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /** PA-338: Unregister an iOS/iPadOS ActivityKit push-to-update token. */
  app.post(
    '/api/push/native/live-activity/unregister',
    {
      bodyLimit: 4096,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Live Activity push registration')) return;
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
      auditConfigChange(request, 'native live activity push token unregistered', {
        platform: parsed.data.platform,
        tokenPrefix: deviceTokenPrefix(parsed.data.pushToken),
      });
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  /** Lets the UI show "push is on for N devices" and test delivery. */
  app.get('/api/push/status', async () => ({
    enabled: push.isEnabled(),
    subscriptions: push.count(),
    native: nativePush.status(),
  }));

  app.post('/api/push/test', async (_request, reply) => {
    const result = await push.send({
      title: 'PocketAgent',
      body: 'Push notifications are working.',
      url: '/',
      tag: 'pocketagent-test',
    });
    return reply.send(result);
  });

  /**
   * PA-73: Stream push events to an authenticated Hub.
   *
   * Backends behind a Hub deliver notification events (approvals, turn
   * completions, idle alerts) over this SSE stream. The Hub rewrites deep links
   * to carry the host ID and fans out push messages using the Hub origin's VAPID
   * key.
   *
   * Pending approvals are replayed immediately upon connection so a Hub restart
   * never drops an unanswered approval.
   */
  app.get('/api/push/events', async (request, reply) => {
    const sessionId = request.authSession?.id;
    const hubCredentialId = request.hubPrincipal?.id;
    let cleanedUp = false;
    let unsubscribe = (): void => {};
    let unsubscribeLiveActivities = (): void => {};
    let closeStream: () => void = () => {};

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeStreamClosers.delete(closeStream);
      if (sessionId) {
        const bucket = cookieStreamsBySession.get(sessionId);
        if (bucket) {
          bucket.delete(closeStream);
          if (bucket.size === 0) cookieStreamsBySession.delete(sessionId);
        }
      }
      if (hubCredentialId) {
        const bucket = hubStreamsByCredential.get(hubCredentialId);
        if (bucket) {
          bucket.delete(closeStream);
          if (bucket.size === 0) hubStreamsByCredential.delete(hubCredentialId);
        }
      }
      unsubscribe();
      unsubscribeLiveActivities();
    };

    const ensureSessionValid = (): boolean => {
      if (cleanedUp || stream.closed) return false;
      if (sessionId && auth.validateSession(sessionId, auth.now(), { slide: false }) === null) {
        closeStream();
        return false;
      }
      return true;
    };

    const stream = openSseStream(request, reply, {
      heartbeatMs: 15_000,
      onHeartbeat: () => ensureSessionValid(),
      onClose: cleanup,
    });

    closeStream = (): void => {
      cleanup();
      stream.end();
    };

    activeStreamClosers.add(closeStream);
    if (sessionId) {
      let bucket = cookieStreamsBySession.get(sessionId);
      if (!bucket) {
        bucket = new Set();
        cookieStreamsBySession.set(sessionId, bucket);
      }
      bucket.add(closeStream);
    }
    if (hubCredentialId) {
      let bucket = hubStreamsByCredential.get(hubCredentialId);
      if (!bucket) {
        bucket = new Set();
        hubStreamsByCredential.set(hubCredentialId, bucket);
      }
      bucket.add(closeStream);
    }

    unsubscribe = push.subscribeEvents((payload) => {
      if (!ensureSessionValid()) return;
      stream.write(payload);
    });
    unsubscribeLiveActivities = push.subscribeLiveActivities((update) => {
      if (!ensureSessionValid()) return;
      stream.writeEvent('live-activity', update);
    });

    // PA-371: Advertise this server's opaque `serverId` so direct Foreground SSE
    // clients (Android zero-cloud live connection) bind lock-screen actions strictly
    // to the originating server. Ignored by Hub relays (`eventName !== 'message'`).
    stream.writeEvent('ready', { serverId: nativePush.getServerId() });

    // Replay currently pending approvals on connect.
    const pending = [
      ...sessions.getPendingApprovals(),
      // PA-134: Pocket Agent chats an MCP client started, parked on approval.
      ...pendingPlannerApprovalPayloads(app.pocket.db, app.pocket.plannerChats),
      // PA-178: browser handoffs still waiting for a person.
      ...pendingBrowserHelpPayloads(app.pocket.plannerChats),
    ];
    for (const payload of pending) {
      stream.write(payload);
    }
  });
};
