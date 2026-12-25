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
}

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
    if (!serverId) return;
    // Defensively forward strictly `{ id, kind, title, route }` so no body or
    // secret field can ever cross the native bridge.
    const safeItems: NativeSpotlightItem[] = [];
    for (const item of payload.items) {
      if (safeItems.length >= 100) break;
      if (!item || typeof item !== 'object') continue;
      if (
        item.kind !== 'server' &&
        item.kind !== 'note' &&
        item.kind !== 'project' &&
        item.kind !== 'workspace'
      ) {
        continue;
      }
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const title =
        typeof item.title === 'string'
          ? item.title.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120)
          : '';
      const route = typeof item.route === 'string' ? item.route.trim() : '';
      if (!id || !title || !route) continue;
      safeItems.push({ id, kind: item.kind, title, route });
    }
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
