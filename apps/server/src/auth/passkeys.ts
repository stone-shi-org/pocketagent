import {
  PasskeyChallengeStore,
  PasskeyService,
  type CredentialDeviceType,
  type PasskeyRepository,
  type StoredPasskey,
} from '@pocketagent/node-kit';
import type { AuthPasskeyRow, Db } from '../db/index.js';

function parseTransports(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function rowToStored(row: AuthPasskeyRow): StoredPasskey {
  const deviceType: CredentialDeviceType =
    row.device_type === 'multiDevice' ? 'multiDevice' : 'singleDevice';
  return {
    id: row.id,
    credentialId: row.credential_id,
    rpId: row.rp_id,
    publicKey: new Uint8Array(row.public_key.buffer, row.public_key.byteOffset, row.public_key.byteLength),
    counter: row.counter,
    transports: parseTransports(row.transports_json),
    deviceType,
    backedUp: row.backed_up !== 0,
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

/**
 * PA-225: SQLite persistence for backend WebAuthn passkeys (`auth_passkeys`).
 *
 * Reads fresh from SQLite on every lookup with no in-memory cache so deleting
 * a passkey takes effect on its very next login without a restart. Stores
 * public keys and metadata only — no secrets, no `secret-box`.
 */
export class ServerPasskeyRepository implements PasskeyRepository {
  constructor(private readonly db: Db) {}

  list(): StoredPasskey[] {
    const rows = this.db
      .prepare('SELECT * FROM auth_passkeys ORDER BY created_at ASC')
      .all() as AuthPasskeyRow[];
    return rows.map(rowToStored);
  }

  listByRpId(rpId: string): StoredPasskey[] {
    const rows = this.db
      .prepare('SELECT * FROM auth_passkeys WHERE rp_id = ? ORDER BY created_at ASC')
      .all(rpId) as AuthPasskeyRow[];
    return rows.map(rowToStored);
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM auth_passkeys').get() as { cnt: number };
    return row.cnt;
  }

  countByRpId(rpId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM auth_passkeys WHERE rp_id = ?')
      .get(rpId) as { cnt: number };
    return row.cnt;
  }

  findById(id: string): StoredPasskey | null {
    const row = this.db
      .prepare('SELECT * FROM auth_passkeys WHERE id = ?')
      .get(id) as AuthPasskeyRow | undefined;
    return row ? rowToStored(row) : null;
  }

  findByCredentialId(credentialId: string): StoredPasskey | null {
    const row = this.db
      .prepare('SELECT * FROM auth_passkeys WHERE credential_id = ?')
      .get(credentialId) as AuthPasskeyRow | undefined;
    return row ? rowToStored(row) : null;
  }

  insert(record: StoredPasskey): void {
    this.db
      .prepare(
        `INSERT INTO auth_passkeys (
           id, credential_id, rp_id, public_key, counter, transports_json,
           device_type, backed_up, label, created_at, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.credentialId,
        record.rpId,
        Buffer.from(record.publicKey),
        record.counter,
        JSON.stringify(record.transports),
        record.deviceType,
        record.backedUp ? 1 : 0,
        record.label,
        record.createdAt,
        record.lastUsedAt,
      );
  }

  updateUsage(id: string, counter: number, backedUp: boolean, lastUsedAt: number): void {
    this.db
      .prepare(
        `UPDATE auth_passkeys
            SET counter = ?, backed_up = ?, last_used_at = ?
          WHERE id = ?`,
      )
      .run(counter, backedUp ? 1 : 0, lastUsedAt, id);
  }

  rename(id: string, label: string): StoredPasskey | null {
    const res = this.db
      .prepare('UPDATE auth_passkeys SET label = ? WHERE id = ?')
      .run(label, id);
    if (res.changes === 0) return null;
    return this.findById(id);
  }

  delete(id: string): StoredPasskey | null {
    const existing = this.findById(id);
    if (!existing) return null;
    this.db.prepare('DELETE FROM auth_passkeys WHERE id = ?').run(id);
    return existing;
  }
}

export function createServerPasskeyService(
  db: Db,
  options?: { challengeTtlMs?: number },
): PasskeyService {
  return new PasskeyService({
    repository: new ServerPasskeyRepository(db),
    rpName: 'PocketAgent',
    challenges: new PasskeyChallengeStore(
      options?.challengeTtlMs === undefined ? undefined : { ttlMs: options.challengeTtlMs },
    ),
  });
}
