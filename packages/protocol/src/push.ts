import { z } from 'zod';

/**
 * PA-73 / PA-337 / PA-371: Shared push notification types and schemas.
 *
 * Web push is single-origin: under the Hub, the browser subscribes once to the Hub
 * origin. Bound backends stream notification events to the Hub, which rewrites
 * deep-link URLs to include the host ID and fans out push messages to Web Push
 * subscriptions and registered native iOS/iPadOS (APNs) and Android (FCM HTTP v1 /
 * UnifiedPush webhook relay) devices.
 */

export const DEFAULT_IOS_BUNDLE_ID = 'com.shifamily.pocketagent';
/** PA-429: Default PaidRelease macOS APNs bundle ID / topic (`PocketAgentMacPaid`). */
export const DEFAULT_MACOS_BUNDLE_ID = 'com.shifamily.pocketagent.macos';
export const DEFAULT_ANDROID_PACKAGE_ID = 'com.shifamily.pocketagent';
export const NATIVE_PUSH_APPROVAL_CATEGORY = 'APPROVAL_CATEGORY';
/** PA-337: Open-only foreground category used for approval alerts lacking an `approvalId` (local or AskUserQuestion). */
export const NATIVE_PUSH_APPROVAL_OPEN_CATEGORY = 'APPROVAL_OPEN_CATEGORY';

/** PA-371: Android NotificationChannel IDs shared by backend/Hub FCM payloads and `apps/android`. */
export const ANDROID_PUSH_CHANNEL_APPROVALS = 'pocketagent_approvals';
export const ANDROID_PUSH_CHANNEL_ACTIVITY = 'pocketagent_sessions';
export const ANDROID_PUSH_CHANNEL_CI = 'pocketagent_ci_builds';

/** APNs device tokens are hex-encoded bytes (historically 32 bytes / 64 hex chars; Apple allows longer). */
export const NATIVE_PUSH_DEVICE_TOKEN_RE = /^[0-9a-fA-F]{32,512}$/;
/**
 * PA-371: Android registration tokens (FCM instance-id:token strings or opaque UnifiedPush
 * device identifiers). Case-sensitive printable URL-safe characters + colons, 16..512 chars.
 */
export const NATIVE_PUSH_ANDROID_TOKEN_RE = /^[A-Za-z0-9_.:-]{16,512}$/;
export const NATIVE_PUSH_BUNDLE_ID_RE = /^[A-Za-z0-9.-]{1,255}$/;
export const NATIVE_PUSH_OPAQUE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const NativePushPlatform = z.enum(['ios', 'android']);
export type NativePushPlatform = z.infer<typeof NativePushPlatform>;

export function isValidNativePushDeviceToken(platform: NativePushPlatform, token: string): boolean {
  if (platform === 'ios') {
    return NATIVE_PUSH_DEVICE_TOKEN_RE.test(token);
  }
  return token !== '.' && token !== '..' && NATIVE_PUSH_ANDROID_TOKEN_RE.test(token);
}

export const NativePushEnvironment = z.enum(['sandbox', 'production']);
export type NativePushEnvironment = z.infer<typeof NativePushEnvironment>;

export const NativePushKind = z.enum([
  'approval',
  'turn-complete',
  'idle',
  'build-failed',
  'build-passed',
  'browser-help',
  'info',
]);
export type NativePushKind = z.infer<typeof NativePushKind>;

export const NativePushMode = z.enum(['disabled', 'direct', 'relay']);
export type NativePushMode = z.infer<typeof NativePushMode>;

function isPrivateOrLocalHostname(rawHost: string): boolean {
  // Strip IPv6 brackets and trailing FQDN root dot(s) (e.g. `localhost.`) before checking.
  const host = rawHost.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    (!host.includes('.') && !host.includes(':'))
  ) {
    return true;
  }

  // IPv4 literals: reject loopback, RFC1918, CGNAT, link-local, 0.0.0.0/8, and non-global ranges.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }

  // IPv6 literals: reject unspecified, loopback, IPv4-mapped/translated, NAT64, ULA, link-local, site-local, multicast, non-global.
  if (host.includes(':')) {
    if (host.includes('%')) return true;
    if (
      host === '::' ||
      host === '::1' ||
      host.startsWith('::ffff:') ||
      host.startsWith('0:0:0:0:0:ffff:') ||
      host.startsWith('0:0:0:0:ffff:') ||
      host.startsWith('64:ff9b:')
    ) {
      return true;
    }
    const first = host.split(':')[0] ?? '';
    if (first === '') return true;
    if (/^[0-9a-f]{1,4}$/i.test(first)) {
      const value = Number.parseInt(first, 16);
      if ((value & 0xfe00) === 0xfc00) return true;
      if ((value & 0xffc0) === 0xfe80) return true;
      if ((value & 0xffc0) === 0xfec0) return true;
      if ((value & 0xff00) === 0xff00) return true;
      // Only 2000::/3 is globally routable unicast IPv6.
      if ((value & 0xe000) !== 0x2000) return true;
    }
  }

  return false;
}

/**
 * Validates a client-supplied stateless APNs relay URL: HTTPS only, no embedded
 * credentials, and no loopback/private/local hostname literal (SSRF guard).
 */
export function isValidNativePushRelayUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (isPrivateOrLocalHostname(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export const PushPayload = z.object({
  title: z.string(),
  body: z.string(),
  url: z.string(),
  tag: z.string().optional(),
  /** PA-337: Optional opaque routing metadata forwarded over `/api/push/events` for native APNs actions. */
  kind: NativePushKind.optional(),
  approvalId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(1).max(128).optional(),
  hostId: z.string().min(1).max(128).optional(),
  /** PA-338: Optional opaque CI build watch ID forwarded for Live Activity push-to-update. */
  watchId: z.string().min(1).max(128).optional(),
});
export type PushPayload = z.infer<typeof PushPayload>;

export const PushKeyResponse = z.object({
  publicKey: z.string().nullable(),
});
export type PushKeyResponse = z.infer<typeof PushKeyResponse>;

export const HostPushStreamState = z.enum([
  'connected',
  'reconnecting',
  'unsupported',
  'unauthorized',
  'unbound',
  'disabled',
]);
export type HostPushStreamState = z.infer<typeof HostPushStreamState>;

export const HostPushStatus = z.object({
  ok: z.boolean(),
  status: HostPushStreamState,
  reason: z.string().optional(),
});
export type HostPushStatus = z.infer<typeof HostPushStatus>;

export const NativePushStatus = z.object({
  enabled: z.boolean(),
  mode: NativePushMode,
  devices: z.number().int().nonnegative(),
  /** PA-338: Registered iOS/iPadOS Live Activity push-to-update tokens. */
  liveActivities: z.number().int().nonnegative().optional(),
  /** PA-337: Random, opaque, DB-persisted identifier for this server/Hub so iOS matches lock-screen actions to the originating server. */
  serverId: z.string().regex(NATIVE_PUSH_OPAQUE_ID_RE).optional(),
});
export type NativePushStatus = z.infer<typeof NativePushStatus>;

export const PushStatusResponse = z.object({
  enabled: z.boolean(),
  subscriptions: z.number().int().nonnegative(),
  /** Present on the Hub: connection status for each registered host's push stream. */
  hosts: z.record(HostPushStatus).optional(),
  /** PA-337: Native APNs delivery status and registered device count. */
  native: NativePushStatus.optional(),
});
export type PushStatusResponse = z.infer<typeof PushStatusResponse>;

export const SubscribePushBody = z.object({
  subscription: z.record(z.unknown()),
});
export type SubscribePushBody = z.infer<typeof SubscribePushBody>;

export const UnsubscribePushBody = z.object({
  endpoint: z.string().min(1).max(2048),
});
export type UnsubscribePushBody = z.infer<typeof UnsubscribePushBody>;

export const NativePushRegisterBody = z
  .object({
    platform: NativePushPlatform,
    deviceToken: z.string().min(16).max(512),
    environment: NativePushEnvironment,
    bundleId: z.string().regex(NATIVE_PUSH_BUNDLE_ID_RE, 'Invalid bundle identifier.'),
    relayUrl: z
      .string()
      .max(2048)
      .refine(isValidNativePushRelayUrl, 'Relay URL must be a public https:// URL without credentials.')
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (!isValidNativePushDeviceToken(data.platform, data.deviceToken)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deviceToken'],
        message:
          data.platform === 'ios'
            ? 'Invalid APNs device token.'
            : 'Invalid Android push device token.',
      });
    }
  });
export type NativePushRegisterBody = z.infer<typeof NativePushRegisterBody>;

export const NativePushUnregisterBody = z
  .object({
    platform: NativePushPlatform,
    deviceToken: z.string().min(16).max(512),
  })
  .superRefine((data, ctx) => {
    if (!isValidNativePushDeviceToken(data.platform, data.deviceToken)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deviceToken'],
        message:
          data.platform === 'ios'
            ? 'Invalid APNs device token.'
            : 'Invalid Android push device token.',
      });
    }
  });
export type NativePushUnregisterBody = z.infer<typeof NativePushUnregisterBody>;

export const NativePushApnsPayload = z.object({
  aps: z.object({
    alert: z.object({
      title: z.string().max(120),
      body: z.string().max(160),
    }),
    sound: z.string().max(64),
    category: z.string().max(64).optional(),
    'thread-id': z.string().max(128).optional(),
    'interruption-level': z.enum(['passive', 'active', 'time-sensitive']),
  }),
  url: z.string().max(512),
  kind: NativePushKind,
  serverId: z.string().regex(NATIVE_PUSH_OPAQUE_ID_RE).optional(),
  hostId: z.string().max(128).optional(),
  sessionId: z.string().max(128).optional(),
  approvalId: z.string().max(128).optional(),
});
export type NativePushApnsPayload = z.infer<typeof NativePushApnsPayload>;

/**
 * Minimal, privacy-safe envelope POSTed to a stateless APNs relay URL when the
 * server/Hub is not configured with its own `.p8` signing key.
 */
export const NativePushRelayEnvelope = z.object({
  platform: z.literal('ios'),
  deviceToken: z.string().regex(NATIVE_PUSH_DEVICE_TOKEN_RE),
  environment: NativePushEnvironment,
  bundleId: z.string().regex(NATIVE_PUSH_BUNDLE_ID_RE),
  collapseId: z.string().max(64).optional(),
  serverId: z.string().regex(NATIVE_PUSH_OPAQUE_ID_RE).optional(),
  priority: z.union([z.literal(5), z.literal(10)]),
  pushType: z.literal('alert'),
  payload: NativePushApnsPayload,
});
export type NativePushRelayEnvelope = z.infer<typeof NativePushRelayEnvelope>;

/**
 * PA-371: Strictly generic, privacy-preserving Android push payload carried
 * inside FCM HTTP v1 `message.data` or UnifiedPush/ntfy webhook relay envelopes.
 *
 * Never carries commands, diffs, prompts, session titles, branch names, or file paths.
 */
export const NativePushAndroidPayload = z.object({
  title: z.string().max(120),
  body: z.string().max(160),
  url: z.string().max(512),
  kind: NativePushKind,
  channelId: z.enum([
    ANDROID_PUSH_CHANNEL_APPROVALS,
    ANDROID_PUSH_CHANNEL_ACTIVITY,
    ANDROID_PUSH_CHANNEL_CI,
  ]),
  serverId: z.string().regex(NATIVE_PUSH_OPAQUE_ID_RE).optional(),
  hostId: z.string().max(128).optional(),
  sessionId: z.string().max(128).optional(),
  approvalId: z.string().max(128).optional(),
  tag: z.string().max(64).optional(),
});
export type NativePushAndroidPayload = z.infer<typeof NativePushAndroidPayload>;

/**
 * PA-371: Minimal, privacy-safe envelope POSTed to an operator Android push relay
 * or per-device UnifiedPush/ntfy webhook endpoint when direct FCM HTTP v1 is unset.
 */
export const NativePushAndroidRelayEnvelope = z.object({
  platform: z.literal('android'),
  deviceToken: z.string().regex(NATIVE_PUSH_ANDROID_TOKEN_RE),
  environment: NativePushEnvironment,
  bundleId: z.string().regex(NATIVE_PUSH_BUNDLE_ID_RE),
  collapseKey: z.string().max(64).optional(),
  serverId: z.string().regex(NATIVE_PUSH_OPAQUE_ID_RE).optional(),
  priority: z.enum(['normal', 'high']),
  payload: NativePushAndroidPayload,
});
export type NativePushAndroidRelayEnvelope = z.infer<typeof NativePushAndroidRelayEnvelope>;

// ---- PA-338: Live Activity push-to-update schemas ---------------------------

export const NativeLiveActivityKind = z.enum(['agent', 'ci']);
export type NativeLiveActivityKind = z.infer<typeof NativeLiveActivityKind>;

export const NativeLiveActivityPhase = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'idle',
  'completed',
  'passed',
  'failed',
  'cancelled',
  'no_build',
]);
export type NativeLiveActivityPhase = z.infer<typeof NativeLiveActivityPhase>;

/**
 * Strictly generic, privacy-safe `aps.content-state` matching Swift's
 * `LiveActivityContentState` in `apps/ios/Sources/PocketAgentCore/LiveActivity.swift`.
 *
 * Uses Unix epoch integer seconds (not ISO dates) because ActivityKit decodes
 * APNs `content-state` using a default `JSONDecoder` (whose `Date` strategy is
 * 2001-01-01 reference seconds). Never carries commands, diffs, prompts, titles,
 * branch names, or file paths.
 */
export const NativeLiveActivityContentState = z.object({
  phase: NativeLiveActivityPhase,
  statusLabel: z.string().max(64),
  pendingApprovals: z.number().int().nonnegative().max(999),
  progressPct: z.number().int().min(0).max(100).nullable().optional(),
  startedAtEpochSec: z.number().int().nonnegative().nullable().optional(),
  updatedAtEpochSec: z.number().int().nonnegative(),
});
export type NativeLiveActivityContentState = z.infer<typeof NativeLiveActivityContentState>;

export const NativeLiveActivityRegisterBody = z.object({
  platform: z.literal('ios'),
  pushToken: z.string().regex(NATIVE_PUSH_DEVICE_TOKEN_RE, 'Invalid APNs Live Activity push token.'),
  activityKind: NativeLiveActivityKind,
  targetId: z
    .string()
    .regex(NATIVE_PUSH_OPAQUE_ID_RE, 'Invalid target identifier.')
    .refine((v) => v !== '.' && v !== '..', 'Invalid target identifier.'),
  hostId: z
    .string()
    .regex(NATIVE_PUSH_OPAQUE_ID_RE, 'Invalid host identifier.')
    .refine((v) => v !== '.' && v !== '..', 'Invalid host identifier.')
    .optional(),
  environment: NativePushEnvironment,
  bundleId: z.string().regex(NATIVE_PUSH_BUNDLE_ID_RE, 'Invalid bundle identifier.'),
  relayUrl: z
    .string()
    .max(2048)
    .refine(isValidNativePushRelayUrl, 'Relay URL must be a public https:// URL without credentials.')
    .optional(),
});
export type NativeLiveActivityRegisterBody = z.infer<typeof NativeLiveActivityRegisterBody>;

export const NativeLiveActivityUnregisterBody = z.object({
  platform: z.literal('ios'),
  pushToken: z.string().regex(NATIVE_PUSH_DEVICE_TOKEN_RE, 'Invalid APNs Live Activity push token.'),
});
export type NativeLiveActivityUnregisterBody = z.infer<typeof NativeLiveActivityUnregisterBody>;

export const NativeLiveActivityApnsPayload = z.object({
  aps: z.object({
    timestamp: z.number().int().nonnegative(),
    event: z.enum(['update', 'end']),
    'content-state': NativeLiveActivityContentState,
    'dismissal-date': z.number().int().nonnegative().optional(),
    'stale-date': z.number().int().nonnegative().optional(),
    'relevance-score': z.number().min(0).max(1).optional(),
  }),
});
export type NativeLiveActivityApnsPayload = z.infer<typeof NativeLiveActivityApnsPayload>;

export const NativeLiveActivityRelayEnvelope = z.object({
  platform: z.literal('ios'),
  deviceToken: z.string().regex(NATIVE_PUSH_DEVICE_TOKEN_RE),
  environment: NativePushEnvironment,
  bundleId: z.string().regex(NATIVE_PUSH_BUNDLE_ID_RE),
  topic: z.string().min(1).max(300),
  serverId: z.string().regex(NATIVE_PUSH_OPAQUE_ID_RE).optional(),
  priority: z.union([z.literal(5), z.literal(10)]),
  pushType: z.literal('liveactivity'),
  payload: NativeLiveActivityApnsPayload,
});
export type NativeLiveActivityRelayEnvelope = z.infer<typeof NativeLiveActivityRelayEnvelope>;

/**
 * PA-338: Strictly generic Live Activity state-change frame streamed as a named
 * `event: live-activity` SSE message on `GET /api/push/events` (never triggers
 * Web Push alerts; carries only opaque IDs, closed-enum phase, and numbers).
 */
export const NativeLiveActivityStreamEvent = z.object({
  activityKind: NativeLiveActivityKind,
  targetId: z
    .string()
    .regex(NATIVE_PUSH_OPAQUE_ID_RE, 'Invalid target identifier.')
    .refine((v) => v !== '.' && v !== '..', 'Invalid target identifier.'),
  phase: NativeLiveActivityPhase,
  pendingApprovals: z.number().int().nonnegative().max(999).optional(),
  progressPct: z.number().int().min(0).max(100).nullable().optional(),
  startedAtMs: z.number().int().nonnegative().nullable().optional(),
  labelKind: z.literal('browser-help').optional(),
});
export type NativeLiveActivityStreamEvent = z.infer<typeof NativeLiveActivityStreamEvent>;
