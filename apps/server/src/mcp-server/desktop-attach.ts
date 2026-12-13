import crypto from 'node:crypto';
import { generateToken } from '../auth/index.js';
import {
  deleteAllSessionMcpTokensByKind,
  deleteSessionMcpTokenKind,
  upsertSessionMcpToken,
  type Db,
  type SessionMcpTokenRow,
} from '../db/index.js';

/**
 * PA-278: Distinct prefix for in-memory, session-scoped Desktop MCP tokens
 * attached to opt-in structured Claude-family sessions (`attachDesktopMcp: true`).
 *
 * Distinct from `pam_` (operator MCP client tokens), `pan_` (auto-attached
 * read-only Notes search tokens), `pab_` (Browser MCP tokens), `pax_` (Page
 * Watch extension tokens), and `pah_` (Hub credentials), and accepted ONLY on
 * loopback `DESKTOP_MCP_SERVER_PATH` (`/mcp/desktop`) — never on `/mcp`,
 * `/api/mcp`, `/mcp/browser`, or REST routes.
 */
export const DESKTOP_MCP_TOKEN_SCHEME_PREFIX = 'pad_';

export interface DesktopMcpPrincipal {
  readonly id: string;
  readonly sessionId: string;
  readonly label: string;
}

interface EphemeralDesktopEntry {
  principalId: string;
  sessionId: string;
  digest: string;
  principal: DesktopMcpPrincipal;
}

/**
 * PA-278: Session-scoped, in-memory-only ephemeral MCP credentials for
 * attaching the desktop control toolset to opt-in structured Claude-family
 * sessions (mirroring `BrowserMcpAttachRegistry` from PA-277).
 *
 * Security posture:
 * - **In-memory only:** never written to SQLite, never written to disk, never
 *   placed in child process `env`, never logged.
 * - **Hashed in RAM:** indexed by `sha256(token)` so the plaintext token lives
 *   only inside the Agent SDK's in-memory `options.mcpServers` entry.
 * - **Session-bound lifetime:** revoked immediately when the session exits,
 *   errors, is killed, or fails to start, when `desktopControlEnabled` is
 *   turned off, and on server shutdown.
 */
export class DesktopMcpAttachRegistry {
  private readonly byDigest = new Map<string, EphemeralDesktopEntry>();
  private readonly bySessionId = new Map<string, EphemeralDesktopEntry>();
  private readonly byPrincipalId = new Map<string, EphemeralDesktopEntry>();

  constructor(private readonly db?: Db) {}

  issue(sessionId: string, label: string): { principalId: string; token: string } {
    this.revokeSession(sessionId);

    const principalId = `desktop-session:${sessionId}`;
    const token = `${DESKTOP_MCP_TOKEN_SCHEME_PREFIX}${generateToken(32)}`;
    const tokenDigest = sha256(token);
    const principal: DesktopMcpPrincipal = {
      id: principalId,
      sessionId,
      label: `Desktop (${label})`,
    };

    const entry: EphemeralDesktopEntry = {
      principalId,
      sessionId,
      digest: tokenDigest,
      principal,
    };
    this.byDigest.set(tokenDigest, entry);
    this.bySessionId.set(sessionId, entry);
    this.byPrincipalId.set(principalId, entry);
    if (this.db) {
      upsertSessionMcpToken(this.db, {
        session_id: sessionId,
        kind: 'desktop',
        principal_id: principalId,
        token_sha256: tokenDigest,
        meta_json: JSON.stringify({ label }),
        created_at: Date.now(),
      });
    }
    return { principalId, token };
  }

  /**
   * PA-290: Re-hydrate a persisted one-way `sha256` token digest for a
   * reattached held session so Desktop MCP keeps authenticating across PA restart.
   */
  restoreFromRow(row: SessionMcpTokenRow): boolean {
    if (row.kind !== 'desktop') return false;
    let label = 'Desktop';
    try {
      const parsed = JSON.parse(row.meta_json) as { label?: unknown };
      if (typeof parsed.label === 'string' && parsed.label) label = parsed.label;
    } catch {
      // use fallback label
    }
    const principal: DesktopMcpPrincipal = {
      id: row.principal_id,
      sessionId: row.session_id,
      label: `Desktop (${label})`,
    };
    const entry: EphemeralDesktopEntry = {
      principalId: row.principal_id,
      sessionId: row.session_id,
      digest: row.token_sha256,
      principal,
    };
    this.byDigest.set(row.token_sha256, entry);
    this.bySessionId.set(row.session_id, entry);
    this.byPrincipalId.set(row.principal_id, entry);
    return true;
  }

  validate(token: string | null | undefined): DesktopMcpPrincipal | null {
    if (!token || !token.startsWith(DESKTOP_MCP_TOKEN_SCHEME_PREFIX)) return null;
    return this.byDigest.get(sha256(token))?.principal ?? null;
  }

  get(principalId: string): DesktopMcpPrincipal | null {
    return this.byPrincipalId.get(principalId)?.principal ?? null;
  }

  /** Revokes the session's ephemeral token and returns its principal id (or null if none). */
  revokeSession(sessionId: string): string | null {
    if (this.db) {
      deleteSessionMcpTokenKind(this.db, sessionId, 'desktop');
    }
    const entry = this.bySessionId.get(sessionId);
    if (!entry) return null;
    this.bySessionId.delete(sessionId);
    this.byPrincipalId.delete(entry.principalId);
    this.byDigest.delete(entry.digest);
    return entry.principalId;
  }

  /** Returns all active principal ids and clears the registry (used when disabling desktop control). */
  revokeAll(): string[] {
    if (this.db) {
      deleteAllSessionMcpTokensByKind(this.db, 'desktop');
    }
    const ids = [...this.byPrincipalId.keys()];
    this.clearAll();
    return ids;
  }

  clearAll(): void {
    this.byDigest.clear();
    this.bySessionId.clear();
    this.byPrincipalId.clear();
  }

  activeCount(): number {
    return this.bySessionId.size;
  }
}

function sha256(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}
