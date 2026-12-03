import crypto from 'node:crypto';
import {
  PAGE_WATCH_TOKEN_PREFIX_LENGTH,
  PAGE_WATCH_TOKEN_SCHEME_PREFIX,
  type PageWatchTokenSummary,
} from '@pocketagent/protocol';
import type { Db, PageWatchTokenRow } from '../db/index.js';
import { generateToken, safeTokenEqual } from './index.js';

/** An authenticated Chrome extension client, as the `/api/page-watch/*` gate sees it. */
export interface PageWatchClientIdentity {
  id: string;
  label: string;
}

export interface MintedPageWatchToken {
  id: string;
  label: string;
  token: string;
  createdAt: number;
}

export interface PageWatchPairingCode {
  code: string;
  label: string;
  expiresAt: number;
}

interface PendingPairingEntry {
  normalizedCode: string;
  label: string;
  expiresAt: number;
}

/** Default lifetime of a one-time short pairing code shown in Settings (5 minutes). */
export const PAIRING_CODE_TTL_MS = 5 * 60_000;

/** Max simultaneous pending pairing codes kept in memory to bound memory usage. */
const MAX_PENDING_PAIRING_CODES = 16;

/**
 * Unambiguous uppercase alphabet (no 0/O, 1/I/L) so operators can type or
 * copy a short pairing code from Settings into the Chrome extension cleanly.
 * 8 characters from 32 symbols = 40 bits of entropy, rate-limited to 8/min.
 */
const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * PA-215: owns `page_watch_tokens` — the fourth credential class (`pax_`).
 *
 * Mirrors `HubCredentialStore` (PA-63) and `McpTokenStore` (PA-118):
 * - **Stored as `sha256(token)` + clear display prefix.** No reveal route and
 *   no plaintext secret in SQLite; a copied `pocketagent.db` yields nothing
 *   presentable.
 * - **No expiry, no in-memory roster.** `validate` queries SQLite fresh on
 *   every request so `revoke` takes effect on the very next request with zero
 *   invalidation window and no restart.
 * - **Minted only by a cookie session via short one-time pairing code.**
 *   Settings creates a short-lived code in memory; the pinned extension
 *   exchanges it once at `POST /api/page-watch/pair/exchange` for a `pax_`
 *   token. Neither the master token nor a Hub credential can mint one.
 * - **Accepted ONLY on `/api/page-watch/*`** with the pinned extension Origin
 *   (`chrome-extension://<POCKETAGENT_EXTENSION_ID>`). A `pax_` token on any
 *   other route is a 401.
 */
export class PageWatchTokenStore {
  private readonly pendingCodes: PendingPairingEntry[] = [];

  constructor(private readonly db: Db) {}

  /**
   * Create a short-lived, single-use pairing code for Settings to display.
   * Deliberately held in memory only — a server restart invalidates any
   * unredeemed code rather than leaving pairing codes sitting on disk.
   */
  createPairingCode(label: string, now = Date.now(), ttlMs = PAIRING_CODE_TTL_MS): PageWatchPairingCode {
    this.pruneExpiredCodes(now);
    const cleanLabel = label.trim() || 'Chrome Extension';
    const raw = randomPairingChars(8);
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expiresAt = now + ttlMs;
    this.pendingCodes.push({ normalizedCode: raw, label: cleanLabel, expiresAt });
    while (this.pendingCodes.length > MAX_PENDING_PAIRING_CODES) {
      this.pendingCodes.shift();
    }
    return { code: formatted, label: cleanLabel, expiresAt };
  }

  /**
   * Redeem a short pairing code once and mint a `pax_` token.
   * Always scans every active entry with constant-time comparison and removes
   * the matched code before returning so replay is impossible.
   */
  exchangePairingCode(
    candidateCode: string,
    ip?: string,
    labelOverride?: string,
    now = Date.now(),
  ): { minted: MintedPageWatchToken; client: PageWatchTokenSummary } | null {
    this.pruneExpiredCodes(now);
    const normalized = normalizePairingCode(candidateCode);
    if (normalized.length < 4) return null;

    let matchIndex = -1;
    for (let i = 0; i < this.pendingCodes.length; i++) {
      const entry = this.pendingCodes[i]!;
      if (safeTokenEqual(entry.normalizedCode, normalized)) {
        matchIndex = i;
      }
    }
    if (matchIndex === -1) return null;

    const [matched] = this.pendingCodes.splice(matchIndex, 1);
    if (!matched || matched.expiresAt <= now) return null;

    const finalLabel = labelOverride?.trim() || matched.label;
    const minted = this.mint(finalLabel, now, ip);
    const client = this.summary(minted.id);
    if (!client) throw new Error('Just-minted page watch token could not be read back.');
    return { minted, client };
  }

  mint(label: string, now = Date.now(), initialIp?: string): MintedPageWatchToken {
    const id = crypto.randomUUID();
    const token = `${PAGE_WATCH_TOKEN_SCHEME_PREFIX}${generateToken(32)}`;
    const cleanLabel = label.trim() || 'Chrome Extension';
    this.db
      .prepare(
        `INSERT INTO page_watch_tokens
           (id, label, token_sha256, token_prefix, created_at, last_seen_at, last_seen_ip)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        cleanLabel,
        digest(token),
        token.slice(0, PAGE_WATCH_TOKEN_PREFIX_LENGTH),
        now,
        initialIp ? now : null,
        initialIp?.slice(0, 64) ?? null,
      );
    return { id, label: cleanLabel, token, createdAt: now };
  }

  /**
   * Resolve a presented `pax_` bearer token fresh from SQLite, or `null`.
   * Looked up by sha256 digest so finding a row already requires a preimage.
   */
  validate(token: string | null | undefined, ip?: string, now = Date.now()): PageWatchClientIdentity | null {
    if (!token || !token.startsWith(PAGE_WATCH_TOKEN_SCHEME_PREFIX)) return null;
    const row = this.db
      .prepare('SELECT * FROM page_watch_tokens WHERE token_sha256 = ?')
      .get(digest(token)) as PageWatchTokenRow | undefined;
    if (!row) return null;
    if (row.last_seen_at === null || now - row.last_seen_at > 60_000) {
      this.db
        .prepare('UPDATE page_watch_tokens SET last_seen_at = ?, last_seen_ip = ? WHERE id = ?')
        .run(now, ip?.slice(0, 64) ?? null, row.id);
    }
    return { id: row.id, label: row.label };
  }

  list(): PageWatchTokenSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM page_watch_tokens ORDER BY created_at DESC')
      .all() as PageWatchTokenRow[];
    return rows.map(summaryOf);
  }

  summary(id: string): PageWatchTokenSummary | null {
    const row = this.db.prepare('SELECT * FROM page_watch_tokens WHERE id = ?').get(id) as
      | PageWatchTokenRow
      | undefined;
    return row ? summaryOf(row) : null;
  }

  /** True when a row was removed. The next request using that token 401s immediately. */
  revoke(id: string): boolean {
    return this.db.prepare('DELETE FROM page_watch_tokens WHERE id = ?').run(id).changes > 0;
  }

  private pruneExpiredCodes(now: number): void {
    for (let i = this.pendingCodes.length - 1; i >= 0; i--) {
      if (this.pendingCodes[i]!.expiresAt <= now) {
        this.pendingCodes.splice(i, 1);
      }
    }
  }
}

function summaryOf(row: PageWatchTokenRow): PageWatchTokenSummary {
  return {
    id: row.id,
    label: row.label,
    tokenPrefix: row.token_prefix,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    lastSeenIp: row.last_seen_ip,
  };
}

function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function randomPairingChars(length: number): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length]!;
  }
  return out;
}

function digest(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}
