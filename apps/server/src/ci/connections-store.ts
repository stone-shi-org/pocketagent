import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type {
  CiConnectionKind,
  CiConnectionSummary,
  CreateCiConnectionRequest,
  UpdateCiConnectionRequest,
} from '@pocketagent/protocol';
import {
  SETTINGS_ENC_KEY_VAR,
  decryptSecret,
  encryptSecret,
} from '../crypto/secret-box.js';
import type { Db } from '../db/index.js';

export class CiConnectionError extends Error {
  override readonly name = 'CiConnectionError';
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'encryption_unavailable',
    readonly statusCode: number,
  ) {
    super(message);
  }
}

interface CiConnectionRow {
  id: string;
  kind: string;
  label: string;
  base_url: string;
  ssh_host: string | null;
  secret_ciphertext: string;
  created_at: number;
  last_tested_at: number | null;
  last_error: string | null;
}

export interface CiConnectionWithCredential {
  connection: CiConnectionSummary;
  token: string;
}

export interface CiConnectionStoreOptions {
  db: Db;
  /** `undefined` disables creating or re-keying connections (PA-28 rule). */
  encKey: Buffer | undefined;
  logger: FastifyBaseLogger;
}

/**
 * PA-259: Encrypted CI server connection store (`ci_connections`).
 *
 * Follows the PA-28 encryption posture:
 * - Unset `POCKETAGENT_SETTINGS_ENC_KEY` disables creating/re-keying connections
 *   rather than failing server boot; existing rows stay listed with
 *   `decryptable: false`.
 * - Tokens are write-only (encrypted with `secret-box`), blank/omitted on update
 *   preserves the stored ciphertext, and there is deliberately no reveal route.
 * - Neither plaintext tokens nor ciphertexts ever appear in logs or responses.
 */
export class CiConnectionStore {
  private readonly db: Db;
  private readonly encKey: Buffer | undefined;
  private readonly logger: FastifyBaseLogger;

  constructor(opts: CiConnectionStoreOptions) {
    this.db = opts.db;
    this.encKey = opts.encKey;
    this.logger = opts.logger;
  }

  get encryptionAvailable(): boolean {
    return this.encKey !== undefined;
  }

  list(): CiConnectionSummary[] {
    return this.rows().map((row) => this.toSummary(row));
  }

  get(id: string): CiConnectionSummary {
    return this.toSummary(this.rowOrThrow(id));
  }

  create(req: CreateCiConnectionRequest): CiConnectionSummary {
    const key = this.requireKey();
    const label = req.label.trim();
    if (!label) {
      throw new CiConnectionError('Label is required.', 'invalid', 400);
    }
    const baseUrl = normalizeCiBaseUrl(req.baseUrl);
    const sshHost = req.kind === 'forgejo' ? normalizeOptionalSshHost(req.sshHost) : null;
    const token = req.token.trim();
    if (!token) {
      throw new CiConnectionError('Access token is required.', 'invalid', 400);
    }

    const id = mintConnectionId(req.kind, label, new Set(this.rows().map((r) => r.id)));
    const now = Date.now();
    const row: CiConnectionRow = {
      id,
      kind: req.kind,
      label,
      base_url: baseUrl,
      ssh_host: sshHost,
      secret_ciphertext: encryptSecret(token, key),
      created_at: now,
      last_tested_at: null,
      last_error: null,
    };

    this.db
      .prepare(
        `INSERT INTO ci_connections
           (id, kind, label, base_url, ssh_host, secret_ciphertext, created_at, last_tested_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.kind,
        row.label,
        row.base_url,
        row.ssh_host,
        row.secret_ciphertext,
        row.created_at,
        row.last_tested_at,
        row.last_error,
      );

    return this.toSummary(row);
  }

  /**
   * Apply a partial update. Omitted or blank `token` keeps the stored
   * ciphertext — the UI field starts empty because tokens are never revealed.
   */
  update(id: string, req: UpdateCiConnectionRequest): CiConnectionSummary {
    const existing = this.rowOrThrow(id);
    const kind: CiConnectionKind = existing.kind === 'forgejo' ? 'forgejo' : 'bamboo';

    const label = req.label === undefined ? existing.label : req.label.trim();
    if (!label) {
      throw new CiConnectionError('Label cannot be empty.', 'invalid', 400);
    }
    const baseUrl = req.baseUrl === undefined ? existing.base_url : normalizeCiBaseUrl(req.baseUrl);
    const sshHost =
      kind === 'forgejo'
        ? req.sshHost === undefined
          ? existing.ssh_host
          : normalizeOptionalSshHost(req.sshHost)
        : null;

    const trimmedToken = req.token?.trim() ?? '';
    const rekeying = trimmedToken.length > 0;
    const secretCiphertext = rekeying
      ? encryptSecret(trimmedToken, this.requireKey())
      : existing.secret_ciphertext;

    this.db
      .prepare(
        `UPDATE ci_connections
            SET label = ?, base_url = ?, ssh_host = ?, secret_ciphertext = ?
          WHERE id = ?`,
      )
      .run(label, baseUrl, sshHost, secretCiphertext, id);

    return this.get(id);
  }

  remove(id: string): boolean {
    return this.db.prepare('DELETE FROM ci_connections WHERE id = ?').run(id).changes > 0;
  }

  recordTestResult(
    id: string,
    ok: boolean,
    errorMessage: string | null,
    testedAt = Date.now(),
  ): CiConnectionSummary | null {
    const existing = this.rowById(id);
    if (!existing) return null;
    const safeError = ok ? null : (errorMessage?.slice(0, 400) ?? 'Connection test failed.');
    this.db
      .prepare('UPDATE ci_connections SET last_tested_at = ?, last_error = ? WHERE id = ?')
      .run(testedAt, safeError, id);
    return this.get(id);
  }

  /**
   * Internal-only decryption for the build tracker and `POST …/:id/test`.
   * Never exposed on any HTTP route or log line.
   */
  decryptToken(id: string): string | null {
    const row = this.rowOrThrow(id);
    return this.decryptRow(row, true);
  }

  listWithCredentials(kind?: CiConnectionKind): CiConnectionWithCredential[] {
    const out: CiConnectionWithCredential[] = [];
    for (const row of this.rows()) {
      if (kind !== undefined && row.kind !== kind) continue;
      const token = this.decryptRow(row, false);
      if (token === null) continue;
      out.push({ connection: this.toSummary(row), token });
    }
    return out;
  }

  private decryptRow(row: CiConnectionRow, logFailure: boolean): string | null {
    if (!row.secret_ciphertext || this.encKey === undefined) return null;
    try {
      return decryptSecret(row.secret_ciphertext, this.encKey);
    } catch {
      if (logFailure) {
        this.logger.error(
          { connectionId: row.id },
          `Could not decrypt CI connection token with ${SETTINGS_ENC_KEY_VAR}. Re-enter the token in Settings to repair it.`,
        );
      }
      return null;
    }
  }

  private toSummary(row: CiConnectionRow): CiConnectionSummary {
    const kind: CiConnectionKind = row.kind === 'forgejo' ? 'forgejo' : 'bamboo';
    const decryptable = this.decryptRow(row, false) !== null;
    return {
      id: row.id,
      kind,
      label: row.label,
      baseUrl: row.base_url,
      sshHost: kind === 'forgejo' ? row.ssh_host : null,
      decryptable,
      createdAt: row.created_at,
      lastTestedAt: row.last_tested_at,
      lastError: row.last_error,
    };
  }

  private requireKey(): Buffer {
    if (this.encKey === undefined) {
      throw new CiConnectionError(
        `Set ${SETTINGS_ENC_KEY_VAR} to save CI server credentials.`,
        'encryption_unavailable',
        409,
      );
    }
    return this.encKey;
  }

  private rows(): CiConnectionRow[] {
    return this.db
      .prepare('SELECT * FROM ci_connections ORDER BY created_at ASC, label COLLATE NOCASE')
      .all() as CiConnectionRow[];
  }

  private rowById(id: string): CiConnectionRow | undefined {
    return this.db.prepare('SELECT * FROM ci_connections WHERE id = ?').get(id) as
      | CiConnectionRow
      | undefined;
  }

  private rowOrThrow(id: string): CiConnectionRow {
    const row = this.rowById(id);
    if (!row) {
      throw new CiConnectionError('No such CI connection.', 'not_found', 404);
    }
    return row;
  }
}

/**
 * Normalize a CI server base URL: must be `http://` or `https://`, must not
 * embed credentials in userinfo, and strips trailing slashes so downstream
 * path concatenation and Hub dedup (PA-261) produce canonical URLs.
 */
export function normalizeCiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CiConnectionError(
      'Base URL must be an absolute http(s) URL, e.g. https://bamboo.example.com.',
      'invalid',
      400,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CiConnectionError('Base URL must use http or https.', 'invalid', 400);
  }
  if (parsed.username || parsed.password) {
    throw new CiConnectionError(
      'Base URL must not include embedded credentials; use the Access token field instead.',
      'invalid',
      400,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new CiConnectionError('Base URL must not include query parameters or a fragment.', 'invalid', 400);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin.toLowerCase()}${normalizedPath}`;
}

/**
 * Optional alternate Git SSH hostname for Forgejo (PA-258 §1.5), e.g.
 * `git-ssh.shifamily.com` (also tolerates an optional `:port` suffix such as
 * `git-ssh.shifamily.com:2222` and stores the lowercase hostname only).
 */
export function normalizeOptionalSshHost(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('://') || trimmed.includes('/') || /\s/.test(trimmed)) {
    throw new CiConnectionError(
      'SSH host must be a bare hostname (e.g. git-ssh.example.com), without a scheme or path.',
      'invalid',
      400,
    );
  }
  // Strip an optional `:port` suffix if the user pasted `host:2222`.
  const hostOnly = trimmed.replace(/:\d+$/, '').toLowerCase();
  if (!hostOnly || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostOnly)) {
    throw new CiConnectionError(
      'SSH host must be a valid hostname (letters, digits, dots, hyphens).',
      'invalid',
      400,
    );
  }
  return hostOnly;
}

function mintConnectionId(kind: CiConnectionKind, label: string, taken: ReadonlySet<string>): string {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || kind;
  for (;;) {
    const candidate = `ci-${slug}-${crypto.randomBytes(4).toString('hex')}`;
    if (!taken.has(candidate)) return candidate;
  }
}
