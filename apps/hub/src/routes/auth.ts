import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  LoginRequest,
  PasskeyLoginStartRequest,
  PasskeyLoginVerifyRequest,
  PasskeyRegisterStartRequest,
  PasskeyRegisterVerifyRequest,
  UpdatePasskeyRequest,
  type DeletePasskeyResponse,
  type PasskeyListResponse,
  type PasskeyLoginStartResponse,
  type PasskeyRegisterStartResponse,
  type PasskeyRegisterVerifyResponse,
  type UpdatePasskeyResponse,
} from '@pocketagent/protocol';
import {
  isOriginAllowed,
  resolveWebAuthnOriginContext,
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
  const { auth, passkeys, config } = app.hub;

  const cookieOptions = {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: config.cookieSecure,
    path: '/',
  };

  /**
   * PA-225 epic invariant: passkey management requires a **real browser cookie
   * session** on the Hub — never a `phm_` MCP token or any bearer credential.
   */
  function requireRealCookieSession(request: FastifyRequest, reply: FastifyReply): HubSession | null {
    const session = auth.validateSession(request.cookies[HUB_AUTH_COOKIE_NAME]);
    if (!session || request.hubMcpPrincipal) {
      void reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message: 'Passkeys can only be managed from an authenticated browser session.',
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
      const session = auth.createSession(request.headers['user-agent'] ?? null);
      reply.setCookie(HUB_AUTH_COOKIE_NAME, session.id, {
        ...cookieOptions,
        maxAge: Math.floor(config.sessionTtlMs / 1000),
      });
      request.log.info({ ip: request.ip }, 'hub login succeeded');
      return reply.send({ ok: true, expiresAt: session.expiresAt });
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const sid = request.cookies[HUB_AUTH_COOKIE_NAME];
    if (sid) auth.destroySession(sid);
    reply.clearCookie(HUB_AUTH_COOKIE_NAME, cookieOptions);
    return reply.send({ ok: true });
  });

  app.get('/api/auth/me', async (request, reply) => {
    const session = auth.validateSession(request.cookies[HUB_AUTH_COOKIE_NAME]);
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

      const session = auth.createSession(request.headers['user-agent'] ?? null);
      reply.setCookie(HUB_AUTH_COOKIE_NAME, session.id, {
        ...cookieOptions,
        maxAge: Math.floor(config.sessionTtlMs / 1000),
      });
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
};
