import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  DeviceAuthApproveRequest,
  DeviceAuthDenyRequest,
  DeviceAuthLookupRequest,
  DeviceAuthPollRequest,
  LoginRequest,
  PasskeyLoginStartRequest,
  PasskeyLoginVerifyRequest,
  PasskeyRegisterStartRequest,
  PasskeyRegisterVerifyRequest,
  UpdatePasskeyRequest,
  type AuthSessionListResponse,
  type DeletePasskeyResponse,
  type DeviceAuthApproveResponse,
  type DeviceAuthDenyResponse,
  type DeviceAuthLookupResponse,
  type DeviceAuthPollResponse,
  type DeviceAuthStartResponse,
  type PasskeyListResponse,
  type PasskeyLoginStartResponse,
  type PasskeyRegisterStartResponse,
  type PasskeyRegisterVerifyResponse,
  type RevokeAuthSessionResponse,
  type UpdatePasskeyResponse,
} from '@pocketagent/protocol';
import {
  authCookieOptions,
  cookieMaxAgeSeconds,
  isOriginAllowed,
  resolveWebAuthnOriginContext,
  sessionIdPrefix,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@pocketagent/node-kit';
import { HUB_AUTH_COOKIE_NAME, type HubSession } from '../auth.js';

/**
 * The Hub's own `/api/auth/*`, answering the *same* shapes the backend does.
 *
 * That identity is the whole of "single sign-on": the shipped `LoginPage` and
 * `App.tsx` post to `/api/auth/login` and read `/api/auth/me` with no idea
 * whether a Hub or a backend is on the other end, so an operator authenticates
 * once to an origin and every host behind it is reachable. Inventing a
 * `/api/hub/auth/*` namespace instead would have forced a client branch and
 * broken the property PA-67 is built on — that a standalone install renders
 * and behaves identically.
 */
export const hubAuthRoutes: FastifyPluginAsync = async (app) => {
  const { auth, passkeys, deviceAuth, config } = app.hub;

  const cookieOptions = authCookieOptions(config.cookieSecure);

  function issueSessionCookie(reply: FastifyReply, session: HubSession, now: number): void {
    reply.setCookie(HUB_AUTH_COOKIE_NAME, session.id, {
      ...cookieOptions,
      maxAge: cookieMaxAgeSeconds(session.expiresAt, now),
    });
  }

  /**
   * PA-225 / PA-224 epic invariant: passkey management, device approval, and
   * browser session management require a **real browser cookie session** on the
   * Hub — never a `phm_` MCP token or any bearer credential.
   */
  function requireRealCookieSession(
    request: FastifyRequest,
    reply: FastifyReply,
    message = 'Passkeys can only be managed from an authenticated browser session.',
  ): HubSession | null {
    const session = request.hubSession ?? auth.validateSession(request.cookies[HUB_AUTH_COOKIE_NAME]);
    if (!session || request.hubMcpPrincipal) {
      void reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message,
        },
      });
      return null;
    }
    return session;
  }

  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      // The gate skips public paths, so the CSRF check has to happen here or a
      // state-changing POST would have none. Same arrangement as the backend's.
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }
      const parsed = LoginRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: { code: 'bad_request', message: 'A token is required.' } });
      }
      if (!auth.verifyOperatorToken(parsed.data.token)) {
        request.log.warn({ ip: request.ip }, 'failed hub login attempt');
        return reply
          .code(401)
          .send({ error: { code: 'invalid_token', message: 'Invalid access token.' } });
      }
      const now = auth.now();
      const session = auth.createSession(request.headers['user-agent'] ?? null, now);
      issueSessionCookie(reply, session, now);
      request.log.info({ ip: request.ip }, 'hub login succeeded');
      return reply.send({ ok: true, expiresAt: session.expiresAt });
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const sid = request.cookies[HUB_AUTH_COOKIE_NAME];
    if (sid) auth.destroySession(sid);
    request.hubSession = undefined;
    reply.clearCookie(HUB_AUTH_COOKIE_NAME, cookieOptions);
    return reply.send({ ok: true });
  });

  app.get('/api/auth/me', async (request, reply) => {
    const session = auth.validateSession(request.cookies[HUB_AUTH_COOKIE_NAME]);
    if (session) {
      request.hubSession = session;
    }
    const availability = passkeys.availabilityForHost(request.headers.host);
    return reply.send({
      authenticated: session !== null,
      expiresAt: session?.expiresAt ?? null,
      hasPasskeys: availability.hasPasskeys,
      hasPasskeysOtherHost: availability.hasPasskeysOtherHost,
    });
  });

  // ---- Hub Passkeys (PA-225) ------------------------------------------------

  app.get('/api/auth/passkeys', async (request, reply) => {
    if (!requireRealCookieSession(request, reply)) return reply;
    const body: PasskeyListResponse = { passkeys: passkeys.list() };
    return reply.send(body);
  });

  app.post(
    '/api/auth/passkeys/register/start',
    { config: { rateLimit: { max: 16, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const session = requireRealCookieSession(request, reply);
      if (!session) return reply;

      const webAuthn = resolveWebAuthnOriginContext(
        request.headers.origin,
        config.allowedOrigins,
        request.headers.host,
      );
      if (!webAuthn.ok) {
        return reply
          .code(webAuthn.status)
          .send({ error: { code: webAuthn.code, message: webAuthn.message } });
      }

      const parsed = PasskeyRegisterStartRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'A passkey name is required.',
          },
        });
      }

      const started = await passkeys.startRegistration({
        label: parsed.data.label,
        origin: webAuthn.origin,
        rpId: webAuthn.rpId,
        sessionId: session.id,
      });
      const body: PasskeyRegisterStartResponse = {
        challengeId: started.challengeId,
        options: started.options as unknown as Record<string, unknown>,
      };
      return reply.send(body);
    },
  );

  app.post(
    '/api/auth/passkeys/register/verify',
    { config: { rateLimit: { max: 16, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const session = requireRealCookieSession(request, reply);
      if (!session) return reply;

      const webAuthn = resolveWebAuthnOriginContext(
        request.headers.origin,
        config.allowedOrigins,
        request.headers.host,
      );
      if (!webAuthn.ok) {
        return reply
          .code(webAuthn.status)
          .send({ error: { code: webAuthn.code, message: webAuthn.message } });
      }

      const parsed = PasskeyRegisterVerifyRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid registration response.',
          },
        });
      }

      const raw = parsed.data.response;
      const registrationResponse: RegistrationResponseJSON = {
        id: raw.id,
        rawId: raw.rawId,
        type: raw.type,
        response: {
          clientDataJSON: raw.response.clientDataJSON,
          attestationObject: raw.response.attestationObject,
          ...(raw.response.transports
            ? { transports: raw.response.transports as AuthenticatorTransport[] }
            : {}),
          ...(raw.response.authenticatorData !== undefined
            ? { authenticatorData: raw.response.authenticatorData }
            : {}),
          ...(raw.response.publicKeyAlgorithm !== undefined
            ? { publicKeyAlgorithm: raw.response.publicKeyAlgorithm }
            : {}),
          ...(raw.response.publicKey !== undefined ? { publicKey: raw.response.publicKey } : {}),
        },
        ...(raw.authenticatorAttachment !== undefined
          ? { authenticatorAttachment: raw.authenticatorAttachment }
          : {}),
        clientExtensionResults: raw.clientExtensionResults as RegistrationResponseJSON['clientExtensionResults'],
      };

      const result = await passkeys.verifyRegistration({
        challengeId: parsed.data.challengeId,
        label: parsed.data.label,
        response: registrationResponse,
        origin: webAuthn.origin,
        rpId: webAuthn.rpId,
        sessionId: session.id,
      });

      if (!result.ok) {
        request.log.warn(
          { ip: request.ip, reason: result.reason, rpId: webAuthn.rpId },
          'hub passkey registration failed',
        );
        return reply
          .code(result.status)
          .send({ error: { code: result.reason, message: result.message } });
      }

      request.log.info(
        {
          ip: request.ip,
          passkeyId: result.passkey.id,
          label: result.passkey.label,
          credentialIdPrefix: result.passkey.credentialIdPrefix,
          rpId: result.passkey.rpId,
        },
        'hub passkey registered',
      );
      const body: PasskeyRegisterVerifyResponse = { passkey: result.passkey };
      return reply.code(201).send(body);
    },
  );

  app.patch<{ Params: { id: string } }>('/api/auth/passkeys/:id', async (request, reply) => {
    if (!requireRealCookieSession(request, reply)) return reply;

    const parsed = UpdatePasskeyRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'A passkey name is required.',
        },
      });
    }

    const updated = passkeys.rename(request.params.id, parsed.data.label);
    if (!updated) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such passkey.' } });
    }
    request.log.info(
      {
        ip: request.ip,
        passkeyId: updated.id,
        label: updated.label,
        credentialIdPrefix: updated.credentialIdPrefix,
      },
      'hub passkey renamed',
    );
    const body: UpdatePasskeyResponse = { passkey: updated };
    return reply.send(body);
  });

  app.delete<{ Params: { id: string } }>('/api/auth/passkeys/:id', async (request, reply) => {
    if (!requireRealCookieSession(request, reply)) return reply;

    const removed = passkeys.delete(request.params.id);
    if (!removed) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such passkey.' } });
    }
    request.log.info(
      {
        ip: request.ip,
        passkeyId: removed.id,
        label: removed.label,
        credentialIdPrefix: removed.credentialIdPrefix,
      },
      'hub passkey deleted',
    );
    const body: DeletePasskeyResponse = { ok: true };
    return reply.send(body);
  });

  app.post(
    '/api/auth/passkeys/login/start',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const webAuthn = resolveWebAuthnOriginContext(
        request.headers.origin,
        config.allowedOrigins,
        request.headers.host,
      );
      if (!webAuthn.ok) {
        return reply
          .code(webAuthn.status)
          .send({ error: { code: webAuthn.code, message: webAuthn.message } });
      }

      const parsed = PasskeyLoginStartRequest.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid passkey login request.' },
        });
      }

      const started = await passkeys.startAuthentication({
        origin: webAuthn.origin,
        rpId: webAuthn.rpId,
        ...(parsed.data.conditional === undefined ? {} : { conditional: parsed.data.conditional }),
      });
      if (!started.ok) {
        return reply
          .code(started.status)
          .send({ error: { code: started.code, message: started.message } });
      }

      const body: PasskeyLoginStartResponse = {
        challengeId: started.challengeId,
        options: started.options as unknown as Record<string, unknown>,
      };
      return reply.send(body);
    },
  );

  app.post(
    '/api/auth/passkeys/login/verify',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const webAuthn = resolveWebAuthnOriginContext(
        request.headers.origin,
        config.allowedOrigins,
        request.headers.host,
      );
      if (!webAuthn.ok) {
        return reply
          .code(webAuthn.status)
          .send({ error: { code: webAuthn.code, message: webAuthn.message } });
      }

      const parsed = PasskeyLoginVerifyRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid passkey assertion.' },
        });
      }

      const raw = parsed.data.response;
      const assertionResponse: AuthenticationResponseJSON = {
        id: raw.id,
        rawId: raw.rawId,
        type: raw.type,
        response: {
          clientDataJSON: raw.response.clientDataJSON,
          authenticatorData: raw.response.authenticatorData,
          signature: raw.response.signature,
          ...(raw.response.userHandle ? { userHandle: raw.response.userHandle } : {}),
        },
        ...(raw.authenticatorAttachment !== undefined
          ? { authenticatorAttachment: raw.authenticatorAttachment }
          : {}),
        clientExtensionResults: raw.clientExtensionResults as AuthenticationResponseJSON['clientExtensionResults'],
      };

      const result = await passkeys.verifyAuthentication({
        challengeId: parsed.data.challengeId,
        response: assertionResponse,
        origin: webAuthn.origin,
        rpId: webAuthn.rpId,
      });

      if (!result.ok) {
        if (result.reason === 'counter_regression') {
          request.log.warn(
            {
              ip: request.ip,
              passkeyId: result.passkey?.id,
              label: result.passkey?.label,
              credentialIdPrefix: result.passkey?.credentialIdPrefix,
              rpId: webAuthn.rpId,
              storedCounter: result.storedCounter,
              receivedCounter: result.receivedCounter,
            },
            'hub passkey sign counter regression detected',
          );
          return reply
            .code(401)
            .send({ error: { code: 'counter_regression', message: result.message } });
        }

        request.log.warn(
          {
            ip: request.ip,
            reason: result.reason,
            rpId: webAuthn.rpId,
            ...(result.passkey
              ? {
                  passkeyId: result.passkey.id,
                  label: result.passkey.label,
                  credentialIdPrefix: result.passkey.credentialIdPrefix,
                }
              : {}),
          },
          'failed hub passkey login attempt',
        );
        return reply
          .code(401)
          .send({ error: { code: 'invalid_passkey', message: result.message } });
      }

      const now = auth.now();
      const session = auth.createSession(request.headers['user-agent'] ?? null, now);
      issueSessionCookie(reply, session, now);
      request.log.info(
        {
          ip: request.ip,
          passkeyId: result.passkey.id,
          label: result.passkey.label,
          credentialIdPrefix: result.passkey.credentialIdPrefix,
          rpId: result.passkey.rpId,
        },
        'hub passkey login succeeded',
      );
      return reply.send({ ok: true, expiresAt: session.expiresAt });
    },
  );

  // ---- Hub Device Approval ("Sign in with another device", PA-224) ----------

  app.post(
    '/api/auth/device/start',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }

      const started = deviceAuth.start({
        ip: request.ip,
        userAgent: request.headers['user-agent'] ?? null,
      });
      if (!started.ok) {
        return reply.code(429).send({
          error: {
            code: 'too_many_pending',
            message: 'Too many pending device sign-in requests. Try again in a few minutes.',
          },
        });
      }

      const body: DeviceAuthStartResponse = {
        userCode: started.userCode,
        deviceSecret: started.deviceSecret,
        expiresAt: started.expiresAt,
        pollIntervalMs: started.pollIntervalMs,
      };
      return reply.send(body);
    },
  );

  app.post(
    '/api/auth/device/poll',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }

      const parsed = DeviceAuthPollRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: { code: 'bad_request', message: 'A device secret is required.' } });
      }

      const polled = deviceAuth.poll(parsed.data.deviceSecret);
      if (polled.status === 'pending') {
        const body: DeviceAuthPollResponse = { status: 'pending', expiresAt: polled.expiresAt };
        return reply.send(body);
      }
      if (polled.status === 'expired') {
        const body: DeviceAuthPollResponse = { status: 'expired' };
        return reply.send(body);
      }
      if (polled.status === 'denied') {
        const body: DeviceAuthPollResponse = { status: 'denied' };
        return reply.send(body);
      }

      const userAgent = polled.userAgent ?? request.headers['user-agent'] ?? null;
      const now = auth.now();
      const session = auth.createSession(userAgent, now);
      issueSessionCookie(reply, session, now);
      request.log.info(
        {
          sessionIdPrefix: sessionIdPrefix(session.id),
          approverSessionIdPrefix: polled.approvedBySessionIdPrefix,
          ip: request.ip,
          userAgent,
        },
        'hub device login succeeded',
      );
      const body: DeviceAuthPollResponse = {
        status: 'approved',
        ok: true,
        expiresAt: session.expiresAt,
      };
      return reply.send(body);
    },
  );

  app.post(
    '/api/auth/device/lookup',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const session = requireRealCookieSession(
        request,
        reply,
        'Device approval requires an authenticated browser session.',
      );
      if (!session) return reply;

      const parsed = DeviceAuthLookupRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'A device code is required.',
          },
        });
      }

      const pending = deviceAuth.lookup(parsed.data.userCode);
      if (!pending) {
        request.log.warn(
          { ip: request.ip, sessionIdPrefix: sessionIdPrefix(session.id) },
          'failed hub device code lookup attempt',
        );
        return reply.code(404).send({
          error: { code: 'invalid_code', message: 'Invalid or expired device code.' },
        });
      }

      const body: DeviceAuthLookupResponse = { request: pending };
      return reply.send(body);
    },
  );

  app.post(
    '/api/auth/device/approve',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const session = requireRealCookieSession(
        request,
        reply,
        'Device approval requires an authenticated browser session.',
      );
      if (!session) return reply;

      const parsed = DeviceAuthApproveRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'A device code is required.',
          },
        });
      }

      const approverPrefix = sessionIdPrefix(session.id);
      const approved = deviceAuth.approve(parsed.data.userCode, approverPrefix);
      if (!approved) {
        request.log.warn(
          { ip: request.ip, sessionIdPrefix: approverPrefix },
          'failed hub device approval attempt',
        );
        return reply.code(404).send({
          error: { code: 'invalid_code', message: 'Invalid or expired device code.' },
        });
      }

      request.log.info(
        {
          sessionIdPrefix: approverPrefix,
          ip: approved.ip,
          userAgent: approved.userAgent,
          approverIp: request.ip,
        },
        'hub device login approved',
      );
      const body: DeviceAuthApproveResponse = {
        ok: true,
        userAgent: approved.userAgent,
        ip: approved.ip,
        createdAt: approved.createdAt,
        expiresAt: approved.expiresAt,
      };
      return reply.send(body);
    },
  );

  app.post(
    '/api/auth/device/deny',
    { config: { rateLimit: { max: 16, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const session = requireRealCookieSession(
        request,
        reply,
        'Device approval requires an authenticated browser session.',
      );
      if (!session) return reply;

      const parsed = DeviceAuthDenyRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'A device code is required.',
          },
        });
      }

      const denied = deviceAuth.deny(parsed.data.userCode);
      if (!denied) {
        return reply.code(404).send({
          error: { code: 'invalid_code', message: 'Invalid or expired device code.' },
        });
      }

      request.log.info(
        {
          sessionIdPrefix: sessionIdPrefix(session.id),
          ip: denied.ip,
          userAgent: denied.userAgent,
          approverIp: request.ip,
        },
        'hub device login denied',
      );
      const body: DeviceAuthDenyResponse = { ok: true };
      return reply.send(body);
    },
  );

  // ---- Hub Active Login Sessions (PA-224) -----------------------------------

  app.get('/api/auth/sessions', async (request, reply) => {
    const session = requireRealCookieSession(
      request,
      reply,
      'Active login sessions can only be viewed from an authenticated browser session.',
    );
    if (!session) return reply;

    const body: AuthSessionListResponse = { sessions: auth.listSessions(session.id) };
    return reply.send(body);
  });

  app.delete<{ Params: { id: string } }>('/api/auth/sessions/:id', async (request, reply) => {
    const session = requireRealCookieSession(
      request,
      reply,
      'Active login sessions can only be signed out from an authenticated browser session.',
    );
    if (!session) return reply;

    const revoked = auth.revokeSessionByPublicId(request.params.id, session.id);
    if (!revoked) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
    }
    if (revoked.revokedCurrent) {
      request.hubSession = undefined;
      reply.clearCookie(HUB_AUTH_COOKIE_NAME, cookieOptions);
    }
    request.log.info(
      {
        sessionIdPrefix: sessionIdPrefix(session.id),
        revokedSessionIdPrefix: revoked.idPrefix,
        ip: request.ip,
      },
      'hub auth session revoked',
    );
    const body: RevokeAuthSessionResponse = { ok: true, revokedCurrent: revoked.revokedCurrent };
    return reply.send(body);
  });
};
