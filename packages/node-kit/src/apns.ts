import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';

/**
 * PA-337: Shared native APNs push registration store, ES256 JWT token signing,
 * privacy-preserving payload builder, and dual-mode delivery (direct HTTP/2 to
 * Apple APNs or stateless HTTPS relay) shared by `apps/server` and `apps/hub`.
 *
 * Security & privacy invariants:
 * - APNs `.p8` keys are strictly boot-time configuration (never read from the DB,
 *   never bundled in the repo or Docker images, never exposed via settings/API).
 * - APNs alerts carry ONLY fixed generic titles/bodies ("Approval needed",
 *   "Turn complete", "Build failed", etc.) and opaque routing metadata
 *   (`url`, `hostId`, `sessionId`, `approvalId`, `kind`) — never shell commands,
 *   diffs, prompts, session titles, branch names, or file paths.
 * - Full device tokens, JWTs, and private keys are never logged.
 */

export const DEFAULT_APNS_BUNDLE_ID = 'com.shifamily.pocketagent';
export const APNS_APPROVAL_CATEGORY = 'APPROVAL_CATEGORY';
export const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com:443';
export const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com:443';

/** Refresh cached APNs provider JWT after 50 minutes (Apple validity window is 60 min; min refresh interval is 20 min). */
export const APNS_TOKEN_REFRESH_MS = 50 * 60 * 1000;
const APNS_REQUEST_TIMEOUT_MS = 10_000;
const APNS_EXPIRATION_SECONDS = 600;

const APPLE_TEN_CHAR_ID_RE = /^[A-Za-z0-9]{10}$/;
const BUNDLE_ID_RE = /^[A-Za-z0-9.-]{1,255}$/;
const DEVICE_TOKEN_RE = /^[0-9a-fA-F]{32,512}$/;
const OPAQUE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_COLLAPSE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const SAFE_URL_RE =
  /^\/(?:#\/(?:(?:h\/[A-Za-z0-9._~%-]+)(?:\/(?:(?:s|planner|browser)\/[A-Za-z0-9._~%-]+|agents|hub\/agents))?\/?|(?:s|planner|browser)\/[A-Za-z0-9._~%-]+|agents|hub\/agents)?)?$/;

export const NATIVE_PUSH_DEVICES_DDL = `
  CREATE TABLE IF NOT EXISTS native_push_devices (
    platform          TEXT NOT NULL,
    device_token      TEXT NOT NULL,
    environment       TEXT NOT NULL,
    bundle_id         TEXT NOT NULL,
    relay_url         TEXT,
    session_public_id TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    PRIMARY KEY (platform, device_token)
  );
  CREATE INDEX IF NOT EXISTS idx_native_push_devices_session
    ON native_push_devices (session_public_id);
`;

export type ApnsPlatform = 'ios';
export type ApnsEnvironment = 'sandbox' | 'production';
export type ApnsDeliveryMode = 'disabled' | 'direct' | 'relay';
export type ApnsPushKind =
  | 'approval'
  | 'turn-complete'
  | 'idle'
  | 'build-failed'
  | 'build-passed'
  | 'browser-help'
  | 'info';

export interface ApnsDirectConfig {
  readonly keyPath: string;
  readonly keyId: string;
  readonly teamId: string;
  readonly bundleId: string;
}

export interface ApnsConfig {
  readonly direct: ApnsDirectConfig | null;
  readonly relayUrl: string | null;
  readonly bundleId: string;
}

export class ApnsConfigError extends Error {
  override readonly name = 'ApnsConfigError';
}

export interface NativePushStatement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface NativePushDbLike {
  prepare(sql: string): NativePushStatement;
}

export interface NativePushDeviceRecord {
  readonly platform: ApnsPlatform;
  readonly deviceToken: string;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly relayUrl: string | null;
  readonly sessionPublicId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NativePushRegisterInput {
  readonly platform: ApnsPlatform;
  readonly deviceToken: string;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly relayUrl?: string | undefined;
}

export interface NativePushEventInput {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly tag?: string | undefined;
  readonly kind?: ApnsPushKind | undefined;
  readonly approvalId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly hostId?: string | undefined;
}

export interface NativePushSendContext {
  readonly hostId?: string | undefined;
}

export interface ApnsWirePayload {
  readonly aps: {
    readonly alert: {
      readonly title: string;
      readonly body: string;
    };
    readonly sound: string;
    readonly category?: string;
    readonly 'thread-id'?: string;
    readonly 'interruption-level': 'passive' | 'active' | 'time-sensitive';
  };
  readonly url: string;
  readonly kind: ApnsPushKind;
  readonly hostId?: string;
  readonly sessionId?: string;
  readonly approvalId?: string;
}

export interface BuiltApnsNotification {
  readonly kind: ApnsPushKind;
  readonly priority: 5 | 10;
  readonly pushType: 'alert';
  readonly collapseId?: string;
  readonly payload: ApnsWirePayload;
}

export interface ApnsHttp2Request {
  readonly origin: string;
  readonly environment: ApnsEnvironment;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface ApnsDeliveryResult {
  readonly status: number;
  readonly reason?: string;
}

export type ApnsHttp2SendFn = (request: ApnsHttp2Request) => Promise<ApnsDeliveryResult>;

export interface NativePushLogger {
  warn: (obj: object, msg?: string) => void;
  info: (obj: object, msg?: string) => void;
}

export interface NativePushServiceOptions {
  readonly logger?: NativePushLogger;
  /** Injectable HTTP/2 sender for tests (replaces real `node:http2` calls to Apple). */
  readonly apnsHttp2Send?: ApnsHttp2SendFn;
  /** Injectable `fetch` for stateless relay delivery tests. */
  readonly fetchImpl?: typeof fetch;
  /** Injectable PEM private key string (test seam avoiding on-disk `.p8` fixtures). */
  readonly privateKeyPem?: string;
  /** Injectable clock for deterministic JWT caching and pruning tests. */
  readonly now?: () => number;
}

export interface NativePushStatusSnapshot {
  readonly enabled: boolean;
  readonly mode: ApnsDeliveryMode;
  readonly devices: number;
}

export function normalizeDeviceToken(raw: string): string {
  return raw.trim().toLowerCase();
}

export function deviceTokenPrefix(raw: string): string {
  return normalizeDeviceToken(raw).slice(0, 8);
}

/**
 * Parse boot-time APNs environment variables.
 *
 * Server passes `prefix = 'POCKETAGENT_APNS_'`; Hub passes `prefix = 'POCKETAGENT_HUB_APNS_'`.
 * Returns `null` when neither direct APNs nor a relay URL is configured.
 * Throws `ApnsConfigError` on partial or malformed configuration so a typo fails
 * loudly at boot rather than silently disabling notifications.
 */
export function parseApnsEnvConfig(
  env: Record<string, string | undefined>,
  prefix: 'POCKETAGENT_APNS_' | 'POCKETAGENT_HUB_APNS_',
): ApnsConfig | null {
  const keyPath = env[`${prefix}KEY_PATH`]?.trim() ?? '';
  const keyId = env[`${prefix}KEY_ID`]?.trim() ?? '';
  const teamId = env[`${prefix}TEAM_ID`]?.trim() ?? '';
  const bundleIdRaw = env[`${prefix}BUNDLE_ID`]?.trim() ?? '';
  const relayUrlRaw = env[`${prefix}RELAY_URL`]?.trim() ?? '';

  const bundleId = bundleIdRaw || DEFAULT_APNS_BUNDLE_ID;
  if (!BUNDLE_ID_RE.test(bundleId)) {
    throw new ApnsConfigError(
      `${prefix}BUNDLE_ID must be a valid reverse-DNS bundle identifier, got ${JSON.stringify(bundleIdRaw)}.`,
    );
  }

  let direct: ApnsDirectConfig | null = null;
  const hasAnyDirect = keyPath !== '' || keyId !== '' || teamId !== '';
  if (hasAnyDirect) {
    const missing: string[] = [];
    if (!keyPath) missing.push(`${prefix}KEY_PATH`);
    if (!keyId) missing.push(`${prefix}KEY_ID`);
    if (!teamId) missing.push(`${prefix}TEAM_ID`);
    if (missing.length > 0) {
      throw new ApnsConfigError(
        `Direct APNs configuration is incomplete; missing ${missing.join(', ')}.`,
      );
    }
    if (!APPLE_TEN_CHAR_ID_RE.test(keyId)) {
      throw new ApnsConfigError(
        `${prefix}KEY_ID must be a 10-character alphanumeric Apple APNs Key ID.`,
      );
    }
    if (!APPLE_TEN_CHAR_ID_RE.test(teamId)) {
      throw new ApnsConfigError(
        `${prefix}TEAM_ID must be a 10-character alphanumeric Apple Developer Team ID.`,
      );
    }
    direct = {
      keyPath: path.resolve(keyPath),
      keyId,
      teamId,
      bundleId,
    };
  }

  let relayUrl: string | null = null;
  if (relayUrlRaw !== '') {
    let parsed: URL;
    try {
      parsed = new URL(relayUrlRaw);
    } catch {
      throw new ApnsConfigError(
        `${prefix}RELAY_URL must be a valid https:// URL, got ${JSON.stringify(relayUrlRaw)}.`,
      );
    }
    if (parsed.protocol !== 'https:') {
      throw new ApnsConfigError(`${prefix}RELAY_URL must use the https:// scheme.`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new ApnsConfigError(`${prefix}RELAY_URL must not embed username/password credentials.`);
    }
    relayUrl = parsed.toString();
  }

  if (direct === null && relayUrl === null) {
    return null;
  }

  return { direct, relayUrl, bundleId };
}

/**
 * Load and validate an Apple APNs `.p8` (PKCS#8 EC P-256 / prime256v1) private key.
 * Never embeds PEM contents in thrown errors.
 */
export function loadApnsPrivateKeyFromPem(pem: string): crypto.KeyObject {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey(pem);
  } catch {
    throw new ApnsConfigError('APNs private key could not be parsed as a PEM/PKCS#8 EC key.');
  }
  if (
    key.type !== 'private' ||
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new ApnsConfigError('APNs private key must be an EC P-256 (prime256v1) private key.');
  }
  return key;
}

export function loadApnsPrivateKeyFromFile(keyPath: string): crypto.KeyObject {
  let pem: string;
  try {
    pem = fs.readFileSync(keyPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'ERR';
    throw new ApnsConfigError(`Could not read APNs .p8 private key file (${code}): ${keyPath}`);
  }
  return loadApnsPrivateKeyFromPem(pem);
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

/**
 * Signs and caches ES256 provider JWTs for Apple APNs HTTP/2 authentication.
 *
 * Uses raw IEEE P1363 `(r || s)` encoding (64 bytes) as required by RFC 7518
 * and Apple's APNs provider authentication token specification.
 */
export class ApnsTokenProvider {
  private cachedToken: string | null = null;
  private cachedIssuedAtMs = 0;

  constructor(
    private readonly keyId: string,
    private readonly teamId: string,
    private readonly privateKey: crypto.KeyObject,
    private readonly now: () => number = Date.now,
    private readonly refreshMs: number = APNS_TOKEN_REFRESH_MS,
  ) {}

  getToken(): string {
    const nowMs = this.now();
    if (this.cachedToken !== null && nowMs - this.cachedIssuedAtMs < this.refreshMs) {
      return this.cachedToken;
    }
    const header = base64UrlEncode(JSON.stringify({ alg: 'ES256', kid: this.keyId }));
    const claims = base64UrlEncode(
      JSON.stringify({ iss: this.teamId, iat: Math.floor(nowMs / 1000) }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: this.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const token = `${signingInput}.${base64UrlEncode(signature)}`;
    this.cachedToken = token;
    this.cachedIssuedAtMs = nowMs;
    return token;
  }

  invalidate(): void {
    this.cachedToken = null;
    this.cachedIssuedAtMs = 0;
  }
}

const GENERIC_ALERTS: Record<ApnsPushKind, { readonly title: string; readonly body: string }> = {
  approval: {
    title: 'Approval needed',
    body: 'Open PocketAgent to allow or deny.',
  },
  'turn-complete': {
    title: 'Turn complete',
    body: 'Your agent is ready for the next prompt.',
  },
  idle: {
    title: 'Session idle',
    body: 'A session is waiting for your input.',
  },
  'build-failed': {
    title: 'Build failed',
    body: 'A watched CI build failed.',
  },
  'build-passed': {
    title: 'Build passed',
    body: 'A watched CI build passed.',
  },
  'browser-help': {
    title: 'Browser help needed',
    body: 'A session needs your help in its browser.',
  },
  info: {
    title: 'PocketAgent',
    body: 'You have a new notification.',
  },
};

function hasTagPrefix(tag: string | undefined, prefix: string): boolean {
  if (!tag) return false;
  return tag.startsWith(prefix) || tag.includes(`-${prefix}`);
}

/**
 * Classifies a push event into a closed `ApnsPushKind`. Reads `tag` and `title`
 * strictly to pick a closed enum label — never copies characters into output.
 */
export function classifyApnsPushKind(input: NativePushEventInput): ApnsPushKind {
  if (input.kind && Object.prototype.hasOwnProperty.call(GENERIC_ALERTS, input.kind)) {
    return input.kind;
  }
  const tag = input.tag;
  const lowerTitle = input.title.toLowerCase();

  if (hasTagPrefix(tag, 'approval-')) return 'approval';
  if (hasTagPrefix(tag, 'browser-help-')) return 'browser-help';
  if (hasTagPrefix(tag, 'turn-complete-')) return 'turn-complete';
  if (hasTagPrefix(tag, 'idle-')) return 'idle';
  if (hasTagPrefix(tag, 'ci-')) {
    return lowerTitle.includes('passed') ? 'build-passed' : 'build-failed';
  }

  if (lowerTitle.includes('approval')) return 'approval';
  if (lowerTitle.includes('browser')) return 'browser-help';
  if (lowerTitle.includes('turn complete')) return 'turn-complete';
  if (lowerTitle.includes('session idle') || lowerTitle.includes('idle')) return 'idle';
  if (lowerTitle.includes('build failed')) return 'build-failed';
  if (lowerTitle.includes('build passed')) return 'build-passed';
  return 'info';
}

/**
 * Restricts the APNs `url` metadata to known opaque PocketAgent hash route shapes
 * (no schemes, no query strings, no traversal, no file/note paths).
 */
export function sanitizeApnsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '/';
  const normalized = trimmed.startsWith('#/') ? `/${trimmed}` : trimmed;
  if (!SAFE_URL_RE.test(normalized)) return '/';
  const lower = normalized.toLowerCase();
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c')) return '/';
  const segments = normalized.split('/');
  if (segments.some((s) => s === '..' || s === '.')) return '/';
  return normalized;
}

function sanitizeOpaqueId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!OPAQUE_ID_RE.test(trimmed)) return undefined;
  if (trimmed === '.' || trimmed === '..') return undefined;
  return trimmed;
}

function extractRouteIds(sanitizedUrl: string): { hostId?: string; sessionId?: string } {
  const match =
    /^\/#\/(?:h\/([^/]+)\/)?(?:(s|planner)\/([^/]+))?/.exec(sanitizedUrl);
  if (!match) return {};
  const rawHost = match[1];
  const rawSession = match[3];
  const decode = (v: string | undefined): string | undefined => {
    if (!v) return undefined;
    try {
      return sanitizeOpaqueId(decodeURIComponent(v));
    } catch {
      return undefined;
    }
  };
  const hostId = decode(rawHost);
  const sessionId = decode(rawSession);
  return {
    ...(hostId ? { hostId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function sanitizeCollapseId(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  if (SAFE_COLLAPSE_ID_RE.test(tag)) return tag;
  return crypto.createHash('sha256').update(tag).digest('hex').slice(0, 32);
}

/**
 * Builds a strictly privacy-preserving APNs alert envelope.
 *
 * `input.title` and `input.body` are NEVER copied into the returned object;
 * only fixed generic text from `GENERIC_ALERTS` and opaque routing metadata leave
 * the host.
 */
export function buildApnsNotification(
  input: NativePushEventInput,
  context: NativePushSendContext = {},
): BuiltApnsNotification {
  const kind = classifyApnsPushKind(input);
  const alert = GENERIC_ALERTS[kind];
  const url = sanitizeApnsUrl(input.url);
  const routeIds = extractRouteIds(url);
  const hostId = sanitizeOpaqueId(context.hostId) ?? sanitizeOpaqueId(input.hostId) ?? routeIds.hostId;
  const sessionId = sanitizeOpaqueId(input.sessionId) ?? routeIds.sessionId;
  const approvalId = sanitizeOpaqueId(input.approvalId);
  const isApproval = kind === 'approval';
  const collapseId = sanitizeCollapseId(input.tag);

  const threadId = hostId && sessionId ? `${hostId}:${sessionId}` : sessionId ?? hostId;

  const payload: ApnsWirePayload = {
    aps: {
      alert: { title: alert.title, body: alert.body },
      sound: 'default',
      ...(isApproval ? { category: APNS_APPROVAL_CATEGORY } : {}),
      ...(threadId && threadId.length <= 128 ? { 'thread-id': threadId } : {}),
      'interruption-level': isApproval ? 'time-sensitive' : 'active',
    },
    url,
    kind,
    ...(hostId ? { hostId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(approvalId ? { approvalId } : {}),
  };

  return {
    kind,
    priority: isApproval || kind === 'browser-help' ? 10 : 5,
    pushType: 'alert',
    ...(collapseId ? { collapseId } : {}),
    payload,
  };
}

export function shouldPruneApnsDevice(status: number, reason?: string): boolean {
  if (status === 410) return true;
  if (
    status === 400 &&
    (reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic' || reason === 'Unregistered')
  ) {
    return true;
  }
  return false;
}

class PooledApnsHttp2Client {
  private readonly sessions = new Map<ApnsEnvironment, http2.ClientHttp2Session>();
  private closed = false;

  async send(req: ApnsHttp2Request): Promise<ApnsDeliveryResult> {
    if (this.closed) {
      throw new Error('APNs HTTP/2 client is closed.');
    }
    const session = this.sessionFor(req.environment, req.origin);
    return new Promise<ApnsDeliveryResult>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const stream = session.request({
        ':method': 'POST',
        ':path': req.path,
        ...req.headers,
      });

      const timer = setTimeout(() => {
        try {
          stream.close(http2.constants.NGHTTP2_CANCEL);
        } catch {
          /* best effort */
        }
        finish(() => reject(new Error('APNs HTTP/2 request timed out.')));
      }, APNS_REQUEST_TIMEOUT_MS);
      timer.unref?.();

      let status = 0;
      const chunks: Buffer[] = [];

      stream.on('response', (headers) => {
        const rawStatus = headers[':status'];
        status = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus ?? 0);
      });
      stream.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      });
      stream.on('error', (err) => {
        finish(() => reject(err));
      });
      stream.on('end', () => {
        let reason: string | undefined;
        if (chunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              reason?: unknown;
            };
            if (typeof parsed.reason === 'string') reason = parsed.reason;
          } catch {
            /* ignore non-JSON body */
          }
        }
        finish(() => resolve({ status, ...(reason ? { reason } : {}) }));
      });

      stream.end(req.body);
    });
  }

  close(): void {
    this.closed = true;
    for (const session of this.sessions.values()) {
      try {
        session.close();
      } catch {
        /* best effort */
      }
    }
    this.sessions.clear();
  }

  private sessionFor(environment: ApnsEnvironment, origin: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(environment);
    if (existing && !existing.closed && !existing.destroyed) {
      return existing;
    }
    const session = http2.connect(origin);
    session.unref?.();
    const drop = (): void => {
      if (this.sessions.get(environment) === session) {
        this.sessions.delete(environment);
      }
    };
    session.on('close', drop);
    session.on('goaway', drop);
    session.on('error', drop);
    this.sessions.set(environment, session);
    return session;
  }
}

interface RawNativePushDeviceRow {
  platform: ApnsPlatform;
  device_token: string;
  environment: ApnsEnvironment;
  bundle_id: string;
  relay_url: string | null;
  session_public_id: string | null;
  created_at: number;
  updated_at: number;
}

function rowToRecord(row: RawNativePushDeviceRow): NativePushDeviceRecord {
  return {
    platform: row.platform,
    deviceToken: row.device_token,
    environment: row.environment,
    bundleId: row.bundle_id,
    relayUrl: row.relay_url,
    sessionPublicId: row.session_public_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class NativePushService {
  private readonly logger: NativePushLogger | undefined;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly customHttp2Send: ApnsHttp2SendFn | undefined;
  private readonly http2Client: PooledApnsHttp2Client | null;
  private readonly tokenProvider: ApnsTokenProvider | null;

  constructor(
    private readonly db: NativePushDbLike,
    private readonly config: ApnsConfig | null,
    options: NativePushServiceOptions = {},
  ) {
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.customHttp2Send = options.apnsHttp2Send;
    this.http2Client = config?.direct && !options.apnsHttp2Send ? new PooledApnsHttp2Client() : null;

    if (config?.direct) {
      const privateKey =
        options.privateKeyPem !== undefined
          ? loadApnsPrivateKeyFromPem(options.privateKeyPem)
          : loadApnsPrivateKeyFromFile(config.direct.keyPath);
      this.tokenProvider = new ApnsTokenProvider(
        config.direct.keyId,
        config.direct.teamId,
        privateKey,
        this.now,
      );
    } else {
      this.tokenProvider = null;
    }
  }

  mode(): ApnsDeliveryMode {
    if (this.config?.direct && this.tokenProvider) return 'direct';
    if (this.config?.relayUrl) return 'relay';
    if (this.hasDeviceRelayUrl()) return 'relay';
    return 'disabled';
  }

  isEnabled(): boolean {
    return this.mode() !== 'disabled';
  }

  status(): NativePushStatusSnapshot {
    const mode = this.mode();
    return {
      enabled: mode !== 'disabled',
      mode,
      devices: this.count(),
    };
  }

  register(
    input: NativePushRegisterInput,
    meta: { readonly sessionPublicId?: string | null } = {},
  ): NativePushDeviceRecord {
    const token = normalizeDeviceToken(input.deviceToken);
    if (!DEVICE_TOKEN_RE.test(token)) {
      throw new Error('Invalid APNs device token.');
    }
    const nowMs = this.now();
    const relayUrl = input.relayUrl?.trim() || null;
    const sessionPublicId = meta.sessionPublicId ?? null;

    this.db
      .prepare(
        `INSERT INTO native_push_devices (
           platform, device_token, environment, bundle_id, relay_url,
           session_public_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, device_token) DO UPDATE SET
           environment = excluded.environment,
           bundle_id = excluded.bundle_id,
           relay_url = excluded.relay_url,
           session_public_id = excluded.session_public_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.platform,
        token,
        input.environment,
        input.bundleId,
        relayUrl,
        sessionPublicId,
        nowMs,
        nowMs,
      );

    return this.get(input.platform, token)!;
  }

  get(platform: ApnsPlatform, deviceToken: string): NativePushDeviceRecord | null {
    const token = normalizeDeviceToken(deviceToken);
    const row = this.db
      .prepare('SELECT * FROM native_push_devices WHERE platform = ? AND device_token = ?')
      .get(platform, token) as RawNativePushDeviceRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  unregister(platform: ApnsPlatform, deviceToken: string): boolean {
    const token = normalizeDeviceToken(deviceToken);
    const result = this.db
      .prepare('DELETE FROM native_push_devices WHERE platform = ? AND device_token = ?')
      .run(platform, token);
    return result.changes > 0;
  }

  unregisterBySession(sessionPublicId: string): number {
    if (!sessionPublicId) return 0;
    return this.db
      .prepare('DELETE FROM native_push_devices WHERE session_public_id = ?')
      .run(sessionPublicId).changes;
  }

  unregisterAll(): number {
    return this.db.prepare('DELETE FROM native_push_devices').run().changes;
  }

  list(): NativePushDeviceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM native_push_devices ORDER BY updated_at DESC, device_token ASC')
      .all() as RawNativePushDeviceRow[];
    return rows.map(rowToRecord);
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM native_push_devices').get() as {
      c: number;
    };
    return row.c;
  }

  private hasDeviceRelayUrl(): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM native_push_devices WHERE relay_url IS NOT NULL LIMIT 1')
      .get() as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Deliver a privacy-safe APNs notification to every registered device,
   * auto-pruning invalid/expired tokens (`410 Unregistered`, `BadDeviceToken`).
   */
  async send(
    input: NativePushEventInput,
    context: NativePushSendContext = {},
  ): Promise<{ sent: number; pruned: number }> {
    const devices = this.list();
    if (devices.length === 0) return { sent: 0, pruned: 0 };

    const notification = buildApnsNotification(input, context);
    const directConfig = this.config?.direct ?? null;
    const tokenProvider = this.tokenProvider;

    let sent = 0;
    let pruned = 0;

    await Promise.all(
      devices.map(async (device) => {
        try {
          let result: ApnsDeliveryResult | null = null;
          if (directConfig && tokenProvider) {
            result = await this.deliverDirect(device, directConfig, tokenProvider, notification);
          } else {
            const targetRelay = this.config?.relayUrl ?? device.relayUrl;
            if (!targetRelay) return;
            result = await this.deliverViaRelay(device, targetRelay, notification);
          }

          if (result.status >= 200 && result.status < 300) {
            sent += 1;
            return;
          }

          if (result.status === 403 && result.reason === 'ExpiredProviderToken' && tokenProvider) {
            tokenProvider.invalidate();
          }

          if (shouldPruneApnsDevice(result.status, result.reason)) {
            this.unregister(device.platform, device.deviceToken);
            pruned += 1;
            this.logger?.info(
              {
                tokenPrefix: deviceTokenPrefix(device.deviceToken),
                environment: device.environment,
                status: result.status,
                reason: result.reason ?? 'unknown',
              },
              'pruned invalid APNs device token',
            );
            return;
          }

          this.logger?.warn(
            {
              tokenPrefix: deviceTokenPrefix(device.deviceToken),
              environment: device.environment,
              status: result.status,
              reason: result.reason ?? 'unknown',
            },
            'APNs push delivery failed',
          );
        } catch (err) {
          this.logger?.warn(
            {
              tokenPrefix: deviceTokenPrefix(device.deviceToken),
              environment: device.environment,
              errCode: (err as NodeJS.ErrnoException | undefined)?.code ?? 'ERR',
            },
            'APNs push delivery threw',
          );
        }
      }),
    );

    return { sent, pruned };
  }

  close(): void {
    this.http2Client?.close();
  }

  private async deliverDirect(
    device: NativePushDeviceRecord,
    direct: ApnsDirectConfig,
    tokenProvider: ApnsTokenProvider,
    notification: BuiltApnsNotification,
  ): Promise<ApnsDeliveryResult> {
    const origin =
      device.environment === 'sandbox' ? APNS_SANDBOX_ORIGIN : APNS_PRODUCTION_ORIGIN;
    const jwt = tokenProvider.getToken();
    const expiration = Math.floor(this.now() / 1000) + APNS_EXPIRATION_SECONDS;
    const headers: Record<string, string> = {
      authorization: `bearer ${jwt}`,
      'apns-topic': direct.bundleId,
      'apns-push-type': notification.pushType,
      'apns-priority': String(notification.priority),
      'apns-expiration': String(expiration),
      'content-type': 'application/json',
      ...(notification.collapseId ? { 'apns-collapse-id': notification.collapseId } : {}),
    };
    const request: ApnsHttp2Request = {
      origin,
      environment: device.environment,
      path: `/3/device/${device.deviceToken}`,
      headers,
      body: JSON.stringify(notification.payload),
    };
    if (this.customHttp2Send) {
      return this.customHttp2Send(request);
    }
    if (!this.http2Client) {
      throw new Error('APNs HTTP/2 client unavailable.');
    }
    return this.http2Client.send(request);
  }

  private async deliverViaRelay(
    device: NativePushDeviceRecord,
    relayUrl: string,
    notification: BuiltApnsNotification,
  ): Promise<ApnsDeliveryResult> {
    const envelope = {
      platform: device.platform,
      deviceToken: device.deviceToken,
      environment: device.environment,
      bundleId: device.bundleId,
      ...(notification.collapseId ? { collapseId: notification.collapseId } : {}),
      priority: notification.priority,
      pushType: notification.pushType,
      payload: notification.payload,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), APNS_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(relayUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      });
      let reason: string | undefined;
      try {
        const text = await response.text();
        if (text) {
          const parsed = JSON.parse(text) as { reason?: unknown };
          if (typeof parsed.reason === 'string') reason = parsed.reason;
        }
      } catch {
        /* ignore non-JSON body */
      }
      return { status: response.status, ...(reason ? { reason } : {}) };
    } finally {
      clearTimeout(timer);
    }
  }
}
