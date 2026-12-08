import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  AUTH_COOKIE_NAME,
  DeviceAuthApproveRequest,
  DeviceAuthDenyRequest,
  DeviceAuthLookupRequest,
  DeviceAuthPollRequest,
  HubBindRequest,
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
  type HubBindResponse,
  type HubCredentialListResponse,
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
  resolveWebAuthnOriginContext,
  sessionIdPrefix,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@pocketagent/node-kit';
import { isOriginAllowed, type AuthSession } from '../auth/index.js';

export const authRoutes: FastifyPluginAsync = async (app) => {
  const { auth, passkeys, deviceAuth, hubCredentials, config } = app.pocket;

  function issueSessionCookie(reply: FastifyReply, session: AuthSession, now: number): void {
    reply.setCookie(AUTH_COOKIE_NAME, session.id, {
      ...authCookieOptions(config.cookieSecure),
      maxAge: cookieMaxAgeSeconds(session.expiresAt, now),
    });
  }

  /**
   * PA-225 / PA-224 epic invariant: passkey management, device approval, and
   * browser session management require a **real browser cookie session** —
   * never a Hub credential, `pam_`/`phm_`/`pax_` bearer token, or in-process
   * MCP principal.
   */
  function requireRealCookieSession(
    request: FastifyRequest,
    reply: FastifyReply,
    message = 'Passkeys can only be managed from an authenticated browser session.',
  ): AuthSession | null {
    const session = request.authSession ?? auth.validateSession(request.cookies[AUTH_COOKIE_NAME]);
    if (!session || request.hubPrincipal || request.mcpPrincipal || request.pageWatchPrincipal) {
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
    {
      config: {
        // Brute-forcing a 256-bit token is hopeless, but rate limiting also caps
        // the damage from a weak token the user set by hand.
        rateLimit: { max: 8, timeWindow: '1 minute' },
      },
    },
    async (request, reply) => {
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply.code(403).send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }

      const parsed = LoginRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: { code: 'bad_request', message: 'A token is required.' } });
      }

      if (!auth.verifyMasterToken(parsed.data.token)) {
        request.log.warn({ ip: request.ip }, 'failed login attempt');
        // Deliberately vague, and identical timing to success.
        return reply
          .code(401)
          .send({ error: { code: 'invalid_token', message: 'Invalid access token.' } });
      }

      const now = auth.now();
      const session = auth.createSession(request.headers['user-agent'] ?? null, now);
      issueSessionCookie(reply, session, now);
      request.log.info({ ip: request.ip }, 'login succeeded');
      return reply.send({ ok: true, expiresAt: session.expiresAt });
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const sid = request.cookies[AUTH_COOKIE_NAME];
    if (sid) auth.destroySession(sid);
    request.authSession = undefined;
    reply.clearCookie(AUTH_COOKIE_NAME, authCookieOptions(config.cookieSecure));
    return reply.send({ ok: true });
  });

  /**
   * PA-63: exchange the master token, once, for a named hub credential.
   *
   * Public in `PUBLIC_API_PATHS` for the same reason `login` is — a Hub binding
   * for the first time has nothing else to present — and guarded identically:
   * the master token in the body, `login`'s own rate limit, and this
   * in-handler Origin check (the gate skips it for a public path, so it has to
   * be done here or CSRF protection would be missing on a state-changing POST).
   *
   * Binding requires the *master* token specifically, never a hub credential.
   * That is what stops a compromised Hub from minting itself a sibling that
   * would survive the revocation of the credential it was holding — the one
   * escalation the "full access, like a session" scope would otherwise allow.
   */
  app.post(
    '/api/auth/hub-bind',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }

      const parsed = HubBindRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'A token and a label are required.' },
        });
      }

      if (!auth.verifyMasterToken(parsed.data.token)) {
        // Same vague answer, and the same log line, as a failed login: this is
        // the master token being guessed, and which endpoint it was guessed at
        // does not change what happened.
        request.log.warn({ ip: request.ip }, 'failed hub bind attempt');
        return reply
          .code(401)
          .send({ error: { code: 'invalid_token', message: 'Invalid access token.' } });
      }

      const label = parsed.data.label.trim();
      const minted = hubCredentials.mint(label.length > 0 ? label : 'Hub');
      // The id and label are logged; the token is not, and neither is anything
      // derived from it. An audit line must never be one step from recovering a
      // credential — the same rule provider-mutation logging follows.
      request.log.info({ ip: request.ip, hubId: minted.id, label: minted.label }, 'hub bound');
      const body: HubBindResponse = {
        id: minted.id,
        label: minted.label,
        token: minted.token,
        createdAt: minted.createdAt,
      };
      return reply.send(body);
    },
  );

  /**
   * List and revoke bound hubs — the property a master token cannot offer.
   *
   * Behind the normal gate, so either a session cookie or a hub credential is
   * accepted. That a Hub can revoke its siblings is a deliberate, accepted cost
   * of "full access, exactly like a session" (PA-63, Q1): it is denial of
   * service rather than escalation, and a Hub still cannot mint, because
   * `hub-bind` above takes the master token only.
   */
  app.get('/api/auth/hubs', async (_request, reply) => {
    const body: HubCredentialListResponse = { hubs: hubCredentials.list() };
    return reply.send(body);
  });

  app.delete<{ Params: { id: string } }>('/api/auth/hubs/:id', async (request, reply) => {
    // A plain row delete, and the next request presenting that token fails —
    // there is no cache to invalidate and nothing to restart. See
    // `HubCredentialStore.validate`.
    if (!hubCredentials.revoke(request.params.id)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such hub.' } });
    }
    request.log.info({ hubId: request.params.id }, 'hub credential revoked');
    return reply.send({ ok: true });
  });

  app.get('/api/auth/me', async (request, reply) => {
    const session = auth.validateSession(request.cookies[AUTH_COOKIE_NAME]);
    if (session) {
      request.authSession = session;
    }
    const availability = passkeys.availabilityForHost(request.headers.host);
    return reply.send({
      authenticated: session !== null,
      expiresAt: session?.expiresAt ?? null,
      hasPasskeys: availability.hasPasskeys,
      hasPasskeysOtherHost: availability.hasPasskeysOtherHost,
    });
  });

  // ---- Passkeys (PA-225) ----------------------------------------------------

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
        // Never log challenge, assertion, or raw library error messages.
        request.log.warn(
          { ip: request.ip, reason: result.reason, rpId: webAuthn.rpId },
          'passkey registration failed',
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
        'passkey registered',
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
      'passkey renamed',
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
      'passkey deleted',
    );
    const body: DeletePasskeyResponse = { ok: true };
    return reply.send(body);
  });

  /**
   * PA-225: unauthenticated passkey login start/verify.
   *
   * Both routes are in `PUBLIC_API_PATHS` (exact match), rate-limited like
   * `login`, Origin-checked in-handler via `resolveWebAuthnOriginContext`, and
   * blocked from the Hub proxy (`PROXY_DENY_PREFIXES`).
   */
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
            'passkey sign counter regression detected',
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
          'failed passkey login attempt',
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
        'passkey login succeeded',
      );
      return reply.send({ ok: true, expiresAt: session.expiresAt });
    },
  );

  // ---- Device Approval ("Sign in with another device", PA-224) --------------

  /**
   * PA-224: unauthenticated device sign-in initiation and polling.
   *
   * Both routes are in `PUBLIC_API_PATHS` (exact match), rate-limited,
   * Origin-checked in-handler identically to `login`, and blocked from the Hub
   * proxy (`PROXY_DENY_PREFIXES`). Unlike passkeys, these deliberately work
   * over plain HTTP on LAN / Tailscale networks.
   */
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
        'device login succeeded',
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
          'failed device code lookup attempt',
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
          'failed device approval attempt',
        );
        return reply.code(404).send({
          error: { code: 'invalid_code', message: 'Invalid or expired device code.' },
        });
      }

      // Audit line carries session id prefix, user agent, and IP — never the code or secret.
      request.log.info(
        {
          sessionIdPrefix: approverPrefix,
          ip: approved.ip,
          userAgent: approved.userAgent,
          approverIp: request.ip,
        },
        'device login approved',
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
        'device login denied',
      );
      const body: DeviceAuthDenyResponse = { ok: true };
      return reply.send(body);
    },
  );

  // ---- Active Login Sessions (PA-224) ---------------------------------------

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
      request.authSession = undefined;
      reply.clearCookie(AUTH_COOKIE_NAME, authCookieOptions(config.cookieSecure));
    }
    request.log.info(
      {
        sessionIdPrefix: sessionIdPrefix(session.id),
        revokedSessionIdPrefix: revoked.idPrefix,
        ip: request.ip,
      },
      'auth session revoked',
    );
    const body: RevokeAuthSessionResponse = { ok: true, revokedCurrent: revoked.revokedCurrent };
    return reply.send(body);
  });
};
