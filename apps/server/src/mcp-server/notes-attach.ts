import crypto from 'node:crypto';
import { NOTES_MCP_TOOL_NAMES } from '@pocketagent/protocol';
import { generateToken } from '../auth/index.js';
import type { McpClientIdentity } from '../auth/mcp-tokens.js';
import {
  deleteSessionMcpTokenKind,
  upsertSessionMcpToken,
  type Db,
  type SessionMcpTokenRow,
} from '../db/index.js';

/**
 * Distinct prefix for in-memory, session-scoped Notes search MCP tokens
 * auto-attached to structured Claude-family sessions started inside a vault.
 *
 * Distinct from `pam_` (operator-managed persistent MCP client tokens in
 * SQLite) and `pah_` (Hub credentials), and accepted ONLY on `/mcp` and
 * `/api/mcp` — never on REST routes.
 */
export const NOTES_MCP_TOKEN_SCHEME_PREFIX = 'pan_';

interface EphemeralEntry {
  principalId: string;
  sessionId: string;
  digest: string;
  identity: McpClientIdentity;
}

/**
 * PA-192 (Notes 5): Session-scoped, in-memory-only ephemeral MCP credentials
 * for auto-attaching read-only Notes search to Claude-family structured
 * sessions started inside a vault.
 *
 * Security posture (parallel to PA-169's `FleetMcpAttachStore`, stricter in
 * lifetime and scope):
 * - **In-memory only:** never written to SQLite, never written into the vault
 *   repo, never placed in child process `env`, never logged, and requires no
 *   `POCKETAGENT_SETTINGS_ENC_KEY`.
 * - **Hashed in RAM:** indexed by `sha256(token)` so the plaintext token lives
 *   only inside the Agent SDK's in-memory `options.mcpServers` entry for that
 *   session.
 * - **Closed read-only tool allowlist:** `allowedTools = [...NOTES_MCP_TOOL_NAMES]`
 *   (including `list_vaults`, `search_notes`, `get_backlinks`, `read_note`,
 *   `query_tasks`, `list_note_annotations`, `get_vault_health`, and
 *   `get_learning_progress`) under scope `read`. Cannot read session
 *   transcripts, webhooks, cron jobs, or start sessions — zero write tools and
 *   zero recursive loop surface.
 * - **Session-bound lifetime:** revoked immediately when the session exits,
 *   errors, is killed, or fails to start, and cleared on server shutdown.
 */
export class NotesMcpAttachRegistry {
  private readonly byDigest = new Map<string, EphemeralEntry>();
  private readonly bySessionId = new Map<string, EphemeralEntry>();
  private readonly byPrincipalId = new Map<string, EphemeralEntry>();

  constructor(private readonly db?: Db) {}

  issue(sessionId: string, vaultName: string): { principalId: string; token: string } {
    // Re-issuing for the same session id replaces any prior entry cleanly.
    this.revokeSession(sessionId);

    const principalId = `notes-session:${sessionId}`;
    const token = `${NOTES_MCP_TOKEN_SCHEME_PREFIX}${generateToken(32)}`;
    const tokenDigest = sha256(token);
    const identity: McpClientIdentity = {
      id: principalId,
      label: `Vault search (${vaultName})`,
      scopes: ['read'],
      mintedByHubId: null,
      allowedTools: [...NOTES_MCP_TOOL_NAMES],
    };

    const entry: EphemeralEntry = {
      principalId,
      sessionId,
      digest: tokenDigest,
      identity,
    };
    this.byDigest.set(tokenDigest, entry);
    this.bySessionId.set(sessionId, entry);
    this.byPrincipalId.set(principalId, entry);
    if (this.db) {
      upsertSessionMcpToken(this.db, {
        session_id: sessionId,
        kind: 'notes',
        principal_id: principalId,
        token_sha256: tokenDigest,
        meta_json: JSON.stringify({ vaultName }),
        created_at: Date.now(),
      });
    }
    return { principalId, token };
  }

  /**
   * PA-290: Re-hydrate a persisted one-way `sha256` token digest for a
   * reattached held session so Notes MCP keeps authenticating across PA restart.
   */
  restoreFromRow(row: SessionMcpTokenRow): boolean {
    if (row.kind !== 'notes') return false;
    let vaultName = 'Vault';
    try {
      const parsed = JSON.parse(row.meta_json) as { vaultName?: unknown };
      if (typeof parsed.vaultName === 'string' && parsed.vaultName) {
        vaultName = parsed.vaultName;
      }
    } catch {
      // use fallback label
    }
    const identity: McpClientIdentity = {
      id: row.principal_id,
      label: `Vault search (${vaultName})`,
      scopes: ['read'],
      mintedByHubId: null,
      allowedTools: [...NOTES_MCP_TOOL_NAMES],
    };
    const entry: EphemeralEntry = {
      principalId: row.principal_id,
      sessionId: row.session_id,
      digest: row.token_sha256,
      identity,
    };
    this.byDigest.set(row.token_sha256, entry);
    this.bySessionId.set(row.session_id, entry);
    this.byPrincipalId.set(row.principal_id, entry);
    return true;
  }

  validate(token: string | null | undefined): McpClientIdentity | null {
    if (!token || !token.startsWith(NOTES_MCP_TOKEN_SCHEME_PREFIX)) return null;
    return this.byDigest.get(sha256(token))?.identity ?? null;
  }

  get(principalId: string): McpClientIdentity | null {
    return this.byPrincipalId.get(principalId)?.identity ?? null;
  }

  /** Revokes the session's ephemeral token and returns its principal id (or null if none). */
  revokeSession(sessionId: string): string | null {
    if (this.db) {
      deleteSessionMcpTokenKind(this.db, sessionId, 'notes');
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
