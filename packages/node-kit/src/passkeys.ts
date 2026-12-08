import crypto from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type CredentialDeviceType,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isOriginAllowed } from './origin.js';
import { generateToken } from './tokens.js';

/**
 * PA-225: Shared WebAuthn passkey ceremony, challenge store, and origin/RP-ID
 * policy for `apps/server` and `apps/hub`.
 *
 * ## Why `@simplewebauthn/server`
 *
 * Pure TypeScript/JavaScript with zero native addons (uses Node 22's built-in
 * WebCrypto), avoiding any extra C/C++ build surface in the Docker images or
 * macOS/Linux checkouts. It implements W3C WebAuthn Level 2/3 attestation and
 * assertion verification (CBOR, COSE key decoding for ES256/RS256/EdDSA,
 * clientDataJSON checks, RP-ID hash checks, UV/UP flag enforcement, and sign
 * counter validation).
 *
 * ## Why this lives in `packages/node-kit`
 *
 * Both the backend and the Hub verify WebAuthn passkeys for their own logins.
 * Two implementations drifting on RP ID, origin enforcement, single-use
 * challenge consumption, or sign-counter regression would be a security bug.
 * Storage stays separate in each app's own SQLite schema (`auth_passkeys` on
 * the backend, `hub_passkeys` on the Hub), just like `AuthService` and
 * `HubAuthService`.
 */

export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
export const PASSKEY_MAX_PENDING_CHALLENGES = 128;
export const PASSKEY_CREDENTIAL_PREFIX_LEN = 12;

export type PasskeyChallengeKind = 'registration' | 'authentication';

export type PasskeyFailureReason =
  | 'unknown_or_used_challenge'
  | 'expired_challenge'
  | 'challenge_kind_mismatch'
  | 'origin_mismatch'
  | 'session_mismatch'
  | 'unknown_credential'
  | 'credential_already_registered'
  | 'invalid_challenge'
  | 'invalid_origin'
  | 'invalid_rpid'
  | 'user_verification_required'
  | 'user_presence_required'
  | 'counter_regression'
  | 'invalid_signature'
  | 'invalid_response';

export interface StoredPasskey {
  id: string;
  credentialId: string;
  rpId: string;
  /** Raw COSE public key bytes. Public material only — no secret-box needed. */
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: CredentialDeviceType;
  backedUp: boolean;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PasskeySummaryRecord {
  id: string;
  label: string;
  credentialIdPrefix: string;
  rpId: string;
  transports: string[];
  deviceType: CredentialDeviceType;
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

/**
 * Persistence adapter implemented against `auth_passkeys` (backend) and
 * `hub_passkeys` (Hub). Every read hits SQLite directly with no cache, so
 * deleting a passkey takes effect on its very next login.
 */
export interface PasskeyRepository {
  list(): StoredPasskey[];
  listByRpId(rpId: string): StoredPasskey[];
  count(): number;
  countByRpId(rpId: string): number;
  findById(id: string): StoredPasskey | null;
  findByCredentialId(credentialId: string): StoredPasskey | null;
  insert(record: StoredPasskey): void;
  updateUsage(id: string, counter: number, backedUp: boolean, lastUsedAt: number): void;
  rename(id: string, label: string): StoredPasskey | null;
  delete(id: string): StoredPasskey | null;
}

export type WebAuthnOriginResult =
  | { ok: true; origin: string; rpId: string }
  | { ok: false; status: 400 | 403; code: 'forbidden_origin' | 'insecure_origin'; message: string };

/** Leading characters of a credential id safe to display in UI and audit logs. */
export function passkeyCredentialPrefix(credentialId: string): string {
  return credentialId.slice(0, PASSKEY_CREDENTIAL_PREFIX_LEN);
}

/**
 * True when `hostname` is an IPv4 or IPv6 literal.
 *
 * WebAuthn (Section 5.1) forbids IP addresses as RP IDs: even though Chrome
 * marks `http://127.0.0.1` as a secure context, `navigator.credentials.create`
 * rejects `rp.id = "127.0.0.1"` with `SecurityError: This is an invalid domain`.
 */
export function isIpHostname(hostname: string): boolean {
  if (!hostname) return true;
  if (hostname.startsWith('[') || hostname.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * True when `url` is a WebAuthn-eligible secure origin (`https://` on a domain
 * name, or `http://localhost` / `http://*.localhost`).
 */
export function isWebAuthnEligibleUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (isIpHostname(host)) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:' && (host === 'localhost' || host.endsWith('.localhost'))) {
    return true;
  }
  return false;
}

/**
 * Extract the WebAuthn-eligible lowercase hostname from an HTTP `Host` header,
 * or `null` if missing, malformed, or an IP address. Used by `GET /api/auth/me`
 * to report whether passkeys exist for the hostname the browser is visiting.
 */
export function extractWebAuthnHostname(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    const hostname = parsed.hostname.toLowerCase();
    return isIpHostname(hostname) ? null : hostname;
  } catch {
    return null;
  }
}

/**
 * Derive and validate the exact WebAuthn `{ origin, rpId }` for a browser POST.
 *
 * Unlike `isOriginAllowed` (which permits an omitted `Origin` for curl/Hub),
 * WebAuthn ceremonies *must* carry a browser `Origin` so `clientDataJSON.origin`
 * is checked against an exact, allowed, secure origin.
 */
export function resolveWebAuthnOriginContext(
  origin: string | undefined,
  allowedOrigins: string[] | null,
  host: string | undefined,
): WebAuthnOriginResult {
  if (!origin) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_origin',
      message: 'Origin header is required for passkey authentication.',
    };
  }
  if (!isOriginAllowed(origin, allowedOrigins, host)) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_origin',
      message: 'Origin not allowed.',
    };
  }
  const normalized = origin.replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_origin',
      message: 'Invalid Origin header.',
    };
  }
  if (parsed.origin !== normalized) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_origin',
      message: 'Invalid Origin header.',
    };
  }
  if (!isWebAuthnEligibleUrl(parsed)) {
    return {
      ok: false,
      status: 400,
      code: 'insecure_origin',
      message: 'Passkeys require HTTPS on a domain name (or localhost), not plain HTTP or an IP address.',
    };
  }
  return {
    ok: true,
    origin: parsed.origin,
    rpId: parsed.hostname.toLowerCase(),
  };
}

/**
 * Per W3C WebAuthn Section 7.2 Step 21: synced passkeys (iCloud Keychain,
 * Google Password Manager, etc.) always report signCount = 0, so `0 -> 0` is
 * normal. Once a credential has ever reported a non-zero counter, any assertion
 * with `newCounter <= storedCounter` indicates a cloned authenticator or replay
 * and must be refused and logged.
 */
export function isSignCounterRegression(storedCounter: number, newCounter: number): boolean {
  return storedCounter > 0 && newCounter <= storedCounter;
}

interface PendingChallenge {
  id: string;
  kind: PasskeyChallengeKind;
  challenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  sessionId: string | null;
  createdAt: number;
  expiresAt: number;
}

export type ConsumeChallengeResult =
  | { ok: true; challenge: string }
  | { ok: false; reason: Extract<PasskeyFailureReason, 'unknown_or_used_challenge' | 'expired_challenge' | 'challenge_kind_mismatch' | 'origin_mismatch' | 'session_mismatch'> };

/**
 * In-memory, single-use, bounded challenge store.
 *
 * Challenges never touch SQLite (a restart cleanly invalidates in-flight
 * ceremonies) and are deleted on the *first* `consume()` attempt regardless of
 * whether verification succeeds, preventing replay and multi-guess oracle use.
 */
export class PasskeyChallengeStore {
  private readonly entries = new Map<string, PendingChallenge>();
  private readonly ttlMs: number;
  private readonly maxPending: number;

  constructor(options?: { ttlMs?: number; maxPending?: number }) {
    this.ttlMs = options?.ttlMs ?? PASSKEY_CHALLENGE_TTL_MS;
    this.maxPending = options?.maxPending ?? PASSKEY_MAX_PENDING_CHALLENGES;
  }

  get size(): number {
    return this.entries.size;
  }

  get challengeTtlMs(): number {
    return this.ttlMs;
  }

  issue(input: {
    kind: PasskeyChallengeKind;
    expectedOrigin: string;
    expectedRpId: string;
    sessionId: string | null;
    now?: number;
  }): { challengeId: string; challenge: string; expiresAt: number } {
    const now = input.now ?? Date.now();
    this.pruneExpired(now);
    while (this.entries.size >= this.maxPending) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    const id = generateToken(24);
    const challenge = generateToken(32);
    const expiresAt = now + this.ttlMs;
    this.entries.set(id, {
      id,
      kind: input.kind,
      challenge,
      expectedOrigin: input.expectedOrigin,
      expectedRpId: input.expectedRpId,
      sessionId: input.sessionId,
      createdAt: now,
      expiresAt,
    });
    return { challengeId: id, challenge, expiresAt };
  }

  consume(
    challengeId: string,
    expected: {
      kind: PasskeyChallengeKind;
      origin: string;
      rpId: string;
      sessionId?: string | null;
    },
    now = Date.now(),
  ): ConsumeChallengeResult {
    const entry = this.entries.get(challengeId);
    if (!entry) return { ok: false, reason: 'unknown_or_used_challenge' };
    // Always delete immediately so a challenge is strictly single-use even when
    // a subsequent check or signature verification fails.
    this.entries.delete(challengeId);

    if (now >= entry.expiresAt) {
      return { ok: false, reason: 'expired_challenge' };
    }
    if (entry.kind !== expected.kind) {
      return { ok: false, reason: 'challenge_kind_mismatch' };
    }
    if (entry.expectedOrigin !== expected.origin || entry.expectedRpId !== expected.rpId) {
      return { ok: false, reason: 'origin_mismatch' };
    }
    if (expected.kind === 'registration') {
      if (!entry.sessionId || entry.sessionId !== expected.sessionId) {
        return { ok: false, reason: 'session_mismatch' };
      }
    }
    return { ok: true, challenge: entry.challenge };
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAt) this.entries.delete(id);
    }
  }
}

export function toPasskeySummary(record: StoredPasskey): PasskeySummaryRecord {
  return {
    id: record.id,
    label: record.label,
    credentialIdPrefix: passkeyCredentialPrefix(record.credentialId),
    rpId: record.rpId,
    transports: [...record.transports],
    deviceType: record.deviceType,
    backedUp: record.backedUp,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
}

/**
 * Extract the 32-bit big-endian signCount from WebAuthn authenticatorData
 * (bytes 33..36), or `null` if malformed. Used to report accurate counters on
 * counter-regression audit lines without touching raw library error strings.
 */
function readSignCountFromAuthData(authenticatorDataB64Url: string): number | null {
  try {
    const buf = Buffer.from(authenticatorDataB64Url, 'base64url');
    if (buf.length < 37) return null;
    return buf.readUInt32BE(33);
  } catch {
    return null;
  }
}

/**
 * Classify `@simplewebauthn/server` errors into closed, log-safe reason codes.
 *
 * CRITICAL: `@simplewebauthn/server` interpolates the expected and received
 * challenge strings directly into thrown `Error.message` values. Never log or
 * return raw error messages from the verifier — only these closed codes.
 */
function classifyVerificationError(err: unknown): PasskeyFailureReason {
  const msg = err instanceof Error ? err.message : '';
  if (msg.startsWith('Response counter value ')) return 'counter_regression';
  if (/User verification.*required/i.test(msg)) return 'user_verification_required';
  if (/User not present/i.test(msg)) return 'user_presence_required';
  if (/challenge/i.test(msg)) return 'invalid_challenge';
  if (/RP ID/i.test(msg)) return 'invalid_rpid';
  if (/origin/i.test(msg)) return 'invalid_origin';
  return 'invalid_response';
}

export type VerifyRegistrationResult =
  | { ok: true; passkey: PasskeySummaryRecord }
  | { ok: false; status: 400 | 409; reason: PasskeyFailureReason; message: string };

export type StartAuthenticationResult =
  | { ok: true; challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }
  | { ok: false; status: 404; code: 'no_passkeys'; message: string };

export type VerifyAuthenticationResult =
  | { ok: true; passkey: PasskeySummaryRecord; newCounter: number }
  | {
      ok: false;
      status: 401;
      reason: PasskeyFailureReason;
      message: string;
      passkey?: PasskeySummaryRecord;
      storedCounter?: number;
      receivedCounter?: number | null;
    };

export interface PasskeyServiceOptions {
  readonly repository: PasskeyRepository;
  readonly rpName: string;
  readonly challenges?: PasskeyChallengeStore;
}

export class PasskeyService {
  readonly challenges: PasskeyChallengeStore;
  private readonly repository: PasskeyRepository;
  private readonly rpName: string;

  constructor(options: PasskeyServiceOptions) {
    this.repository = options.repository;
    this.rpName = options.rpName;
    this.challenges = options.challenges ?? new PasskeyChallengeStore();
  }

  list(): PasskeySummaryRecord[] {
    return this.repository.list().map(toPasskeySummary);
  }

  count(): number {
    return this.repository.count();
  }

  countForRpId(rpId: string): number {
    return this.repository.countByRpId(rpId);
  }

  /**
   * Availability summary for `GET /api/auth/me`. When the request carries a
   * WebAuthn-eligible hostname, distinguishes "registered for this host" from
   * "only registered for a different hostname".
   */
  availabilityForHost(hostHeader: string | undefined): {
    hasPasskeys: boolean;
    hasPasskeysOtherHost: boolean;
  } {
    const total = this.repository.count();
    if (total === 0) return { hasPasskeys: false, hasPasskeysOtherHost: false };
    const hostname = extractWebAuthnHostname(hostHeader);
    if (!hostname) return { hasPasskeys: false, hasPasskeysOtherHost: true };
    const forHost = this.repository.countByRpId(hostname);
    return {
      hasPasskeys: forHost > 0,
      hasPasskeysOtherHost: forHost === 0 && total > 0,
    };
  }

  rename(id: string, label: string): PasskeySummaryRecord | null {
    const updated = this.repository.rename(id, label);
    return updated ? toPasskeySummary(updated) : null;
  }

  delete(id: string): PasskeySummaryRecord | null {
    const removed = this.repository.delete(id);
    return removed ? toPasskeySummary(removed) : null;
  }

  async startRegistration(input: {
    label: string;
    origin: string;
    rpId: string;
    sessionId: string;
    now?: number;
  }): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    const existing = this.repository.listByRpId(input.rpId);
    const issued = this.challenges.issue({
      kind: 'registration',
      expectedOrigin: input.origin,
      expectedRpId: input.rpId,
      sessionId: input.sessionId,
      ...(input.now === undefined ? {} : { now: input.now }),
    });

    // Fresh random userID per passkey so registering "iPhone" and "MacBook" in
    // the same synced passkey provider (e.g. iCloud Keychain or Chrome virtual
    // authenticator) creates two distinct credentials instead of overwriting.
    const userIdBytes = new Uint8Array(crypto.randomBytes(32));
    // Pass raw challenge bytes, not a string: @simplewebauthn/server UTF-8
    // encodes string challenges and re-base64url-encodes them, which would
    // mismatch the base64url challenge stored in `PasskeyChallengeStore`.
    const challengeBytes = new Uint8Array(Buffer.from(issued.challenge, 'base64url'));
    const options = await generateRegistrationOptions({
      rpName: this.rpName,
      rpID: input.rpId,
      userName: input.label,
      userDisplayName: input.label,
      userID: userIdBytes,
      challenge: challengeBytes,
      timeout: this.challenges.challengeTtlMs,
      attestationType: 'none',
      excludeCredentials: existing.map((cred) => ({
        id: cred.credentialId,
        ...(cred.transports.length > 0
          ? { transports: cred.transports as AuthenticatorTransport[] }
          : {}),
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });

    return { challengeId: issued.challengeId, options };
  }

  async verifyRegistration(input: {
    challengeId: string;
    label: string;
    response: RegistrationResponseJSON;
    origin: string;
    rpId: string;
    sessionId: string;
    now?: number;
  }): Promise<VerifyRegistrationResult> {
    const now = input.now ?? Date.now();
    const consumed = this.challenges.consume(
      input.challengeId,
      {
        kind: 'registration',
        origin: input.origin,
        rpId: input.rpId,
        sessionId: input.sessionId,
      },
      now,
    );
    if (!consumed.ok) {
      return {
        ok: false,
        status: 400,
        reason: consumed.reason,
        message: 'Passkey registration challenge is invalid or expired. Try adding the passkey again.',
      };
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: input.response,
        expectedChallenge: consumed.challenge,
        expectedOrigin: input.origin,
        expectedRPID: input.rpId,
        requireUserPresence: true,
        requireUserVerification: true,
      });
    } catch (err) {
      const reason = classifyVerificationError(err);
      return {
        ok: false,
        status: 400,
        reason,
        message:
          reason === 'user_verification_required'
            ? 'Passkey registration requires biometric or PIN verification on your device.'
            : 'Passkey registration could not be verified.',
      };
    }

    if (!verification.verified || !verification.registrationInfo) {
      return {
        ok: false,
        status: 400,
        reason: 'invalid_response',
        message: 'Passkey registration could not be verified.',
      };
    }
    if (!verification.registrationInfo.userVerified) {
      return {
        ok: false,
        status: 400,
        reason: 'user_verification_required',
        message: 'Passkey registration requires biometric or PIN verification on your device.',
      };
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    if (this.repository.findByCredentialId(credential.id) !== null) {
      return {
        ok: false,
        status: 409,
        reason: 'credential_already_registered',
        message: 'This passkey is already registered.',
      };
    }

    const transports = Array.isArray(credential.transports)
      ? credential.transports.filter((t): t is AuthenticatorTransport => typeof t === 'string')
      : [];

    const record: StoredPasskey = {
      id: crypto.randomUUID(),
      credentialId: credential.id,
      rpId: input.rpId,
      publicKey: new Uint8Array(credential.publicKey),
      counter: credential.counter,
      transports,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      label: input.label,
      createdAt: now,
      lastUsedAt: null,
    };

    try {
      this.repository.insert(record);
    } catch {
      return {
        ok: false,
        status: 409,
        reason: 'credential_already_registered',
        message: 'This passkey is already registered.',
      };
    }

    return { ok: true, passkey: toPasskeySummary(record) };
  }

  async startAuthentication(input: {
    origin: string;
    rpId: string;
    conditional?: boolean;
    now?: number;
  }): Promise<StartAuthenticationResult> {
    const credentials = this.repository.listByRpId(input.rpId);
    if (credentials.length === 0) {
      return {
        ok: false,
        status: 404,
        code: 'no_passkeys',
        message: 'No passkeys are registered for this hostname.',
      };
    }

    const issued = this.challenges.issue({
      kind: 'authentication',
      expectedOrigin: input.origin,
      expectedRpId: input.rpId,
      sessionId: null,
      ...(input.now === undefined ? {} : { now: input.now }),
    });

    const challengeBytes = new Uint8Array(Buffer.from(issued.challenge, 'base64url'));
    const options = await generateAuthenticationOptions({
      rpID: input.rpId,
      challenge: challengeBytes,
      timeout: this.challenges.challengeTtlMs,
      userVerification: 'required',
      // Per WebAuthn Level 3, conditional mediation (`useBrowserAutofill`) must
      // pass an empty allowCredentials list so the browser offers discoverable
      // passkeys for this RP ID. Explicit button clicks include allowCredentials.
      allowCredentials: input.conditional
        ? []
        : credentials.map((cred) => ({
            id: cred.credentialId,
            ...(cred.transports.length > 0
              ? { transports: cred.transports as AuthenticatorTransport[] }
              : {}),
          })),
    });

    return { ok: true, challengeId: issued.challengeId, options };
  }

  async verifyAuthentication(input: {
    challengeId: string;
    response: AuthenticationResponseJSON;
    origin: string;
    rpId: string;
    now?: number;
  }): Promise<VerifyAuthenticationResult> {
    const now = input.now ?? Date.now();
    // Consume the challenge BEFORE credential lookup so a replay or probe can
    // never reuse the same challenge twice.
    const consumed = this.challenges.consume(
      input.challengeId,
      {
        kind: 'authentication',
        origin: input.origin,
        rpId: input.rpId,
      },
      now,
    );
    if (!consumed.ok) {
      return {
        ok: false,
        status: 401,
        reason: consumed.reason,
        message: 'Passkey sign-in failed. Try again.',
      };
    }

    // Always read fresh from SQLite — deleting a passkey takes effect on its
    // very next login with no cache to invalidate.
    const stored = this.repository.findByCredentialId(input.response.id);
    if (!stored) {
      return {
        ok: false,
        status: 401,
        reason: 'unknown_credential',
        message: 'Passkey sign-in failed. Try again.',
      };
    }
    const summary = toPasskeySummary(stored);

    // Defense in depth: require the stored rpId to match this request's rpId
    // before verifying authenticatorData's rpIdHash.
    if (stored.rpId !== input.rpId) {
      return {
        ok: false,
        status: 401,
        reason: 'invalid_rpid',
        message: 'Passkey sign-in failed. Try again.',
        passkey: summary,
      };
    }

    // Copy into an ArrayBuffer-backed Uint8Array as required by WebCrypto / @simplewebauthn/server.
    const publicKey = new Uint8Array(stored.publicKey.byteLength);
    publicKey.set(stored.publicKey);

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: input.response,
        expectedChallenge: consumed.challenge,
        expectedOrigin: input.origin,
        expectedRPID: input.rpId,
        requireUserVerification: true,
        credential: {
          id: stored.credentialId,
          publicKey,
          counter: stored.counter,
          ...(stored.transports.length > 0
            ? { transports: stored.transports as AuthenticatorTransport[] }
            : {}),
        },
      });
    } catch (err) {
      const reason = classifyVerificationError(err);
      if (reason === 'counter_regression') {
        return {
          ok: false,
          status: 401,
          reason: 'counter_regression',
          message: 'Passkey sign-in was refused because the passkey counter did not advance.',
          passkey: summary,
          storedCounter: stored.counter,
          receivedCounter: readSignCountFromAuthData(input.response.response.authenticatorData),
        };
      }
      return {
        ok: false,
        status: 401,
        reason,
        message: 'Passkey sign-in failed. Try again.',
        passkey: summary,
      };
    }

    if (!verification.verified) {
      return {
        ok: false,
        status: 401,
        reason: 'invalid_signature',
        message: 'Passkey sign-in failed. Try again.',
        passkey: summary,
      };
    }

    if (!verification.authenticationInfo.userVerified) {
      return {
        ok: false,
        status: 401,
        reason: 'user_verification_required',
        message: 'Passkey sign-in failed. Try again.',
        passkey: summary,
      };
    }

    const newCounter = verification.authenticationInfo.newCounter;
    // Explicit defense-in-depth check in case library counter semantics ever change.
    if (isSignCounterRegression(stored.counter, newCounter)) {
      return {
        ok: false,
        status: 401,
        reason: 'counter_regression',
        message: 'Passkey sign-in was refused because the passkey counter did not advance.',
        passkey: summary,
        storedCounter: stored.counter,
        receivedCounter: newCounter,
      };
    }

    const backedUp = verification.authenticationInfo.credentialBackedUp;
    this.repository.updateUsage(stored.id, newCounter, backedUp, now);
    const updated: StoredPasskey = {
      ...stored,
      counter: newCounter,
      backedUp,
      lastUsedAt: now,
    };

    return { ok: true, passkey: toPasskeySummary(updated), newCounter };
  }
}

export type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  CredentialDeviceType,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
};
