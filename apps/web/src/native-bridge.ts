/**
 * Thin, zero-overhead wrapper around `window.__pocketAgentNative`, injected by
 * the native iOS/iPadOS shell (`apps/ios`) at document start for the active
 * server origin (main frame only, outside page CSP `script-src`).
 *
 * Every method is a strict no-op in regular browsers when
 * `window.__pocketAgentNative` is undefined.
 */

export type NativePlatform = 'ios' | 'ipados';

export type NativeHapticStyle =
  | 'light'
  | 'medium'
  | 'heavy'
  | 'selection'
  | 'success'
  | 'warning'
  | 'error';

const VALID_HAPTIC_STYLES: ReadonlySet<string> = new Set<NativeHapticStyle>([
  'light',
  'medium',
  'heavy',
  'selection',
  'success',
  'warning',
  'error',
]);

export type NativeThemeSurfaceKind = 'light' | 'dark' | 'terminal';

export interface NativeThemeSurfacePayload {
  readonly surface: NativeThemeSurfaceKind;
  readonly backgroundHex: string;
}

export type NativeNetworkInterfaceType =
  | 'wifi'
  | 'cellular'
  | 'wired'
  | 'vpn'
  | 'other'
  | 'none';

export interface NativeNetworkChangeDetail {
  readonly online: boolean;
  readonly interfaceType: NativeNetworkInterfaceType;
  readonly generation: number;
}

export interface NativeTerminalZoomDetail {
  readonly delta: number;
}

export type NativeToastKind = 'clipboard' | 'info' | 'success';

export interface NativeToastPayload {
  readonly kind: NativeToastKind;
  readonly message: string;
}

export interface NativeWindowTitlePayload {
  readonly title: string;
  readonly subtitle?: string;
}

export const MAX_TOAST_MESSAGE_LENGTH = 120;
export const MAX_WINDOW_TITLE_LENGTH = 80;
export const MAX_WINDOW_SUBTITLE_LENGTH = 80;
export const MAX_QUICKLOOK_FILENAME_LENGTH = 200;
export const MAX_QUICKLOOK_URL_LENGTH = 4096;

const QUICKLOOK_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/bmp',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

const VALID_NETWORK_INTERFACES: ReadonlySet<string> = new Set<NativeNetworkInterfaceType>([
  'wifi',
  'cellular',
  'wired',
  'vpn',
  'other',
  'none',
]);
const VALID_TOAST_KINDS: ReadonlySet<string> = new Set<NativeToastKind>([
  'clipboard',
  'info',
  'success',
]);

const VALID_THEME_SURFACES: ReadonlySet<string> = new Set<NativeThemeSurfaceKind>([
  'light',
  'dark',
  'terminal',
]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Mirrors `styles.css` `--bg` for native UIKit safe-area/under-page sync (PA-346). */
export const NATIVE_SURFACE_LIGHT: NativeThemeSurfacePayload = Object.freeze({
  surface: 'light',
  backgroundHex: '#ffffff',
});

/** Mirrors `styles.css` `--console` for full-screen `TerminalPage` sync (PA-346). */
export const NATIVE_SURFACE_TERMINAL: NativeThemeSurfacePayload = Object.freeze({
  surface: 'terminal',
  backgroundHex: '#0b0e13',
});

export interface NativeCapabilities {
  readonly localNotify: boolean;
  readonly apns: boolean;
  readonly multiWindow: boolean;
  readonly audioSession: boolean;
  readonly pencilKit: boolean;
  readonly liveActivities: boolean;
  readonly documentScanner: boolean;
  readonly spotlight: boolean;
  readonly haptics: boolean;
  readonly nativeChrome: boolean;
  readonly quickLook: boolean;
}

export type NativeNavRouteKind =
  | 'home'
  | 'agents'
  | 'notes'
  | 'hub'
  | 'chat'
  | 'terminal'
  | 'notes-breakout'
  | 'ink-breakout'
  | 'other';

export type NativeDockTab = 'home' | 'agents' | 'notes' | 'hub';

export type NativeApprovalAgentKind = 'coding' | 'pocket';

export type NativeVoiceMode = 'gemini-live' | 'live-listen' | 'dictation' | 'ptt';

export interface NativeNavStatePayload {
  readonly routeKind: NativeNavRouteKind;
  readonly isHub: boolean;
  readonly activeTab: NativeDockTab | null;
  readonly pendingApprovals: number;
  readonly runningAgents: number;
  readonly showDock: boolean;
}

export interface NativeApprovalBannerPayload {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly hostId?: string;
  readonly agentKind: NativeApprovalAgentKind;
  readonly url: string;
}

export interface NativeDismissApprovalBannerPayload {
  readonly approvalId: string;
}

export interface NativeVoiceStatePayload {
  readonly active: boolean;
  readonly mode: NativeVoiceMode | null;
  readonly muted: boolean;
  readonly level: number;
}

export type NativeChromeActionKind =
  | 'dock-tab'
  | 'quick-capture'
  | 'approval-open'
  | 'approval-allow'
  | 'approval-deny'
  | 'voice-toggle-mute'
  | 'voice-mute'
  | 'voice-unmute'
  | 'voice-stop'
  | 'status-pill-open-agents';

export type NativeChromeActionSource =
  | 'dock'
  | 'approval-banner'
  | 'voice-hud'
  | 'remote-command'
  | 'status-pill';

export interface NativeChromeActionDetail {
  readonly action: NativeChromeActionKind;
  readonly tab?: NativeDockTab;
  readonly approvalId?: string;
  readonly sessionId?: string;
  readonly hostId?: string;
  readonly agentKind?: NativeApprovalAgentKind;
  readonly url?: string;
  readonly source?: NativeChromeActionSource;
}

const VALID_NAV_ROUTE_KINDS: ReadonlySet<string> = new Set<NativeNavRouteKind>([
  'home',
  'agents',
  'notes',
  'hub',
  'chat',
  'terminal',
  'notes-breakout',
  'ink-breakout',
  'other',
]);
const VALID_DOCK_TABS: ReadonlySet<string> = new Set<NativeDockTab>([
  'home',
  'agents',
  'notes',
  'hub',
]);
const VALID_APPROVAL_AGENT_KINDS: ReadonlySet<string> = new Set<NativeApprovalAgentKind>([
  'coding',
  'pocket',
]);
const VALID_VOICE_MODES: ReadonlySet<string> = new Set<NativeVoiceMode>([
  'gemini-live',
  'live-listen',
  'dictation',
  'ptt',
]);
const VALID_CHROME_ACTIONS: ReadonlySet<string> = new Set<NativeChromeActionKind>([
  'dock-tab',
  'quick-capture',
  'approval-open',
  'approval-allow',
  'approval-deny',
  'voice-toggle-mute',
  'voice-mute',
  'voice-unmute',
  'voice-stop',
  'status-pill-open-agents',
]);
const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type NativeNotifyKind = 'approval' | 'turn-complete' | 'idle' | 'info';

export interface NativeNotifyPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  kind?: NativeNotifyKind;
}

export interface NativeKeyEventDetail {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  sequence?: string;
}

export interface NativeNavigateEventDetail {
  route?: string;
  action?: string;
  notificationTag?: string;
}

export type NativeInkBackground = 'white' | 'transparent';
export type NativeInkDrawingPolicy = 'anyInput' | 'pencilOnly';
export type NativeInkCancelReason =
  | 'user'
  | 'empty'
  | 'unavailable'
  | 'busy'
  | 'dismissed'
  | 'failed';

export interface NativeInkSheetOptions {
  requestId?: string;
  title?: string;
  includeVectorStrokes?: boolean;
  scale?: number;
  background?: NativeInkBackground;
  canvasWidthPt?: number;
  canvasHeightPt?: number;
  drawingPolicy?: NativeInkDrawingPolicy;
}

export interface NativeInkBoundsPt {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeInkPoint {
  readonly x: number;
  readonly y: number;
  readonly xPt: number;
  readonly yPt: number;
  readonly pressure: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly altitudeRad: number;
  readonly azimuthRad: number;
  readonly widthPt: number;
  readonly opacity: number;
  readonly tOffsetMs: number;
}

export interface NativeInkStroke {
  readonly index: number;
  readonly inkType: string;
  readonly mappedTool: string;
  readonly color: string;
  readonly opacity: number;
  readonly baseWidthPt: number;
  readonly createdAt: string;
  readonly points: readonly NativeInkPoint[];
}

export interface NativeInkVectorPayload {
  readonly version: number;
  readonly coordinateSpace: string;
  readonly canvasWidthPt: number;
  readonly canvasHeightPt: number;
  readonly boundsPt: NativeInkBoundsPt;
  readonly truncated: boolean;
  readonly strokes: readonly NativeInkStroke[];
}

export interface NativeInkDoneResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly pngBase64: string;
  readonly mimeType: 'image/png';
  readonly widthPx: number;
  readonly heightPx: number;
  readonly scale: number;
  readonly canvasWidthPt: number;
  readonly canvasHeightPt: number;
  readonly boundsPt: NativeInkBoundsPt;
  readonly strokeCount: number;
  readonly pointCount: number;
  readonly exportDurationMs: number;
  readonly background: NativeInkBackground;
  readonly createdAt: string;
  readonly vector?: NativeInkVectorPayload | null;
}

export interface NativeInkCancelledResult {
  readonly requestId: string;
  readonly status: 'cancelled';
  readonly reason: NativeInkCancelReason;
}

export type NativeInkSheetResult = NativeInkDoneResult | NativeInkCancelledResult;

export type NativeLiveActivityKind = 'agent' | 'ci';
export type NativeLiveActivityPhase =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'idle'
  | 'completed'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'no_build';

export interface NativeLiveActivitySyncPayload {
  activityKind: NativeLiveActivityKind;
  targetId: string;
  hostId?: string;
  /** Strictly on-device display label (never sent to APNs). */
  displayTitle: string;
  deepLinkHash: string;
  phase: NativeLiveActivityPhase;
  pendingApprovals?: number;
  progressPct?: number | null;
  startedAtEpochSec?: number | null;
}

export interface NativeLiveActivityEndPayload {
  activityKind: NativeLiveActivityKind;
  targetId: string;
  hostId?: string;
  phase?: NativeLiveActivityPhase;
  immediate?: boolean;
}

export type NativeDocumentScanOutputFormat = 'pdf' | 'jpeg';
export type NativeDocumentScanCancelReason =
  | 'user'
  | 'empty'
  | 'unavailable'
  | 'busy'
  | 'dismissed'
  | 'locked'
  | 'too_large'
  | 'failed';

export interface NativeDocumentScannerOptions {
  requestId?: string;
  outputFormat?: NativeDocumentScanOutputFormat;
  maxPages?: number;
}

export interface NativeDocumentScanJPEGPage {
  readonly index: number;
  readonly mimeType: 'image/jpeg';
  readonly jpegBase64: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly byteLength: number;
}

export interface NativeDocumentScanDonePDFResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly outputFormat: 'pdf';
  readonly mimeType: 'application/pdf';
  readonly pdfBase64: string;
  readonly byteLength: number;
  readonly pageCount: number;
  readonly scannedPageCount?: number;
  readonly truncated?: boolean;
  readonly createdAt: string;
}

export interface NativeDocumentScanDoneJPEGResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly outputFormat: 'jpeg';
  readonly mimeType: 'image/jpeg';
  readonly pages: readonly NativeDocumentScanJPEGPage[];
  readonly byteLength: number;
  readonly pageCount: number;
  readonly scannedPageCount?: number;
  readonly truncated?: boolean;
  readonly createdAt: string;
}

export interface NativeDocumentScanCancelledResult {
  readonly requestId: string;
  readonly status: 'cancelled';
  readonly reason: NativeDocumentScanCancelReason;
}

export type NativeDocumentScanResult =
  | NativeDocumentScanDonePDFResult
  | NativeDocumentScanDoneJPEGResult
  | NativeDocumentScanCancelledResult;

export type NativeQuickLookCancelReason =
  | 'user'
  | 'unmodified'
  | 'unavailable'
  | 'busy'
  | 'dismissed'
  | 'locked'
  | 'too_large'
  | 'fetch_failed'
  | 'unauthorized_origin'
  | 'failed';

export interface NativeQuickLookOptions {
  requestId?: string;
  url: string;
  filename: string;
  mimeType: string;
  allowMarkup?: boolean;
}

export interface NativeQuickLookDoneResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly annotated: true;
  readonly filename: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly byteLength: number;
  readonly createdAt: string;
}

export interface NativeQuickLookCancelledResult {
  readonly requestId: string;
  readonly status: 'cancelled';
  readonly annotated: false;
  readonly reason: NativeQuickLookCancelReason;
}

export type NativeQuickLookResult =
  | NativeQuickLookDoneResult
  | NativeQuickLookCancelledResult;

export type NativeSpotlightItemKind = 'server' | 'note' | 'project' | 'workspace';

export interface NativeSpotlightItem {
  readonly id: string;
  readonly kind: NativeSpotlightItemKind;
  readonly title: string;
  readonly route: string;
}

export interface NativeSpotlightSyncPayload {
  readonly serverId: string;
  readonly items: readonly NativeSpotlightItem[];
}

export type NativeSpotlightResyncReason = 'enabled' | 'unlocked';

export interface NativeSpotlightResyncDetail {
  readonly reason?: NativeSpotlightResyncReason;
}

export const MAX_SPOTLIGHT_ITEMS = 100;
export const MAX_SPOTLIGHT_SERVER_ID_LENGTH = 128;
export const MAX_SPOTLIGHT_ITEM_ID_LENGTH = 128;
export const MAX_SPOTLIGHT_TITLE_LENGTH = 120;
export const MAX_SPOTLIGHT_ROUTE_LENGTH = 512;
export const MAX_SPOTLIGHT_PAYLOAD_BYTES = 64 * 1024;

const SPOTLIGHT_SERVER_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SPOTLIGHT_ITEM_ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const SPOTLIGHT_CREDENTIAL_PREFIXES = [
  'pah_',
  'pam_',
  'pan_',
  'phm_',
  'pax_',
  'pab_',
  'pad_',
] as const;
const SPOTLIGHT_SENSITIVE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'apikey',
  'api_key',
  'auth',
  'authorization',
  'cookie',
  'session',
  'sid',
]);

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(value: string): number {
  if (utf8Encoder) return utf8Encoder.encode(value).byteLength;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function isValidSpotlightServerId(value: string): boolean {
  return (
    SPOTLIGHT_SERVER_ID_RE.test(value) &&
    value.length <= MAX_SPOTLIGHT_SERVER_ID_LENGTH &&
    !value.includes('..')
  );
}

export function isValidSpotlightItemId(value: string): boolean {
  return (
    SPOTLIGHT_ITEM_ID_RE.test(value) &&
    value.length <= MAX_SPOTLIGHT_ITEM_ID_LENGTH &&
    !value.includes('..')
  );
}

/**
 * Mirrors Swift's `SpotlightRequestValidator.looksLikeSecret` so secret-like
 * titles are skipped before crossing the bridge rather than failing validation.
 */
export function isSecretLikeSpotlightTitle(text: string): boolean {
  const lower = text.toLowerCase();
  if (lower.includes('-----begin ') || lower.includes('bearer ')) {
    return true;
  }
  const tokens = text.split(/[\s=:"'()]+/);
  for (const token of tokens) {
    if (!token) continue;
    const tLower = token.toLowerCase();
    for (const prefix of SPOTLIGHT_CREDENTIAL_PREFIXES) {
      if (tLower.startsWith(prefix) && token.length >= 12) {
        return true;
      }
    }
    if (
      (tLower.startsWith('sk-') || tLower.startsWith('ghp_') || tLower.startsWith('xoxb-')) &&
      token.length >= 20
    ) {
      return true;
    }
  }
  return false;
}

function containsSensitiveSpotlightQueryParam(route: string): boolean {
  const qIndex = route.indexOf('?');
  if (qIndex === -1) return false;
  const query = route.slice(qIndex + 1);
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    const name = (eq === -1 ? pair : pair.slice(0, eq)).toLowerCase();
    if (SPOTLIGHT_SENSITIVE_QUERY_PARAMS.has(name)) return true;
  }
  return false;
}

export function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Truncates `value` to at most `maxCodePoints` Unicode scalar values while
 * dropping any unpaired UTF-16 surrogates, so `JSON.stringify` never emits
 * lone `\ud800`–`\udfff` escapes and Swift's `String.count` stays <= `maxCodePoints`.
 */
export function truncateSafeUnicode(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  let out = '';
  let count = 0;
  for (let i = 0; i < value.length && count < maxCodePoints; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i += 1;
        count += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
      count += 1;
    }
  }
  return out;
}

export function normalizeSafeSpotlightRoute(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed) || hasUnpairedSurrogate(trimmed)) return null;
  const route = trimmed.startsWith('/#') ? trimmed.slice(1) : trimmed;
  if (!route.startsWith('#/') || route.startsWith('#//')) return null;
  const qIndex = route.indexOf('?');
  const pathPart = qIndex === -1 ? route.slice(1) : route.slice(1, qIndex);
  if (pathPart.split('/').some((seg) => seg === '..')) return null;
  if (
    route.length > MAX_SPOTLIGHT_ROUTE_LENGTH ||
    utf8ByteLength(route) > MAX_SPOTLIGHT_ROUTE_LENGTH
  ) {
    return null;
  }
  if (containsSensitiveSpotlightQueryParam(route)) return null;
  return route;
}

export function sanitizeSpotlightItem(item: NativeSpotlightItem): NativeSpotlightItem | null {
  if (!item || typeof item !== 'object') return null;
  if (
    item.kind !== 'server' &&
    item.kind !== 'note' &&
    item.kind !== 'project' &&
    item.kind !== 'workspace'
  ) {
    return null;
  }
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id || !isValidSpotlightItemId(id)) return null;
  const rawTitle = typeof item.title === 'string' ? item.title : '';
  const collapsed = rawTitle.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  if (!collapsed || isSecretLikeSpotlightTitle(collapsed)) return null;
  const title = truncateSafeUnicode(collapsed, MAX_SPOTLIGHT_TITLE_LENGTH).trim();
  if (!title || isSecretLikeSpotlightTitle(title)) return null;
  const route = typeof item.route === 'string' ? normalizeSafeSpotlightRoute(item.route) : null;
  if (!route) return null;
  return { id, kind: item.kind, title, route };
}

/**
 * Strips disallowed fields, skips invalid/oversized/secret-like entries,
 * deduplicates by `id`, and trims lowest-priority trailing items so the
 * serialized bridge message stays strictly within `maxPayloadBytes` (64 KB).
 */
export function sanitizeSpotlightItemsForPayload(
  serverId: string,
  items: readonly NativeSpotlightItem[],
  maxPayloadBytes = MAX_SPOTLIGHT_PAYLOAD_BYTES,
): NativeSpotlightItem[] {
  const baseBytes = utf8ByteLength(
    JSON.stringify({ type: 'syncSpotlightItems', serverId, items: [] }),
  );
  if (baseBytes > maxPayloadBytes) return [];

  const safeItems: NativeSpotlightItem[] = [];
  const seenIds = new Set<string>();
  let usedBytes = baseBytes;

  for (const rawItem of items) {
    if (safeItems.length >= MAX_SPOTLIGHT_ITEMS) break;
    const sanitized = sanitizeSpotlightItem(rawItem);
    if (!sanitized) continue;
    if (seenIds.has(sanitized.id)) continue;
    const entryBytes =
      utf8ByteLength(JSON.stringify(sanitized)) + (safeItems.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes > maxPayloadBytes) {
      break;
    }
    seenIds.add(sanitized.id);
    safeItems.push(sanitized);
    usedBytes += entryBytes;
  }

  return safeItems;
}

export function isAllowedQuickLookMimeType(mimeType: string): boolean {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return QUICKLOOK_MIME_ALLOWLIST.has(base);
}

export function sanitizeQuickLookFilename(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const lastSeg = (raw.replace(/\\/g, '/').split('/').pop() ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\ufeff\u202a-\u202e\u2066-\u2069:]/g, '')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  if (!lastSeg || lastSeg === '.' || lastSeg === '..') return null;
  const dotIdx = lastSeg.lastIndexOf('.');
  let cleaned: string;
  if (
    dotIdx > 0 &&
    dotIdx < lastSeg.length - 1 &&
    /^[a-z0-9]{1,16}$/i.test(lastSeg.slice(dotIdx + 1))
  ) {
    const ext = lastSeg.slice(dotIdx);
    const stem = truncateSafeUnicode(
      lastSeg.slice(0, dotIdx),
      Math.max(1, MAX_QUICKLOOK_FILENAME_LENGTH - ext.length),
    ).trim();
    cleaned = `${stem || 'preview'}${ext}`;
  } else {
    cleaned = truncateSafeUnicode(lastSeg, MAX_QUICKLOOK_FILENAME_LENGTH).trim();
  }
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  return cleaned;
}

export interface PocketAgentNativeBridge {
  readonly platform: NativePlatform;
  readonly appVersion: string;
  readonly serverId?: string | null;
  readonly capabilities: NativeCapabilities;
  setAudioActive(active: boolean): void;
  notify(payload: NativeNotifyPayload): void;
  openWindow(hashOrUrl: string): void;
  setTerminalFocused(focused: boolean): void;
  openServerSwitcher(): void;
  /** PA-337: Optional auth lifecycle hint so the native shell registers/unregisters APNs tokens. */
  setAuthenticated?(authenticated: boolean): void;
  /** PA-336: Opt-in native PencilKit ink latency benchmark sheet (iPad only). */
  openNativeInkSheet?(options?: NativeInkSheetOptions): Promise<NativeInkSheetResult>;
  /** PA-338: Start or update an on-device Live Activity (PaidRelease only). */
  syncLiveActivity?(payload: NativeLiveActivitySyncPayload): void;
  /** PA-338: End an active on-device Live Activity (PaidRelease only). */
  endLiveActivity?(payload: NativeLiveActivityEndPayload): void;
  /** PA-349: VisionKit document & whiteboard scanner (in-memory PDF or JPEG pages). */
  openDocumentScanner?(options?: NativeDocumentScannerOptions): Promise<NativeDocumentScanResult>;
  /** PA-349: Opt-in on-device CoreSpotlight indexing (titles & opaque routes only). */
  syncSpotlightItems?(payload: NativeSpotlightSyncPayload): void;
  /** PA-347: Trigger a native UIKit haptic pulse (closed enum, denied while locked). */
  haptic?(style: NativeHapticStyle): void;
  /** PA-347: Enable/disable the native left-edge swipe-back recognizer per route. */
  setSwipeBackEnabled?(enabled: boolean): void;
  /** PA-346: Sync native under-page/safe-area background and status bar style. */
  setThemeSurface?(payload: NativeThemeSurfacePayload): void;
  /** PA-348: Sync top-level navigation, dock visibility, and agent/approval counts. */
  syncNavState?(payload: NativeNavStatePayload): void;
  /** PA-348: Surface a generic floating approval banner (opaque IDs & route only). */
  showApprovalBanner?(payload: NativeApprovalBannerPayload): void;
  /** PA-348: Dismiss a floating approval banner by opaque `approvalId`. */
  dismissApprovalBanner?(payload: NativeDismissApprovalBannerPayload): void;
  /** PA-348: Sync active voice session mode, mute state, and normalized audio level. */
  syncVoiceState?(payload: NativeVoiceStatePayload): void;
  /** PA-350: Display a short transient native frosted-glass pill toast (denied while locked). */
  showToast?(payload: NativeToastPayload): void;
  /** PA-350: Update per-scene iPad Stage Manager / App Switcher window title metadata. */
  setWindowTitle?(payload: NativeWindowTitlePayload): void;
  /** PA-350: Acquire or release this web scene's idle-timer keep-awake lease. */
  setKeepAwake?(active: boolean): void;
  /** PA-351: Present native QLPreviewController (+ optional Apple Pencil Markup). */
  openQuickLook?(options: NativeQuickLookOptions): Promise<NativeQuickLookResult>;
}

declare global {
  interface Window {
    __pocketAgentNative?: PocketAgentNativeBridge;
  }
}

export const NATIVE_KEY_EVENT = 'pocketagent:native-key';
export const NATIVE_NAVIGATE_EVENT = 'pocketagent:navigate';
export const NATIVE_INK_RESULT_EVENT = 'pocketagent:native-ink-result';
export const NATIVE_SCAN_RESULT_EVENT = 'pocketagent:native-scan-result';
export const NATIVE_SPOTLIGHT_RESYNC_EVENT = 'pocketagent:native-spotlight-resync';
export const NATIVE_CHROME_ACTION_EVENT = 'pocketagent:native-chrome-action';
export const NATIVE_NETWORK_CHANGE_EVENT = 'pocketagent:network-change';
export const NATIVE_TERMINAL_ZOOM_EVENT = 'pocketagent:terminal-zoom';
export const NATIVE_QUICKLOOK_RESULT_EVENT = 'pocketagent:native-quicklook-result';
export const QUICK_CAPTURE_EVENT = 'pocketagent:open-quick-capture';

const EMPTY_CAPABILITIES: NativeCapabilities = Object.freeze({
  localNotify: false,
  apns: false,
  multiWindow: false,
  audioSession: false,
  pencilKit: false,
  liveActivities: false,
  documentScanner: false,
  spotlight: false,
  haptics: false,
  nativeChrome: false,
  quickLook: false,
});

export function getNativeBridge(): PocketAgentNativeBridge | null {
  if (typeof window === 'undefined') return null;
  const candidate = window.__pocketAgentNative;
  return candidate && typeof candidate === 'object' ? candidate : null;
}

export function isNativeApp(): boolean {
  return getNativeBridge() !== null;
}

function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    // Native bridge is optional; never let a teardown or WebKit error break web UI.
  }
}

export const nativeBridge = {
  get isAvailable(): boolean {
    return isNativeApp();
  },

  get platform(): NativePlatform | null {
    return getNativeBridge()?.platform ?? null;
  },

  get appVersion(): string | null {
    return getNativeBridge()?.appVersion ?? null;
  },

  get serverId(): string | null {
    const id = getNativeBridge()?.serverId;
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
  },

  get capabilities(): NativeCapabilities {
    return getNativeBridge()?.capabilities ?? EMPTY_CAPABILITIES;
  },

  setAudioActive(active: boolean): void {
    const bridge = getNativeBridge();
    if (!bridge || !bridge.capabilities?.audioSession) return;
    safeCall(() => bridge.setAudioActive(Boolean(active)));
  },

  notify(payload: NativeNotifyPayload): void {
    const bridge = getNativeBridge();
    if (!bridge || !bridge.capabilities?.localNotify) return;
    safeCall(() => bridge.notify(payload));
  },

  openWindow(hashOrUrl: string): boolean {
    const bridge = getNativeBridge();
    if (!bridge || !bridge.capabilities?.multiWindow || !hashOrUrl) return false;
    let invoked = false;
    safeCall(() => {
      bridge.openWindow(hashOrUrl);
      invoked = true;
    });
    return invoked;
  },

  setTerminalFocused(focused: boolean): void {
    const bridge = getNativeBridge();
    if (!bridge) return;
    safeCall(() => bridge.setTerminalFocused(Boolean(focused)));
  },

  openServerSwitcher(): void {
    const bridge = getNativeBridge();
    if (!bridge) return;
    safeCall(() => bridge.openServerSwitcher());
  },

  setAuthenticated(authenticated: boolean): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.setAuthenticated !== 'function') return;
    safeCall(() => bridge.setAuthenticated?.(Boolean(authenticated)));
  },

  openNativeInkSheet(options?: NativeInkSheetOptions): Promise<NativeInkSheetResult> {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.pencilKit ||
      typeof bridge.openNativeInkSheet !== 'function'
    ) {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
    try {
      return Promise.resolve(bridge.openNativeInkSheet(options)).catch(() => ({
        requestId: '',
        status: 'cancelled' as const,
        reason: 'failed' as const,
      }));
    } catch {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
  },

  syncLiveActivity(payload: NativeLiveActivitySyncPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.liveActivities ||
      typeof bridge.syncLiveActivity !== 'function'
    ) {
      return;
    }
    safeCall(() => bridge.syncLiveActivity?.(payload));
  },

  endLiveActivity(payload: NativeLiveActivityEndPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.liveActivities ||
      typeof bridge.endLiveActivity !== 'function'
    ) {
      return;
    }
    safeCall(() => bridge.endLiveActivity?.(payload));
  },

  openDocumentScanner(options?: NativeDocumentScannerOptions): Promise<NativeDocumentScanResult> {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.documentScanner ||
      typeof bridge.openDocumentScanner !== 'function'
    ) {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
    try {
      return Promise.resolve(bridge.openDocumentScanner(options)).catch(() => ({
        requestId: '',
        status: 'cancelled' as const,
        reason: 'failed' as const,
      }));
    } catch {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
  },

  syncSpotlightItems(payload: NativeSpotlightSyncPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.spotlight ||
      typeof bridge.syncSpotlightItems !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) return;
    const serverId = payload.serverId?.trim() || bridge.serverId?.trim() || '';
    if (!serverId || !isValidSpotlightServerId(serverId)) return;
    // Defensively forward strictly validated `{ id, kind, title, route }` entries
    // trimmed to fit the 64 KB native bridge byte cap so no bad item or oversized
    // batch can cause native rejection.
    const safeItems = sanitizeSpotlightItemsForPayload(serverId, payload.items);
    safeCall(() => bridge.syncSpotlightItems?.({ serverId, items: safeItems }));
  },

  haptic(style: NativeHapticStyle): void {
    const bridge = getNativeBridge();
    if (!bridge || !bridge.capabilities?.haptics || typeof bridge.haptic !== 'function') return;
    if (typeof style !== 'string' || !VALID_HAPTIC_STYLES.has(style)) return;
    safeCall(() => bridge.haptic?.(style));
  },

  setSwipeBackEnabled(enabled: boolean): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.setSwipeBackEnabled !== 'function') return;
    safeCall(() => bridge.setSwipeBackEnabled?.(Boolean(enabled)));
  },

  setThemeSurface(payload: NativeThemeSurfacePayload): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.setThemeSurface !== 'function') return;
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.surface !== 'string' || !VALID_THEME_SURFACES.has(payload.surface)) return;
    if (typeof payload.backgroundHex !== 'string' || !HEX_COLOR_RE.test(payload.backgroundHex)) {
      return;
    }
    const normalized: NativeThemeSurfacePayload = {
      surface: payload.surface,
      backgroundHex: payload.backgroundHex.toLowerCase(),
    };
    safeCall(() => bridge.setThemeSurface?.(normalized));
  },

  syncNavState(payload: NativeNavStatePayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.nativeChrome ||
      typeof bridge.syncNavState !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.routeKind !== 'string' || !VALID_NAV_ROUTE_KINDS.has(payload.routeKind)) {
      return;
    }
    const activeTab =
      typeof payload.activeTab === 'string' && VALID_DOCK_TABS.has(payload.activeTab)
        ? payload.activeTab
        : null;
    const pendingApprovals =
      typeof payload.pendingApprovals === 'number' && Number.isFinite(payload.pendingApprovals)
        ? Math.max(0, Math.min(999, Math.trunc(payload.pendingApprovals)))
        : 0;
    const runningAgents =
      typeof payload.runningAgents === 'number' && Number.isFinite(payload.runningAgents)
        ? Math.max(0, Math.min(999, Math.trunc(payload.runningAgents)))
        : 0;
    // Strip any extra properties defensively so only closed-enum metadata crosses the bridge.
    safeCall(() =>
      bridge.syncNavState?.({
        routeKind: payload.routeKind,
        isHub: Boolean(payload.isHub),
        activeTab,
        pendingApprovals,
        runningAgents,
        showDock: Boolean(payload.showDock),
      }),
    );
  },

  showApprovalBanner(payload: NativeApprovalBannerPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.nativeChrome ||
      typeof bridge.showApprovalBanner !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId.trim() : '';
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
    if (!OPAQUE_ID_RE.test(approvalId) || !OPAQUE_ID_RE.test(sessionId)) return;
    if (
      typeof payload.agentKind !== 'string' ||
      !VALID_APPROVAL_AGENT_KINDS.has(payload.agentKind)
    ) {
      return;
    }
    const safeUrl = normalizeSafeHashRoute(rawUrl);
    if (!safeUrl || safeUrl.length > 512) return;
    let hostId: string | undefined;
    if (typeof payload.hostId === 'string') {
      const trimmedHost = payload.hostId.trim();
      if (trimmedHost.length > 0) {
        if (!OPAQUE_ID_RE.test(trimmedHost)) return;
        hostId = trimmedHost;
      }
    }
    safeCall(() =>
      bridge.showApprovalBanner?.({
        approvalId,
        sessionId,
        ...(hostId ? { hostId } : {}),
        agentKind: payload.agentKind,
        url: safeUrl,
      }),
    );
  },

  dismissApprovalBanner(payload: NativeDismissApprovalBannerPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.nativeChrome ||
      typeof bridge.dismissApprovalBanner !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId.trim() : '';
    if (!OPAQUE_ID_RE.test(approvalId)) return;
    safeCall(() => bridge.dismissApprovalBanner?.({ approvalId }));
  },

  syncVoiceState(payload: NativeVoiceStatePayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.nativeChrome ||
      typeof bridge.syncVoiceState !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const active = Boolean(payload.active);
    const mode =
      typeof payload.mode === 'string' && VALID_VOICE_MODES.has(payload.mode) ? payload.mode : null;
    if (active && mode === null) return;
    const rawLevel =
      typeof payload.level === 'number' && Number.isFinite(payload.level) ? payload.level : 0;
    const level = Math.max(0, Math.min(1, rawLevel));
    safeCall(() =>
      bridge.syncVoiceState?.({
        active,
        mode,
        muted: Boolean(payload.muted),
        level,
      }),
    );
  },

  showToast(payload: NativeToastPayload): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.showToast !== 'function') return;
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.kind !== 'string' || !VALID_TOAST_KINDS.has(payload.kind)) return;
    if (typeof payload.message !== 'string') return;
    const collapsed = payload.message.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
    const message = truncateSafeUnicode(collapsed, MAX_TOAST_MESSAGE_LENGTH).trim();
    if (!message) return;
    safeCall(() =>
      bridge.showToast?.({
        kind: payload.kind,
        message,
      }),
    );
  },

  setWindowTitle(payload: NativeWindowTitlePayload): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.setWindowTitle !== 'function') return;
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.title !== 'string') return;
    const collapsedTitle = payload.title.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
    const title = truncateSafeUnicode(collapsedTitle, MAX_WINDOW_TITLE_LENGTH).trim();
    if (!title) return;
    let subtitle: string | undefined;
    if (typeof payload.subtitle === 'string') {
      const collapsedSub = payload.subtitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const truncatedSub = truncateSafeUnicode(collapsedSub, MAX_WINDOW_SUBTITLE_LENGTH).trim();
      if (truncatedSub) subtitle = truncatedSub;
    }
    safeCall(() =>
      bridge.setWindowTitle?.(subtitle ? { title, subtitle } : { title }),
    );
  },

  setKeepAwake(active: boolean): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.setKeepAwake !== 'function') return;
    safeCall(() => bridge.setKeepAwake?.(Boolean(active)));
  },

  openQuickLook(options: NativeQuickLookOptions): Promise<NativeQuickLookResult> {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.quickLook ||
      typeof bridge.openQuickLook !== 'function'
    ) {
      return Promise.resolve({
        requestId: '',
        status: 'cancelled',
        annotated: false,
        reason: 'unavailable',
      });
    }
    if (!options || typeof options !== 'object') {
      return Promise.resolve({
        requestId: '',
        status: 'cancelled',
        annotated: false,
        reason: 'failed',
      });
    }
    const url = typeof options.url === 'string' ? options.url.trim() : '';
    const mimeType =
      typeof options.mimeType === 'string'
        ? (options.mimeType.split(';')[0]?.trim().toLowerCase() ?? '')
        : '';
    const filename = sanitizeQuickLookFilename(options.filename);
    if (
      !url ||
      url.length > MAX_QUICKLOOK_URL_LENGTH ||
      !filename ||
      !QUICKLOOK_MIME_ALLOWLIST.has(mimeType)
    ) {
      return Promise.resolve({
        requestId: typeof options.requestId === 'string' ? options.requestId : '',
        status: 'cancelled',
        annotated: false,
        reason: 'failed',
      });
    }
    const sanitizedOptions: NativeQuickLookOptions = {
      ...(typeof options.requestId === 'string' && OPAQUE_ID_RE.test(options.requestId)
        ? { requestId: options.requestId }
        : {}),
      url,
      filename,
      mimeType,
      allowMarkup: Boolean(options.allowMarkup),
    };
    try {
      return Promise.resolve(bridge.openQuickLook(sanitizedOptions)).catch(() => ({
        requestId: sanitizedOptions.requestId ?? '',
        status: 'cancelled' as const,
        annotated: false as const,
        reason: 'failed' as const,
      }));
    } catch {
      return Promise.resolve({
        requestId: sanitizedOptions.requestId ?? '',
        status: 'cancelled',
        annotated: false,
        reason: 'unavailable',
      });
    }
  },

  onNetworkChange(
    listener: (
      detail: NativeNetworkChangeDetail,
      event: CustomEvent<NativeNetworkChangeDetail>,
    ) => void,
  ): () => void {
    if (!isNativeApp() || typeof window.addEventListener !== 'function') {
      return () => {};
    }
    return subscribeNetworkChange(listener);
  },

  onTerminalZoom(
    listener: (
      detail: NativeTerminalZoomDetail,
      event: CustomEvent<NativeTerminalZoomDetail>,
    ) => void,
  ): () => void {
    if (!isNativeApp() || typeof window.addEventListener !== 'function') {
      return () => {};
    }
    return subscribeTerminalZoom(listener);
  },

  onNativeChromeAction(
    listener: (
      detail: NativeChromeActionDetail,
      event: CustomEvent<NativeChromeActionDetail>,
    ) => void,
  ): () => void {
    if (!isNativeApp() || typeof window.addEventListener !== 'function') {
      return () => {};
    }
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeChromeActionDetail>;
      const detail = event.detail;
      if (!detail || typeof detail !== 'object') return;
      if (typeof detail.action !== 'string' || !VALID_CHROME_ACTIONS.has(detail.action)) return;
      listener(detail, event);
    };
    window.addEventListener(NATIVE_CHROME_ACTION_EVENT, handler);
    return () => window.removeEventListener(NATIVE_CHROME_ACTION_EVENT, handler);
  },

  onNativeKey(
    listener: (detail: NativeKeyEventDetail, event: CustomEvent<NativeKeyEventDetail>) => void,
  ): () => void {
    if (!isNativeApp() || typeof window.addEventListener !== 'function') {
      return () => {};
    }
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeKeyEventDetail>;
      if (!event.detail || typeof event.detail.key !== 'string') return;
      listener(event.detail, event);
    };
    window.addEventListener(NATIVE_KEY_EVENT, handler);
    return () => window.removeEventListener(NATIVE_KEY_EVENT, handler);
  },

  onNavigate(
    listener: (
      detail: NativeNavigateEventDetail,
      event: CustomEvent<NativeNavigateEventDetail>,
    ) => void,
  ): () => void {
    if (!isNativeApp() || typeof window.addEventListener !== 'function') {
      return () => {};
    }
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeNavigateEventDetail>;
      if (!event.detail || typeof event.detail !== 'object') return;
      listener(event.detail, event);
    };
    window.addEventListener(NATIVE_NAVIGATE_EVENT, handler);
    return () => window.removeEventListener(NATIVE_NAVIGATE_EVENT, handler);
  },

  onSpotlightResync(
    listener: (
      detail: NativeSpotlightResyncDetail,
      event: CustomEvent<NativeSpotlightResyncDetail>,
    ) => void,
  ): () => void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.spotlight ||
      typeof window.addEventListener !== 'function'
    ) {
      return () => {};
    }
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeSpotlightResyncDetail>;
      const rawDetail = event.detail;
      const reason =
        rawDetail &&
        typeof rawDetail === 'object' &&
        (rawDetail.reason === 'enabled' || rawDetail.reason === 'unlocked')
          ? rawDetail.reason
          : undefined;
      listener(reason ? { reason } : {}, event);
    };
    window.addEventListener(NATIVE_SPOTLIGHT_RESYNC_EVENT, handler);
    return () => window.removeEventListener(NATIVE_SPOTLIGHT_RESYNC_EVENT, handler);
  },
};

/**
 * Translates a `pocketagent:native-key` payload into raw terminal bytes for
 * `xterm.js` / PTY input, or `null` for non-byte commands like `Cmd+K`.
 */
export function resolveNativeTerminalSequence(detail: NativeKeyEventDetail): string | null {
  if (typeof detail.sequence === 'string' && detail.sequence.length > 0) {
    return detail.sequence;
  }
  if (detail.key === 'Escape' && !detail.ctrlKey && !detail.metaKey && !detail.altKey) {
    return '\x1b';
  }
  if (detail.ctrlKey && !detail.metaKey && !detail.altKey && detail.key.length === 1) {
    const lower = detail.key.toLowerCase();
    const code = lower.charCodeAt(0);
    if (code >= 97 && code <= 122) {
      return String.fromCharCode(code - 96);
    }
    if (detail.key === '[') return '\x1b';
    if (detail.key === '\\') return '\x1c';
    if (detail.key === ']') return '\x1d';
  }
  return null;
}

let pendingQuickCapture = false;
const quickCaptureListeners = new Set<() => void>();

type NetworkChangeListener = (
  detail: NativeNetworkChangeDetail,
  event: CustomEvent<NativeNetworkChangeDetail>,
) => void;
type TerminalZoomListener = (
  detail: NativeTerminalZoomDetail,
  event: CustomEvent<NativeTerminalZoomDetail>,
) => void;

const networkChangeListeners = new Set<NetworkChangeListener>();
let removeNetworkChangeWindowListener: (() => void) | null = null;

function subscribeNetworkChange(listener: NetworkChangeListener): () => void {
  networkChangeListeners.add(listener);
  if (networkChangeListeners.size === 1 && !removeNetworkChangeWindowListener) {
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeNetworkChangeDetail>;
      const detail = event.detail;
      if (!detail || typeof detail !== 'object') return;
      if (typeof detail.online !== 'boolean') return;
      if (
        typeof detail.interfaceType !== 'string' ||
        !VALID_NETWORK_INTERFACES.has(detail.interfaceType)
      ) {
        return;
      }
      if (
        typeof detail.generation !== 'number' ||
        !Number.isFinite(detail.generation) ||
        detail.generation < 0
      ) {
        return;
      }
      const normalized: NativeNetworkChangeDetail = {
        online: detail.online,
        interfaceType: detail.interfaceType,
        generation: Math.trunc(detail.generation),
      };
      for (const cb of [...networkChangeListeners]) {
        cb(normalized, event);
      }
    };
    window.addEventListener(NATIVE_NETWORK_CHANGE_EVENT, handler);
    const boundWindow = window;
    removeNetworkChangeWindowListener = () => {
      boundWindow.removeEventListener(NATIVE_NETWORK_CHANGE_EVENT, handler);
    };
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    networkChangeListeners.delete(listener);
    if (networkChangeListeners.size === 0 && removeNetworkChangeWindowListener) {
      removeNetworkChangeWindowListener();
      removeNetworkChangeWindowListener = null;
    }
  };
}

const terminalZoomListeners = new Set<TerminalZoomListener>();
let removeTerminalZoomWindowListener: (() => void) | null = null;

function subscribeTerminalZoom(listener: TerminalZoomListener): () => void {
  terminalZoomListeners.add(listener);
  if (terminalZoomListeners.size === 1 && !removeTerminalZoomWindowListener) {
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeTerminalZoomDetail>;
      const detail = event.detail;
      if (!detail || typeof detail !== 'object') return;
      if (
        typeof detail.delta !== 'number' ||
        !Number.isInteger(detail.delta) ||
        detail.delta === 0 ||
        Math.abs(detail.delta) > 20
      ) {
        return;
      }
      const normalized: NativeTerminalZoomDetail = { delta: detail.delta };
      for (const cb of [...terminalZoomListeners]) {
        cb(normalized, event);
      }
    };
    window.addEventListener(NATIVE_TERMINAL_ZOOM_EVENT, handler);
    const boundWindow = window;
    removeTerminalZoomWindowListener = () => {
      boundWindow.removeEventListener(NATIVE_TERMINAL_ZOOM_EVENT, handler);
    };
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    terminalZoomListeners.delete(listener);
    if (terminalZoomListeners.size === 0 && removeTerminalZoomWindowListener) {
      removeTerminalZoomWindowListener();
      removeTerminalZoomWindowListener = null;
    }
  };
}

let nativeKeepAwakeLeaseCount = 0;
let removeKeepAwakeLifecycleListeners: (() => void) | null = null;

/**
 * PA-350: Acquires a ref-counted keep-awake lease for the native iOS/iPadOS
 * shell (`setKeepAwake(true)`). Strict no-op in regular browsers. Used only
 * while a voice session is live or when the user enables Keep Awake on a live
 * terminal or CI build watch; automatically releases on pagehide/background.
 */
export function acquireNativeKeepAwake(): () => void {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.setKeepAwake !== 'function') return () => {};

  nativeKeepAwakeLeaseCount += 1;
  if (nativeKeepAwakeLeaseCount === 1) {
    nativeBridge.setKeepAwake(true);
    const cleanups: Array<() => void> = [];
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const boundWindow = window;
      const onPageHide = (): void => {
        resetNativeKeepAwakeLeases();
      };
      boundWindow.addEventListener('pagehide', onPageHide);
      cleanups.push(() => boundWindow.removeEventListener('pagehide', onPageHide));
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const boundDoc = document;
      const onVisibility = (): void => {
        if (nativeKeepAwakeLeaseCount <= 0) return;
        if (boundDoc.visibilityState === 'visible') {
          nativeBridge.setKeepAwake(true);
        } else {
          nativeBridge.setKeepAwake(false);
        }
      };
      boundDoc.addEventListener('visibilitychange', onVisibility);
      cleanups.push(() => boundDoc.removeEventListener('visibilitychange', onVisibility));
    }
    removeKeepAwakeLifecycleListeners = () => {
      for (const cleanup of cleanups) cleanup();
    };
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    nativeKeepAwakeLeaseCount = Math.max(0, nativeKeepAwakeLeaseCount - 1);
    if (nativeKeepAwakeLeaseCount === 0) {
      removeKeepAwakeLifecycleListeners?.();
      removeKeepAwakeLifecycleListeners = null;
      nativeBridge.setKeepAwake(false);
    }
  };
}

/** Releases all active web keep-awake leases (on logout, pagehide, or in tests). */
export function resetNativeKeepAwakeLeases(): void {
  removeKeepAwakeLifecycleListeners?.();
  removeKeepAwakeLifecycleListeners = null;
  if (nativeKeepAwakeLeaseCount > 0) {
    nativeBridge.setKeepAwake(false);
  }
  nativeKeepAwakeLeaseCount = 0;
}

export function requestNotesQuickCapture(): void {
  pendingQuickCapture = true;
  for (const listener of [...quickCaptureListeners]) {
    listener();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    safeCall(() => window.dispatchEvent(new CustomEvent(QUICK_CAPTURE_EVENT)));
  }
}

export function consumePendingNotesQuickCapture(): boolean {
  if (!pendingQuickCapture) return false;
  pendingQuickCapture = false;
  return true;
}

export function subscribeNotesQuickCapture(listener: () => void): () => void {
  if (!isNativeApp()) return () => {};
  quickCaptureListeners.add(listener);
  return () => {
    quickCaptureListeners.delete(listener);
  };
}

export function resetNativeBridgePendingState(): void {
  pendingQuickCapture = false;
  quickCaptureListeners.clear();
  networkChangeListeners.clear();
  removeNetworkChangeWindowListener?.();
  removeNetworkChangeWindowListener = null;
  terminalZoomListeners.clear();
  removeTerminalZoomWindowListener?.();
  removeTerminalZoomWindowListener = null;
  resetNativeKeepAwakeLeases();
}

function normalizeSafeHashRoute(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('/#/')) return trimmed.slice(1);
  if (trimmed.startsWith('#/')) return trimmed;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return `#${trimmed}`;
  return null;
}

/**
 * Installs top-level listeners for `pocketagent:navigate` and fallback
 * `pocketagent:native-key` forwarding (into CodeMirror 6 / dialogs / focused
 * controls whenever no mounted `TerminalPage` handled the event first).
 *
 * Strict no-op in regular browsers.
 */
export function installNativeBridgeHandlers(): () => void {
  if (!isNativeApp()) return () => {};

  const unsubNavigate = nativeBridge.onNavigate((detail) => {
    if (typeof detail.route === 'string') {
      const hash = normalizeSafeHashRoute(detail.route);
      if (hash && typeof window !== 'undefined' && window.location && window.location.hash !== hash) {
        window.location.hash = hash;
      }
    }
    if (detail.action === 'quick-capture') {
      requestNotesQuickCapture();
    }
  });

  const unsubKey = nativeBridge.onNativeKey((detail, event) => {
    // Defer via microtask so synchronous listeners mounted after `App` (notably
    // `TerminalPage`) can consume the key with `event.preventDefault()` first.
    queueMicrotask(() => {
      if (event.defaultPrevented) return;
      if (typeof KeyboardEvent === 'undefined') return;
      const target: EventTarget | null =
        (typeof document !== 'undefined' && document.activeElement) ||
        (typeof window !== 'undefined' ? window : null);
      if (!target || typeof target.dispatchEvent !== 'function') return;
      safeCall(() => {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: detail.key,
            code: detail.code ?? '',
            ctrlKey: Boolean(detail.ctrlKey),
            metaKey: Boolean(detail.metaKey),
            altKey: Boolean(detail.altKey),
            shiftKey: Boolean(detail.shiftKey),
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    });
  });

  return () => {
    unsubNavigate();
    unsubKey();
  };
}
