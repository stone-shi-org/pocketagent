import {
  plannerModelHasCapability,
  type GeminiLiveSettingsDto,
  type PlannerModel,
  type PlannerProvider,
  type PlannerSettingsDto,
  type SettingsResponse,
  type TestPlannerModelResponse,
} from '@pocketagent/protocol';
import { TtsPlaybackQueue } from '../audio/playback.js';
import { unlockAudioContext } from '../audio/audio-context.js';

type RuntimeSettings = SettingsResponse['settings'];

/**
 * PA-307: Determines whether push-to-talk / voice STT input is configured on
 * the host from the new `PlannerSettingsDto.voiceSttModelId` usage assignment,
 * falling back to legacy `RuntimeSettings.liveSttUrl` for older backends.
 *
 * When a host has explicitly assigned `voiceTtsModelId` without `voiceSttModelId`,
 * `GET /api/settings` may still project `liveSttUrl` for legacy callers; checking
 * `voiceSttModelId` / `voiceTtsModelId` first avoids lighting up a mic button
 * when only TTS is configured.
 */
export function isVoiceInputAvailable(
  plannerSettings: Pick<PlannerSettingsDto, 'voiceSttModelId' | 'voiceTtsModelId'> | null | undefined,
  runtimeSettings?: Pick<RuntimeSettings, 'liveSttUrl'> | null,
): boolean {
  if (plannerSettings?.voiceSttModelId) return true;
  if (plannerSettings?.voiceTtsModelId) return false;
  return Boolean(runtimeSettings?.liveSttUrl);
}

/**
 * PA-307: Determines whether spoken talk-back TTS is configured on the host
 * from `PlannerSettingsDto.voiceTtsModelId`, falling back to legacy `liveSttUrl`.
 */
export function isVoiceTtsAvailable(
  plannerSettings: Pick<PlannerSettingsDto, 'voiceSttModelId' | 'voiceTtsModelId'> | null | undefined,
  runtimeSettings?: Pick<RuntimeSettings, 'liveSttUrl'> | null,
): boolean {
  if (plannerSettings?.voiceTtsModelId) return true;
  if (plannerSettings?.voiceSttModelId) return false;
  return Boolean(runtimeSettings?.liveSttUrl);
}

/**
 * PA-307: Determines whether semantic embeddings are configured (either via the
 * unified `embeddingModelRowId` catalog pointer or legacy raw base URL + model).
 */
export function isEmbeddingAvailable(
  plannerSettings:
    | Pick<PlannerSettingsDto, 'embeddingModelRowId' | 'embeddingBaseUrl' | 'embeddingModelId'>
    | null
    | undefined,
): boolean {
  if (!plannerSettings) return false;
  if (plannerSettings.embeddingModelRowId) return true;
  return Boolean(plannerSettings.embeddingBaseUrl && plannerSettings.embeddingModelId);
}

/**
 * PA-307: Evaluates Gemini Live readiness directly from the provider/model
 * catalog and `geminiLiveModelId` assignment.
 */
export function isGeminiLiveCatalogAvailable(
  plannerSettings: Pick<PlannerSettingsDto, 'geminiLiveModelId'> | null | undefined,
  providers: readonly PlannerProvider[] | null | undefined,
  models: readonly PlannerModel[] | null | undefined,
): boolean {
  const rowId = plannerSettings?.geminiLiveModelId;
  if (!rowId || !providers || !models) return false;
  const model = models.find((m) => m.id === rowId);
  if (!model || !plannerModelHasCapability(model, 'live')) return false;
  const provider = providers.find((p) => p.id === model.providerId);
  if (!provider || provider.kind !== 'gemini') return false;
  return provider.hasApiKey && !provider.keyUnreadable;
}

/**
 * PA-307: Evaluates overall Gemini Live availability from the dedicated
 * `GET /api/planner/gemini-live` status (which resolves catalog + legacy on the
 * server) and/or catalog state.
 */
export function isGeminiLiveAvailable(
  geminiLiveSettings: Pick<GeminiLiveSettingsDto, 'available'> | null | undefined,
  plannerSettings?: Pick<PlannerSettingsDto, 'geminiLiveModelId'> | null,
  providers?: readonly PlannerProvider[] | null,
  models?: readonly PlannerModel[] | null,
): boolean {
  if (geminiLiveSettings) return geminiLiveSettings.available;
  return isGeminiLiveCatalogAvailable(plannerSettings, providers, models);
}

export interface TestAudioPlaybackHandle {
  stop: () => void;
}

export interface PlayTestModelAudioDeps {
  unlockAudio?: () => Promise<boolean>;
  createPcmQueue?: (onStateChange: (playing: boolean) => void) => {
    enqueue: (base64Data: string, sampleRateHz: number) => void;
    stop: () => void;
  };
  createAudioElement?: (src: string) => {
    play: () => Promise<void> | void;
    pause: () => void;
    onended: (() => void) | null;
    onerror: (() => void) | null;
  };
}

/**
 * PA-307: Plays back the audio preview returned by `POST /api/planner/models/:id/test`
 * for a `tts` model. Supports raw PCM16 (`audio/pcm`, via `TtsPlaybackQueue`)
 * as well as encoded audio (`audio/mpeg`, `audio/wav`, etc.) returned by
 * OpenAI-compatible servers that reject raw `pcm`.
 */
export function playTestModelAudio(
  result: Pick<TestPlannerModelResponse, 'audioBase64' | 'sampleRateHz' | 'audioMimeType'>,
  onPlaybackStateChange: (playing: boolean) => void,
  deps?: PlayTestModelAudioDeps,
): TestAudioPlaybackHandle | null {
  const base64 = result.audioBase64;
  if (!base64) return null;

  const mime = (result.audioMimeType ?? 'audio/pcm').toLowerCase();
  const unlock = deps?.unlockAudio ?? unlockAudioContext;
  void unlock();

  if (mime === 'audio/pcm' || mime.startsWith('audio/pcm;')) {
    const sampleRateHz = result.sampleRateHz && result.sampleRateHz > 0 ? result.sampleRateHz : 24000;
    const queue = deps?.createPcmQueue
      ? deps.createPcmQueue(onPlaybackStateChange)
      : new TtsPlaybackQueue(onPlaybackStateChange);
    queue.enqueue(base64, sampleRateHz);
    return {
      stop: () => {
        queue.stop();
        onPlaybackStateChange(false);
      },
    };
  }

  const src = `data:${mime};base64,${base64}`;
  const audio = deps?.createAudioElement
    ? deps.createAudioElement(src)
    : typeof Audio !== 'undefined'
      ? new Audio(src)
      : null;
  if (!audio) {
    onPlaybackStateChange(false);
    return null;
  }

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onPlaybackStateChange(false);
  };
  audio.onended = finish;
  audio.onerror = finish;
  onPlaybackStateChange(true);
  try {
    const playRes = audio.play();
    if (playRes && typeof (playRes as Promise<void>).catch === 'function') {
      void (playRes as Promise<void>).catch(finish);
    }
  } catch {
    finish();
  }

  return {
    stop: () => {
      try {
        audio.pause();
      } catch {
        // Ignore pause errors on unstarted audio elements.
      }
      finish();
    },
  };
}
