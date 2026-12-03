import type { PageDelta, TabAudioLatencySample } from '@pocketagent/protocol';

export interface WatchStatus {
  watchingTabId: number | null;
  watchingUrl: string | null;
  watchingTitle: string | null;
  audioTabId: number | null;
  deltaCount: number;
  lastDeltaBytes: number;
  audioUtteranceCount: number;
  lastAudioSample: TabAudioLatencySample | null;
}

export type ExtensionMessage =
  | { type: 'GET_STATUS' }
  | { type: 'START_WATCH'; tabId?: number }
  | { type: 'STOP_WATCH'; tabId?: number }
  | { type: 'CONTENT_STOP_WATCH' }
  | { type: 'PAGE_DELTA'; delta: PageDelta }
  | { type: 'START_TAB_AUDIO'; tabId?: number; serverUrl: string; chatId?: string }
  | { type: 'STOP_TAB_AUDIO' }
  | { type: 'OFFSCREEN_START_AUDIO'; streamId: string; tabId: number; serverUrl: string; chatId?: string }
  | { type: 'OFFSCREEN_STOP_AUDIO' }
  | { type: 'AUDIO_METRIC'; sample: TabAudioLatencySample }
  | { type: 'AUDIO_ERROR'; message: string }
  | { type: 'STATUS_UPDATED'; status: WatchStatus };
