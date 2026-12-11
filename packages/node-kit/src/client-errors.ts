import crypto from 'node:crypto';

/**
 * Shared SQLite-backed store for frontend crash and unhandled error logs,
 * used identically by both `apps/server` and `apps/hub`.
 *
 * Kept free of external runtime dependencies (accepting a structural
 * `better-sqlite3`-compatible DB handle) so `packages/node-kit` stays minimal.
 */

export const CLIENT_ERRORS_DDL = `
  CREATE TABLE IF NOT EXISTS client_errors (
    id              TEXT PRIMARY KEY,
    ts              INTEGER NOT NULL,
    received_at     INTEGER NOT NULL,
    kind            TEXT NOT NULL,
    message         TEXT NOT NULL,
    name            TEXT,
    stack           TEXT,
    component_stack TEXT,
    boundary        TEXT,
    route           TEXT,
    app_version     TEXT,
    user_agent      TEXT,
    device          TEXT NOT NULL DEFAULT 'unknown',
    viewport        TEXT,
    source          TEXT,
    extra_json      TEXT,
    session_prefix  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_client_errors_received_at
    ON client_errors (received_at DESC, id DESC);
`;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type StoredClientErrorKind =
  | 'react_error'
  | 'window_error'
  | 'unhandled_rejection'
  | 'chunk_load_error';

export type StoredClientErrorDevice = 'desktop' | 'mobile' | 'unknown';

export interface StoredClientErrorInput {
  readonly ts: number;
  readonly kind: StoredClientErrorKind;
  readonly message: string;
  readonly name?: string | null | undefined;
  readonly stack?: string | null | undefined;
  readonly componentStack?: string | null | undefined;
  readonly boundary?: string | null | undefined;
  readonly route?: string | null | undefined;
  readonly appVersion?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  readonly device?: StoredClientErrorDevice | undefined;
  readonly viewport?: string | null | undefined;
  readonly source?: string | null | undefined;
  readonly extra?: Record<string, string | number | boolean | null> | undefined;
}

export interface StoredClientErrorRow {
  readonly id: string;
  readonly ts: number;
  readonly receivedAt: number;
  readonly kind: StoredClientErrorKind;
  readonly message: string;
  readonly name: string | null;
  readonly stack: string | null;
  readonly componentStack: string | null;
  readonly boundary: string | null;
  readonly route: string | null;
  readonly appVersion: string | null;
  readonly userAgent: string | null;
  readonly device: StoredClientErrorDevice;
  readonly viewport: string | null;
  readonly source: string | null;
  readonly extra: Record<string, string | number | boolean | null> | null;
  readonly sessionPrefix: string | null;
}

export interface ClientErrorStatement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface ClientErrorDbLike {
  prepare(sql: string): ClientErrorStatement;
  transaction<R>(fn: () => R): () => R;
}

export interface ClientErrorStoreOptions {
  readonly retentionDays?: number;
  readonly maxRows?: number;
  readonly now?: () => number;
}

interface RawClientErrorRow {
  id: string;
  ts: number;
  received_at: number;
  kind: StoredClientErrorKind;
  message: string;
  name: string | null;
  stack: string | null;
  component_stack: string | null;
  boundary: string | null;
  route: string | null;
  app_version: string | null;
  user_agent: string | null;
  device: StoredClientErrorDevice;
  viewport: string | null;
  source: string | null;
  extra_json: string | null;
  session_prefix: string | null;
}

function clampStr(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function parseExtraJson(
  raw: string | null,
): Record<string, string | number | boolean | null> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, string | number | boolean | null>;
  } catch {
    return null;
  }
}

function rowToRecord(row: RawClientErrorRow): StoredClientErrorRow {
  return {
    id: row.id,
    ts: row.ts,
    receivedAt: row.received_at,
    kind: row.kind,
    message: row.message,
    name: row.name,
    stack: row.stack,
    componentStack: row.component_stack,
    boundary: row.boundary,
    route: row.route,
    appVersion: row.app_version,
    userAgent: row.user_agent,
    device: row.device,
    viewport: row.viewport,
    source: row.source,
    extra: parseExtraJson(row.extra_json),
    sessionPrefix: row.session_prefix,
  };
}

export class ClientErrorStore {
  private readonly retentionDays: number;
  private readonly maxRows: number;
  private readonly now: () => number;

  constructor(
    private readonly db: ClientErrorDbLike,
    options: ClientErrorStoreOptions = {},
  ) {
    this.retentionDays = options.retentionDays ?? 30;
    this.maxRows = options.maxRows ?? 2000;
    this.now = options.now ?? Date.now;
  }

  recordBatch(
    events: readonly StoredClientErrorInput[],
    meta: {
      readonly fallbackUserAgent?: string | null;
      readonly sessionPrefix?: string | null;
    } = {},
  ): number {
    if (events.length === 0) return 0;
    const receivedAt = this.now();
    const maxTs = receivedAt + MAX_FUTURE_CLOCK_SKEW_MS;
    const insertStmt = this.db.prepare(`
      INSERT INTO client_errors (
        id, ts, received_at, kind, message, name, stack, component_stack,
        boundary, route, app_version, user_agent, device, viewport, source,
        extra_json, session_prefix
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      let count = 0;
      for (const event of events) {
        const message = clampStr(event.message, 2000);
        if (!message) continue;
        const clampedTs = Number.isFinite(event.ts)
          ? Math.max(0, Math.min(Math.trunc(event.ts), maxTs))
          : receivedAt;
        const userAgent =
          clampStr(event.userAgent, 500) ?? clampStr(meta.fallbackUserAgent, 500);
        const extraJson =
          event.extra && Object.keys(event.extra).length > 0
            ? JSON.stringify(event.extra).slice(0, 8192)
            : null;
        insertStmt.run(
          crypto.randomUUID(),
          clampedTs,
          receivedAt,
          event.kind,
          message,
          clampStr(event.name, 200),
          clampStr(event.stack, 16_000),
          clampStr(event.componentStack, 16_000),
          clampStr(event.boundary, 160),
          clampStr(event.route, 500),
          clampStr(event.appVersion, 120),
          userAgent,
          event.device ?? 'unknown',
          clampStr(event.viewport, 64),
          clampStr(event.source, 500),
          extraJson,
          clampStr(meta.sessionPrefix, 32),
        );
        count += 1;
      }
      this.pruneLocked(receivedAt);
      return count;
    });

    return tx();
  }

  list(options: {
    readonly limit?: number;
    readonly device?: StoredClientErrorDevice;
    readonly kind?: StoredClientErrorKind;
  } = {}): { errors: StoredClientErrorRow[]; total: number } {
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.device) {
      clauses.push('device = ?');
      params.push(options.device);
    }
    if (options.kind) {
      clauses.push('kind = ?');
      params.push(options.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM client_errors ${where}`)
      .get(...params) as { cnt: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM client_errors ${where} ORDER BY received_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit) as RawClientErrorRow[];
    return {
      errors: rows.map(rowToRecord),
      total: countRow?.cnt ?? rows.length,
    };
  }

  clear(): number {
    return this.db.prepare('DELETE FROM client_errors').run().changes;
  }

  private pruneLocked(nowMs: number): void {
    const cutoff = nowMs - this.retentionDays * DAY_MS;
    this.db.prepare('DELETE FROM client_errors WHERE received_at < ?').run(cutoff);
    this.db
      .prepare(
        `DELETE FROM client_errors
         WHERE rowid IN (
           SELECT rowid FROM client_errors
           ORDER BY received_at DESC, rowid DESC
           LIMIT -1 OFFSET ?
         )`,
      )
      .run(this.maxRows);
  }
}
