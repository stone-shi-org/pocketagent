import crypto from 'node:crypto';
import { generateToken } from '../auth/index.js';
import {
  deleteSessionMcpTokenKind,
  upsertSessionMcpToken,
  type Db,
  type SessionMcpTokenRow,
} from '../db/index.js';

/**
 * Distinct prefix for in-memory, session-scoped Browser MCP tokens attached
 * to opt-in structured Claude-family sessions (`attachBrowserMcp: true`).
 *
 * Distinct from `pam_` (operator MCP client tokens), `pan_` (auto-attached
 * read-only Notes search tokens), and `pah_` (Hub credentials), and accepted
 * ONLY on loopback `BROWSER_MCP_SERVER_PATH` (`/mcp/browser`) — never on
 * `/mcp`, `/api/mcp`, or REST routes.
 */
export const BROWSER_MCP_TOKEN_SCHEME_PREFIX = 'pab_';

export interface BrowserMcpPrincipal {
  readonly id: string;
  readonly sessionId: string;
  readonly browserId: string;
  readonly label: string;
}

interface EphemeralBrowserEntry {
  principalId: string;
  sessionId: string;
  digest: string;
  principal: BrowserMcpPrincipal;
}

/**
 * PA-277: Session-scoped, in-memory-only ephemeral MCP credentials for
 * attaching the shared-browser toolset to opt-in structured Claude-family
 * sessions (mirroring `NotesMcpAttachRegistry` from PA-192 and opt-in posture
 * from PA-169 `FleetMcpAttachStore`).
 *
 * Security posture:
 * - **In-memory only:** never written to SQLite, never written into the repo,
 *   never placed in child process `env`, never logged.
 * - **Hashed in RAM:** indexed by `sha256(token)` so the plaintext token lives
 *   only inside the Agent SDK's in-memory `options.mcpServers` entry.
 * - **Scope-bound:** each token is bound to one `(sessionId, browserId)` pair
 *   — the session's project browser scope (`BrowserService.scopeForCwd`).
 * - **Session-bound lifetime:** revoked immediately when the session exits,
 *   errors, is killed, or fails to start, and cleared on server shutdown.
 */
export class BrowserMcpAttachRegistry {
  private readonly byDigest = new Map<string, EphemeralBrowserEntry>();
  private readonly bySessionId = new Map<string, EphemeralBrowserEntry>();
  private readonly byPrincipalId = new Map<string, EphemeralBrowserEntry>();

  constructor(private readonly db?: Db) {}

  issue(sessionId: string, browserId: string, label: string): { principalId: string; token: string } {
    this.revokeSession(sessionId);

    const principalId = `browser-session:${sessionId}`;
    const token = `${BROWSER_MCP_TOKEN_SCHEME_PREFIX}${generateToken(32)}`;
    const tokenDigest = sha256(token);
    const principal: BrowserMcpPrincipal = {
      id: principalId,
      sessionId,
      browserId,
      label: `Browser (${label})`,
    };

    const entry: EphemeralBrowserEntry = {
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
        kind: 'browser',
        principal_id: principalId,
        token_sha256: tokenDigest,
        meta_json: JSON.stringify({ browserId, label }),
        created_at: Date.now(),
      });
    }
    return { principalId, token };
  }

  /**
   * PA-290: Re-hydrate a persisted one-way `sha256` token digest for a
   * reattached held session so Browser MCP keeps authenticating across PA restart.
   */
  restoreFromRow(row: SessionMcpTokenRow): boolean {
    if (row.kind !== 'browser') return false;
    let browserId = '';
    let label = '';
    try {
      const parsed = JSON.parse(row.meta_json) as { browserId?: unknown; label?: unknown };
      if (typeof parsed.browserId === 'string') browserId = parsed.browserId;
      if (typeof parsed.label === 'string') label = parsed.label;
    } catch {
      return false;
    }
    if (!browserId) return false;
    const principal: BrowserMcpPrincipal = {
      id: row.principal_id,
      sessionId: row.session_id,
      browserId,
      label: `Browser (${label || browserId})`,
    };
    const entry: EphemeralBrowserEntry = {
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

  validate(token: string | null | undefined): BrowserMcpPrincipal | null {
    if (!token || !token.startsWith(BROWSER_MCP_TOKEN_SCHEME_PREFIX)) return null;
    return this.byDigest.get(sha256(token))?.principal ?? null;
  }

  get(principalId: string): BrowserMcpPrincipal | null {
    return this.byPrincipalId.get(principalId)?.principal ?? null;
  }

  /** Revokes the session's ephemeral token and returns its principal id (or null if none). */
  revokeSession(sessionId: string): string | null {
    if (this.db) {
      deleteSessionMcpTokenKind(this.db, sessionId, 'browser');
    }
    const entry = this.bySessionId.get(sessionId);
    if (!entry) return null;
    this.bySessionId.delete(sessionId);
    this.byPrincipalId.delete(entry.principalId);
    this.byDigest.delete(entry.digest);
    return entry.principalId;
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
