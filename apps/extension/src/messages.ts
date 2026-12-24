import type {
  BrowserClipMode,
  BrowserClipVaultSummary,
  CoderPadStatusSummary,
  CoderPadSyncPayload,
  DetectedBrowserQuestion,
  PageWatchSpeaker,
  TabAudioLatencySample,
} from '@pocketagent/protocol';

export interface ExtensionLastClipInfo {
  vaultId: string;
  vaultName: string;
  path: string;
  title: string;
  deduplicated: boolean;
  wordCount: number;
  clippedAt: number;
}

export interface AudioTabSummary {
  tabId: number;
  url: string | null;
  title: string | null;
}

export interface DetectedPaTabInfo {
  tabId: number;
  url: string;
  title: string;
  pageKind: 'notes' | 'planner' | 'session' | 'other';
}

export interface CoderPadTelemetry {
  lastSyncAt: number | null;
  lastError: string | null;
  padUrl: string | null;
  activeFile: string | null;
  syncedFilesCount: number;
  projectFilesCount: number;
  totalSyncs: number;
}

export interface WatchStatus {
  paired: boolean;
  serverUrl: string;
  tokenPrefix: string | null;
  tokenLabel: string | null;
  voiceEnabled: boolean;
  coderpadSyncEnabled: boolean;
  coderpad: CoderPadTelemetry;
  openTabsSyncEnabled: boolean;
  openTabsCount: number;
  readableTabsCount: number;
  allSitesGranted: boolean;
  commandBridgeOnline: boolean;
  /** Primary (first) captured audio tab. */
  audioTabId: number | null;
  audioTabTitle: string | null;
  audioTabUrl: string | null;
  /** All tabs currently feeding tab audio into live-stt. */
  audioTabs: AudioTabSummary[];
  micEnabled: boolean;
  detectQuestions: boolean;
  detectMicQuestions: boolean;
  detectedQuestions: DetectedBrowserQuestion[];
  dismissedQuestionCount: number;
  audioUtteranceCount: number;
  lastAudioSample: TabAudioLatencySample | null;
  clipVaults: BrowserClipVaultSummary[];
  defaultClipVaultId: string | null;
  lastClip: ExtensionLastClipInfo | null;
  paTab: DetectedPaTabInfo | null;
  lastError: string | null;
}

export interface ExtensionConfigPayload {
  ok: boolean;
  voiceEnabled?: boolean;
  coderpad?: CoderPadStatusSummary | null;
  questions?: DetectedBrowserQuestion[];
  vaults?: BrowserClipVaultSummary[];
  error?: string;
}

export interface OffscreenAudioUtterancePayload {
  source: 'tab-audio' | 'mic';
  speaker: PageWatchSpeaker;
  tabId?: number;
  audioBase64: string;
  pcmBytes: number;
  durationMs: number;
  voicedMs: number;
  speechEndedAtMs: number;
}

export type ExtensionMessage =
  | { type: 'GET_STATUS' }
  | { type: 'PAIR_EXTENSION'; serverUrl: string; code: string; label?: string }
  | { type: 'UNPAIR_EXTENSION' }
  | { type: 'FETCH_CONFIG' }
  | { type: 'SET_CODERPAD_SYNC_ENABLED'; enabled: boolean }
  | { type: 'SET_OPEN_TABS_SYNC_ENABLED'; enabled: boolean }
  | { type: 'REFRESH_OPEN_TABS' }
  | { type: 'PERMISSIONS_CHANGED' }
  | { type: 'CODERPAD_SYNC_SNAPSHOT'; payload: CoderPadSyncPayload }
  | { type: 'CODERPAD_FORCE_SYNC_ALL' }
  | { type: 'CODERPAD_SCAN_PROJECT_FILES_ALL' }
  | { type: 'CODERPAD_CLEAR' }
  | { type: 'CODERPAD_PAIRING_UPDATED'; paired: boolean; syncEnabled: boolean; questionCount: number }
  | { type: 'CODERPAD_FORCE_SYNC' }
  | { type: 'CODERPAD_SCAN_PROJECT_FILES' }
  | { type: 'CODERPAD_QUESTIONS_UPDATED'; questionCount: number }
  | { type: 'SET_DETECT_QUESTIONS'; enabled: boolean; includeMic?: boolean }
  | { type: 'REFRESH_QUESTIONS' }
  | { type: 'DISMISS_QUESTION'; questionId: string }
  | { type: 'ANSWER_QUESTION_IN_PA'; questionId: string }
  | { type: 'FOCUS_PA_TAB' }
  | { type: 'SET_DEFAULT_CLIP_VAULT'; vaultId: string | null }
  | {
      type: 'CLIP_CURRENT_PAGE';
      mode?: BrowserClipMode;
      vaultId?: string | null;
      openAndIngest?: boolean;
      tabId?: number;
    }
  | { type: 'START_TAB_AUDIO'; tabId?: number; includeMic?: boolean }
  | { type: 'STOP_TAB_AUDIO'; tabId?: number }
  | { type: 'SET_MIC_ENABLED'; enabled: boolean }
  | {
      type: 'OFFSCREEN_START_AUDIO';
      streamId: string;
      tabId: number;
      includeMic?: boolean;
      hangoverMs?: number;
    }
  | { type: 'OFFSCREEN_STOP_TAB_AUDIO'; tabId: number }
  | { type: 'OFFSCREEN_SET_MIC'; enabled: boolean; hangoverMs?: number }
  | { type: 'OFFSCREEN_STOP_AUDIO' }
  | { type: 'OFFSCREEN_GET_STATE' }
  | ({ type: 'OFFSCREEN_AUDIO_UTTERANCE' } & OffscreenAudioUtterancePayload)
  | { type: 'OFFSCREEN_TRACK_ENDED'; source: 'tab-audio' | 'mic'; tabId?: number }
  | { type: 'AUDIO_METRIC'; sample: TabAudioLatencySample }
  | { type: 'AUDIO_ERROR'; message: string }
  | { type: 'STATUS_UPDATED'; status: WatchStatus };
