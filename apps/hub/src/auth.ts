import {
  DEFAULT_SESSION_MAX_LIFETIME_HOURS,
  DEFAULT_SESSION_TOUCH_INTERVAL_MS,
  computeEffectiveSessionExpiry,
  computeInitialSessionExpiry,
  evaluateSessionValidation,
  generateToken,
  safeTokenEqual,
  sessionIdPrefix,
  sessionPublicId,
} from '@pocketagent/node-kit';
import type { AuthSessionSummary } from '@pocketagent/protocol';
import type { HubDb, HubSessionRow } from './db.js';

export interface HubSession {
  id: string;
  expiresAt: number;
  /**
   * PA-223: true when `validateSession` updated `expires_at` in SQLite (sliding
   * extension or tightened cap), signalling the Hub HTTP layer to re-issue
   * `Set-Cookie` with a fresh `Max-Age`.
   */
  extended: boolean;
}

export interface HubAuthServiceOptions {
  /** Absolute lifetime cap from `created_at` in ms (`0` = no cap). */
  readonly maxLifetimeMs?: number;
  /** Minimum ms between throttled DB writes for `last_seen_at` / sliding `expires_at`. */
  readonly touchIntervalMs?: number;
  /** Clock source (default `Date.now`), injectable for deterministic tests. */
  readonly now?: () => number;
}

export interface ValidateHubSessionOptions {
  /**
   * When false, enforces idle and absolute expiry without bumping `last_seen_at`
   * or sliding `expires_at`. Used on WebSocket upgrades (raw TCP splices that
   * cannot inject `Set-Cookie`), keeping the DB deadline and browser cookie in
   * lockstep.
   */
  readonly slide?: boolean;
}

/**
 * The Hub's operator session store.
 *
 * Structurally identical to `AuthService` on the backend, and that is the
 * point of single sign-on here: the Hub answers the *same* `/api/auth/*`
 * shapes at its own origin, so the shipped `LoginPage` and `App` authenticate
 * against it with no client branch and no new protocol type. "Log in once, not
 * once per machine" is then a property of there being one origin, rather than
 * a feature anyone had to build into the browser.
 *
 * What is not shared is the cookie *name*. Cookies are not port-scoped, so a
 * Hub on `:8788` and a backend on `:8787` of one hostname — the obvious
 * development setup — would otherwise share a jar and silently overwrite each
 * other's session. The cookie is HttpOnly and never read by JavaScript, so
 * using a different name costs the frontend nothing.
 *
 * PA-223: sessions use sliding expiry — `ttlMs` is the idle timeout and each
 * validated request (throttled to at most once per `touchIntervalMs`) slides
 * `expires_at` forward to `now + ttlMs`, bounded by `created_at + maxLifetimeMs`
 * when `maxLifetimeMs > 0`.
 */
export const HUB_AUTH_COOKIE_NAME = 'pocketagent_hub_sid';

export class HubAuthService {
  private readonly maxLifetimeMs: number;
  private readonly touchIntervalMs: number;
  private readonly clock: () => number;
  private readonly revokedListeners = new Set<(sessionId: string) => void>();
  private readonly allRevokedListeners = new Set<() => void>();

  constructor(
    private readonly db: HubDb,
    private readonly operatorToken: string,
    private readonly ttlMs: number,
    options: HubAuthServiceOptions = {},
  ) {
    this.maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_SESSION_MAX_LIFETIME_HOURS * 3600 * 1000;
    this.touchIntervalMs = options.touchIntervalMs ?? DEFAULT_SESSION_TOUCH_INTERVAL_MS;
    this.clock = options.now ?? Date.now;
  }

  now(): number {
    return this.clock();
  }

  verifyOperatorToken(candidate: string): boolean {
    return safeTokenEqual(this.operatorToken, candidate);
  }

  createSession(userAgent: string | null, now = this.clock()): HubSession {
    const id = generateToken(32);
    const expiresAt = computeInitialSessionExpiry(now, this.ttlMs, this.maxLifetimeMs);
    this.db
      .prepare(
        `INSERT INTO hub_sessions (id, created_at, expires_at, last_seen_at, user_agent)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, now, expiresAt, now, userAgent?.slice(0, 256) ?? null);
    return { id, expiresAt, extended: false };
  }

  validateSession(
    id: string | undefined,
    now = this.clock(),
    options: ValidateHubSessionOptions = {},
  ): HubSession | null {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM hub_sessions WHERE id = ?').get(id) as
      | HubSessionRow
      | undefined;
    if (!row) return null;

    const evaluation = evaluateSessionValidation(row, now, {
      ttlMs: this.ttlMs,
      maxLifetimeMs: this.maxLifetimeMs,
      touchIntervalMs: this.touchIntervalMs,
    });
    if (!evaluation.valid) {
      this.destroySession(id);
      return null;
    }

    if (options.slide === false) {
      return {
        id: row.id,
        expiresAt: computeEffectiveSessionExpiry(row, this.maxLifetimeMs),
        extended: false,
      };
    }

    if (evaluation.shouldWrite) {
      this.db
        .prepare('UPDATE hub_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?')
        .run(now, evaluation.expiresAt, id);
    }
    return {
      id: row.id,
      expiresAt: evaluation.expiresAt,
      extended: evaluation.extended,
    };
  }

  /**
   * PA-238: subscribe to single-session logout/revocation/expiry so long-lived
   * connections tied to a Hub browser session (such as spliced `/h/<id>/code/*`
   * WebSockets) tear down immediately when the session ends.
   */
  onSessionRevoked(listener: (sessionId: string) => void): () => void {
    this.revokedListeners.add(listener);
    return () => {
      this.revokedListeners.delete(listener);
    };
  }

  /** PA-238: subscribe to bulk session invalidation (`destroyAllSessions`). */
  onAllSessionsRevoked(listener: () => void): () => void {
    this.allRevokedListeners.add(listener);
    return () => {
      this.allRevokedListeners.delete(listener);
    };
  }

  destroySession(id: string): void {
    this.db.prepare('DELETE FROM hub_sessions WHERE id = ?').run(id);
    for (const listener of this.revokedListeners) listener(id);
  }

  destroyAllSessions(): void {
    this.db.prepare('DELETE FROM hub_sessions').run();
    for (const listener of this.allRevokedListeners) listener();
  }

  /**
   * Delete expired sessions (past either idle `expires_at` or the absolute
   * `maxLifetimeMs` cap) and notify `onSessionRevoked` listeners so long-lived
   * connections tied to expired sessions (such as `/h/<id>/code/*` WebSockets)
   * close even while no HTTP request is arriving.
   */
  purgeExpired(now = this.clock()): number {
    const expired = (
      this.maxLifetimeMs > 0
        ? this.db
            .prepare('SELECT id FROM hub_sessions WHERE expires_at <= ? OR created_at <= ?')
            .all(now, now - this.maxLifetimeMs)
        : this.db.prepare('SELECT id FROM hub_sessions WHERE expires_at <= ?').all(now)
    ) as { id: string }[];
    if (expired.length === 0) return 0;
    if (this.maxLifetimeMs > 0) {
      this.db
        .prepare('DELETE FROM hub_sessions WHERE expires_at <= ? OR created_at <= ?')
        .run(now, now - this.maxLifetimeMs);
    } else {
      this.db.prepare('DELETE FROM hub_sessions WHERE expires_at <= ?').run(now);
    }
    for (const row of expired) {
      for (const listener of this.revokedListeners) listener(row.id);
    }
    return expired.length;
  }

  /**
   * PA-224: list active (unexpired) Hub browser sessions using non-reversible
   * SHA-256 public IDs so raw session cookie values never leave the Hub.
   */
  listSessions(currentSessionId: string, now = this.clock()): AuthSessionSummary[] {
    this.purgeExpired(now);
    const rows = this.db
      .prepare('SELECT * FROM hub_sessions WHERE expires_at > ? ORDER BY last_seen_at DESC, created_at DESC')
      .all(now) as HubSessionRow[];
    return rows.map((row) => ({
      id: sessionPublicId(row.id),
      idPrefix: sessionIdPrefix(row.id),
      userAgent: row.user_agent,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: computeEffectiveSessionExpiry(row, this.maxLifetimeMs),
      current: safeTokenEqual(row.id, currentSessionId),
    }));
  }

  /**
   * PA-224: revoke one active Hub session by its non-reversible public ID.
   */
  revokeSessionByPublicId(
    publicId: string,
    currentSessionId: string,
    now = this.clock(),
  ): { idPrefix: string; revokedCurrent: boolean } | null {
    this.purgeExpired(now);
    const rows = this.db
      .prepare('SELECT id FROM hub_sessions WHERE expires_at > ?')
      .all(now) as { id: string }[];
    let matchedId: string | null = null;
    for (const row of rows) {
      if (safeTokenEqual(sessionPublicId(row.id), publicId)) {
        matchedId = row.id;
      }
    }
    if (matchedId === null) return null;
    this.destroySession(matchedId);
    return {
      idPrefix: sessionIdPrefix(matchedId),
      revokedCurrent: safeTokenEqual(matchedId, currentSessionId),
    };
  }
}
