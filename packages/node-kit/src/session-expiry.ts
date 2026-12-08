/**
 * PA-223: Sliding session expiry policy and cookie helpers shared by
 * `apps/server` and `apps/hub`.
 *
 * Keeping the math here guarantees the standalone backend and the Hub enforce
 * identical idle-window sliding, absolute-lifetime capping, write throttling,
 * and `Set-Cookie` attributes without drifting apart.
 */

/** Default idle timeout in hours (30 days). */
export const DEFAULT_SESSION_TTL_HOURS = 720;

/** Default absolute session lifetime cap from creation in hours (1 year). `0` disables the cap. */
export const DEFAULT_SESSION_MAX_LIFETIME_HOURS = 8760;

/** Upper bound for configurable absolute session lifetime in hours (10 years). */
export const MAX_SESSION_MAX_LIFETIME_HOURS = 87_600;

/** Minimum interval between DB writes for `last_seen_at` / sliding `expires_at` (1 minute). */
export const DEFAULT_SESSION_TOUCH_INTERVAL_MS = 60_000;

export interface SessionExpiryRow {
  readonly created_at: number;
  readonly expires_at: number;
  readonly last_seen_at: number;
}

export interface SessionExpiryPolicy {
  /** Idle timeout in ms. */
  readonly ttlMs: number;
  /** Absolute lifetime cap from `created_at` in ms (`0` = no cap). */
  readonly maxLifetimeMs: number;
  /** Minimum elapsed ms since `last_seen_at` before writing to SQLite. */
  readonly touchIntervalMs: number;
}

export type SessionValidationEvaluation =
  | { readonly valid: false }
  | {
      readonly valid: true;
      readonly expiresAt: number;
      /** True when the throttle window elapsed and SQLite should be updated. */
      readonly shouldWrite: boolean;
      /**
       * True when `expires_at` changed (normally slid forward, or tightened by
       * a lowered cap/TTL), so the HTTP response should re-issue `Set-Cookie`
       * with a fresh `Max-Age`.
       */
      readonly extended: boolean;
    };

/**
 * Initial expiry timestamp for a newly minted session: `now + ttlMs`, capped at
 * `now + maxLifetimeMs` when an absolute cap is configured (`maxLifetimeMs > 0`).
 */
export function computeInitialSessionExpiry(
  now: number,
  ttlMs: number,
  maxLifetimeMs: number,
): number {
  const idleDeadline = now + ttlMs;
  return maxLifetimeMs > 0 ? Math.min(idleDeadline, now + maxLifetimeMs) : idleDeadline;
}

/**
 * Effective expiry timestamp of an existing session row under the current
 * `maxLifetimeMs` cap. Enforcing the cap on read ensures a lowered cap takes
 * effect immediately even before the next throttled DB write.
 */
export function computeEffectiveSessionExpiry(
  row: Pick<SessionExpiryRow, 'created_at' | 'expires_at'>,
  maxLifetimeMs: number,
): number {
  return maxLifetimeMs > 0 ? Math.min(row.expires_at, row.created_at + maxLifetimeMs) : row.expires_at;
}

/**
 * Evaluate whether a stored session row is still valid at `now`, whether the
 * write throttle allows updating `last_seen_at` / `expires_at`, and whether the
 * cookie expiry changed and must be re-issued via `Set-Cookie`.
 */
export function evaluateSessionValidation(
  row: SessionExpiryRow,
  now: number,
  policy: SessionExpiryPolicy,
): SessionValidationEvaluation {
  const effectiveExpiresAt = computeEffectiveSessionExpiry(row, policy.maxLifetimeMs);
  if (effectiveExpiresAt <= now) {
    return { valid: false };
  }

  // Throttle writes so normal browsing adds zero per-request SQLite traffic.
  if (now - row.last_seen_at < policy.touchIntervalMs) {
    return {
      valid: true,
      expiresAt: effectiveExpiresAt,
      shouldWrite: false,
      extended: false,
    };
  }

  const nextExpiresAt =
    policy.maxLifetimeMs > 0
      ? Math.min(now + policy.ttlMs, row.created_at + policy.maxLifetimeMs)
      : now + policy.ttlMs;

  return {
    valid: true,
    expiresAt: nextExpiresAt,
    shouldWrite: true,
    extended: nextExpiresAt !== row.expires_at,
  };
}

/**
 * Remaining cookie `Max-Age` in whole seconds for an unexpired session.
 * Clamped to at least 1 second while `expiresAt > now` so a valid session in
 * its final sub-second does not emit `Max-Age=0` (which deletes the cookie).
 */
export function cookieMaxAgeSeconds(expiresAt: number, now: number): number {
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return 0;
  return Math.max(1, Math.floor(remainingMs / 1000));
}

export interface AuthCookieAttributes {
  readonly httpOnly: true;
  readonly sameSite: 'strict';
  readonly secure: boolean;
  readonly path: '/';
}

/** Shared cookie hardening flags for both backend (`pocketagent_sid`) and Hub (`pocketagent_hub_sid`). */
export function authCookieOptions(cookieSecure: boolean): AuthCookieAttributes {
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: cookieSecure,
    path: '/',
  };
}

/**
 * True when a response's `Set-Cookie` header(s) already include an entry for
 * `cookieName` (for example from login, logout, or revoking the current
 * session). Used by the `onSend` sliding-refresh hook so it never appends a
 * second conflicting `Set-Cookie`.
 */
export function hasSetCookieForName(
  header: string | number | string[] | undefined,
  cookieName: string,
): boolean {
  if (header === undefined) return false;
  const prefix = `${cookieName}=`;
  if (typeof header === 'string') return header.startsWith(prefix);
  if (Array.isArray(header)) return header.some((entry) => entry.startsWith(prefix));
  return false;
}
