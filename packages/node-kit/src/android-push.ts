import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUNDLE_ID_RE,
  GENERIC_PUSH_ALERTS,
  classifyApnsPushKind,
  defaultPushDnsLookup,
  extractPushRouteIds,
  sanitizeApnsUrl,
  sanitizeOpaquePushId,
  sanitizePushCollapseId,
  validateClientRelayUrlAtSendTime,
  type ApnsDnsLookup,
  type ApnsPushKind,
  type NativePushDeviceRecord,
  type NativePushEventInput,
  type NativePushSendContext,
} from './push-shared.js';

/**
 * PA-371: Optional pluggable Android push sender supporting:
 * 1. Direct Firebase Cloud Messaging (FCM) HTTP v1 via boot-time service-account JSON
 *    (`POCKETAGENT_[HUB_]FCM_SERVICE_ACCOUNT_PATH` or `..._JSON`) signed with RS256 OAuth2
 *    JWT assertions (zero third-party SDKs, credentials never committed/bundled/stored in DB).
 * 2. Generic UnifiedPush / ntfy / webhook relay (`POCKETAGENT_[HUB_]ANDROID_PUSH_RELAY_URL`
 *    or per-device `relayUrl` protected by send-time DNS SSRF validation).
 *
 * Security & privacy invariants (strict parity with APNs PA-337):
 * - Alerts carry ONLY fixed generic titles/bodies and opaque routing metadata
 *   (`url`, `hostId`, `sessionId`, `approvalId`, `kind`, `serverId`, `channelId`) — never
 *   commands, diffs, prompts, session titles, branch names, or file paths.
 * - FCM messages use `data`-only payloads (with `android.priority: "HIGH"` for approvals)
 *   so the Android app always builds the notification locally with `VISIBILITY_PRIVATE`,
 *   App Lock checks, and `setAuthenticationRequired(true)` Allow/Deny actions.
 * - Auto-prunes `UNREGISTERED` / invalid tokens; never logs full tokens, OAuth bearer tokens,
 *   or private keys.
 */

export const DEFAULT_ANDROID_PACKAGE_ID = 'com.shifamily.pocketagent';
export const ANDROID_PUSH_CHANNEL_APPROVALS = 'pocketagent_approvals';
export const ANDROID_PUSH_CHANNEL_ACTIVITY = 'pocketagent_sessions';
export const ANDROID_PUSH_CHANNEL_CI = 'pocketagent_ci_builds';

export const FCM_DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const FCM_SEND_API_ORIGIN = 'https://fcm.googleapis.com';
export const FCM_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
export const FCM_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const ANDROID_PUSH_REQUEST_TIMEOUT_MS = 10_000;
const ANDROID_PUSH_TTL_SECONDS = 600;

const FCM_PROJECT_ID_RE = /^[a-z][a-z0-9-]{3,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AndroidPushChannelId =
  | typeof ANDROID_PUSH_CHANNEL_APPROVALS
  | typeof ANDROID_PUSH_CHANNEL_ACTIVITY
  | typeof ANDROID_PUSH_CHANNEL_CI;

export class AndroidPushConfigError extends Error {
  override readonly name = 'AndroidPushConfigError';
}

export interface FcmDirectConfig {
  readonly serviceAccountPath: string | null;
  readonly serviceAccountJson: string | null;
  readonly projectIdOverride: string | null;
}

export interface AndroidPushConfig {
  readonly fcm: FcmDirectConfig | null;
  readonly relayUrl: string | null;
  readonly relayAuthToken: string | null;
  readonly packageId: string;
}

export interface ParsedFcmServiceAccount {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: crypto.KeyObject;
  readonly privateKeyId?: string;
  readonly tokenUri: string;
}

export interface AndroidPushWirePayload {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly kind: ApnsPushKind;
  readonly channelId: AndroidPushChannelId;
  readonly serverId?: string;
  readonly hostId?: string;
  readonly sessionId?: string;
  readonly approvalId?: string;
  readonly tag?: string;
}

export interface BuiltAndroidPushNotification {
  readonly kind: ApnsPushKind;
  readonly priority: 'normal' | 'high';
  readonly collapseKey?: string;
  readonly payload: AndroidPushWirePayload;
}

export interface AndroidPushDeliveryResult {
  readonly status: number;
  readonly errorCode?: string;
  readonly invalidToken?: boolean;
}

/**
 * Pluggable Android push transport interface so servers/Hubs and tests can plug
 * in FCM HTTP v1, UnifiedPush/ntfy relays, or custom transports seamlessly.
 */
export interface AndroidPushSender {
  readonly mode: 'direct' | 'relay';
  send(
    device: NativePushDeviceRecord,
    notification: BuiltAndroidPushNotification,
  ): Promise<AndroidPushDeliveryResult>;
  close?(): void;
}

export function channelForAndroidPushKind(kind: ApnsPushKind): AndroidPushChannelId {
  switch (kind) {
    case 'approval':
    case 'browser-help':
      return ANDROID_PUSH_CHANNEL_APPROVALS;
    case 'build-failed':
    case 'build-passed':
      return ANDROID_PUSH_CHANNEL_CI;
    case 'turn-complete':
    case 'idle':
    case 'info':
      return ANDROID_PUSH_CHANNEL_ACTIVITY;
  }
}

/**
 * Parse boot-time Android push environment variables.
 *
 * Server passes `prefix = 'POCKETAGENT_'`; Hub passes `prefix = 'POCKETAGENT_HUB_'`.
 * Returns `null` when neither FCM HTTP v1 nor an operator relay URL is configured.
 * Throws `AndroidPushConfigError` on partial or malformed configuration so typos fail
 * loudly at boot rather than silently disabling notifications.
 */
export function parseAndroidPushEnvConfig(
  env: Record<string, string | undefined>,
  prefix: 'POCKETAGENT_' | 'POCKETAGENT_HUB_',
): AndroidPushConfig | null {
  const saPathRaw = env[`${prefix}FCM_SERVICE_ACCOUNT_PATH`]?.trim() ?? '';
  const saJsonRaw = env[`${prefix}FCM_SERVICE_ACCOUNT_JSON`]?.trim() ?? '';
  const projectIdRaw = env[`${prefix}FCM_PROJECT_ID`]?.trim() ?? '';
  const packageIdRaw = env[`${prefix}ANDROID_PUSH_PACKAGE_ID`]?.trim() ?? '';
  const relayUrlRaw = env[`${prefix}ANDROID_PUSH_RELAY_URL`]?.trim() ?? '';
  const relayTokenRaw = env[`${prefix}ANDROID_PUSH_RELAY_TOKEN`]?.trim() ?? '';

  const packageId = packageIdRaw || DEFAULT_ANDROID_PACKAGE_ID;
  if (!BUNDLE_ID_RE.test(packageId)) {
    throw new AndroidPushConfigError(
      `${prefix}ANDROID_PUSH_PACKAGE_ID must be a valid Android application ID, got ${JSON.stringify(packageIdRaw)}.`,
    );
  }

  if (saPathRaw && saJsonRaw) {
    throw new AndroidPushConfigError(
      `Configure either ${prefix}FCM_SERVICE_ACCOUNT_PATH or ${prefix}FCM_SERVICE_ACCOUNT_JSON, not both.`,
    );
  }

  if (projectIdRaw && !FCM_PROJECT_ID_RE.test(projectIdRaw)) {
    throw new AndroidPushConfigError(
      `${prefix}FCM_PROJECT_ID must be a valid Firebase project ID (4-64 lowercase letters, digits, or hyphens).`,
    );
  }

  if (projectIdRaw && !saPathRaw && !saJsonRaw) {
    throw new AndroidPushConfigError(
      `${prefix}FCM_PROJECT_ID requires ${prefix}FCM_SERVICE_ACCOUNT_PATH or ${prefix}FCM_SERVICE_ACCOUNT_JSON.`,
    );
  }

  let fcm: FcmDirectConfig | null = null;
  if (saPathRaw || saJsonRaw) {
    fcm = {
      serviceAccountPath: saPathRaw ? path.resolve(saPathRaw) : null,
      serviceAccountJson: saJsonRaw || null,
      projectIdOverride: projectIdRaw || null,
    };
  }

  let relayUrl: string | null = null;
  if (relayUrlRaw !== '') {
    let parsed: URL;
    try {
      parsed = new URL(relayUrlRaw);
    } catch {
      throw new AndroidPushConfigError(
        `${prefix}ANDROID_PUSH_RELAY_URL must be a valid https:// URL, got ${JSON.stringify(relayUrlRaw)}.`,
      );
    }
    if (parsed.protocol !== 'https:') {
      throw new AndroidPushConfigError(`${prefix}ANDROID_PUSH_RELAY_URL must use the https:// scheme.`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new AndroidPushConfigError(
        `${prefix}ANDROID_PUSH_RELAY_URL must not embed username/password credentials.`,
      );
    }
    relayUrl = parsed.toString();
  }

  if (relayTokenRaw && !relayUrl) {
    throw new AndroidPushConfigError(
      `${prefix}ANDROID_PUSH_RELAY_TOKEN requires ${prefix}ANDROID_PUSH_RELAY_URL.`,
    );
  }

  if (fcm === null && relayUrl === null) {
    return null;
  }

  return {
    fcm,
    relayUrl,
    relayAuthToken: relayTokenRaw || null,
    packageId,
  };
}

/**
 * Parses and validates a Google Cloud / Firebase service-account JSON string.
 * Never embeds private key material in thrown errors.
 */
export function parseFcmServiceAccountJson(
  rawJson: string,
  projectIdOverride?: string | null,
): ParsedFcmServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new AndroidPushConfigError('FCM service-account credentials must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AndroidPushConfigError('FCM service-account credentials must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  const rawProjectId =
    projectIdOverride?.trim() || (typeof obj.project_id === 'string' ? obj.project_id.trim() : '');
  if (!FCM_PROJECT_ID_RE.test(rawProjectId)) {
    throw new AndroidPushConfigError(
      'FCM service-account JSON is missing a valid project_id (4-64 lowercase letters, digits, or hyphens).',
    );
  }
  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
  if (!EMAIL_RE.test(clientEmail)) {
    throw new AndroidPushConfigError('FCM service-account JSON is missing a valid client_email.');
  }
  const privateKeyPem = typeof obj.private_key === 'string' ? obj.private_key : '';
  if (!privateKeyPem) {
    throw new AndroidPushConfigError('FCM service-account JSON is missing a private_key.');
  }
  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey(privateKeyPem);
  } catch {
    throw new AndroidPushConfigError('FCM service-account private_key could not be parsed as a PEM private key.');
  }
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'rsa') {
    throw new AndroidPushConfigError('FCM service-account private_key must be an RSA private key.');
  }

  const privateKeyId =
    typeof obj.private_key_id === 'string' && obj.private_key_id.trim() !== ''
      ? obj.private_key_id.trim()
      : undefined;

  const rawTokenUri =
    typeof obj.token_uri === 'string' && obj.token_uri.trim() !== ''
      ? obj.token_uri.trim()
      : FCM_DEFAULT_TOKEN_URI;
  let tokenUriParsed: URL;
  try {
    tokenUriParsed = new URL(rawTokenUri);
  } catch {
    throw new AndroidPushConfigError('FCM service-account token_uri must be a valid https:// URL.');
  }
  if (tokenUriParsed.protocol !== 'https:' || tokenUriParsed.username !== '' || tokenUriParsed.password !== '') {
    throw new AndroidPushConfigError('FCM service-account token_uri must be a credential-free https:// URL.');
  }

  return {
    projectId: rawProjectId,
    clientEmail,
    privateKey,
    ...(privateKeyId ? { privateKeyId } : {}),
    tokenUri: tokenUriParsed.toString(),
  };
}

export function loadFcmServiceAccountFromFile(
  filePath: string,
  projectIdOverride?: string | null,
): ParsedFcmServiceAccount {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'ERR';
    throw new AndroidPushConfigError(
      `Could not read FCM service-account JSON file (${code}): ${filePath}`,
    );
  }
  return parseFcmServiceAccountJson(raw, projectIdOverride);
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

/**
 * Signs RS256 Google OAuth2 JWT assertions and exchanges/caches short-lived
 * `firebase.messaging` bearer access tokens for FCM HTTP v1 delivery.
 */
export class FcmAccessTokenProvider {
  private cachedAccessToken: string | null = null;
  private cachedExpiresAtMs = 0;
  private inFlightRefresh: Promise<string> | null = null;

  constructor(
    private readonly serviceAccount: ParsedFcmServiceAccount,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly refreshMarginMs: number = FCM_TOKEN_REFRESH_MARGIN_MS,
  ) {}

  createJwtAssertion(): string {
    const nowSec = Math.floor(this.now() / 1000);
    const header = base64UrlEncode(
      JSON.stringify({
        alg: 'RS256',
        typ: 'JWT',
        ...(this.serviceAccount.privateKeyId ? { kid: this.serviceAccount.privateKeyId } : {}),
      }),
    );
    const claims = base64UrlEncode(
      JSON.stringify({
        iss: this.serviceAccount.clientEmail,
        sub: this.serviceAccount.clientEmail,
        scope: FCM_MESSAGING_SCOPE,
        aud: this.serviceAccount.tokenUri,
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = crypto.sign(
      'RSA-SHA256',
      Buffer.from(signingInput, 'utf8'),
      this.serviceAccount.privateKey,
    );
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  async getAccessToken(): Promise<string> {
    const nowMs = this.now();
    if (
      this.cachedAccessToken !== null &&
      nowMs < this.cachedExpiresAtMs - this.refreshMarginMs
    ) {
      return this.cachedAccessToken;
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const refreshPromise = this.exchangeToken().finally(() => {
      if (this.inFlightRefresh === refreshPromise) {
        this.inFlightRefresh = null;
      }
    });
    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  invalidate(): void {
    this.cachedAccessToken = null;
    this.cachedExpiresAtMs = 0;
  }

  private async exchangeToken(): Promise<string> {
    const assertion = this.createJwtAssertion();
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ANDROID_PUSH_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(this.serviceAccount.tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`FCM OAuth2 token exchange failed with HTTP ${response.status}.`);
      }
      const parsed = (await response.json()) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
      if (typeof parsed.access_token !== 'string' || parsed.access_token.trim() === '') {
        throw new Error('FCM OAuth2 token exchange returned no access_token.');
      }
      const expiresInSec =
        typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0
          ? parsed.expires_in
          : 3600;
      this.cachedAccessToken = parsed.access_token;
      this.cachedExpiresAtMs = this.now() + expiresInSec * 1000;
      return this.cachedAccessToken;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Builds a strictly privacy-preserving Android push notification payload.
 *
 * `input.title` and `input.body` are NEVER copied into the returned object;
 * only fixed generic strings from `GENERIC_PUSH_ALERTS` and opaque routing metadata
 * leave the host.
 */
export function buildAndroidPushNotification(
  input: NativePushEventInput,
  context: NativePushSendContext = {},
): BuiltAndroidPushNotification {
  const kind = classifyApnsPushKind(input);
  const alert = GENERIC_PUSH_ALERTS[kind];
  const url = sanitizeApnsUrl(input.url);
  const routeIds = extractPushRouteIds(url);
  const serverId = sanitizeOpaquePushId(context.serverId);
  const hostId =
    sanitizeOpaquePushId(context.hostId) ??
    sanitizeOpaquePushId(input.hostId) ??
    routeIds.hostId;
  const sessionId = sanitizeOpaquePushId(input.sessionId) ?? routeIds.sessionId;
  const approvalId = kind === 'approval' ? sanitizeOpaquePushId(input.approvalId) : undefined;
  const collapseKey = sanitizePushCollapseId(input.tag);
  const channelId = channelForAndroidPushKind(kind);

  const payload: AndroidPushWirePayload = {
    title: alert.title,
    body: alert.body,
    url,
    kind,
    channelId,
    ...(serverId ? { serverId } : {}),
    ...(hostId ? { hostId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(approvalId ? { approvalId } : {}),
    ...(collapseKey ? { tag: collapseKey } : {}),
  };

  return {
    kind,
    priority: kind === 'approval' || kind === 'browser-help' ? 'high' : 'normal',
    ...(collapseKey ? { collapseKey } : {}),
    payload,
  };
}

/**
 * Encodes a `BuiltAndroidPushNotification` into an FCM HTTP v1 `messages:send`
 * data-only message body (all `data` map values strictly strings).
 */
export function buildFcmV1MessageBody(
  deviceToken: string,
  notification: BuiltAndroidPushNotification,
): {
  readonly message: {
    readonly token: string;
    readonly data: Record<string, string>;
    readonly android: {
      readonly priority: 'HIGH' | 'NORMAL';
      readonly ttl: string;
      readonly collapse_key?: string;
    };
  };
} {
  const p = notification.payload;
  const data: Record<string, string> = {
    title: p.title,
    body: p.body,
    url: p.url,
    kind: p.kind,
    channelId: p.channelId,
    ...(p.serverId ? { serverId: p.serverId } : {}),
    ...(p.hostId ? { hostId: p.hostId } : {}),
    ...(p.sessionId ? { sessionId: p.sessionId } : {}),
    ...(p.approvalId ? { approvalId: p.approvalId } : {}),
    ...(p.tag ? { tag: p.tag } : {}),
  };

  return {
    message: {
      token: deviceToken,
      data,
      android: {
        priority: notification.priority === 'high' ? 'HIGH' : 'NORMAL',
        ttl: `${ANDROID_PUSH_TTL_SECONDS}s`,
        ...(notification.collapseKey ? { collapse_key: notification.collapseKey } : {}),
      },
    },
  };
}

export function shouldPruneAndroidPushDevice(result: AndroidPushDeliveryResult): boolean {
  if (result.invalidToken) return true;
  if (result.status === 410) return true;
  const code = result.errorCode?.trim();
  if (
    code === 'UNREGISTERED' ||
    code === 'SENDER_ID_MISMATCH' ||
    code === 'Unregistered' ||
    code === 'NotRegistered'
  ) {
    return true;
  }
  if (result.status === 404 && (!code || code === 'NOT_FOUND' || code === 'UNREGISTERED')) {
    return true;
  }
  return false;
}

function parseFcmErrorResponse(text: string): { errorCode?: string; invalidToken: boolean } {
  if (!text) return { invalidToken: false };
  try {
    const parsed = JSON.parse(text) as {
      error?: {
        status?: unknown;
        message?: unknown;
        details?: Array<{ '@type'?: unknown; errorCode?: unknown }>;
      };
      reason?: unknown;
    };
    if (typeof parsed.reason === 'string') {
      return { errorCode: parsed.reason, invalidToken: false };
    }
    const err = parsed.error;
    if (!err || typeof err !== 'object') return { invalidToken: false };
    let fcmCode: string | undefined;
    if (Array.isArray(err.details)) {
      for (const detail of err.details) {
        if (typeof detail?.errorCode === 'string' && detail.errorCode.trim() !== '') {
          fcmCode = detail.errorCode.trim();
          break;
        }
      }
    }
    const statusStr = typeof err.status === 'string' ? err.status.trim() : undefined;
    const messageStr = typeof err.message === 'string' ? err.message.toLowerCase() : '';
    const invalidToken =
      fcmCode === 'UNREGISTERED' ||
      fcmCode === 'SENDER_ID_MISMATCH' ||
      (statusStr === 'INVALID_ARGUMENT' &&
        (messageStr.includes('registration token') || messageStr.includes('not a valid fcm')));
    const errorCode = fcmCode ?? statusStr;
    return {
      ...(errorCode ? { errorCode } : {}),
      invalidToken,
    };
  } catch {
    return { invalidToken: false };
  }
}

/**
 * Direct Firebase Cloud Messaging (FCM) HTTP v1 sender.
 */
export class FcmHttpV1Sender implements AndroidPushSender {
  readonly mode = 'direct' as const;
  private readonly apiOrigin: string;

  constructor(
    private readonly projectId: string,
    private readonly tokenProvider: FcmAccessTokenProvider,
    private readonly fetchImpl: typeof fetch = fetch,
    apiOrigin: string = FCM_SEND_API_ORIGIN,
  ) {
    this.apiOrigin = apiOrigin.replace(/\/+$/, '');
  }

  async send(
    device: NativePushDeviceRecord,
    notification: BuiltAndroidPushNotification,
  ): Promise<AndroidPushDeliveryResult> {
    const accessToken = await this.tokenProvider.getAccessToken();
    const url = `${this.apiOrigin}/v1/projects/${encodeURIComponent(this.projectId)}/messages:send`;
    const body = buildFcmV1MessageBody(device.deviceToken, notification);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ANDROID_PUSH_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`FCM HTTP v1 redirect refused (HTTP ${response.status}).`);
      }
      if (response.status === 401) {
        this.tokenProvider.invalidate();
      }
      if (response.ok) {
        return { status: response.status };
      }
      const text = await response.text().catch(() => '');
      const parsed = parseFcmErrorResponse(text);
      return {
        status: response.status,
        ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
        ...(parsed.invalidToken ? { invalidToken: true } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Generic UnifiedPush / ntfy / webhook relay sender for Android devices.
 *
 * Per-device UnifiedPush `device.relayUrl` always routes directly to that
 * endpoint (subject to send-time DNS SSRF validation; operator bearer tokens
 * are NEVER sent to client-supplied relay URLs). Devices without `device.relayUrl`
 * fall back to the operator-configured `ANDROID_PUSH_RELAY_URL` when set.
 */
export class AndroidRelayPushSender implements AndroidPushSender {
  readonly mode = 'relay' as const;

  constructor(
    private readonly operatorRelayUrl: string | null,
    private readonly operatorAuthToken: string | null,
    private readonly serverIdProvider: () => string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly dnsLookup: ApnsDnsLookup = defaultPushDnsLookup,
  ) {}

  async send(
    device: NativePushDeviceRecord,
    notification: BuiltAndroidPushNotification,
  ): Promise<AndroidPushDeliveryResult> {
    const hasDeviceRelay = Boolean(device.relayUrl);
    const isOperatorRelay = !hasDeviceRelay && Boolean(this.operatorRelayUrl);
    const targetUrl = device.relayUrl ?? this.operatorRelayUrl;
    if (!targetUrl) {
      return { status: 0, errorCode: 'NO_RELAY_URL' };
    }
    if (!isOperatorRelay) {
      await validateClientRelayUrlAtSendTime(targetUrl, this.dnsLookup);
    }

    const envelope = {
      platform: 'android' as const,
      deviceToken: device.deviceToken,
      environment: device.environment,
      bundleId: device.bundleId,
      ...(notification.collapseKey ? { collapseKey: notification.collapseKey } : {}),
      serverId: this.serverIdProvider(),
      priority: notification.priority,
      payload: notification.payload,
    };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ttl: String(ANDROID_PUSH_TTL_SECONDS),
      urgency: notification.priority === 'high' ? 'high' : 'normal',
    };
    if (isOperatorRelay && this.operatorAuthToken) {
      headers.authorization = `Bearer ${this.operatorAuthToken}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ANDROID_PUSH_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(envelope),
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`Android push relay redirect refused (HTTP ${response.status}).`);
      }
      if (response.ok) {
        return { status: response.status };
      }
      const text = await response.text().catch(() => '');
      const parsed = parseFcmErrorResponse(text);
      return {
        status: response.status,
        ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
        ...(parsed.invalidToken ? { invalidToken: true } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
