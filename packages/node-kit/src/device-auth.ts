import crypto from 'node:crypto';
import { generateToken, safeTokenEqual } from './tokens.js';

/**
 * PA-224: Device approval ("sign in with another device") store and safe
 * session identifier helpers shared by `apps/server` and `apps/hub`.
 *
 * Modelled on `PageWatchTokenStore` pairing codes (PA-215) and
 * `PasskeyChallengeStore` (PA-225):
 * - Purely in-memory: every pending or uncollected approval disappears on restart.
 * - Single-use: approving wipes the user code immediately so it cannot be
 *   looked up or approved a second time; polling after approval deletes the
 *   entry before returning so the device secret cannot mint a second session.
 * - Decoupled proof: the short `XXXX-XXXX` user code alone grants nothing;
 *   only the browser holding the 256-bit `deviceSecret` (stored here only as
 *   its SHA-256 digest) can poll and receive the session cookie.
 * - No timeout decays into approval: expired entries are pruned and rejected.
 * - Bounded memory: capped at `maxPending` active entries; once full, new
 *   requests are rejected (`too_many_pending`) rather than silently evicting
 *   a legitimate operator's pending code.
 */

/** Default lifetime of a pending device sign-in code (5 minutes). */
export const DEVICE_AUTH_TTL_MS = 5 * 60_000;

/** Suggested browser poll cadence while waiting for approval. */
export const DEVICE_AUTH_POLL_INTERVAL_MS = 2_000;

/** Maximum simultaneous pending/uncollected device sign-in requests in memory. */
export const DEVICE_AUTH_MAX_PENDING = 16;

/** Opaque public session id length (hex chars of SHA-256). */
export const AUTH_SESSION_PUBLIC_ID_LENGTH = 24;

/** Prefix length used in Settings and audit log correlation. */
export const AUTH_SESSION_PREFIX_LENGTH = 12;

/**
 * Unambiguous uppercase alphabet (omits 0/O and 1/I/L) for human typing across
 * devices. 8 symbols chosen uniformly via `crypto.randomInt` yields ~39.6 bits
 * of entropy — rate-limited to 8/min on lookup/approve, and never sufficient
 * without the 256-bit `deviceSecret`.
 */
const DEVICE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DEVICE_CODE_LENGTH = 8;

export interface DeviceApprovalStoreOptions {
  ttlMs?: number;
  maxPending?: number;
  pollIntervalMs?: number;
}

export type DeviceApprovalStartResult =
  | {
      ok: true;
      userCode: string;
      deviceSecret: string;
      createdAt: number;
      expiresAt: number;
      pollIntervalMs: number;
    }
  | {
      ok: false;
      reason: 'too_many_pending';
    };

export interface DeviceApprovalPreview {
  userCode: string;
  userAgent: string | null;
  ip: string;
  createdAt: number;
  expiresAt: number;
}

export interface DeviceApprovalApproved {
  userAgent: string | null;
  ip: string;
  createdAt: number;
  expiresAt: number;
}

export type DeviceApprovalPollResult =
  | { status: 'pending'; expiresAt: number }
  | {
      status: 'approved';
      userAgent: string | null;
      ip: string;
      approvedBySessionIdPrefix: string | null;
    }
  | { status: 'denied' }
  | { status: 'expired' };

interface DeviceApprovalEntry {
  /** Normalized 8-char code while pending; wiped to `''` once approved or denied. */
  normalizedCode: string;
  userCode: string;
  /** SHA-256 hex digest of the initiating browser's `deviceSecret` (raw secret is never retained). */
  secretHash: string;
  ip: string;
  userAgent: string | null;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'denied';
  approvedBySessionIdPrefix: string | null;
}

/**
 * Derive a non-reversible opaque session identifier from the raw cookie value
 * (`auth_sessions.id` / `hub_sessions.id`).
 *
 * Listing active login sessions must NEVER expose the raw session cookie value
 * — doing so would defeat `HttpOnly` and let a read of `/api/auth/sessions`
 * hijack every other signed-in browser.
 */
export function sessionPublicId(rawSessionId: string): string {
  return crypto
    .createHash('sha256')
    .update(`pa-session-id:${rawSessionId}`, 'utf8')
    .digest('hex')
    .slice(0, AUTH_SESSION_PUBLIC_ID_LENGTH);
}

/** Short non-reversible session prefix for UI rows and audit log lines. */
export function sessionIdPrefix(rawSessionId: string): string {
  return sessionPublicId(rawSessionId).slice(0, AUTH_SESSION_PREFIX_LENGTH);
}

export function normalizeDeviceCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatDeviceCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

export class DeviceApprovalStore {
  private readonly entries: DeviceApprovalEntry[] = [];
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly pollIntervalMs: number;

  constructor(options: DeviceApprovalStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEVICE_AUTH_TTL_MS;
    this.maxPending = options.maxPending ?? DEVICE_AUTH_MAX_PENDING;
    this.pollIntervalMs = options.pollIntervalMs ?? DEVICE_AUTH_POLL_INTERVAL_MS;
  }

  get size(): number {
    return this.entries.length;
  }

  start(input: { ip: string; userAgent: string | null; now?: number }): DeviceApprovalStartResult {
    const now = input.now ?? Date.now();
    this.pruneExpired(now);

    if (this.entries.length >= this.maxPending) {
      return { ok: false, reason: 'too_many_pending' };
    }

    const normalizedCode = this.generateUniqueCode();
    const userCode = formatDeviceCode(normalizedCode);
    const deviceSecret = generateToken(32);
    const expiresAt = now + this.ttlMs;

    this.entries.push({
      normalizedCode,
      userCode,
      secretHash: sha256Hex(deviceSecret),
      ip: input.ip.slice(0, 64),
      userAgent: input.userAgent?.slice(0, 256) ?? null,
      createdAt: now,
      expiresAt,
      status: 'pending',
      approvedBySessionIdPrefix: null,
    });

    return {
      ok: true,
      userCode,
      deviceSecret,
      createdAt: now,
      expiresAt,
      pollIntervalMs: this.pollIntervalMs,
    };
  }

  /**
   * Look up a pending request by user code so the logged-in operator can review
   * the requesting device's user agent, IP, and timestamp before approving.
   */
  lookup(candidateCode: string, now = Date.now()): DeviceApprovalPreview | null {
    this.pruneExpired(now);
    const index = this.findPendingIndexByCode(candidateCode, now);
    if (index === -1) return null;
    const entry = this.entries[index]!;
    return {
      userCode: entry.userCode,
      userAgent: entry.userAgent,
      ip: entry.ip,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  /**
   * Approve a pending request. Immediately wipes `normalizedCode` so the code
   * is single-use and cannot be looked up or approved a second time.
   */
  approve(
    candidateCode: string,
    approverSessionIdPrefix: string,
    now = Date.now(),
  ): DeviceApprovalApproved | null {
    this.pruneExpired(now);
    const index = this.findPendingIndexByCode(candidateCode, now);
    if (index === -1) return null;
    const entry = this.entries[index]!;
    entry.status = 'approved';
    entry.normalizedCode = '';
    entry.approvedBySessionIdPrefix = approverSessionIdPrefix;
    return {
      userAgent: entry.userAgent,
      ip: entry.ip,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  /**
   * Explicitly deny a pending request (e.g. operator saw an unexpected IP or
   * user agent in the preview). Wipes the user code so it cannot be approved
   * later, and lets the polling browser stop immediately on its next poll.
   */
  deny(candidateCode: string, now = Date.now()): { userAgent: string | null; ip: string } | null {
    this.pruneExpired(now);
    const index = this.findPendingIndexByCode(candidateCode, now);
    if (index === -1) return null;
    const entry = this.entries[index]!;
    entry.status = 'denied';
    entry.normalizedCode = '';
    return { userAgent: entry.userAgent, ip: entry.ip };
  }

  /**
   * Poll with the initiating browser's `deviceSecret`.
   *
   * When approved (or denied), the entry is removed BEFORE returning so a
   * device secret can mint at most one session cookie, ever.
   */
  poll(deviceSecret: string, now = Date.now()): DeviceApprovalPollResult {
    this.pruneExpired(now);
    if (deviceSecret.length < 16) return { status: 'expired' };

    const candidateHash = sha256Hex(deviceSecret);
    let matchIndex = -1;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if (safeTokenEqual(entry.secretHash, candidateHash)) {
        matchIndex = i;
      }
    }
    if (matchIndex === -1) return { status: 'expired' };

    const entry = this.entries[matchIndex]!;
    if (entry.expiresAt <= now) {
      this.entries.splice(matchIndex, 1);
      return { status: 'expired' };
    }

    if (entry.status === 'pending') {
      return { status: 'pending', expiresAt: entry.expiresAt };
    }

    // Terminal state (`approved` or `denied`): consume once and remove.
    this.entries.splice(matchIndex, 1);
    if (entry.status === 'denied') {
      return { status: 'denied' };
    }
    return {
      status: 'approved',
      userAgent: entry.userAgent,
      ip: entry.ip,
      approvedBySessionIdPrefix: entry.approvedBySessionIdPrefix,
    };
  }

  private findPendingIndexByCode(candidateCode: string, now: number): number {
    const normalized = normalizeDeviceCode(candidateCode);
    if (normalized.length !== DEVICE_CODE_LENGTH) return -1;

    let matchIndex = -1;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if (
        entry.status === 'pending' &&
        entry.normalizedCode.length === DEVICE_CODE_LENGTH &&
        entry.expiresAt > now &&
        safeTokenEqual(entry.normalizedCode, normalized)
      ) {
        matchIndex = i;
      }
    }
    return matchIndex;
  }

  private generateUniqueCode(): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      let out = '';
      for (let i = 0; i < DEVICE_CODE_LENGTH; i++) {
        out += DEVICE_CODE_ALPHABET[crypto.randomInt(0, DEVICE_CODE_ALPHABET.length)]!;
      }
      const collides = this.entries.some((entry) => entry.normalizedCode === out);
      if (!collides) return out;
    }
    // 31^8 > 8.5e11 with at most 16 entries; collision after 16 retries is impossible in practice.
    let fallback = '';
    for (let i = 0; i < DEVICE_CODE_LENGTH; i++) {
      fallback += DEVICE_CODE_ALPHABET[crypto.randomInt(0, DEVICE_CODE_ALPHABET.length)]!;
    }
    return fallback;
  }

  private pruneExpired(now: number): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.expiresAt <= now) {
        this.entries.splice(i, 1);
      }
    }
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}
