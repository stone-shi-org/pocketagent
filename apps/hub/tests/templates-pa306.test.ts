import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createTemplate,
  createTestHub,
  instantiate,
  registerHost,
  type TestHub,
} from './helpers.js';
import { startFakeBackend, type FakeBackend } from './fake-backend.js';

describe('PA-306: Hub template provisioning for new provider kinds, STT/TTS capabilities & usageAssignments', () => {
  let hub: TestHub;
  let dev01: FakeBackend;

  beforeEach(async () => {
    hub = await createTestHub();
    dev01 = await startFakeBackend();
    registerHost(hub, { id: 'dev01', baseUrl: dev01.baseUrl });
  });

  afterEach(async () => {
    await hub.cleanup();
    await dev01.close();
  });

  it('provisions a live-stt provider with stt/tts capabilities, sampleRateHz, and usageAssignments', async () => {
    const id = await createTemplate(hub, {
      kind: 'planner-provider',
      name: 'Local Live-STT',
      payload: {
        label: 'Local Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://10.0.0.5:8000',
        models: [
          {
            modelId: 'parakeet_realtime_eou_120m',
            label: 'Parakeet EOU',
            capabilities: ['stt'],
          },
          {
            modelId: 'kokoro-82m-v1',
            label: 'Kokoro TTS',
            capabilities: ['tts'],
            sampleRateHz: 24000,
          },
        ],
        usageAssignments: {
          voiceSttModelId: 'parakeet_realtime_eou_120m',
          voiceTtsModelId: 'kokoro-82m-v1',
        },
      },
    });

    const { results } = await instantiate(hub, id, { hostIds: ['dev01'] });
    expect(results[0]!.outcome).toBe('provisioned');
    expect(dev01.plannerProviders).toHaveLength(1);
    expect(dev01.plannerProviders[0]).toMatchObject({
      label: 'Local Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://10.0.0.5:8000',
    });
    // Fixed-endpoint kind must not send `endpoints`
    const createReq = dev01.requests.find(
      (r) => r.method === 'POST' && r.path === '/api/planner/providers',
    )?.body as Record<string, unknown>;
    expect(createReq.endpoints).toBeUndefined();

    expect(dev01.models).toHaveLength(2);
    const sttRow = dev01.models.find((m) => m.modelId === 'parakeet_realtime_eou_120m')!;
    const ttsRow = dev01.models.find((m) => m.modelId === 'kokoro-82m-v1')!;
    expect(sttRow.capabilities).toEqual(['stt']);
    expect(ttsRow.capabilities).toEqual(['tts']);

    // Usage assignments were wired to the host's newly minted model row IDs
    expect(dev01.settings).toMatchObject({
      voiceSttModelId: sttRow.id,
      voiceTtsModelId: ttsRow.id,
    });
  });

  it('provisions a gemini provider with embedding + live models and usageAssignments', async () => {
    const id = await createTemplate(hub, {
      kind: 'planner-provider',
      name: 'Google AI Studio',
      payload: {
        label: 'Google AI Studio',
        kind: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        models: [
          {
            modelId: 'gemini-embedding-001',
            label: 'Gemini Embedding 001',
            capabilities: ['embedding'],
          },
          {
            modelId: 'gemini-2.5-flash-native-audio-preview',
            label: 'Gemini Live',
            capabilities: ['live'],
          },
        ],
        usageAssignments: {
          embeddingModelId: 'gemini-embedding-001',
          geminiLiveModelId: 'gemini-2.5-flash-native-audio-preview',
        },
      },
    });

    const { results } = await instantiate(hub, id, {
      hostIds: ['dev01'],
      secrets: { apiKey: 'AIza-hub-provisioned-key' },
    });
    expect(results[0]!.outcome).toBe('provisioned');
    expect(dev01.plannerProviders[0]).toMatchObject({
      kind: 'gemini',
      apiKey: 'AIza-hub-provisioned-key',
    });
    const embRow = dev01.models.find((m) => m.modelId === 'gemini-embedding-001')!;
    const liveRow = dev01.models.find((m) => m.modelId === 'gemini-2.5-flash-native-audio-preview')!;
    expect(dev01.settings).toMatchObject({
      embeddingModelRowId: embRow.id,
      geminiLiveModelId: liveRow.id,
    });
  });

  it('provisions audio-openai and normalizes legacy "audio" capability to ["stt", "tts"]', async () => {
    const id = await createTemplate(hub, {
      kind: 'planner-provider',
      name: 'Legacy Audio Template',
      payload: {
        label: 'Legacy Audio Template',
        kind: 'audio-openai',
        baseUrl: 'http://127.0.0.1:8080/v1',
        models: [
          {
            modelId: 'whisper-1',
            label: 'Whisper 1',
            capabilities: ['audio'],
          },
        ],
      },
    });

    const { results } = await instantiate(hub, id, { hostIds: ['dev01'] });
    expect(results[0]!.outcome).toBe('provisioned');
    expect(dev01.plannerProviders[0]?.kind).toBe('audio-openai');
    expect(dev01.models[0]?.capabilities).toEqual(['stt', 'tts']);
  });
});
