import type {
  PageDelta,
  PageWatchAgentSummary,
  PageWatchPresetSummary,
  PageWatchSpeaker,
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
  voiceEnabled: boolean;
  watchId: string | null;
  chatId: string | null;
  agentId: string | null;
  preset: string | null;
  watchingTabId: number | null;
  watchingUrl: string | null;
  watchingTitle: string | null;
  audioTabId: number | null;
  audioTabTitle: string | null;
  audioTabUrl: string | null;
  micEnabled: boolean;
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
  voiceEnabled?: boolean;
  error?: string;
}

export interface OffscreenAudioUtterancePayload {
  source: 'tab-audio' | 'mic';
  speaker: PageWatchSpeaker;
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
  | { type: 'REBASELINE_WATCH' }
  | { type: 'STOP_WATCH'; tabId?: number }
  | { type: 'CONTENT_STOP_WATCH' }
  | { type: 'CONTENT_REBASELINE' }
  | { type: 'PAGE_DELTA'; delta: PageDelta }
  | { type: 'START_TAB_AUDIO'; tabId?: number; includeMic?: boolean; agentId?: string; preset?: string }
  | { type: 'STOP_TAB_AUDIO' }
  | { type: 'SET_MIC_ENABLED'; enabled: boolean }
  | {
      type: 'OFFSCREEN_START_AUDIO';
      streamId: string;
      tabId: number;
      includeMic?: boolean;
      hangoverMs?: number;
    }
  | { type: 'OFFSCREEN_SET_MIC'; enabled: boolean; hangoverMs?: number }
  | { type: 'OFFSCREEN_STOP_AUDIO' }
  | ({ type: 'OFFSCREEN_AUDIO_UTTERANCE' } & OffscreenAudioUtterancePayload)
  | { type: 'OFFSCREEN_TRACK_ENDED'; source: 'tab-audio' | 'mic' }
  | { type: 'AUDIO_METRIC'; sample: TabAudioLatencySample }
  | { type: 'AUDIO_ERROR'; message: string }
  | { type: 'STATUS_UPDATED'; status: WatchStatus };
