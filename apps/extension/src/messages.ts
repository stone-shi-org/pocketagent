import type {
  PageDelta,
  PageWatchAgentSummary,
  PageWatchPresetSummary,
  TabAudioLatencySample,
} from '@pocketagent/protocol';

export interface WatchDiagnostics {
  canvasDetected?: boolean;
  virtualizedDetected?: boolean;
  redactedCount?: number;
}

export interface WatchStatus {
  paired: boolean;
  serverUrl: string;
  tokenPrefix: string | null;
  tokenLabel: string | null;
  watchId: string | null;
  chatId: string | null;
  agentId: string | null;
  preset: string | null;
  watchingTabId: number | null;
  watchingUrl: string | null;
  watchingTitle: string | null;
  audioTabId: number | null;
  deltaCount: number;
  lastDeltaBytes: number;
  questionCount: number;
  audioUtteranceCount: number;
  lastAudioSample: TabAudioLatencySample | null;
  diagnostics: WatchDiagnostics | null;
  lastError: string | null;
}

export interface ExtensionConfigPayload {
  ok: boolean;
  agents?: PageWatchAgentSummary[];
  presets?: PageWatchPresetSummary[];
  error?: string;
}

export type ExtensionMessage =
  | { type: 'GET_STATUS' }
  | { type: 'PAIR_EXTENSION'; serverUrl: string; code: string; label?: string }
  | { type: 'UNPAIR_EXTENSION' }
  | { type: 'FETCH_CONFIG' }
  | { type: 'START_WATCH'; tabId?: number; agentId?: string; preset?: string }
  | { type: 'REBASELINE_WATCH' }
  | { type: 'STOP_WATCH'; tabId?: number }
  | { type: 'CONTENT_STOP_WATCH' }
  | { type: 'CONTENT_REBASELINE' }
  | { type: 'PAGE_DELTA'; delta: PageDelta }
  | { type: 'START_TAB_AUDIO'; tabId?: number; serverUrl: string; chatId?: string }
  | { type: 'STOP_TAB_AUDIO' }
  | { type: 'OFFSCREEN_START_AUDIO'; streamId: string; tabId: number; serverUrl: string; chatId?: string }
  | { type: 'OFFSCREEN_STOP_AUDIO' }
  | { type: 'AUDIO_METRIC'; sample: TabAudioLatencySample }
  | { type: 'AUDIO_ERROR'; message: string }
  | { type: 'STATUS_UPDATED'; status: WatchStatus };
