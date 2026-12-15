import { describe, expect, it, vi } from 'vitest';
import type { PlannerModel, PlannerProvider } from '@pocketagent/protocol';
import {
  isEmbeddingAvailable,
  isGeminiLiveAvailable,
  isGeminiLiveCatalogAvailable,
  isVoiceInputAvailable,
  isVoiceTtsAvailable,
  playTestModelAudio,
} from './feature-availability.js';

const geminiProvider: PlannerProvider = {
  id: 'prov-gem',
  label: 'Gemini',
  kind: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  hasApiKey: true,
  keyUnreadable: false,
  allowUnattended: false,
  sortOrder: 0,
  createdAt: 1000,
  lastTestedAt: null,
  lastError: null,
};

const geminiLiveModel: PlannerModel = {
  id: 'mod-live',
  providerId: 'prov-gem',
  modelId: 'gemini-2.5-flash-native-audio-preview',
  label: 'Gemini Live',
  capabilities: ['live'],
  supportsEffort: false,
  sortOrder: 0,
  createdAt: 1000,
};

describe('feature-availability (PA-307)', () => {
  it('detects voice STT and TTS availability from usage pointers and falls back to legacy liveSttUrl', () => {
    expect(
      isVoiceInputAvailable({ voiceSttModelId: 'mod-stt', voiceTtsModelId: null }, { liveSttUrl: '' }),
    ).toBe(true);
    // TTS-only catalog assignment does not enable STT input even if settings route projects liveSttUrl
    expect(
      isVoiceInputAvailable(
        { voiceSttModelId: null, voiceTtsModelId: 'mod-tts' },
        { liveSttUrl: 'http://10.0.0.1:8000' },
      ),
    ).toBe(false);
    expect(
      isVoiceTtsAvailable(
        { voiceSttModelId: null, voiceTtsModelId: 'mod-tts' },
        { liveSttUrl: '' },
      ),
    ).toBe(true);
    expect(
      isVoiceTtsAvailable(
        { voiceSttModelId: 'mod-stt', voiceTtsModelId: null },
        { liveSttUrl: 'http://10.0.0.1:8000' },
      ),
    ).toBe(false);
    // Legacy fallback when neither catalog pointer is set
    expect(
      isVoiceInputAvailable({ voiceSttModelId: null, voiceTtsModelId: null }, { liveSttUrl: 'http://10.0.0.1:8000' }),
    ).toBe(true);
    expect(
      isVoiceTtsAvailable({ voiceSttModelId: null, voiceTtsModelId: null }, { liveSttUrl: 'http://10.0.0.1:8000' }),
    ).toBe(true);
    expect(isVoiceInputAvailable(null, { liveSttUrl: '' })).toBe(false);
  });

  it('detects embeddings availability from embeddingModelRowId or legacy baseUrl + modelId', () => {
    expect(
      isEmbeddingAvailable({
        embeddingModelRowId: 'mod-emb',
        embeddingBaseUrl: null,
        embeddingModelId: null,
      }),
    ).toBe(true);
    expect(
      isEmbeddingAvailable({
        embeddingModelRowId: null,
        embeddingBaseUrl: 'https://api.openai.com/v1',
        embeddingModelId: 'text-embedding-3-small',
      }),
    ).toBe(true);
    expect(
      isEmbeddingAvailable({
        embeddingModelRowId: null,
        embeddingBaseUrl: 'https://api.openai.com/v1',
        embeddingModelId: null,
      }),
    ).toBe(false);
    expect(isEmbeddingAvailable(null)).toBe(false);
  });

  it('detects Gemini Live availability from catalog provider+model and dedicated settings DTO', () => {
    expect(
      isGeminiLiveCatalogAvailable(
        { geminiLiveModelId: 'mod-live' },
        [geminiProvider],
        [geminiLiveModel],
      ),
    ).toBe(true);
    // Missing API key on Gemini provider -> unavailable
    expect(
      isGeminiLiveCatalogAvailable(
        { geminiLiveModelId: 'mod-live' },
        [{ ...geminiProvider, hasApiKey: false }],
        [geminiLiveModel],
      ),
    ).toBe(false);
    // Unreadable API key -> unavailable
    expect(
      isGeminiLiveCatalogAvailable(
        { geminiLiveModelId: 'mod-live' },
        [{ ...geminiProvider, keyUnreadable: true }],
        [geminiLiveModel],
      ),
    ).toBe(false);
    // Non-gemini provider -> unavailable
    expect(
      isGeminiLiveCatalogAvailable(
        { geminiLiveModelId: 'mod-live' },
        [{ ...geminiProvider, kind: 'openai-compatible' }],
        [geminiLiveModel],
      ),
    ).toBe(false);
    // Dedicated DTO takes precedence when present
    expect(isGeminiLiveAvailable({ available: true }, { geminiLiveModelId: null })).toBe(true);
    expect(
      isGeminiLiveAvailable(
        { available: false },
        { geminiLiveModelId: 'mod-live' },
        [geminiProvider],
        [geminiLiveModel],
      ),
    ).toBe(false);
    expect(
      isGeminiLiveAvailable(
        null,
        { geminiLiveModelId: 'mod-live' },
        [geminiProvider],
        [geminiLiveModel],
      ),
    ).toBe(true);
  });

  it('plays PCM16 TTS test audio via TtsPlaybackQueue and supports stopping', () => {
    const enqueue = vi.fn();
    const stopQueue = vi.fn();
    const unlockAudio = vi.fn(async () => true);
    const states: boolean[] = [];

    const handle = playTestModelAudio(
      {
        audioBase64: 'AAAA',
        sampleRateHz: 22050,
        audioMimeType: 'audio/pcm',
      },
      (playing) => states.push(playing),
      {
        unlockAudio,
        createPcmQueue: (onStateChange) => {
          onStateChange(true);
          return { enqueue, stop: stopQueue };
        },
      },
    );

    expect(unlockAudio).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith('AAAA', 22050);
    expect(states).toEqual([true]);

    handle?.stop();
    expect(stopQueue).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true, false]);
  });

  it('plays encoded audio/mpeg TTS test previews via Audio element and transitions on ended/stop', () => {
    const play = vi.fn(async () => {});
    const pause = vi.fn();
    const unlockAudio = vi.fn(async () => true);
    const states: boolean[] = [];
    let capturedSrc = '';
    const fakeAudio = {
      play,
      pause,
      onended: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };

    const handle = playTestModelAudio(
      {
        audioBase64: 'SUQz',
        audioMimeType: 'audio/mpeg',
      },
      (playing) => states.push(playing),
      {
        unlockAudio,
        createAudioElement: (src) => {
          capturedSrc = src;
          return fakeAudio;
        },
      },
    );

    expect(capturedSrc).toBe('data:audio/mpeg;base64,SUQz');
    expect(play).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true]);

    fakeAudio.onended?.();
    expect(states).toEqual([true, false]);

    // Subsequent stop is idempotent
    handle?.stop();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true, false]);
  });

  it('returns null when test result carries no audioBase64', () => {
    const states: boolean[] = [];
    const handle = playTestModelAudio({}, (playing) => states.push(playing));
    expect(handle).toBeNull();
    expect(states).toEqual([]);
  });
});
