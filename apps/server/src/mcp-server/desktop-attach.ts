import crypto from 'node:crypto';
import { generateToken } from '../auth/index.js';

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
    return { principalId, token };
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
    const entry = this.bySessionId.get(sessionId);
    if (!entry) return null;
    this.bySessionId.delete(sessionId);
    this.byPrincipalId.delete(entry.principalId);
    this.byDigest.delete(entry.digest);
    return entry.principalId;
  }

  /** Returns all active principal ids and clears the registry (used when disabling desktop control). */
  revokeAll(): string[] {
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
