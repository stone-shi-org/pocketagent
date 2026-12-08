import type { Db, AuthSessionRow } from '../db/index.js';

/**
 * PA-66 moved the primitives below into `packages/node-kit`, so `apps/hub` can
 * use the identical constant-time compare, token generator, bearer parser and
 * Origin policy without depending on this package (which would drag node-pty
 * and the agent SDKs into a gateway image). They are re-exported from here
 * because every existing import in this server names this path, and the move
 * is only safe as a *pure* one — the existing suite is its regression guard.
 *
 * `AuthService` deliberately stayed: a session store is bound to its own table
 * in its own schema, and the Hub's sessions are not this server's.
 */
export { bearerTokenFrom, generateToken, isOriginAllowed, safeTokenEqual } from '@pocketagent/node-kit';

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

export interface AuthSession {
  id: string;
  expiresAt: number;
  /**
   * PA-223: true when `validateSession` updated `expires_at` in SQLite (sliding
   * extension or tightened cap), signalling the HTTP layer to re-issue
   * `Set-Cookie` with a fresh `Max-Age`.
   */
  extended: boolean;
}

export interface AuthServiceOptions {
  /** Absolute lifetime cap from `created_at` in ms (`0` = no cap). Accepts a live getter. */
  readonly maxLifetimeMs?: number | (() => number);
  /** Minimum ms between throttled DB writes for `last_seen_at` / sliding `expires_at`. */
  readonly touchIntervalMs?: number;
  /** Clock source (default `Date.now`), injectable for deterministic tests. */
  readonly now?: () => number;
}

export interface ValidateSessionOptions {
  /**
   * When false, enforces idle and absolute expiry without bumping `last_seen_at`
   * or sliding `expires_at`. Used on WebSocket upgrades that cannot emit
   * `Set-Cookie`, keeping the DB deadline and browser cookie in lockstep.
   */
  readonly slide?: boolean;
}

/**
 * Server-side session store. The master token is exchanged once at login for a
 * random session id; only that id ever reaches the browser, in an HttpOnly
 * cookie. The token itself is never sent to, or stored by, the client.
 *
 * PA-223: sessions use sliding expiry — `ttlMs` is the idle timeout and each
 * validated request (throttled to at most once per `touchIntervalMs`) slides
 * `expires_at` forward to `now + ttlMs`, bounded by `created_at + maxLifetimeMs`
 * when `maxLifetimeMs > 0`.
 */
export class AuthService {
  private readonly getTtlMs: () => number;
  private readonly getMaxLifetimeMs: () => number;
  private readonly touchIntervalMs: number;
  private readonly clock: () => number;
  private readonly revokedListeners = new Set<(sessionId: string) => void>();
  private readonly allRevokedListeners = new Set<() => void>();

  constructor(
    private readonly db: Db,
    private readonly masterToken: string,
    ttlMs: number | (() => number),
    options: AuthServiceOptions = {},
  ) {
    this.getTtlMs = typeof ttlMs === 'function' ? ttlMs : () => ttlMs;
    const maxOpt = options.maxLifetimeMs ?? DEFAULT_SESSION_MAX_LIFETIME_HOURS * 3600 * 1000;
    this.getMaxLifetimeMs = typeof maxOpt === 'function' ? maxOpt : () => maxOpt;
    this.touchIntervalMs = options.touchIntervalMs ?? DEFAULT_SESSION_TOUCH_INTERVAL_MS;
    this.clock = options.now ?? Date.now;
  }

  now(): number {
    return this.clock();
  }

  verifyMasterToken(candidate: string): boolean {
    return safeTokenEqual(this.masterToken, candidate);
  }

  createSession(userAgent: string | null, now = this.clock()): AuthSession {
    const id = generateToken(32);
    const expiresAt = computeInitialSessionExpiry(now, this.getTtlMs(), this.getMaxLifetimeMs());
    this.db
      .prepare(
        `INSERT INTO auth_sessions (id, created_at, expires_at, last_seen_at, user_agent)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, now, expiresAt, now, userAgent?.slice(0, 256) ?? null);
    return { id, expiresAt, extended: false };
  }

  /**
   * Returns the session if the id is valid and unexpired (within both idle TTL
   * and absolute lifetime cap), else null.
   */
  validateSession(
    id: string | undefined,
    now = this.clock(),
    options: ValidateSessionOptions = {},
  ): AuthSession | null {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM auth_sessions WHERE id = ?').get(id) as
      | AuthSessionRow
      | undefined;
    if (!row) return null;

    const maxLifetimeMs = this.getMaxLifetimeMs();
    const evaluation = evaluateSessionValidation(row, now, {
      ttlMs: this.getTtlMs(),
      maxLifetimeMs,
      touchIntervalMs: this.touchIntervalMs,
    });
    if (!evaluation.valid) {
      this.destroySession(id);
      return null;
    }

    if (options.slide === false) {
      return {
        id: row.id,
        expiresAt: computeEffectiveSessionExpiry(row, maxLifetimeMs),
        extended: false,
      };
    }

    if (evaluation.shouldWrite) {
      this.db
        .prepare('UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?')
        .run(now, evaluation.expiresAt, id);
    }
    return {
      id: row.id,
      expiresAt: evaluation.expiresAt,
      extended: evaluation.extended,
    };
  }

  /**
   * PA-228: subscribe to single-session revocation/logout/expiry so long-lived
   * connections tied to a browser cookie session (such as spliced `/code/*`
   * WebSockets) tear down immediately when the session ends.
   */
  onSessionRevoked(listener: (sessionId: string) => void): () => void {
    this.revokedListeners.add(listener);
    return () => {
      this.revokedListeners.delete(listener);
    };
  }

  /** PA-228: subscribe to bulk session invalidation (`destroyAllSessions`). */
  onAllSessionsRevoked(listener: () => void): () => void {
    this.allRevokedListeners.add(listener);
    return () => {
      this.allRevokedListeners.delete(listener);
    };
  }

  destroySession(id: string): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(id);
    for (const listener of this.revokedListeners) listener(id);
  }

  destroyAllSessions(): void {
    this.db.prepare('DELETE FROM auth_sessions').run();
    for (const listener of this.allRevokedListeners) listener();
  }

  /**
   * Delete expired sessions (past either idle `expires_at` or the absolute
   * `maxLifetimeMs` cap) and notify `onSessionRevoked` listeners so long-lived
   * connections tied to expired sessions (such as `/code/*` WebSockets) close
   * even while no HTTP request is arriving.
   */
  purgeExpired(now = this.clock()): number {
    const maxLifetimeMs = this.getMaxLifetimeMs();
    const expired = (
      maxLifetimeMs > 0
        ? this.db
            .prepare('SELECT id FROM auth_sessions WHERE expires_at <= ? OR created_at <= ?')
            .all(now, now - maxLifetimeMs)
        : this.db.prepare('SELECT id FROM auth_sessions WHERE expires_at <= ?').all(now)
    ) as { id: string }[];
    if (expired.length === 0) return 0;
    if (maxLifetimeMs > 0) {
      this.db
        .prepare('DELETE FROM auth_sessions WHERE expires_at <= ? OR created_at <= ?')
        .run(now, now - maxLifetimeMs);
    } else {
      this.db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now);
    }
    for (const row of expired) {
      for (const listener of this.revokedListeners) listener(row.id);
    }
    return expired.length;
  }

  /**
   * PA-224: list active (unexpired) browser sessions using non-reversible
   * SHA-256 public IDs so raw session cookie values never leave the server.
   */
  listSessions(currentSessionId: string, now = this.clock()): AuthSessionSummary[] {
    this.purgeExpired(now);
    const maxLifetimeMs = this.getMaxLifetimeMs();
    const rows = this.db
      .prepare('SELECT * FROM auth_sessions WHERE expires_at > ? ORDER BY last_seen_at DESC, created_at DESC')
      .all(now) as AuthSessionRow[];
    return rows.map((row) => ({
      id: sessionPublicId(row.id),
      idPrefix: sessionIdPrefix(row.id),
      userAgent: row.user_agent,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: computeEffectiveSessionExpiry(row, maxLifetimeMs),
      current: safeTokenEqual(row.id, currentSessionId),
    }));
  }

  /**
   * PA-224: revoke one active session identified by its non-reversible public
   * ID. Deleting the row invalidates the session on its very next request.
   */
  revokeSessionByPublicId(
    publicId: string,
    currentSessionId: string,
    now = this.clock(),
  ): { idPrefix: string; revokedCurrent: boolean } | null {
    this.purgeExpired(now);
    const rows = this.db
      .prepare('SELECT id FROM auth_sessions WHERE expires_at > ?')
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
