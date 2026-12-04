import type {
  PageDelta,
  PageWatchAgentSummary,
  PageWatchPresetSummary,
  PageWatchSpeaker,
  PageWatchTrackedQuestion,
  TabAudioLatencySample,
} from '@pocketagent/protocol';

export interface WatchDiagnostics {
  canvasDetected?: boolean;
  virtualizedDetected?: boolean;
  redactedCount?: number;
  regionLabel?: string;
}

export interface WatchedTabSummary {
  tabId: number;
  url: string | null;
  title: string | null;
  /** True while a region-limited watch is active on this tab (subframes are suppressed). */
  regionActive?: boolean;
  regionLabel: string | null;
  /** Safe structural CSS selector (never page text) for re-applying region after navigation. */
  regionSelector?: string | null;
}

export interface AudioTabSummary {
  tabId: number;
  url: string | null;
  title: string | null;
}

export interface WatchStatus {
  paired: boolean;
  serverUrl: string;
  tokenPrefix: string | null;
  tokenLabel: string | null;
  voiceEnabled: boolean;
  watchId: string | null;
  chatId: string | null;
  agentId: string | null;
  preset: string | null;
  /** Primary (first) watched tab for backwards compatibility with Phase 1/2 callers. */
  watchingTabId: number | null;
  watchingUrl: string | null;
  watchingTitle: string | null;
  /** PA-217: All tabs currently feeding DOM deltas into this watch. */
  watchedTabs: WatchedTabSummary[];
  /** Primary (first) captured audio tab for backwards compatibility with Phase 2 callers. */
  audioTabId: number | null;
  audioTabTitle: string | null;
  audioTabUrl: string | null;
  /** PA-217: All tabs currently feeding tab audio into this watch. */
  audioTabs: AudioTabSummary[];
  micEnabled: boolean;
  regionPickerActive: boolean;
  deltaCount: number;
  lastDeltaBytes: number;
  questionCount: number;
  trackedQuestions: PageWatchTrackedQuestion[];
  dismissedQuestionCount: number;
  audioUtteranceCount: number;
  lastAudioSample: TabAudioLatencySample | null;
  diagnostics: WatchDiagnostics | null;
  /** Non-error informational status banner (e.g. region cleared after navigation). */
  statusNotice?: string | null;
  lastError: string | null;
}

export interface ExtensionConfigPayload {
  ok: boolean;
  agents?: PageWatchAgentSummary[];
  presets?: PageWatchPresetSummary[];
  voiceEnabled?: boolean;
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
  | { type: 'START_WATCH'; tabId?: number; agentId?: string; preset?: string }
  | { type: 'ADD_TAB_TO_WATCH'; tabId?: number }
  | { type: 'REMOVE_TAB_FROM_WATCH'; tabId: number }
  | { type: 'REBASELINE_WATCH' }
  | { type: 'STOP_WATCH'; tabId?: number }
  | { type: 'START_REGION_PICKER'; tabId?: number }
  | { type: 'CLEAR_REGION'; tabId?: number }
  | { type: 'CONTENT_STOP_WATCH' }
  | { type: 'CONTENT_REBASELINE' }
  | { type: 'CONTENT_START_REGION_PICKER' }
  | { type: 'CONTENT_CLEAR_REGION' }
  | { type: 'CONTENT_SET_REGION_STATE'; active: boolean }
  | { type: 'CONTENT_APPLY_REGION'; selector: string; regionLabel: string }
  | { type: 'CONTENT_REGION_SELECTED'; tabId?: number; regionLabel: string; regionSelector?: string }
  | { type: 'CONTENT_REGION_CANCELLED' }
  | { type: 'PAGE_DELTA'; delta: PageDelta }
  | {
      type: 'ANSWER_SELECTION';
      text?: string;
      tabId?: number;
      url?: string;
      title?: string;
      agentId?: string;
      preset?: string;
    }
  | { type: 'REFRESH_QUESTIONS' }
  | { type: 'PIN_QUESTION'; questionId: string; pinned: boolean }
  | { type: 'DISMISS_QUESTION'; questionId: string }
  | { type: 'START_TAB_AUDIO'; tabId?: number; includeMic?: boolean; agentId?: string; preset?: string }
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
