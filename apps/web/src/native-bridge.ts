/**
 * Thin, zero-overhead wrapper around `window.__pocketAgentNative`, injected by
 * the native iOS/iPadOS/macOS (`apps/ios`) and Android (`apps/android`) shells
 * at document start for the active server origin (main frame only, outside page
 * CSP `script-src`).
 *
 * Every method is a strict no-op in regular browsers when
 * `window.__pocketAgentNative` is undefined.
 */

export type NativePlatform = 'ios' | 'ipados' | 'macos' | 'android' | 'android-tablet';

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
  readonly pdfInk: boolean;
  readonly liveActivities: boolean;
  readonly documentScanner: boolean;
  readonly spotlight: boolean;
  readonly haptics: boolean;
  readonly nativeChrome: boolean;
  readonly quickLook: boolean;
  readonly commandPalette: boolean;
  readonly nativeDrop: boolean;
  readonly offlineNotes: boolean;
  readonly voiceMode: boolean;
  readonly spokenCues: boolean;
  readonly attentionInbox: boolean;
  readonly liveTextScanner: boolean;
  readonly pipStatusMonitor: boolean;
  readonly diffViewer: boolean;
  readonly terminalControls: boolean;
  /** PA-382 / PA-355: Native multi-page PDF + Jetpack Ink / PencilKit annotation layer. */
  readonly pdfAnnotator?: boolean;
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

export type NativeVoicePhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'reconnecting';

export type NativeVoiceTurnEvent =
  | 'speech-start'
  | 'turn-complete'
  | 'pending-approval'
  | 'clear-captions';

export type NativeVoiceCaptionRole = 'user' | 'assistant';

export interface NativeVoiceCaptionUpdate {
  readonly role: NativeVoiceCaptionRole;
  readonly text: string;
  readonly isFinal?: boolean;
  readonly turnId?: string;
}

export interface NativeVoiceModeOpenOptions {
  readonly mode?: NativeVoiceMode;
  readonly hostLabel?: string;
}

export type NativeSpokenCueKind =
  | 'agent-finished'
  | 'approval-needed'
  | 'build-failed'
  | 'build-passed';

export interface NativeSpokenCuePayload {
  readonly kind: NativeSpokenCueKind;
  readonly hostLabel?: string;
}

export type NativeAttentionInboxSection = 'approvals' | 'ci' | 'digest';

export interface NativeAttentionInboxOpenOptions {
  readonly section?: NativeAttentionInboxSection;
}

export type NativeAttentionInboxActionKind =
  | 'approval-resolved'
  | 'ci-failure-sent'
  | 'digest-toggled';

export type NativeDiffViewerTargetKind = 'session' | 'planner';
export type NativeDiffViewerTab = 'diff' | 'artifacts';
export type NativeDiffViewerSessionTransport = 'structured' | 'terminal';

export interface NativeDiffViewerOpenOptions {
  readonly sessionId: string;
  readonly hostId?: string;
  readonly initialPath?: string;
  readonly kind?: NativeDiffViewerTargetKind;
  readonly initialTab?: NativeDiffViewerTab;
  readonly transport?: NativeDiffViewerSessionTransport;
}

export interface TerminalDiffPromptPaste {
  readonly plainText: string;
  readonly bracketedPaste: string;
}

export const TERMINAL_BRACKETED_PASTE_START = '\x1b[200~';
export const TERMINAL_BRACKETED_PASTE_END = '\x1b[201~';
export const MAX_TERMINAL_DIFF_PASTE_CODE_POINTS = 600;

export interface NativeDiffAskAgentDetail {
  readonly sessionId: string;
  readonly hostId?: string;
  readonly kind: NativeDiffViewerTargetKind;
  readonly filePath: string;
  readonly lineNumber?: number;
  readonly promptText: string;
}

export type NativeTerminalTrackpadMode = 'arrows' | 'tmux-scroll';

export interface NativeTerminalTrackpadOptions {
  readonly enabled: boolean;
  readonly mode?: NativeTerminalTrackpadMode;
}

export const MAX_DIFF_INITIAL_PATH_LENGTH = 512;
export const MAX_DIFF_ASK_AGENT_PROMPT_LENGTH = 600;

export interface NativeAttentionInboxActionDetail {
  readonly kind: NativeAttentionInboxActionKind;
  readonly approvalId?: string;
  readonly watchId?: string;
  readonly hostId?: string;
  readonly vaultId?: string;
  readonly path?: string;
}

export const MAX_VOICE_CAPTION_LENGTH = 280;
export const MAX_VOICE_TURN_ID_LENGTH = 64;
export const MAX_SPOKEN_CUE_HOST_LABEL_LENGTH = 40;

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
  readonly playbackLevel?: number;
  readonly phase?: NativeVoicePhase;
  readonly caption?: NativeVoiceCaptionUpdate;
  readonly turnEvent?: NativeVoiceTurnEvent;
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
  | 'voice-interrupt'
  | 'voice-ptt-toggle'
  | 'voice-start'
  | 'voice-mode-close'
  | 'status-pill-open-agents';

export type NativeChromeActionSource =
  | 'dock'
  | 'approval-banner'
  | 'voice-hud'
  | 'voice-mode'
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
const VALID_VOICE_PHASES: ReadonlySet<string> = new Set<NativeVoicePhase>([
  'idle',
  'connecting',
  'listening',
  'thinking',
  'speaking',
  'reconnecting',
]);
const VALID_VOICE_TURN_EVENTS: ReadonlySet<string> = new Set<NativeVoiceTurnEvent>([
  'speech-start',
  'turn-complete',
  'pending-approval',
  'clear-captions',
]);
const VALID_VOICE_CAPTION_ROLES: ReadonlySet<string> = new Set<NativeVoiceCaptionRole>([
  'user',
  'assistant',
]);
const VALID_SPOKEN_CUE_KINDS: ReadonlySet<string> = new Set<NativeSpokenCueKind>([
  'agent-finished',
  'approval-needed',
  'build-failed',
  'build-passed',
]);
const VALID_ATTENTION_INBOX_SECTIONS: ReadonlySet<string> = new Set<NativeAttentionInboxSection>([
  'approvals',
  'ci',
  'digest',
]);
const VALID_ATTENTION_INBOX_ACTION_KINDS: ReadonlySet<string> =
  new Set<NativeAttentionInboxActionKind>([
    'approval-resolved',
    'ci-failure-sent',
    'digest-toggled',
  ]);
const VALID_DIFF_VIEWER_KINDS: ReadonlySet<string> = new Set<NativeDiffViewerTargetKind>([
  'session',
  'planner',
]);
const VALID_DIFF_VIEWER_TABS: ReadonlySet<string> = new Set<NativeDiffViewerTab>([
  'diff',
  'artifacts',
]);
const VALID_DIFF_VIEWER_TRANSPORTS: ReadonlySet<string> = new Set<NativeDiffViewerSessionTransport>([
  'structured',
  'terminal',
]);
const VALID_TERMINAL_TRACKPAD_MODES: ReadonlySet<string> = new Set<NativeTerminalTrackpadMode>([
  'arrows',
  'tmux-scroll',
]);
const VALID_LIVE_TEXT_MODES: ReadonlySet<string> = new Set<NativeLiveTextScanMode>([
  'text',
  'barcode',
  'all',
]);
const VALID_PIP_SOURCE_KINDS: ReadonlySet<string> = new Set<NativePiPStatusSourceKind>([
  'idle',
  'agent',
  'ci',
]);
const VALID_PIP_PHASES: ReadonlySet<string> = new Set<NativePiPStatusPhase>([
  'idle',
  'running',
  'waiting_approval',
  'passed',
  'failed',
]);
const VALID_PIP_CI_PHASES: ReadonlySet<string> = new Set<NativePiPStatusCiPhase>([
  'idle',
  'running',
  'passed',
  'failed',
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
  'voice-interrupt',
  'voice-ptt-toggle',
  'voice-start',
  'voice-mode-close',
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
  source?: 'hardware' | 'macro' | 'trackpad' | string;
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

export type NativeLiveTextScanMode = 'text' | 'barcode' | 'all';
export type NativeLiveTextRecognizedKind = 'text' | 'barcode';
export type NativeLiveTextCancelReason =
  | 'user'
  | 'empty'
  | 'denied'
  | 'unavailable'
  | 'busy'
  | 'dismissed'
  | 'locked'
  | 'failed';

export interface NativeLiveTextScannerOptions {
  requestId?: string;
  mode?: NativeLiveTextScanMode;
}

export interface NativeLiveTextDoneResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly mode: NativeLiveTextScanMode;
  readonly kind: NativeLiveTextRecognizedKind;
  readonly text: string;
  readonly itemCount: number;
  readonly truncated?: boolean;
  readonly createdAt: string;
}

export interface NativeLiveTextCancelledResult {
  readonly requestId: string;
  readonly status: 'cancelled';
  readonly reason: NativeLiveTextCancelReason;
}

export type NativeLiveTextScanResult =
  | NativeLiveTextDoneResult
  | NativeLiveTextCancelledResult;

export type NativePiPStatusSourceKind = 'idle' | 'agent' | 'ci';
export type NativePiPStatusPhase = 'idle' | 'running' | 'waiting_approval' | 'passed' | 'failed';
export type NativePiPStatusCiPhase = 'idle' | 'running' | 'passed' | 'failed';

export interface NativePiPStatusSyncPayload {
  readonly activeKind: NativePiPStatusSourceKind;
  readonly agentKind?: NativeApprovalAgentKind;
  readonly phase: NativePiPStatusPhase;
  readonly pendingApprovals: number;
  readonly runningAgents: number;
  readonly ciPhase?: NativePiPStatusCiPhase;
  readonly startedAtEpochSec?: number;
}

export type NativePdfInkCancelReason =
  | 'user'
  | 'locked'
  | 'unavailable'
  | 'busy'
  | 'dismissed'
  | 'too_large'
  | 'fetch_failed'
  | 'invalid_pdf'
  | 'unauthorized_origin'
  | 'failed';

export type NativePdfInkSqueezeActionKind =
  | 'highlight-annotate'
  | 'ask-ai-region'
  | 'fast-translate'
  | 'tool-picker';

export interface NativePdfInkPoint {
  readonly x: number;
  readonly y: number;
  readonly xPt: number;
  readonly yPt: number;
  readonly pressure: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly tOffsetMs: number;
}

export interface NativePdfInkStroke {
  readonly id: string;
  readonly inkType: string;
  readonly mappedTool: 'pen' | 'highlighter' | string;
  readonly color: string;
  readonly opacity: number;
  readonly widthPt: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly points: readonly NativePdfInkPoint[];
}

export interface NativePdfInkPageSeed {
  readonly page: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly strokes: readonly NativePdfInkStroke[];
}

export interface NativePdfInkOptions {
  requestId?: string;
  pdfUrl: string;
  title?: string;
  initialPage?: number;
  drawingPolicy?: NativeInkDrawingPolicy;
  allowAnnotations?: boolean;
  vaultId?: string;
  hostId?: string;
  notebookPath?: string;
  notePath?: string;
  pages?: readonly NativePdfInkPageSeed[];
}

export interface NativePdfInkPageResult {
  readonly page: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly rotationDegrees: number;
  readonly truncated: boolean;
  /** `false` when remote seed loading failed; merge strokes additively without deleting unseen IDs. */
  readonly seedComplete?: boolean;
  readonly strokes: readonly NativePdfInkStroke[];
  readonly deletedStrokeIds: readonly string[];
}

export interface NativePdfInkActionPayload {
  readonly kind: NativePdfInkSqueezeActionKind;
  readonly page: number;
  readonly regionNorm?: NativeInkBoundsPt | null;
  readonly selectedText?: string | null;
  readonly remark?: string | null;
  readonly color?: string | null;
  readonly cropPngBase64?: string | null;
  readonly cropWidthPx?: number | null;
  readonly cropHeightPx?: number | null;
  readonly createdAt: string;
}

export interface NativePdfInkDoneResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly currentPage: number;
  readonly pageCount: number;
  readonly pages: readonly NativePdfInkPageResult[];
  readonly action?: NativePdfInkActionPayload | null;
  readonly exportDurationMs?: number;
  readonly createdAt?: string;
}

export interface NativePdfInkCancelledResult {
  readonly requestId: string;
  readonly status: 'cancelled';
  readonly reason: NativePdfInkCancelReason;
  readonly pages?: readonly NativePdfInkPageResult[];
}

export type NativePdfInkResult =
  | NativePdfInkDoneResult
  | NativePdfInkCancelledResult;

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

export type NativeCommandPaletteItemKind =
  | 'server'
  | 'host'
  | 'session'
  | 'note'
  | 'agent'
  | 'action';

export interface NativeCommandPaletteItem {
  readonly id: string;
  readonly kind: NativeCommandPaletteItemKind;
  readonly title: string;
  readonly subtitle?: string;
  readonly route: string;
}

export interface NativeCommandPaletteSyncPayload {
  readonly serverId: string;
  readonly items: readonly NativeCommandPaletteItem[];
}

export type NativeCommandPaletteResyncReason = 'unlocked' | 'opened';

export interface NativeCommandPaletteResyncDetail {
  readonly reason?: NativeCommandPaletteResyncReason;
}

export const MAX_COMMAND_PALETTE_ITEMS = 150;
export const MAX_COMMAND_PALETTE_TITLE_LENGTH = 120;
export const MAX_COMMAND_PALETTE_SUBTITLE_LENGTH = 80;
export const MAX_COMMAND_PALETTE_PAYLOAD_BYTES = 64 * 1024;

const VALID_COMMAND_PALETTE_KINDS: ReadonlySet<string> = new Set<NativeCommandPaletteItemKind>([
  'server',
  'host',
  'session',
  'note',
  'agent',
  'action',
]);

export type NativeDropItemKind = 'image' | 'pdf' | 'text' | 'url';

export interface NativeDropItem {
  readonly kind: NativeDropItemKind;
  readonly filename?: string | null;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly dataBase64?: string | null;
  readonly text?: string | null;
  readonly url?: string | null;
}

export interface NativeDropEventDetail {
  readonly items: readonly NativeDropItem[];
  readonly skippedCount: number;
}

export const MAX_NATIVE_DROP_ITEMS = 5;
export const MAX_NATIVE_DROP_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_NATIVE_DROP_TOTAL_BYTES = 20 * 1024 * 1024;

const VALID_NATIVE_DROP_KINDS: ReadonlySet<string> = new Set<NativeDropItemKind>([
  'image',
  'pdf',
  'text',
  'url',
]);

export interface NativeOfflineNoteSyncPayload {
  readonly serverId: string;
  readonly hostId?: string;
  readonly vaultId: string;
  readonly vaultName?: string;
  readonly path: string;
  readonly title: string;
  readonly markdown: string;
  readonly version?: string;
  readonly mastery?: number;
  readonly lastReviewed?: string;
  readonly nextReview?: string;
  readonly track?: string;
  readonly trackTitle?: string;
  readonly updatedAt: number;
  readonly truncated?: boolean;
}

export type NativeOfflineNotesResyncReason = 'enabled' | 'unlocked';

export interface NativeOfflineNotesResyncDetail {
  readonly reason?: NativeOfflineNotesResyncReason;
}

export const MAX_OFFLINE_NOTE_MARKDOWN_BYTES = 56 * 1024;
export const MAX_OFFLINE_NOTE_PAYLOAD_BYTES = 64 * 1024;
export const MAX_OFFLINE_NOTE_TITLE_LENGTH = 120;
export const MAX_OFFLINE_NOTE_PATH_LENGTH = 512;

const OFFLINE_NOTE_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFLINE_NOTE_VERSION_RE = /^[A-Za-z0-9_-]{8,128}$/;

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

export function sanitizeCommandPaletteItem(
  item: NativeCommandPaletteItem,
): NativeCommandPaletteItem | null {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.kind !== 'string' || !VALID_COMMAND_PALETTE_KINDS.has(item.kind)) {
    return null;
  }
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id || !isValidSpotlightItemId(id)) return null;
  const rawTitle = typeof item.title === 'string' ? item.title : '';
  const collapsedTitle = rawTitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  if (!collapsedTitle || isSecretLikeSpotlightTitle(collapsedTitle)) return null;
  const title = truncateSafeUnicode(collapsedTitle, MAX_COMMAND_PALETTE_TITLE_LENGTH).trim();
  if (!title || isSecretLikeSpotlightTitle(title)) return null;

  let subtitle: string | undefined;
  if (typeof item.subtitle === 'string') {
    const collapsedSub = item.subtitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
    if (collapsedSub) {
      if (isSecretLikeSpotlightTitle(collapsedSub)) return null;
      const cleanSub = truncateSafeUnicode(
        collapsedSub,
        MAX_COMMAND_PALETTE_SUBTITLE_LENGTH,
      ).trim();
      if (cleanSub && !isSecretLikeSpotlightTitle(cleanSub)) {
        subtitle = cleanSub;
      }
    }
  }

  const route = typeof item.route === 'string' ? normalizeSafeSpotlightRoute(item.route) : null;
  if (!route) return null;
  return subtitle
    ? { id, kind: item.kind, title, subtitle, route }
    : { id, kind: item.kind, title, route };
}

/**
 * Strips disallowed fields, skips invalid/oversized/secret-like entries per item,
 * deduplicates by `id`, and trims trailing lower-priority items to stay strictly
 * inside the 64 KB native bridge JSON budget (`PA-352`).
 */
export function sanitizeCommandPaletteItemsForPayload(
  serverId: string,
  items: readonly NativeCommandPaletteItem[],
  maxPayloadBytes = MAX_COMMAND_PALETTE_PAYLOAD_BYTES,
): NativeCommandPaletteItem[] {
  const baseBytes = utf8ByteLength(
    JSON.stringify({ type: 'syncCommandPaletteIndex', serverId, items: [] }),
  );
  if (baseBytes > maxPayloadBytes) return [];

  const safeItems: NativeCommandPaletteItem[] = [];
  const seenIds = new Set<string>();
  let usedBytes = baseBytes;

  for (const rawItem of items) {
    if (safeItems.length >= MAX_COMMAND_PALETTE_ITEMS) break;
    const sanitized = sanitizeCommandPaletteItem(rawItem);
    if (!sanitized) continue;
    if (seenIds.has(sanitized.id)) continue;
    const entryBytes =
      utf8ByteLength(JSON.stringify(sanitized)) + (safeItems.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes > maxPayloadBytes) break;
    seenIds.add(sanitized.id);
    safeItems.push(sanitized);
    usedBytes += entryBytes;
  }

  return safeItems;
}

export function normalizeSafeOfflineNotePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\\/g, '/');
  if (
    !cleaned ||
    cleaned.startsWith('/') ||
    cleaned.endsWith('/') ||
    /[\x00-\x1f\x7f]/.test(cleaned) ||
    hasUnpairedSurrogate(cleaned) ||
    utf8ByteLength(cleaned) > MAX_OFFLINE_NOTE_PATH_LENGTH
  ) {
    return null;
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (!seg || seg === '.' || seg === '..' || lower === '.obsidian' || lower === '.git') {
      return null;
    }
  }
  const lowerPath = cleaned.toLowerCase();
  if (!lowerPath.endsWith('.md') && !lowerPath.endsWith('.markdown')) {
    return null;
  }
  return cleaned;
}

/**
 * Validates and trims a `syncOfflineNote` payload strictly to the allowlisted
 * Markdown + Knowledge Studio metadata schema and the 64 KB bridge JSON cap
 * using surrogate-safe code-point truncation (`PA-352`).
 */
export function sanitizeOfflineNotePayload(
  input: NativeOfflineNoteSyncPayload,
  maxPayloadBytes = MAX_OFFLINE_NOTE_PAYLOAD_BYTES,
): NativeOfflineNoteSyncPayload | null {
  if (!input || typeof input !== 'object') return null;
  const serverId = typeof input.serverId === 'string' ? input.serverId.trim() : '';
  if (!serverId || !isValidSpotlightServerId(serverId)) return null;

  const vaultId = typeof input.vaultId === 'string' ? input.vaultId.trim() : '';
  if (!vaultId || !OPAQUE_ID_RE.test(vaultId) || vaultId.includes('..')) return null;

  const path = normalizeSafeOfflineNotePath(input.path);
  if (!path) return null;

  const rawTitle = typeof input.title === 'string' ? input.title : '';
  const collapsedTitle = rawTitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  const title = truncateSafeUnicode(collapsedTitle, MAX_OFFLINE_NOTE_TITLE_LENGTH).trim();
  if (!title) return null;

  if (typeof input.markdown !== 'string') return null;
  const updatedAt =
    typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt >= 0
      ? Math.trunc(input.updatedAt)
      : Date.now();

  let hostId: string | undefined;
  if (typeof input.hostId === 'string') {
    const h = input.hostId.trim();
    if (h) {
      if (!OPAQUE_ID_RE.test(h) || h.includes('..')) return null;
      hostId = h;
    }
  }

  let vaultName: string | undefined;
  if (typeof input.vaultName === 'string') {
    const clean = truncateSafeUnicode(
      input.vaultName.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
      MAX_OFFLINE_NOTE_TITLE_LENGTH,
    ).trim();
    if (clean) vaultName = clean;
  }

  let version: string | undefined;
  if (typeof input.version === 'string') {
    const v = input.version.trim();
    if (v && OFFLINE_NOTE_VERSION_RE.test(v)) version = v;
  }

  let mastery: number | undefined;
  if (
    typeof input.mastery === 'number' &&
    Number.isInteger(input.mastery) &&
    input.mastery >= 0 &&
    input.mastery <= 4
  ) {
    mastery = input.mastery;
  }

  let lastReviewed: string | undefined;
  if (typeof input.lastReviewed === 'string') {
    const lr = input.lastReviewed.trim();
    if (OFFLINE_NOTE_ISO_DATE_RE.test(lr)) lastReviewed = lr;
  }

  let nextReview: string | undefined;
  if (typeof input.nextReview === 'string') {
    const nr = input.nextReview.trim();
    if (OFFLINE_NOTE_ISO_DATE_RE.test(nr)) nextReview = nr;
  }

  let track: string | undefined;
  if (typeof input.track === 'string') {
    const tr = truncateSafeUnicode(
      input.track.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
      MAX_OFFLINE_NOTE_TITLE_LENGTH,
    ).trim();
    if (tr) track = tr;
  }

  let trackTitle: string | undefined;
  if (typeof input.trackTitle === 'string') {
    const tt = truncateSafeUnicode(
      input.trackTitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
      MAX_OFFLINE_NOTE_TITLE_LENGTH,
    ).trim();
    if (tt) trackTitle = tt;
  }

  const rawMarkdown = input.markdown.replace(/\0/g, '');
  const cleanMarkdown = truncateSafeUnicode(rawMarkdown, rawMarkdown.length);

  const buildEnvelope = (
    markdown: string,
    truncated: boolean,
  ): NativeOfflineNoteSyncPayload => ({
    serverId,
    ...(hostId ? { hostId } : {}),
    vaultId,
    ...(vaultName ? { vaultName } : {}),
    path,
    title,
    markdown,
    ...(version ? { version } : {}),
    ...(mastery !== undefined ? { mastery } : {}),
    ...(lastReviewed ? { lastReviewed } : {}),
    ...(nextReview ? { nextReview } : {}),
    ...(track ? { track } : {}),
    ...(trackTitle ? { trackTitle } : {}),
    updatedAt,
    ...(truncated ? { truncated: true } : {}),
  });

  const fitsBudget = (markdown: string, truncated: boolean): boolean => {
    if (utf8ByteLength(markdown) > MAX_OFFLINE_NOTE_MARKDOWN_BYTES) return false;
    const envelope = { type: 'syncOfflineNote', ...buildEnvelope(markdown, truncated) };
    return utf8ByteLength(JSON.stringify(envelope)) <= maxPayloadBytes;
  };

  let truncated = Boolean(input.truncated);
  if (fitsBudget(cleanMarkdown, truncated)) {
    return buildEnvelope(cleanMarkdown, truncated);
  }

  truncated = true;
  const codePoints = Array.from(cleanMarkdown);
  let lo = 0;
  let hi = codePoints.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const slice = codePoints.slice(0, mid).join('');
    if (fitsBudget(slice, true)) lo = mid;
    else hi = mid - 1;
  }
  const trimmedMarkdown = codePoints.slice(0, lo).join('');
  if (!fitsBudget(trimmedMarkdown, true)) return null;
  return buildEnvelope(trimmedMarkdown, true);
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

export interface NativePdfAnnotatorOptions {
  readonly requestId?: string;
  readonly vaultId: string;
  readonly pdfPath: string;
  readonly notebookPath?: string;
  readonly notePath?: string;
  readonly hostId?: string;
  readonly initialPage?: number;
  readonly title?: string;
  readonly drawingPolicy?: 'anyInput' | 'pencilOnly';
}

export interface NativePdfAnnotatorDoneResult {
  readonly requestId: string;
  readonly status: 'done';
  readonly savedPages?: readonly number[];
  readonly totalStrokes?: number;
  readonly notebookPath?: string;
  readonly notePath?: string;
}

export interface NativePdfAnnotatorCancelledResult {
  readonly requestId: string;
  readonly status: 'cancelled';
  readonly reason:
    | 'user'
    | 'locked'
    | 'unavailable'
    | 'busy'
    | 'dismissed'
    | 'unauthorized'
    | 'fetch_failed'
    | 'too_large'
    | 'failed';
}

export type NativePdfAnnotatorResult =
  | NativePdfAnnotatorDoneResult
  | NativePdfAnnotatorCancelledResult;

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
  /** PA-355: Native iPad PDFView + per-page PencilKit 120 Hz annotator & Apple Pencil Pro gestures. */
  openNativePdfInk?(options: NativePdfInkOptions): Promise<NativePdfInkResult>;
  /** PA-382: Native Android multi-page PDF + Jetpack Ink annotation layer. */
  openPdfAnnotator?(options: NativePdfAnnotatorOptions): Promise<NativePdfAnnotatorResult>;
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
  /** PA-352: Sync strictly in-memory non-sensitive titles & routes for native ⌘K Command Palette. */
  syncCommandPaletteIndex?(payload: NativeCommandPaletteSyncPayload): void;
  /** PA-352: Push a recently opened Markdown note + Knowledge Studio metadata to opt-in offline cache. */
  syncOfflineNote?(payload: NativeOfflineNoteSyncPayload): void;
  /** PA-356: Present full-screen native SwiftUI Voice Mode overlay. */
  openVoiceMode?(options?: NativeVoiceModeOpenOptions): void;
  /** PA-356: Trigger an opt-in headphone-only strictly generic spoken status cue. */
  announceStatusCue?(payload: NativeSpokenCuePayload): void;
  /** PA-357: Present the native 120 Hz SwiftUI Attention & Triage Inbox sheet. */
  openAttentionInbox?(options?: NativeAttentionInboxOpenOptions): void;
  /** PA-358: VisionKit Live Text camera OCR & barcode/QR scanner (in-memory text). */
  openLiveTextScanner?(options?: NativeLiveTextScannerOptions): Promise<NativeLiveTextScanResult>;
  /** PA-358: Opt-in toggle for the FreeDev Picture-in-Picture status mini-monitor. */
  setPiPMonitor?(active: boolean): void;
  /** PA-358: Sync strictly privacy-minimal generic status into the PiP mini-monitor. */
  syncPiPStatus?(payload: NativePiPStatusSyncPayload): void;
  /** PA-362: Open the native SwiftUI Git Diff & session artifact reviewer sheet. */
  openDiffViewer?(options: NativeDiffViewerOpenOptions): void;
  /** PA-362: Toggle one-finger Touch Trackpad Mode strictly on PTY terminal routes. */
  setTerminalTrackpadMode?(options: NativeTerminalTrackpadOptions): void;
}

declare global {
  interface Window {
    __pocketAgentNative?: PocketAgentNativeBridge;
    pocketAgentNative?: PocketAgentNativeBridge;
  }
}

export const NATIVE_KEY_EVENT = 'pocketagent:native-key';
export const NATIVE_NAVIGATE_EVENT = 'pocketagent:navigate';
export const NATIVE_INK_RESULT_EVENT = 'pocketagent:native-ink-result';
export const NATIVE_PDF_INK_RESULT_EVENT = 'pocketagent:native-pdf-ink-result';
export const NATIVE_PDF_ANNOTATOR_RESULT_EVENT = 'pocketagent:native-pdf-annotator-result';
export const NATIVE_SCAN_RESULT_EVENT = 'pocketagent:native-scan-result';
export const NATIVE_LIVE_TEXT_RESULT_EVENT = 'pocketagent:native-live-text-result';
export const NATIVE_SPOTLIGHT_RESYNC_EVENT = 'pocketagent:native-spotlight-resync';
export const NATIVE_CHROME_ACTION_EVENT = 'pocketagent:native-chrome-action';
export const NATIVE_NETWORK_CHANGE_EVENT = 'pocketagent:network-change';
export const NATIVE_TERMINAL_ZOOM_EVENT = 'pocketagent:terminal-zoom';
export const NATIVE_QUICKLOOK_RESULT_EVENT = 'pocketagent:native-quicklook-result';
export const NATIVE_COMMAND_PALETTE_RESYNC_EVENT = 'pocketagent:native-command-palette-resync';
export const NATIVE_DROP_EVENT = 'pocketagent:native-drop';
export const NATIVE_OFFLINE_NOTES_RESYNC_EVENT = 'pocketagent:native-offline-notes-resync';
export const NATIVE_ATTENTION_INBOX_ACTION_EVENT = 'pocketagent:attention-inbox-action';
export const NATIVE_DIFF_ASK_AGENT_EVENT = 'pocketagent:native-diff-ask-agent';
export const QUICK_CAPTURE_EVENT = 'pocketagent:open-quick-capture';
export const VOICE_ASSIST_EVENT = 'pocketagent:open-voice-assist';
export const OPEN_DAILY_NOTE_EVENT = 'pocketagent:open-daily-note';
export const SCAN_DOCUMENT_EVENT = 'pocketagent:open-scan-document';

const EMPTY_CAPABILITIES: NativeCapabilities = Object.freeze({
  localNotify: false,
  apns: false,
  multiWindow: false,
  audioSession: false,
  pencilKit: false,
  pdfInk: false,
  liveActivities: false,
  documentScanner: false,
  spotlight: false,
  haptics: false,
  nativeChrome: false,
  quickLook: false,
  commandPalette: false,
  nativeDrop: false,
  offlineNotes: false,
  voiceMode: false,
  spokenCues: false,
  attentionInbox: false,
  liveTextScanner: false,
  pipStatusMonitor: false,
  diffViewer: false,
  terminalControls: false,
  pdfAnnotator: false,
});

export function getNativeBridge(): PocketAgentNativeBridge | null {
  if (typeof window === 'undefined') return null;
  const candidate = window.__pocketAgentNative ?? window.pocketAgentNative;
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

  openNativePdfInk(options: NativePdfInkOptions): Promise<NativePdfInkResult> {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.pdfInk ||
      typeof bridge.openNativePdfInk !== 'function'
    ) {
      return Promise.resolve({
        requestId: '',
        status: 'cancelled',
        reason: 'unavailable',
        pages: [],
      });
    }
    if (!options || typeof options !== 'object') {
      return Promise.resolve({
        requestId: '',
        status: 'cancelled',
        reason: 'failed',
        pages: [],
      });
    }
    const pdfUrl = typeof options.pdfUrl === 'string' ? options.pdfUrl.trim() : '';
    if (!pdfUrl || pdfUrl.length > MAX_QUICKLOOK_URL_LENGTH) {
      return Promise.resolve({
        requestId: typeof options.requestId === 'string' ? options.requestId : '',
        status: 'cancelled',
        reason: 'failed',
        pages: [],
      });
    }
    const sanitizedOptions: NativePdfInkOptions = {
      ...(typeof options.requestId === 'string' && OPAQUE_ID_RE.test(options.requestId)
        ? { requestId: options.requestId }
        : {}),
      pdfUrl,
      ...(typeof options.title === 'string' && options.title.trim().length > 0
        ? {
            title: truncateSafeUnicode(
              options.title.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(),
              160,
            ).trim(),
          }
        : {}),
      ...(typeof options.initialPage === 'number' &&
      Number.isInteger(options.initialPage) &&
      options.initialPage >= 1 &&
      options.initialPage <= 2000
        ? { initialPage: options.initialPage }
        : {}),
      ...(options.drawingPolicy === 'anyInput' || options.drawingPolicy === 'pencilOnly'
        ? { drawingPolicy: options.drawingPolicy }
        : {}),
      allowAnnotations: options.allowAnnotations !== false,
      ...(typeof options.vaultId === 'string' &&
      OPAQUE_ID_RE.test(options.vaultId.trim()) &&
      !options.vaultId.includes('..')
        ? { vaultId: options.vaultId.trim() }
        : {}),
      ...(typeof options.hostId === 'string' &&
      OPAQUE_ID_RE.test(options.hostId.trim()) &&
      !options.hostId.includes('..')
        ? { hostId: options.hostId.trim() }
        : {}),
      ...(typeof options.notebookPath === 'string' &&
      options.notebookPath.trim().length > 0 &&
      !options.notebookPath.trim().startsWith('/') &&
      !options.notebookPath.includes('..')
        ? { notebookPath: options.notebookPath.trim().replace(/\\/g, '/') }
        : {}),
      ...(typeof options.notePath === 'string' &&
      options.notePath.trim().length > 0 &&
      !options.notePath.trim().startsWith('/') &&
      !options.notePath.includes('..')
        ? { notePath: options.notePath.trim().replace(/\\/g, '/') }
        : {}),
      ...(Array.isArray(options.pages) && options.pages.length > 0
        ? { pages: options.pages }
        : {}),
    };
    try {
      return Promise.resolve(bridge.openNativePdfInk(sanitizedOptions)).catch(() => ({
        requestId: sanitizedOptions.requestId ?? '',
        status: 'cancelled' as const,
        reason: 'failed' as const,
        pages: [],
      }));
    } catch {
      return Promise.resolve({
        requestId: sanitizedOptions.requestId ?? '',
        status: 'cancelled',
        reason: 'unavailable',
        pages: [],
      });
    }
  },

  openPdfAnnotator(options: NativePdfAnnotatorOptions): Promise<NativePdfAnnotatorResult> {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.pdfAnnotator ||
      typeof bridge.openPdfAnnotator !== 'function'
    ) {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
    if (!options || typeof options.vaultId !== 'string' || typeof options.pdfPath !== 'string') {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
    try {
      return Promise.resolve(bridge.openPdfAnnotator(options)).catch(() => ({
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

  openLiveTextScanner(
    options?: NativeLiveTextScannerOptions,
  ): Promise<NativeLiveTextScanResult> {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.liveTextScanner ||
      typeof bridge.openLiveTextScanner !== 'function'
    ) {
      return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
    }
    const opts = options && typeof options === 'object' ? options : {};
    const mode: NativeLiveTextScanMode =
      typeof opts.mode === 'string' && VALID_LIVE_TEXT_MODES.has(opts.mode)
        ? (opts.mode as NativeLiveTextScanMode)
        : 'all';
    const sanitized: NativeLiveTextScannerOptions = {
      ...(typeof opts.requestId === 'string' && OPAQUE_ID_RE.test(opts.requestId)
        ? { requestId: opts.requestId }
        : {}),
      mode,
    };
    try {
      return Promise.resolve(bridge.openLiveTextScanner(sanitized)).catch(() => ({
        requestId: sanitized.requestId ?? '',
        status: 'cancelled' as const,
        reason: 'failed' as const,
      }));
    } catch {
      return Promise.resolve({
        requestId: sanitized.requestId ?? '',
        status: 'cancelled',
        reason: 'unavailable',
      });
    }
  },

  setPiPMonitor(active: boolean): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.pipStatusMonitor ||
      typeof bridge.setPiPMonitor !== 'function'
    ) {
      return;
    }
    safeCall(() => bridge.setPiPMonitor?.(Boolean(active)));
  },

  syncPiPStatus(payload: NativePiPStatusSyncPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.pipStatusMonitor ||
      typeof bridge.syncPiPStatus !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.activeKind !== 'string' || !VALID_PIP_SOURCE_KINDS.has(payload.activeKind)) {
      return;
    }
    if (typeof payload.phase !== 'string' || !VALID_PIP_PHASES.has(payload.phase)) {
      return;
    }
    const agentKind: NativeApprovalAgentKind =
      typeof payload.agentKind === 'string' && VALID_APPROVAL_AGENT_KINDS.has(payload.agentKind)
        ? payload.agentKind
        : 'coding';
    const pendingApprovals =
      typeof payload.pendingApprovals === 'number' && Number.isFinite(payload.pendingApprovals)
        ? Math.max(0, Math.min(999, Math.trunc(payload.pendingApprovals)))
        : 0;
    const runningAgents =
      typeof payload.runningAgents === 'number' && Number.isFinite(payload.runningAgents)
        ? Math.max(0, Math.min(999, Math.trunc(payload.runningAgents)))
        : 0;
    const ciPhase =
      typeof payload.ciPhase === 'string' && VALID_PIP_CI_PHASES.has(payload.ciPhase)
        ? payload.ciPhase
        : undefined;
    const startedAtEpochSec =
      typeof payload.startedAtEpochSec === 'number' &&
      Number.isFinite(payload.startedAtEpochSec) &&
      payload.startedAtEpochSec >= 0
        ? Math.trunc(payload.startedAtEpochSec)
        : undefined;
    // Strip any extra properties defensively so only closed enums & counts cross the bridge.
    safeCall(() =>
      bridge.syncPiPStatus?.({
        activeKind: payload.activeKind,
        agentKind,
        phase: payload.phase,
        pendingApprovals,
        runningAgents,
        ...(ciPhase !== undefined ? { ciPhase } : {}),
        ...(startedAtEpochSec !== undefined ? { startedAtEpochSec } : {}),
      }),
    );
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

  syncCommandPaletteIndex(payload: NativeCommandPaletteSyncPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.commandPalette ||
      typeof bridge.syncCommandPaletteIndex !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) return;
    const serverId = payload.serverId?.trim() || bridge.serverId?.trim() || '';
    if (!serverId || !isValidSpotlightServerId(serverId)) return;
    const safeItems = sanitizeCommandPaletteItemsForPayload(serverId, payload.items);
    safeCall(() => bridge.syncCommandPaletteIndex?.({ serverId, items: safeItems }));
  },

  syncOfflineNote(payload: NativeOfflineNoteSyncPayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.offlineNotes ||
      typeof bridge.syncOfflineNote !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const serverId = payload.serverId?.trim() || bridge.serverId?.trim() || '';
    if (!serverId || !isValidSpotlightServerId(serverId)) return;
    const sanitized = sanitizeOfflineNotePayload({ ...payload, serverId });
    if (!sanitized) return;
    safeCall(() => bridge.syncOfflineNote?.(sanitized));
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

    let playbackLevel: number | undefined;
    if (typeof payload.playbackLevel === 'number' && Number.isFinite(payload.playbackLevel)) {
      playbackLevel = Math.max(0, Math.min(1, payload.playbackLevel));
    }
    const phase =
      typeof payload.phase === 'string' && VALID_VOICE_PHASES.has(payload.phase)
        ? payload.phase
        : undefined;
    const turnEvent =
      typeof payload.turnEvent === 'string' && VALID_VOICE_TURN_EVENTS.has(payload.turnEvent)
        ? payload.turnEvent
        : undefined;

    let caption: NativeVoiceCaptionUpdate | undefined;
    if (payload.caption && typeof payload.caption === 'object') {
      const role = payload.caption.role;
      const rawText = payload.caption.text;
      if (
        typeof role === 'string' &&
        VALID_VOICE_CAPTION_ROLES.has(role) &&
        typeof rawText === 'string'
      ) {
        const collapsed = rawText.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
        const text = truncateSafeUnicode(collapsed, MAX_VOICE_CAPTION_LENGTH).trim();
        const isFinal =
          typeof payload.caption.isFinal === 'boolean' ? payload.caption.isFinal : undefined;
        let turnId: string | undefined;
        if (typeof payload.caption.turnId === 'string') {
          const trimmedTurn = payload.caption.turnId.trim();
          if (
            trimmedTurn.length > 0 &&
            trimmedTurn.length <= MAX_VOICE_TURN_ID_LENGTH &&
            OPAQUE_ID_RE.test(trimmedTurn)
          ) {
            turnId = trimmedTurn;
          }
        }
        caption = {
          role,
          text,
          ...(isFinal !== undefined ? { isFinal } : {}),
          ...(turnId !== undefined ? { turnId } : {}),
        };
      }
    }

    safeCall(() =>
      bridge.syncVoiceState?.({
        active,
        mode,
        muted: Boolean(payload.muted),
        level,
        ...(playbackLevel !== undefined ? { playbackLevel } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(caption !== undefined ? { caption } : {}),
        ...(turnEvent !== undefined ? { turnEvent } : {}),
      }),
    );
  },

  openVoiceMode(options?: NativeVoiceModeOpenOptions): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.voiceMode ||
      typeof bridge.openVoiceMode !== 'function'
    ) {
      return;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const mode =
      typeof opts.mode === 'string' && VALID_VOICE_MODES.has(opts.mode) ? opts.mode : undefined;
    let hostLabel: string | undefined;
    if (typeof opts.hostLabel === 'string') {
      const collapsed = opts.hostLabel.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const safe = truncateSafeUnicode(collapsed, MAX_SPOKEN_CUE_HOST_LABEL_LENGTH).trim();
      if (safe && !isSecretLikeSpotlightTitle(safe)) {
        hostLabel = safe;
      }
    }
    safeCall(() =>
      bridge.openVoiceMode?.({
        ...(mode !== undefined ? { mode } : {}),
        ...(hostLabel !== undefined ? { hostLabel } : {}),
      }),
    );
  },

  announceStatusCue(payload: NativeSpokenCuePayload): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.spokenCues ||
      typeof bridge.announceStatusCue !== 'function'
    ) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.kind !== 'string' || !VALID_SPOKEN_CUE_KINDS.has(payload.kind)) return;
    let hostLabel: string | undefined;
    if (typeof payload.hostLabel === 'string') {
      const collapsed = payload.hostLabel.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const safe = truncateSafeUnicode(collapsed, MAX_SPOKEN_CUE_HOST_LABEL_LENGTH).trim();
      if (safe && !isSecretLikeSpotlightTitle(safe)) {
        hostLabel = safe;
      }
    }
    safeCall(() =>
      bridge.announceStatusCue?.({
        kind: payload.kind,
        ...(hostLabel !== undefined ? { hostLabel } : {}),
      }),
    );
  },

  openAttentionInbox(options?: NativeAttentionInboxOpenOptions): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.attentionInbox ||
      typeof bridge.openAttentionInbox !== 'function'
    ) {
      return;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const section =
      typeof opts.section === 'string' && VALID_ATTENTION_INBOX_SECTIONS.has(opts.section)
        ? opts.section
        : undefined;
    safeCall(() =>
      bridge.openAttentionInbox?.({
        ...(section !== undefined ? { section } : {}),
      }),
    );
  },

  openDiffViewer(options: NativeDiffViewerOpenOptions): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.diffViewer ||
      typeof bridge.openDiffViewer !== 'function'
    ) {
      return;
    }
    if (!options || typeof options !== 'object') return;
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
    if (!OPAQUE_ID_RE.test(sessionId)) return;

    let hostId: string | undefined;
    if (typeof options.hostId === 'string') {
      const trimmedHost = options.hostId.trim();
      if (trimmedHost) {
        if (!OPAQUE_ID_RE.test(trimmedHost)) return;
        hostId = trimmedHost;
      }
    }

    let initialPath: string | undefined;
    if (typeof options.initialPath === 'string') {
      const cleanPath = options.initialPath.trim().replace(/\\/g, '/');
      if (cleanPath) {
        if (
          cleanPath.startsWith('/') ||
          /[\x00-\x1f\x7f]/.test(cleanPath) ||
          utf8ByteLength(cleanPath) > MAX_DIFF_INITIAL_PATH_LENGTH ||
          cleanPath.split('/').some((seg) => seg === '..')
        ) {
          return;
        }
        initialPath = cleanPath;
      }
    }

    const kind =
      typeof options.kind === 'string' && VALID_DIFF_VIEWER_KINDS.has(options.kind)
        ? options.kind
        : undefined;
    const initialTab =
      typeof options.initialTab === 'string' && VALID_DIFF_VIEWER_TABS.has(options.initialTab)
        ? options.initialTab
        : undefined;
    const transport =
      typeof options.transport === 'string' && VALID_DIFF_VIEWER_TRANSPORTS.has(options.transport)
        ? options.transport
        : undefined;

    safeCall(() =>
      bridge.openDiffViewer?.({
        sessionId,
        ...(hostId !== undefined ? { hostId } : {}),
        ...(initialPath !== undefined ? { initialPath } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(initialTab !== undefined ? { initialTab } : {}),
        ...(transport !== undefined ? { transport } : {}),
      }),
    );
  },

  setTerminalTrackpadMode(options: NativeTerminalTrackpadOptions): void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.terminalControls ||
      typeof bridge.setTerminalTrackpadMode !== 'function'
    ) {
      return;
    }
    if (!options || typeof options !== 'object') return;
    const mode =
      typeof options.mode === 'string' && VALID_TERMINAL_TRACKPAD_MODES.has(options.mode)
        ? options.mode
        : undefined;
    safeCall(() =>
      bridge.setTerminalTrackpadMode?.({
        enabled: Boolean(options.enabled),
        ...(mode !== undefined ? { mode } : {}),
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

  onCommandPaletteResync(
    listener: (
      detail: NativeCommandPaletteResyncDetail,
      event: CustomEvent<NativeCommandPaletteResyncDetail>,
    ) => void,
  ): () => void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.commandPalette ||
      typeof window.addEventListener !== 'function'
    ) {
      return () => {};
    }
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeCommandPaletteResyncDetail>;
      const rawDetail = event.detail;
      const reason =
        rawDetail &&
        typeof rawDetail === 'object' &&
        (rawDetail.reason === 'unlocked' || rawDetail.reason === 'opened')
          ? rawDetail.reason
          : undefined;
      listener(reason ? { reason } : {}, event);
    };
    window.addEventListener(NATIVE_COMMAND_PALETTE_RESYNC_EVENT, handler);
    return () => window.removeEventListener(NATIVE_COMMAND_PALETTE_RESYNC_EVENT, handler);
  },

  onNativeDrop(
    listener: (
      detail: NativeDropEventDetail,
      event: CustomEvent<NativeDropEventDetail>,
    ) => void,
  ): () => void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.nativeDrop ||
      typeof window.addEventListener !== 'function'
    ) {
      return () => {};
    }
    return subscribeNativeDrop(listener);
  },

  onOfflineNotesResync(
    listener: (
      detail: NativeOfflineNotesResyncDetail,
      event: CustomEvent<NativeOfflineNotesResyncDetail>,
    ) => void,
  ): () => void {
    const bridge = getNativeBridge();
    if (
      !bridge ||
      !bridge.capabilities?.offlineNotes ||
      typeof window.addEventListener !== 'function'
    ) {
      return () => {};
    }
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeOfflineNotesResyncDetail>;
      const rawDetail = event.detail;
      const reason =
        rawDetail &&
        typeof rawDetail === 'object' &&
        (rawDetail.reason === 'enabled' || rawDetail.reason === 'unlocked')
          ? rawDetail.reason
          : undefined;
      listener(reason ? { reason } : {}, event);
    };
    window.addEventListener(NATIVE_OFFLINE_NOTES_RESYNC_EVENT, handler);
    return () => window.removeEventListener(NATIVE_OFFLINE_NOTES_RESYNC_EVENT, handler);
  },

  onAttentionInboxAction(
    listener: (
      detail: NativeAttentionInboxActionDetail,
      event: CustomEvent<NativeAttentionInboxActionDetail>,
    ) => void,
  ): () => void {
    if (!isNativeApp() || typeof window === 'undefined') return () => {};
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeAttentionInboxActionDetail>;
      const rawDetail = event.detail;
      if (!rawDetail || typeof rawDetail !== 'object') return;
      if (
        typeof rawDetail.kind !== 'string' ||
        !VALID_ATTENTION_INBOX_ACTION_KINDS.has(rawDetail.kind)
      ) {
        return;
      }
      const approvalId =
        typeof rawDetail.approvalId === 'string' && OPAQUE_ID_RE.test(rawDetail.approvalId.trim())
          ? rawDetail.approvalId.trim()
          : undefined;
      const watchId =
        typeof rawDetail.watchId === 'string' && OPAQUE_ID_RE.test(rawDetail.watchId.trim())
          ? rawDetail.watchId.trim()
          : undefined;
      const hostId =
        typeof rawDetail.hostId === 'string' && OPAQUE_ID_RE.test(rawDetail.hostId.trim())
          ? rawDetail.hostId.trim()
          : undefined;
      const vaultId =
        typeof rawDetail.vaultId === 'string' && OPAQUE_ID_RE.test(rawDetail.vaultId.trim())
          ? rawDetail.vaultId.trim()
          : undefined;
      const path =
        typeof rawDetail.path === 'string' && rawDetail.path.trim().length > 0 && rawDetail.path.length <= 512
          ? rawDetail.path.trim()
          : undefined;
      listener(
        {
          kind: rawDetail.kind,
          ...(approvalId !== undefined ? { approvalId } : {}),
          ...(watchId !== undefined ? { watchId } : {}),
          ...(hostId !== undefined ? { hostId } : {}),
          ...(vaultId !== undefined ? { vaultId } : {}),
          ...(path !== undefined ? { path } : {}),
        },
        event,
      );
    };
    window.addEventListener(NATIVE_ATTENTION_INBOX_ACTION_EVENT, handler);
    return () => window.removeEventListener(NATIVE_ATTENTION_INBOX_ACTION_EVENT, handler);
  },

  onDiffAskAgent(
    listener: (
      detail: NativeDiffAskAgentDetail,
      event: CustomEvent<NativeDiffAskAgentDetail>,
    ) => void,
  ): () => void {
    if (!isNativeApp() || typeof window === 'undefined') return () => {};
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeDiffAskAgentDetail>;
      const rawDetail = event.detail;
      if (!rawDetail || typeof rawDetail !== 'object') return;
      const sessionId =
        typeof rawDetail.sessionId === 'string' ? rawDetail.sessionId.trim() : '';
      if (!OPAQUE_ID_RE.test(sessionId)) return;
      const filePath =
        typeof rawDetail.filePath === 'string' ? rawDetail.filePath.trim() : '';
      if (!filePath || filePath.length > MAX_DIFF_INITIAL_PATH_LENGTH) return;
      const rawPrompt = typeof rawDetail.promptText === 'string' ? rawDetail.promptText : '';
      const promptText = truncateSafeUnicode(
        rawPrompt.replace(/\0/g, ''),
        MAX_DIFF_ASK_AGENT_PROMPT_LENGTH,
      ).trim();
      if (!promptText) return;
      const hostId =
        typeof rawDetail.hostId === 'string' && OPAQUE_ID_RE.test(rawDetail.hostId.trim())
          ? rawDetail.hostId.trim()
          : undefined;
      const kind: NativeDiffViewerTargetKind =
        typeof rawDetail.kind === 'string' && VALID_DIFF_VIEWER_KINDS.has(rawDetail.kind)
          ? rawDetail.kind
          : 'session';
      const lineNumber =
        typeof rawDetail.lineNumber === 'number' &&
        Number.isInteger(rawDetail.lineNumber) &&
        rawDetail.lineNumber > 0
          ? rawDetail.lineNumber
          : undefined;
      listener(
        {
          sessionId,
          ...(hostId !== undefined ? { hostId } : {}),
          kind,
          filePath,
          ...(lineNumber !== undefined ? { lineNumber } : {}),
          promptText,
        },
        event,
      );
    };
    window.addEventListener(NATIVE_DIFF_ASK_AGENT_EVENT, handler);
    return () => window.removeEventListener(NATIVE_DIFF_ASK_AGENT_EVENT, handler);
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
  if (!detail.ctrlKey && !detail.metaKey && !detail.altKey) {
    if (detail.key === 'Escape') return '\x1b';
    if (detail.key === 'ArrowUp') return '\x1b[A';
    if (detail.key === 'ArrowDown') return '\x1b[B';
    if (detail.key === 'ArrowRight') return '\x1b[C';
    if (detail.key === 'ArrowLeft') return '\x1b[D';
    if (detail.key === 'PageUp') return '\x1b[5~';
    if (detail.key === 'PageDown') return '\x1b[6~';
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
let pendingVoiceAssist = false;
const voiceAssistListeners = new Set<() => void>();
let pendingPlannerChatVoiceId: string | null = null;
const plannerChatVoiceListeners = new Set<(chatId: string) => void>();
let pendingOpenDailyNote = false;
const openDailyNoteListeners = new Set<() => void>();
let pendingScanDocument = false;
const scanDocumentListeners = new Set<() => void>();
let pendingDiffAskAgent: NativeDiffAskAgentDetail | null = null;
const diffAskAgentListeners = new Set<(detail: NativeDiffAskAgentDetail) => void>();

type NetworkChangeListener = (
  detail: NativeNetworkChangeDetail,
  event: CustomEvent<NativeNetworkChangeDetail>,
) => void;
type TerminalZoomListener = (
  detail: NativeTerminalZoomDetail,
  event: CustomEvent<NativeTerminalZoomDetail>,
) => void;
type NativeDropListener = (
  detail: NativeDropEventDetail,
  event: CustomEvent<NativeDropEventDetail>,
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

const nativeDropListeners = new Set<NativeDropListener>();
let removeNativeDropWindowListener: (() => void) | null = null;

function subscribeNativeDrop(listener: NativeDropListener): () => void {
  nativeDropListeners.add(listener);
  if (nativeDropListeners.size === 1 && !removeNativeDropWindowListener) {
    const handler = (raw: Event): void => {
      const event = raw as CustomEvent<NativeDropEventDetail>;
      const detail = event.detail;
      if (!detail || typeof detail !== 'object' || !Array.isArray(detail.items)) return;
      const validItems: NativeDropItem[] = [];
      for (const rawItem of detail.items) {
        if (validItems.length >= MAX_NATIVE_DROP_ITEMS) break;
        if (!rawItem || typeof rawItem !== 'object') continue;
        if (typeof rawItem.kind !== 'string' || !VALID_NATIVE_DROP_KINDS.has(rawItem.kind)) {
          continue;
        }
        if (typeof rawItem.mimeType !== 'string' || !rawItem.mimeType.trim()) continue;
        if (
          typeof rawItem.byteLength !== 'number' ||
          !Number.isFinite(rawItem.byteLength) ||
          rawItem.byteLength < 0 ||
          rawItem.byteLength > MAX_NATIVE_DROP_FILE_BYTES
        ) {
          continue;
        }
        validItems.push({
          kind: rawItem.kind,
          ...(typeof rawItem.filename === 'string' ? { filename: rawItem.filename } : {}),
          mimeType: rawItem.mimeType.trim().toLowerCase(),
          byteLength: Math.trunc(rawItem.byteLength),
          ...(typeof rawItem.dataBase64 === 'string' ? { dataBase64: rawItem.dataBase64 } : {}),
          ...(typeof rawItem.text === 'string' ? { text: rawItem.text } : {}),
          ...(typeof rawItem.url === 'string' ? { url: rawItem.url } : {}),
        });
      }
      if (validItems.length === 0) return;
      const skippedCount =
        typeof detail.skippedCount === 'number' && Number.isFinite(detail.skippedCount)
          ? Math.max(0, Math.trunc(detail.skippedCount))
          : 0;
      const normalized: NativeDropEventDetail = { items: validItems, skippedCount };
      for (const cb of [...nativeDropListeners]) {
        if (event.defaultPrevented) break;
        cb(normalized, event);
      }
    };
    window.addEventListener(NATIVE_DROP_EVENT, handler);
    const boundWindow = window;
    removeNativeDropWindowListener = () => {
      boundWindow.removeEventListener(NATIVE_DROP_EVENT, handler);
    };
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    nativeDropListeners.delete(listener);
    if (nativeDropListeners.size === 0 && removeNativeDropWindowListener) {
      removeNativeDropWindowListener();
      removeNativeDropWindowListener = null;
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

/**
 * PA-353: Requests entering the voice / Gemini Live flow from a native
 * `pocketagent://voice` deep link (e.g. iOS 18+ Control Center / Lock Screen).
 * Strict no-op in regular browsers because `installNativeBridgeHandlers` and
 * `subscribeVoiceAssist` only activate when `isNativeApp()` is true.
 */
export function requestVoiceAssist(): void {
  pendingVoiceAssist = true;
  for (const listener of [...voiceAssistListeners]) {
    listener();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    safeCall(() => window.dispatchEvent(new CustomEvent(VOICE_ASSIST_EVENT)));
  }
}

export function consumePendingVoiceAssist(): boolean {
  if (!pendingVoiceAssist) return false;
  pendingVoiceAssist = false;
  return true;
}

export function clearPendingVoiceAssist(): void {
  pendingVoiceAssist = false;
  pendingPlannerChatVoiceId = null;
}

export function subscribeVoiceAssist(listener: () => void): () => void {
  if (!isNativeApp()) return () => {};
  voiceAssistListeners.add(listener);
  return () => {
    voiceAssistListeners.delete(listener);
  };
}

export function requestPlannerChatVoiceStart(chatId: string): void {
  const trimmed = chatId.trim();
  if (!trimmed) return;
  pendingPlannerChatVoiceId = trimmed;
  for (const listener of [...plannerChatVoiceListeners]) {
    listener(trimmed);
  }
}

export function consumePendingPlannerChatVoiceStart(chatId: string): boolean {
  if (!pendingPlannerChatVoiceId || pendingPlannerChatVoiceId !== chatId) return false;
  pendingPlannerChatVoiceId = null;
  return true;
}

export function subscribePlannerChatVoiceStart(listener: (chatId: string) => void): () => void {
  if (!isNativeApp()) return () => {};
  plannerChatVoiceListeners.add(listener);
  return () => {
    plannerChatVoiceListeners.delete(listener);
  };
}

/**
 * PA-353: Requests opening today's Daily Note from a native `pocketagent://daily-note`
 * deep link (e.g. Home Screen widget pinned shortcut). Strict no-op in browsers.
 */
export function requestOpenDailyNote(): void {
  pendingOpenDailyNote = true;
  for (const listener of [...openDailyNoteListeners]) {
    listener();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    safeCall(() => window.dispatchEvent(new CustomEvent(OPEN_DAILY_NOTE_EVENT)));
  }
}

export function consumePendingOpenDailyNote(): boolean {
  if (!pendingOpenDailyNote) return false;
  pendingOpenDailyNote = false;
  return true;
}

export function clearPendingOpenDailyNote(): void {
  pendingOpenDailyNote = false;
}

export function subscribeOpenDailyNote(listener: () => void): () => void {
  if (!isNativeApp()) return () => {};
  openDailyNoteListeners.add(listener);
  return () => {
    openDailyNoteListeners.delete(listener);
  };
}

/**
 * PA-357: Requests opening document scanning from a native
 * `pocketagent://scan-document` quick action. Strict no-op in browsers.
 */
export function requestScanDocument(): void {
  pendingScanDocument = true;
  for (const listener of [...scanDocumentListeners]) {
    listener();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    safeCall(() => window.dispatchEvent(new CustomEvent(SCAN_DOCUMENT_EVENT)));
  }
}

export function consumePendingScanDocument(): boolean {
  if (!pendingScanDocument) return false;
  pendingScanDocument = false;
  return true;
}

export function subscribeScanDocument(listener: () => void): () => void {
  if (!isNativeApp()) return () => {};
  scanDocumentListeners.add(listener);
  return () => {
    scanDocumentListeners.delete(listener);
  };
}

function stripTerminalEscapeSequences(raw: string): string {
  // Strip CSI (`ESC [` ... final byte), OSC (`ESC ]` ... BEL or ST), 2-byte ESC,
  // and any remaining lone ESC (`\x1b`) so injected sequences like `\x1b[201~`
  // can never terminate bracketed paste or execute terminal controls.
  return raw
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\x1b/g, '');
}

/**
 * Formats a diff ask-agent prompt for safe insertion into a PTY terminal input
 * buffer using bracketed paste (`\x1b[200~ ... \x1b[201~`). Neutralizes all
 * newlines, carriage returns, escape sequences, and C0/DEL/C1 control
 * characters so the inserted text can NEVER auto-execute or escape paste mode.
 */
export function formatTerminalDiffPromptPaste(
  promptText: string,
  maxCodePoints = MAX_TERMINAL_DIFF_PASTE_CODE_POINTS,
): TerminalDiffPromptPaste | null {
  if (typeof promptText !== 'string' || !promptText) return null;
  const noEscapes = stripTerminalEscapeSequences(promptText);
  const singleLine = noEscapes
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const plainText = truncateSafeUnicode(singleLine, maxCodePoints).trim();
  if (!plainText) return null;
  return {
    plainText,
    bracketedPaste: `${TERMINAL_BRACKETED_PASTE_START}${plainText}${TERMINAL_BRACKETED_PASTE_END}`,
  };
}

function matchesPendingDiffTarget(
  detail: NativeDiffAskAgentDetail,
  targetSessionId: string,
  targetHostId?: string | null,
): boolean {
  const expectedKey =
    detail.kind === 'planner' ? `planner_${detail.sessionId}` : detail.sessionId;
  if (targetSessionId !== detail.sessionId && targetSessionId !== expectedKey) {
    return false;
  }
  const detailHost = detail.hostId?.trim() || null;
  const targetHost = targetHostId?.trim() || null;
  if (detailHost && targetHost && detailHost !== targetHost) {
    return false;
  }
  return true;
}

/**
 * PA-362: Delivers a line-level "Ask Agent about this line" draft prefill from
 * `NativeDiffViewerView` into the matching session composer (`PromptBox`) or
 * PTY terminal (`TerminalPage`, bracketed paste without submitting).
 * Strictly pre-fills — NEVER auto-sends. Strict no-op in browsers.
 */
export function requestDiffAskAgent(detail: NativeDiffAskAgentDetail): void {
  pendingDiffAskAgent = detail;
  for (const listener of [...diffAskAgentListeners]) {
    listener(detail);
  }
}

export function peekPendingDiffAskAgent(
  targetSessionId: string,
  targetHostId?: string | null,
): NativeDiffAskAgentDetail | null {
  if (!pendingDiffAskAgent) return null;
  if (!matchesPendingDiffTarget(pendingDiffAskAgent, targetSessionId, targetHostId)) {
    return null;
  }
  return pendingDiffAskAgent;
}

export function consumePendingDiffAskAgent(
  targetSessionId: string,
  targetHostId?: string | null,
): NativeDiffAskAgentDetail | null {
  if (!pendingDiffAskAgent) return null;
  if (!matchesPendingDiffTarget(pendingDiffAskAgent, targetSessionId, targetHostId)) {
    return null;
  }
  const value = pendingDiffAskAgent;
  pendingDiffAskAgent = null;
  return value;
}

export function clearPendingDiffAskAgent(): void {
  pendingDiffAskAgent = null;
}

export function subscribeDiffAskAgent(
  listener: (detail: NativeDiffAskAgentDetail) => void,
): () => void {
  if (!isNativeApp()) return () => {};
  diffAskAgentListeners.add(listener);
  return () => {
    diffAskAgentListeners.delete(listener);
  };
}

export function resetNativeBridgePendingState(): void {
  pendingQuickCapture = false;
  quickCaptureListeners.clear();
  pendingVoiceAssist = false;
  voiceAssistListeners.clear();
  pendingPlannerChatVoiceId = null;
  plannerChatVoiceListeners.clear();
  pendingOpenDailyNote = false;
  openDailyNoteListeners.clear();
  pendingScanDocument = false;
  scanDocumentListeners.clear();
  pendingDiffAskAgent = null;
  diffAskAgentListeners.clear();
  networkChangeListeners.clear();
  removeNetworkChangeWindowListener?.();
  removeNetworkChangeWindowListener = null;
  terminalZoomListeners.clear();
  removeTerminalZoomWindowListener?.();
  removeTerminalZoomWindowListener = null;
  nativeDropListeners.clear();
  removeNativeDropWindowListener?.();
  removeNativeDropWindowListener = null;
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
    // Voice Mode leaves the current route untouched so an already-open Pocket
    // chat is not unmounted before `runVoiceAssist` starts voice (PA-356).
    if (detail.action !== 'voice-mode' && typeof detail.route === 'string') {
      const hash = normalizeSafeHashRoute(detail.route);
      if (hash && typeof window !== 'undefined' && window.location && window.location.hash !== hash) {
        window.location.hash = hash;
      }
    }
    if (detail.action === 'quick-capture') {
      requestNotesQuickCapture();
    } else if (detail.action === 'voice' || detail.action === 'voice-mode') {
      requestVoiceAssist();
    } else if (detail.action === 'daily-note') {
      requestOpenDailyNote();
    } else if (detail.action === 'inbox') {
      nativeBridge.openAttentionInbox();
    } else if (detail.action === 'scan-document') {
      requestScanDocument();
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

  const unsubDiffAskAgent = nativeBridge.onDiffAskAgent((detail) => {
    requestDiffAskAgent(detail);
  });

  return () => {
    unsubNavigate();
    unsubKey();
    unsubDiffAskAgent();
  };
}
