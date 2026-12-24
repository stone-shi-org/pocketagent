import {
  MAX_FEED_AUTH_TOKEN_CHARS,
  VAULT_KNOWLEDGE_SOURCE_ID_RE,
  normalizeVaultKnowledgeConfig,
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
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-340 (Knowledge Import, Phase 1): Encrypted, origin-bound per-source bearer
 * token store backed by SQLite `note_feed_source_secrets`.
 *
 * Security invariants:
 * - Tokens are encrypted at rest via `secret-box.ts` (`POCKETAGENT_SETTINGS_ENC_KEY`)
 *   and cascade-delete automatically when the owning Notes vault is removed.
 * - Every stored token is bound to the exact normalized `scheme://host[:port]`
 *   origin of the source's configured `urlOrQuery` at `PUT` time (`bound_origin`).
 *   Saving a token for a source without a valid `http(s)://` URL is rejected.
 * - Callers MUST retrieve tokens strictly via `getTokenForOrigin` or
 *   `resolveAuthTokenForOrigin`, which fail closed whenever the request URL's
 *   exact origin does not equal `bound_origin` (including when `feeds/test`
 *   supplies a different URL, when `vault.json` is edited/synced to another
 *   origin, or for legacy rows with empty `bound_origin`).
 * - Tokens are NEVER written to `.pocketagent-notes/vault.json`, NEVER revealed
 *   by any HTTP route, NEVER logged (neither plaintext nor ciphertext), and
 *   NEVER included in Hub templates.
 * - Unset `POCKETAGENT_SETTINGS_ENC_KEY` disables writing/decrypting secrets
 *   rather than failing boot (PA-28 rule); existing rows remain countable via
 *   `hasAuthToken` / `tokenOriginMismatch` and deletable so orphaned secrets
 *   can always be cleared.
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
  | { status: 'origin_mismatch' }
  | { status: 'ok'; token: string }
  | { status: 'unavailable'; message: string };

export interface FeedSecretMetadata {
  boundOrigin: string | null;
  updatedAt: number;
}

export interface NotesFeedSecretStoreOptions {
  db: Db;
  docWorkspaces: DocWorkspaceService;
  /** Used to derive and bind `bound_origin` from the source's configured URL at PUT time. */
  notesVaultConfig?: NotesVaultConfigService;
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
  bound_origin: string;
  updated_at: number;
}

/**
 * Extracts a canonical `scheme://host[:port]` origin from an `http://` or
 * `https://` URL (or bare origin), rejecting non-`http(s)` schemes, control
 * characters, missing hostnames, and embedded credentials.
 */
export function extractValidFeedOrigin(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.origin === 'null') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin;
}

/**
 * Computes safe boolean source metadata (`hasAuthToken`, `tokenOriginMismatch`)
 * without exposing secret bytes or stored origins.
 */
export function summarizeSourceSecretStatus(
  meta: FeedSecretMetadata | undefined,
  currentSourceUrlOrQuery: string,
): { hasAuthToken: boolean; tokenOriginMismatch: boolean } {
  if (!meta) {
    return { hasAuthToken: false, tokenOriginMismatch: false };
  }
  const currentOrigin = extractValidFeedOrigin(currentSourceUrlOrQuery);
  const tokenOriginMismatch =
    meta.boundOrigin === null || currentOrigin === null || meta.boundOrigin !== currentOrigin;
  return {
    hasAuthToken: true,
    tokenOriginMismatch,
  };
}

export class NotesFeedSecretStore {
  private readonly db: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private notesVaultConfig?: NotesVaultConfigService;
  private readonly encKey: Buffer | undefined;
  private readonly logger?: NotesFeedSecretStoreOptions['logger'];
  private readonly now: () => number;

  constructor(opts: NotesFeedSecretStoreOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.encKey = opts.encKey;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => Date.now());
  }

  attachVaultConfigService(notesVaultConfig: NotesVaultConfigService): void {
    this.notesVaultConfig = notesVaultConfig;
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

  private resolveBoundOriginForPut(
    vaultId: string,
    sourceId: string,
    explicitBoundUrlOrOrigin?: string,
  ): string {
    if (explicitBoundUrlOrOrigin !== undefined) {
      const origin = extractValidFeedOrigin(explicitBoundUrlOrOrigin);
      if (!origin) {
        throw new FeedSecretError(
          'Cannot save bearer token: source must have a valid http:// or https:// URL without embedded credentials.',
          'invalid',
          400,
        );
      }
      return origin;
    }

    if (!this.notesVaultConfig) {
      throw new FeedSecretError(
        'Cannot bind bearer token origin: vault configuration service is unavailable.',
        'invalid',
        400,
      );
    }

    const cfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);
    const source = knowledge.sources.find((s) => s.id === sourceId);
    if (!source) {
      throw new FeedSecretError(
        `Cannot save bearer token: source "${sourceId}" is not configured in vault.json with a valid http:// or https:// URL.`,
        'invalid',
        400,
      );
    }
    const origin = extractValidFeedOrigin(source.urlOrQuery);
    if (!origin) {
      throw new FeedSecretError(
        `Cannot save bearer token: source "${sourceId}" does not have a valid http:// or https:// URL.`,
        'invalid',
        400,
      );
    }
    return origin;
  }

  /**
   * Sets or rotates the encrypted bearer token for `(vaultId, sourceId)`,
   * binding it strictly to the source's exact `http(s)://host[:port]` origin.
   * Rejects sources without a valid `http(s)://` URL. Write-only.
   */
  setSecret(
    vaultId: string,
    sourceId: string,
    rawToken: string,
    explicitBoundUrlOrOrigin?: string,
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

    const boundOrigin = this.resolveBoundOriginForPut(
      vaultId,
      normalizedSourceId,
      explicitBoundUrlOrOrigin,
    );
    const key = this.requireKey();
    const ciphertext = encryptSecret(token, key);
    const updatedAt = this.now();

    this.db
      .prepare(
        `INSERT INTO note_feed_source_secrets (
           vault_id, source_id, auth_token_ciphertext, bound_origin, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (vault_id, source_id) DO UPDATE SET
           auth_token_ciphertext = excluded.auth_token_ciphertext,
           bound_origin = excluded.bound_origin,
           updated_at = excluded.updated_at`,
      )
      .run(vaultId, normalizedSourceId, ciphertext, boundOrigin, updatedAt);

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
   * Returns internal metadata (`boundOrigin`, `updatedAt`) per source in `vaultId`
   * so read routes can derive `{ hasAuthToken, tokenOriginMismatch }` without
   * exposing `boundOrigin` or secret bytes.
   */
  listSecretMetadata(vaultId: string): Map<string, FeedSecretMetadata> {
    const rows = this.db
      .prepare(
        `SELECT source_id, bound_origin, updated_at
           FROM note_feed_source_secrets
          WHERE vault_id = ?`,
      )
      .all(vaultId) as Array<{ source_id: string; bound_origin: string; updated_at: number }>;
    const map = new Map<string, FeedSecretMetadata>();
    for (const row of rows) {
      map.set(row.source_id, {
        boundOrigin: extractValidFeedOrigin(row.bound_origin),
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  /**
   * Internal-only origin-verified decryption used by `NotesFeedScoutService`
   * and import modules. Fails closed (`status: 'origin_mismatch'`) whenever the
   * target URL's exact origin differs from the token's stored `bound_origin`
   * (or when `bound_origin` is empty on a legacy row). Never exposed on any
   * HTTP route or log line.
   */
  resolveAuthTokenForOrigin(
    vaultId: string,
    sourceId: string,
    targetUrlOrOrigin: string,
  ): ResolvedFeedAuthToken {
    const targetOrigin = extractValidFeedOrigin(targetUrlOrOrigin);
    const row = this.db
      .prepare(
        `SELECT auth_token_ciphertext, bound_origin, updated_at
           FROM note_feed_source_secrets
          WHERE vault_id = ? AND source_id = ?
          LIMIT 1`,
      )
      .get(vaultId, sourceId) as FeedSecretRow | undefined;
    if (!row || !row.auth_token_ciphertext) {
      return { status: 'none' };
    }
    const boundOrigin = extractValidFeedOrigin(row.bound_origin);
    if (targetOrigin === null || boundOrigin === null || boundOrigin !== targetOrigin) {
      return { status: 'origin_mismatch' };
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
   * Origin-bound helper for internal callers (`import-materializer`,
   * `import-media`, `feed-scout`, etc.). Returns the decrypted bearer token
   * ONLY when `targetUrlOrOrigin`'s exact `scheme://host[:port]` matches the
   * token's stored `bound_origin`; otherwise returns `null`.
   */
  getTokenForOrigin(
    vaultId: string,
    sourceId: string,
    targetUrlOrOrigin: string,
  ): string | null {
    const res = this.resolveAuthTokenForOrigin(vaultId, sourceId, targetUrlOrOrigin);
    return res.status === 'ok' ? res.token : null;
  }
}
