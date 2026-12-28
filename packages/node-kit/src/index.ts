/**
 * Node-only primitives shared by `apps/server` and `apps/hub` (PA-66).
 *
 * The sibling of `packages/protocol`, and the split between them is the point:
 * protocol is wire *shapes* and is bundled into the browser, so `node:crypto`
 * must never appear in it. This package is the other half — the handful of
 * security primitives where two implementations drifting is a security bug
 * rather than an inconsistency.
 *
 * ## Why this exists at all
 *
 * The Hub needs `secret-box` (it stores each backend's scoped credential
 * encrypted at rest) and the token/origin helpers (it runs the same session
 * login and the same CSRF check the backend does). The obvious way to get them
 * would be `"@pocketagent/server": "workspace:*"`, and that is wrong twice
 * over: it would drag node-pty, better-sqlite3's server usage, the Claude Agent
 * SDK and the MCP SDK into an image whose entire job is to forward bytes, and
 * it would make a gateway depend on the thing it is a gateway *for*.
 *
 * ## What deliberately did not move
 *
 * `AuthService` and `openDatabase`. A session store is bound to its own table
 * in its own schema, and the server's database opener carries a long positional
 * `MIGRATIONS` array plus `PRAGMA table_info` repair blocks that exist to heal
 * branch drift in a schema with years of history. A brand-new schema must not
 * inherit that scaffolding, so the Hub has its own small opener and the
 * similarity between them is a convention rather than a shared function.
 *
 * What is here is exactly what must never be written twice: the AES-256-GCM
 * framing and its key-parsing contract, constant-time comparison, token
 * generation, bearer parsing, and the Origin policy.
 */
export {
  SECRET_KEY_BYTES,
  SETTINGS_ENC_KEY_HELP,
  SETTINGS_ENC_KEY_VAR,
  SecretKeyError,
  decryptSecret,
  encryptSecret,
  parseSettingsEncKey,
} from './secret-box.js';
export { bearerTokenFrom, generateToken, safeTokenEqual } from './tokens.js';
export {
  CLIENT_ERRORS_DDL,
  ClientErrorStore,
  type ClientErrorDbLike,
  type ClientErrorStatement,
  type ClientErrorStoreOptions,
  type StoredClientErrorDevice,
  type StoredClientErrorInput,
  type StoredClientErrorKind,
  type StoredClientErrorRow,
} from './client-errors.js';
export { isOriginAllowed } from './origin.js';
// PA-66 / PA-228 / PA-238: Explicit HTTP proxy body framing, hop-by-hop header
// set, forwarding/navigation helpers, and safe error-code extraction shared
// between the Hub proxy (`apps/hub`) and the code-server proxy (`apps/server`).
export {
  HOP_BY_HOP_HEADERS,
  bodyFramingFor,
  errorCodeOf,
  isTopLevelNavigation,
  resolveClientIp,
  resolveClientProto,
  type BodyFraming,
} from './proxy-framing.js';
// PA-223: Sliding session expiry math and cookie attribute helpers shared by
// backend (`apps/server`) and Hub (`apps/hub`).
export {
  DEFAULT_SESSION_MAX_LIFETIME_HOURS,
  DEFAULT_SESSION_TOUCH_INTERVAL_MS,
  DEFAULT_SESSION_TTL_HOURS,
  MAX_SESSION_MAX_LIFETIME_HOURS,
  authCookieOptions,
  computeEffectiveSessionExpiry,
  computeInitialSessionExpiry,
  cookieMaxAgeSeconds,
  evaluateSessionValidation,
  hasSetCookieForName,
  type AuthCookieAttributes,
  type SessionExpiryPolicy,
  type SessionExpiryRow,
  type SessionValidationEvaluation,
} from './session-expiry.js';
// PA-225: WebAuthn passkey verification, single-use challenges and RP-ID/Origin
// checks. Shared here so backend and Hub enforce identical verification rules
// without duplicating cryptographic or counter-regression logic.
export {
  PASSKEY_CHALLENGE_TTL_MS,
  PASSKEY_CREDENTIAL_PREFIX_LEN,
  PASSKEY_MAX_PENDING_CHALLENGES,
  PasskeyChallengeStore,
  PasskeyService,
  extractWebAuthnHostname,
  isIpHostname,
  isSignCounterRegression,
  isWebAuthnEligibleUrl,
  passkeyCredentialPrefix,
  resolveWebAuthnOriginContext,
  toPasskeySummary,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type ConsumeChallengeResult,
  type CredentialDeviceType,
  type PasskeyChallengeKind,
  type PasskeyFailureReason,
  type PasskeyRepository,
  type PasskeyServiceOptions,
  type PasskeySummaryRecord,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type StartAuthenticationResult,
  type StoredPasskey,
  type VerifyAuthenticationResult,
  type VerifyRegistrationResult,
  type WebAuthnOriginResult,
} from './passkeys.js';
// PA-224: Device approval ("sign in with another device") in-memory store and
// non-reversible session public-id helpers shared by backend and Hub.
export {
  AUTH_SESSION_PREFIX_LENGTH,
  AUTH_SESSION_PUBLIC_ID_LENGTH,
  DEVICE_AUTH_MAX_PENDING,
  DEVICE_AUTH_POLL_INTERVAL_MS,
  DEVICE_AUTH_TTL_MS,
  DeviceApprovalStore,
  formatDeviceCode,
  normalizeDeviceCode,
  sessionIdPrefix,
  sessionPublicId,
  type DeviceApprovalApproved,
  type DeviceApprovalPollResult,
  type DeviceApprovalPreview,
  type DeviceApprovalStartResult,
  type DeviceApprovalStoreOptions,
} from './device-auth.js';
// PA-110: DNS-SD over multicast DNS. Here rather than in either app because
// the advertiser (`apps/server`) and the browser (`apps/hub`) are one
// contract — the service type, the TXT keys and the TTLs — and a second copy
// of any of them is how a Hub stops seeing backends with no error anywhere.
export {
  DnsDecodeError,
  HOST_RECORD_TTL_S,
  MDNS_ADDRESS,
  MDNS_PORT,
  MdnsAdvertiser,
  MdnsBrowser,
  POCKETAGENT_SERVICE_TYPE,
  RR_TYPE,
  SERVICE_RECORD_TTL_S,
  decodePacket,
  decodeTxt,
  dnsKey,
  encodePacket,
  encodeTxt,
  localIpv4Addresses,
  openMdnsSocket,
  type DiscoveredService,
  type DnsPacket,
  type DnsQuestion,
  type DnsRecord,
  type MdnsAdvertiserOptions,
  type MdnsBrowserOptions,
  type MdnsInterfaceAddress,
  type MdnsLogger,
  type MdnsPayload,
  type MdnsRemote,
  type MdnsTransport,
  type SrvData,
} from './mdns.js';
// PA-337: Native iOS/iPadOS APNs registration store, ES256 JWT signing,
// privacy-preserving payload builder, and direct/relay delivery shared by
// backend (`apps/server`) and Hub (`apps/hub`).
export {
  APNS_APPROVAL_CATEGORY,
  APNS_APPROVAL_OPEN_CATEGORY,
  APNS_LIVE_ACTIVITY_TOPIC_SUFFIX,
  APNS_PRODUCTION_ORIGIN,
  APNS_SANDBOX_ORIGIN,
  APNS_TOKEN_REFRESH_MS,
  ApnsConfigError,
  ApnsTokenProvider,
  DEFAULT_APNS_BUNDLE_ID,
  DEFAULT_MACOS_APNS_BUNDLE_ID,
  LIVE_ACTIVITY_TOKEN_TTL_MS,
  NATIVE_LIVE_ACTIVITY_TOKENS_DDL,
  NATIVE_PUSH_DEVICES_DDL,
  NATIVE_PUSH_META_DDL,
  NativePushService,
  buildApnsLiveActivityNotification,
  buildApnsNotification,
  classifyApnsPushKind,
  deriveLiveActivityUpdateFromEvent,
  deviceTokenPrefix,
  isGloballyRoutableApnsIp,
  isTerminalLiveActivityPhase,
  loadApnsPrivateKeyFromFile,
  loadApnsPrivateKeyFromPem,
  normalizeDeviceToken,
  parseApnsEnvConfig,
  resolveDirectApnsTopic,
  sanitizeApnsUrl,
  shouldPruneApnsDevice,
  type ApnsConfig,
  type ApnsDeliveryMode,
  type ApnsDeliveryResult,
  type ApnsDirectConfig,
  type ApnsDnsLookup,
  type ApnsDnsLookupRecord,
  type ApnsEnvironment,
  type ApnsHttp2Request,
  type ApnsHttp2SendFn,
  type ApnsLiveActivityContentState,
  type ApnsLiveActivityKind,
  type ApnsLiveActivityPhase,
  type ApnsLiveActivityWirePayload,
  type ApnsPlatform,
  type ApnsPushKind,
  type ApnsWirePayload,
  type BuiltApnsLiveActivityNotification,
  type BuiltApnsNotification,
  type LiveActivityTargetUpdate,
  type NativeLiveActivityRecord,
  type NativeLiveActivityRegisterInput,
  type NativePushDbLike,
  type NativePushDeviceRecord,
  type NativePushEventInput,
  type NativePushLogger,
  type NativePushPlatformType,
  type NativePushRegisterInput,
  type NativePushSendContext,
  type NativePushServiceOptions,
  type NativePushStatement,
  type NativePushStatusSnapshot,
} from './apns.js';
export { extractPushRouteIds } from './push-shared.js';
// PA-371: Pluggable Android push sender (FCM HTTP v1 via boot-time service-account
// credentials + UnifiedPush/ntfy webhook relay) sharing `native_push_devices` and
// strict privacy-preserving generic payload rules with APNs.
export {
  ANDROID_PUSH_CHANNEL_ACTIVITY,
  ANDROID_PUSH_CHANNEL_APPROVALS,
  ANDROID_PUSH_CHANNEL_CI,
  AndroidPushConfigError,
  AndroidRelayPushSender,
  DEFAULT_ANDROID_PACKAGE_ID,
  FCM_DEFAULT_TOKEN_URI,
  FCM_MESSAGING_SCOPE,
  FCM_SEND_API_ORIGIN,
  FCM_TOKEN_REFRESH_MARGIN_MS,
  FcmAccessTokenProvider,
  FcmHttpV1Sender,
  buildAndroidPushNotification,
  buildFcmV1MessageBody,
  channelForAndroidPushKind,
  loadFcmServiceAccountFromFile,
  parseAndroidPushEnvConfig,
  parseFcmServiceAccountJson,
  shouldPruneAndroidPushDevice,
  type AndroidPushChannelId,
  type AndroidPushConfig,
  type AndroidPushDeliveryResult,
  type AndroidPushSender,
  type AndroidPushWirePayload,
  type BuiltAndroidPushNotification,
  type FcmDirectConfig,
  type ParsedFcmServiceAccount,
} from './android-push.js';
// PA-346: Immutable static asset Cache-Control policy and HTTP compression
// bypass rules shared by backend (`apps/server`) and Hub (`apps/hub`).
export {
  CACHE_CONTROL_NO_STORE,
  HTTP_COMPRESS_ENCODINGS,
  HTTP_COMPRESS_THRESHOLD_BYTES,
  STATIC_CACHE_IMMUTABLE,
  STATIC_CACHE_VENDOR,
  isCompressibleContentType,
  shouldBypassCompressionForRoute,
  shouldDefaultNoStorePath,
  staticAssetCacheControl,
} from './static-caching.js';
