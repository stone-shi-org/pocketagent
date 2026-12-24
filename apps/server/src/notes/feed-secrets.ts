import {
  MAX_FEED_AUTH_TOKEN_CHARS,
  VAULT_KNOWLEDGE_SOURCE_ID_RE,
  type DeleteVaultFeedSourceSecretResponse,
  type SetVaultFeedSourceSecretResponse,
} from '@pocketagent/protocol';
import {
  SETTINGS_ENC_KEY_VAR,
  decryptSecret,
  encryptSecret,
} from '../crypto/secret-box.js';
import type { Db } from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';

/**
 * PA-340 (Knowledge Import, Phase 1): Encrypted per-source bearer token store
 * backed by SQLite `note_feed_source_secrets`.
 *
 * Security invariants:
 * - Tokens are encrypted at rest via `secret-box.ts` (`POCKETAGENT_SETTINGS_ENC_KEY`)
 *   and cascade-delete automatically when the owning Notes vault is removed.
 * - Tokens are NEVER written to `.pocketagent-notes/vault.json` (which is git-committed),
 *   NEVER revealed by any HTTP route, NEVER logged (neither plaintext nor ciphertext),
 *   and NEVER included in Hub templates.
 * - Unset `POCKETAGENT_SETTINGS_ENC_KEY` disables writing/decrypting secrets rather
 *   than failing boot (PA-28 rule); existing rows remain countable via `hasAuthToken`
 *   and deletable so orphaned secrets can always be cleared.
 */

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

export type FeedSecretErrorCode = 'invalid' | 'encryption_unavailable';

export class FeedSecretError extends Error {
  override readonly name = 'FeedSecretError';
  constructor(
    message: string,
    readonly code: FeedSecretErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export type ResolvedFeedAuthToken =
  | { status: 'none' }
  | { status: 'ok'; token: string }
  | { status: 'unavailable'; message: string };

export interface NotesFeedSecretStoreOptions {
  db: Db;
  docWorkspaces: DocWorkspaceService;
  /** `undefined` disables setting/decrypting feed secrets without blocking boot (PA-28 rule). */
  encKey: Buffer | undefined;
  logger?: {
    warn?: (obj: object, msg?: string) => void;
    error: (obj: object, msg?: string) => void;
  };
  now?: () => number;
}

interface FeedSecretRow {
  auth_token_ciphertext: string;
  updated_at: number;
}

export class NotesFeedSecretStore {
  private readonly db: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly encKey: Buffer | undefined;
  private readonly logger?: NotesFeedSecretStoreOptions['logger'];
  private readonly now: () => number;

  constructor(opts: NotesFeedSecretStoreOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.encKey = opts.encKey;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => Date.now());
  }

  get encryptionAvailable(): boolean {
    return this.encKey !== undefined;
  }

  private assertNotesVault(vaultId: string): void {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
  }

  private normalizeSourceId(sourceId: string): string {
    const trimmed = sourceId.trim();
    if (!VAULT_KNOWLEDGE_SOURCE_ID_RE.test(trimmed)) {
      throw new FeedSecretError(
        'Source id must be 1-120 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
        'invalid',
        400,
      );
    }
    return trimmed;
  }

  private requireKey(): Buffer {
    if (this.encKey === undefined) {
      throw new FeedSecretError(
        `Set ${SETTINGS_ENC_KEY_VAR} to store encrypted feed source bearer tokens.`,
        'encryption_unavailable',
        409,
      );
    }
    return this.encKey;
  }

  /** Sets or rotates the encrypted bearer token for `(vaultId, sourceId)`. Write-only. */
  setSecret(
    vaultId: string,
    sourceId: string,
    rawToken: string,
  ): SetVaultFeedSourceSecretResponse {
    this.assertNotesVault(vaultId);
    const normalizedSourceId = this.normalizeSourceId(sourceId);
    const token = rawToken.trim();
    if (!token) {
      throw new FeedSecretError('Bearer token is required.', 'invalid', 400);
    }
    if (token.length > MAX_FEED_AUTH_TOKEN_CHARS) {
      throw new FeedSecretError(
        `Bearer token exceeds maximum length of ${MAX_FEED_AUTH_TOKEN_CHARS} characters.`,
        'invalid',
        400,
      );
    }
    if (CONTROL_CHARS_RE.test(token)) {
      throw new FeedSecretError(
        'Bearer token must not contain control characters or newlines.',
        'invalid',
        400,
      );
    }

    const key = this.requireKey();
    const ciphertext = encryptSecret(token, key);
    const updatedAt = this.now();

    this.db
      .prepare(
        `INSERT INTO note_feed_source_secrets (
           vault_id, source_id, auth_token_ciphertext, updated_at
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT (vault_id, source_id) DO UPDATE SET
           auth_token_ciphertext = excluded.auth_token_ciphertext,
           updated_at = excluded.updated_at`,
      )
      .run(vaultId, normalizedSourceId, ciphertext, updatedAt);

    return {
      ok: true,
      vaultId,
      sourceId: normalizedSourceId,
      hasAuthToken: true,
      updatedAt,
    };
  }

  /** Clears any stored bearer token for `(vaultId, sourceId)`. Always permitted even without `encKey`. */
  deleteSecret(vaultId: string, sourceId: string): DeleteVaultFeedSourceSecretResponse {
    this.assertNotesVault(vaultId);
    const normalizedSourceId = this.normalizeSourceId(sourceId);
    const info = this.db
      .prepare('DELETE FROM note_feed_source_secrets WHERE vault_id = ? AND source_id = ?')
      .run(vaultId, normalizedSourceId);
    return {
      ok: true,
      vaultId,
      sourceId: normalizedSourceId,
      hasAuthToken: false,
      deleted: info.changes > 0,
    };
  }

  /** Returns true when an encrypted bearer token row exists for `(vaultId, sourceId)`. */
  hasSecret(vaultId: string, sourceId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS present
           FROM note_feed_source_secrets
          WHERE vault_id = ? AND source_id = ?
          LIMIT 1`,
      )
      .get(vaultId, sourceId) as { present: number } | undefined;
    return row !== undefined;
  }

  /** Returns the set of source IDs in `vaultId` that currently have a stored bearer token. */
  listSourceIdsWithSecrets(vaultId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT source_id
           FROM note_feed_source_secrets
          WHERE vault_id = ?`,
      )
      .all(vaultId) as Array<{ source_id: string }>;
    return new Set(rows.map((r) => r.source_id));
  }

  /**
   * Internal-only decryption used by `NotesFeedScoutService` and Phase 2/3
   * import fetchers. Never exposed via any HTTP route or log line.
   */
  resolveAuthToken(vaultId: string, sourceId: string): ResolvedFeedAuthToken {
    const row = this.db
      .prepare(
        `SELECT auth_token_ciphertext, updated_at
           FROM note_feed_source_secrets
          WHERE vault_id = ? AND source_id = ?
          LIMIT 1`,
      )
      .get(vaultId, sourceId) as FeedSecretRow | undefined;
    if (!row || !row.auth_token_ciphertext) {
      return { status: 'none' };
    }
    if (this.encKey === undefined) {
      return {
        status: 'unavailable',
        message: `Stored bearer token for source "${sourceId}" cannot be decrypted because ${SETTINGS_ENC_KEY_VAR} is not configured.`,
      };
    }
    try {
      const token = decryptSecret(row.auth_token_ciphertext, this.encKey);
      return { status: 'ok', token };
    } catch {
      this.logger?.error(
        { vaultId, sourceId },
        `Could not decrypt feed source bearer token with ${SETTINGS_ENC_KEY_VAR}. Re-enter the token to repair it.`,
      );
      return {
        status: 'unavailable',
        message: `Stored bearer token for source "${sourceId}" could not be decrypted with ${SETTINGS_ENC_KEY_VAR}; re-enter the token to repair it.`,
      };
    }
  }

  /**
   * Convenience internal-only helper returning the decrypted plaintext bearer
   * token or `null` when absent or undecryptable.
   */
  decryptToken(vaultId: string, sourceId: string): string | null {
    const res = this.resolveAuthToken(vaultId, sourceId);
    return res.status === 'ok' ? res.token : null;
  }
}
