import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANTHROPIC_PROVIDER_DEFAULTS,
  CreatePlannerModelRequest,
  CreatePlannerProviderRequest,
  DiscoverPlannerModelsResponse,
  OPENAI_PROVIDER_DEFAULTS,
  PLANNER_MODEL_CAPABILITIES,
  PlannerModel,
  PlannerModelCapability,
  PlannerModelCapabilityList,
  PlannerProviderKind,
  PlannerProviderTemplatePayload,
  PlannerSettingsDto,
  TestPlannerModelResponse,
  UpdatePlannerModelRequest,
  UpdatePlannerSettingsRequest,
  defaultEndpointsForProviderKind,
  isApiKeyProviderKind,
  isAudioProviderKind,
  isCustomClaudeEligibleProviderKind,
  isImageProviderKind,
  isSubscriptionProviderKind,
  normalizePlannerModelCapabilities,
} from '@pocketagent/protocol';
import { openDatabase } from '../src/db/index.js';
import { AnthropicApiPlannerProvider } from '../src/planner/claude-messages-translator.js';
import { GeminiApiPlannerProvider, geminiV1AlphaUrl } from '../src/planner/gemini-api.js';
import { LiveSttPlannerProvider, liveSttV1Url } from '../src/planner/live-stt-provider.js';
import { PlannerLlmClient } from '../src/planner/llm-client.js';
import {
  deriveGeminiModelCapabilities,
  inferAudioCapabilitiesFromModelId,
  inferCapabilitiesFromModelId,
  inferCapabilitiesFromOpenAiModelEntry,
  normalizeCapabilities,
} from '../src/planner/model-capabilities.js';
import {
  insertPlannerModel,
  insertPlannerProvider,
  readPlannerModelById,
  readPlannerModels,
  readPlannerProviders,
} from '../src/planner/store.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

const ENC_KEY = Buffer.alloc(32, 0x55).toString('base64');

function openAiSseResponse(text: string): Response {
  const body =
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function anthropicSseResponse(text: string): Response {
  const body =
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n` +
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n` +
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n` +
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('PA-305: Protocol schemas, presets, predicates & legacy audio compatibility', () => {
  it('exposes expanded PlannerProviderKind values, presets, and helper predicates', () => {
    const newKinds = ['openai', 'anthropic', 'live-stt', 'audio-openai', 'image-openai'] as const;
    for (const kind of newKinds) {
      expect(PlannerProviderKind.parse(kind)).toBe(kind);
      expect(isApiKeyProviderKind(kind)).toBe(true);
      expect(isSubscriptionProviderKind(kind)).toBe(false);
    }

    expect(isAudioProviderKind('live-stt')).toBe(true);
    expect(isAudioProviderKind('audio-openai')).toBe(true);
    expect(isAudioProviderKind('openai')).toBe(false);
    expect(isAudioProviderKind('image-openai')).toBe(false);

    expect(isImageProviderKind('image-openai')).toBe(true);
    expect(isImageProviderKind('openai')).toBe(false);
    expect(isImageProviderKind('live-stt')).toBe(false);

    expect(isCustomClaudeEligibleProviderKind('anthropic')).toBe(true);
    expect(isCustomClaudeEligibleProviderKind('openai-compatible')).toBe(true);
    expect(isCustomClaudeEligibleProviderKind('deepseek')).toBe(true);
    expect(isCustomClaudeEligibleProviderKind('opencode-zen')).toBe(true);
    expect(isCustomClaudeEligibleProviderKind('opencode-go')).toBe(true);
    expect(isCustomClaudeEligibleProviderKind('openai')).toBe(false);
    expect(isCustomClaudeEligibleProviderKind('gemini')).toBe(false);
    expect(isCustomClaudeEligibleProviderKind('live-stt')).toBe(false);
    expect(isCustomClaudeEligibleProviderKind('audio-openai')).toBe(false);
    expect(isCustomClaudeEligibleProviderKind('image-openai')).toBe(false);
    expect(isCustomClaudeEligibleProviderKind('claude-oauth')).toBe(false);

    expect(OPENAI_PROVIDER_DEFAULTS.baseUrl).toBe('https://api.openai.com/v1');
    expect(OPENAI_PROVIDER_DEFAULTS.endpoints).toEqual(['openai']);
    expect(ANTHROPIC_PROVIDER_DEFAULTS.baseUrl).toBe('https://api.anthropic.com');
    expect(ANTHROPIC_PROVIDER_DEFAULTS.endpoints).toEqual(['anthropic']);

    expect(defaultEndpointsForProviderKind('openai')).toEqual(['openai']);
    expect(defaultEndpointsForProviderKind('anthropic')).toEqual(['anthropic']);
    expect(defaultEndpointsForProviderKind('live-stt')).toEqual(['openai']);
    expect(defaultEndpointsForProviderKind('audio-openai')).toEqual(['openai']);
    expect(defaultEndpointsForProviderKind('image-openai')).toEqual(['openai']);
    expect(defaultEndpointsForProviderKind('deepseek')).toEqual(['openai', 'anthropic']);
  });

  it('requires baseUrl for self-hosted/dedicated kinds and allows omitting it for openai/anthropic', () => {
    expect(
      CreatePlannerProviderRequest.safeParse({ label: 'OpenAI', kind: 'openai' }).success,
    ).toBe(true);
    expect(
      CreatePlannerProviderRequest.safeParse({ label: 'Anthropic', kind: 'anthropic' }).success,
    ).toBe(true);
    expect(
      CreatePlannerProviderRequest.safeParse({ label: 'Live STT', kind: 'live-stt' }).success,
    ).toBe(false);
    expect(
      CreatePlannerProviderRequest.safeParse({ label: 'Audio', kind: 'audio-openai' }).success,
    ).toBe(false);
    expect(
      CreatePlannerProviderRequest.safeParse({ label: 'Image', kind: 'image-openai' }).success,
    ).toBe(false);
    expect(
      CreatePlannerProviderRequest.safeParse({
        label: 'Live STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8000',
      }).success,
    ).toBe(true);
  });

  it('splits audio into stt/tts in PLANNER_MODEL_CAPABILITIES and normalizes legacy audio inputs', () => {
    expect(PLANNER_MODEL_CAPABILITIES).toEqual(['chat', 'image', 'embedding', 'live', 'stt', 'tts']);
    expect(PlannerModelCapability.parse('stt')).toBe('stt');
    expect(PlannerModelCapability.parse('tts')).toBe('tts');
    expect(PlannerModelCapability.safeParse('audio').success).toBe(false);

    expect(normalizePlannerModelCapabilities(['audio'])).toEqual(['stt', 'tts']);
    expect(normalizePlannerModelCapabilities(['tts', 'chat', 'audio', 'tts'])).toEqual([
      'chat',
      'stt',
      'tts',
    ]);

    expect(PlannerModelCapabilityList.parse(['audio'])).toEqual(['stt', 'tts']);
    expect(PlannerModelCapabilityList.parse(['live', 'audio'])).toEqual(['live', 'stt', 'tts']);
    expect(PlannerModelCapabilityList.safeParse(['bogus-cap']).success).toBe(false);

    const createReq = CreatePlannerModelRequest.parse({
      modelId: 'kokoro-82m-v1',
      label: 'Kokoro 82M',
      capabilities: ['audio'],
      sampleRateHz: 24000,
    });
    expect(createReq.capabilities).toEqual(['stt', 'tts']);
    expect(createReq.sampleRateHz).toBe(24000);

    const updateReq = UpdatePlannerModelRequest.parse({
      capabilities: ['tts'],
      sampleRateHz: 22050,
    });
    expect(updateReq.capabilities).toEqual(['tts']);
    expect(updateReq.sampleRateHz).toBe(22050);

    const modelDto = PlannerModel.parse({
      id: 'm1',
      providerId: 'p1',
      modelId: 'kokoro-82m-v1',
      label: 'Kokoro',
      sortOrder: 0,
      createdAt: 1,
      capabilities: ['audio'],
      sampleRateHz: 24000,
    });
    expect(modelDto.capabilities).toEqual(['stt', 'tts']);
    expect(modelDto.sampleRateHz).toBe(24000);

    const discovered = DiscoverPlannerModelsResponse.parse({
      modelIds: ['kokoro-82m-v1'],
      models: [{ id: 'kokoro-82m-v1', capabilities: ['tts'], sampleRateHz: 24000 }],
    });
    expect(discovered.models?.[0]?.sampleRateHz).toBe(24000);

    const tpl = PlannerProviderTemplatePayload.parse({
      label: 'Voice Server',
      kind: 'live-stt',
      baseUrl: 'http://127.0.0.1:8000',
      models: [{ modelId: 'kokoro-82m-v1', label: 'Kokoro', capabilities: ['audio'], sampleRateHz: 24000 }],
    });
    expect(tpl.models[0]?.capabilities).toEqual(['stt', 'tts']);
    expect(tpl.models[0]?.sampleRateHz).toBe(24000);
  });

  it('includes usage-assignment fields on PlannerSettingsDto/UpdatePlannerSettingsRequest and playable audio metadata on TestPlannerModelResponse', () => {
    const patchParsed = UpdatePlannerSettingsRequest.parse({
      embeddingModelRowId: 'emb-1',
      voiceSttModelId: 'stt-1',
      voiceTtsModelId: 'tts-1',
      geminiLiveModelId: 'live-1',
    });
    expect(patchParsed).toEqual({
      embeddingModelRowId: 'emb-1',
      voiceSttModelId: 'stt-1',
      voiceTtsModelId: 'tts-1',
      geminiLiveModelId: 'live-1',
    });

    const testResp = TestPlannerModelResponse.parse({
      ok: true,
      message: 'Synthesized test speech (0.5s, 24000 Hz PCM, 24 KB).',
      latencyMs: 120,
      audioBase64: Buffer.from([0, 1, 2, 3]).toString('base64'),
      sampleRateHz: 24000,
      audioMimeType: 'audio/pcm',
    });
    expect(testResp.sampleRateHz).toBe(24000);
    expect(testResp.audioMimeType).toBe('audio/pcm');

    // PlannerSettingsDto accepts new optional fields without breaking older payloads
    expect(PlannerSettingsDto.shape.embeddingModelRowId).toBeDefined();
    expect(PlannerSettingsDto.shape.voiceSttModelId).toBeDefined();
    expect(PlannerSettingsDto.shape.voiceTtsModelId).toBeDefined();
    expect(PlannerSettingsDto.shape.geminiLiveModelId).toBeDefined();
  });
});

describe('PA-305: DB migration from pre-PA-305 schema', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('widens planner_providers.kind CHECK, adds sample_rate_hz, and migrates legacy audio capabilities losslessly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-305-mig-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');

    const seed = openDatabase(dbPath);
    seed.close();

    // Downgrade planner_providers & planner_models to exact pre-PA-305 (PA-253) schema
    const raw = new Database(dbPath);
    raw.pragma('foreign_keys = OFF');
    raw.exec(`
      DROP TABLE planner_models;
      DROP TABLE planner_providers;
      CREATE TABLE planner_providers (
        id                TEXT PRIMARY KEY,
        label             TEXT NOT NULL,
        kind              TEXT NOT NULL DEFAULT 'openai-compatible' CHECK (kind IN ('openai-compatible', 'deepseek', 'opencode-zen', 'opencode-go', 'gemini', 'claude-oauth', 'codex-oauth', 'gemini-oauth', 'antigravity-oauth')),
        base_url          TEXT NOT NULL,
        endpoints_json    TEXT NOT NULL DEFAULT '["openai"]',
        secret_ciphertext TEXT,
        allow_unattended  INTEGER NOT NULL DEFAULT 0,
        sort_order        INTEGER NOT NULL DEFAULT 0,
        created_at        INTEGER NOT NULL,
        last_tested_at    INTEGER,
        last_error        TEXT
      );
      CREATE TABLE planner_models (
        id                TEXT PRIMARY KEY,
        provider_id       TEXT NOT NULL REFERENCES planner_providers (id) ON DELETE CASCADE,
        model_id          TEXT NOT NULL,
        label             TEXT NOT NULL,
        sort_order        INTEGER NOT NULL DEFAULT 0,
        created_at        INTEGER NOT NULL,
        supports_effort   INTEGER NOT NULL DEFAULT 1,
        default_effort    TEXT,
        context_window    INTEGER,
        max_output_tokens INTEGER,
        prompt_caching    INTEGER,
        price_input       REAL,
        price_output      REAL,
        price_cache_read  REAL,
        price_cache_write REAL,
        supports_images   INTEGER,
        supports_pdf      INTEGER,
        capabilities_json TEXT
      );
      INSERT INTO planner_providers (id, label, kind, base_url, endpoints_json, sort_order, created_at)
      VALUES ('prov-legacy', 'OmniRoute', 'openai-compatible', 'https://omni.local/v1', '["openai"]', 0, 1000);
      INSERT INTO planner_models (id, provider_id, model_id, label, sort_order, created_at, capabilities_json)
      VALUES
        ('m-whisper', 'prov-legacy', 'openai/whisper-1', 'Whisper', 0, 1000, '["audio"]'),
        ('m-eou', 'prov-legacy', 'parakeet_realtime_eou_120m', 'Parakeet EOU', 1, 1001, '["audio"]'),
        ('m-tts', 'prov-legacy', 'openai/tts-1', 'OpenAI TTS', 2, 1002, '["audio"]'),
        ('m-kokoro', 'prov-legacy', 'kokoro-82m-v1', 'Kokoro', 3, 1003, '["audio"]'),
        ('m-generic', 'prov-legacy', 'custom-audio-box', 'Generic Audio', 4, 1004, '["audio"]'),
        ('m-live-audio', 'prov-legacy', 'gemini-2.5-flash-native-audio-preview', 'Gemini Live', 5, 1005, '["live","audio"]'),
        ('m-chat', 'prov-legacy', 'gpt-4o', 'GPT-4o', 6, 1006, '["chat"]');
    `);
    raw.close();

    // First open: runs PA-305 migration
    const migrated = openDatabase(dbPath);
    try {
      expect(readPlannerProviders(migrated).map((p) => p.id)).toEqual(['prov-legacy']);

      expect(readPlannerModelById(migrated, 'm-whisper')?.capabilities).toEqual(['stt']);
      expect(readPlannerModelById(migrated, 'm-eou')?.capabilities).toEqual(['stt']);
      expect(readPlannerModelById(migrated, 'm-tts')?.capabilities).toEqual(['tts']);
      expect(readPlannerModelById(migrated, 'm-kokoro')?.capabilities).toEqual(['tts']);
      expect(readPlannerModelById(migrated, 'm-generic')?.capabilities).toEqual(['stt', 'tts']);
      expect(readPlannerModelById(migrated, 'm-live-audio')?.capabilities).toEqual(['live', 'stt', 'tts']);
      expect(readPlannerModelById(migrated, 'm-chat')?.capabilities).toEqual(['chat']);

      // Confirm no raw "audio" remains in SQLite
      const remaining = migrated
        .prepare(`SELECT COUNT(*) AS cnt FROM planner_models WHERE capabilities_json LIKE '%"audio"%'`)
        .get() as { cnt: number };
      expect(remaining.cnt).toBe(0);

      // Insert all 5 new provider kinds + a model with sampleRateHz
      const newKinds = [
        { id: 'p-openai', kind: 'openai' as const, baseUrl: OPENAI_PROVIDER_DEFAULTS.baseUrl },
        { id: 'p-anthropic', kind: 'anthropic' as const, baseUrl: ANTHROPIC_PROVIDER_DEFAULTS.baseUrl },
        { id: 'p-livestt', kind: 'live-stt' as const, baseUrl: 'http://127.0.0.1:8000' },
        { id: 'p-audio', kind: 'audio-openai' as const, baseUrl: 'http://127.0.0.1:8001/v1' },
        { id: 'p-image', kind: 'image-openai' as const, baseUrl: 'http://127.0.0.1:8002/v1' },
      ];
      for (const [idx, item] of newKinds.entries()) {
        const inserted = insertPlannerProvider(migrated, {
          id: item.id,
          label: item.kind,
          kind: item.kind,
          baseUrl: item.baseUrl,
          secretCiphertext: null,
          sortOrder: idx + 1,
          createdAt: 2000 + idx,
        });
        expect(inserted.kind).toBe(item.kind);
      }

      const ttsRow = insertPlannerModel(migrated, {
        id: 'm-livestt-kokoro',
        providerId: 'p-livestt',
        modelId: 'kokoro-82m-v1',
        label: 'Kokoro 82M',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['tts'],
        sampleRateHz: 24000,
        sortOrder: 0,
        createdAt: 3000,
      });
      expect(ttsRow.sampleRateHz).toBe(24000);
      expect(readPlannerModels(migrated, 'p-livestt')[0]?.sampleRateHz).toBe(24000);
    } finally {
      migrated.close();
    }

    // Second open: must be completely idempotent
    const reopened = openDatabase(dbPath);
    try {
      expect(readPlannerProviders(reopened)).toHaveLength(6);
      expect(readPlannerModelById(reopened, 'm-livestt-kokoro')?.sampleRateHz).toBe(24000);
      expect(readPlannerModelById(reopened, 'm-whisper')?.capabilities).toEqual(['stt']);
    } finally {
      reopened.close();
    }
  });
});

describe('PA-305: Capability heuristics (STT vs TTS)', () => {
  it('distinguishes STT vs TTS cleanly without misclassifying realtime_eou as live', () => {
    expect(inferCapabilitiesFromModelId('openai/whisper-1')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('faster-whisper-large-v3')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('gpt-4o-transcribe')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('gpt-4o-mini-transcribe')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('nemo-parakeet-tdt-asr')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('parakeet_realtime_eou_120m')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('nvidia/parakeet-realtime-eou-120m')).toEqual(['stt']);

    expect(inferCapabilitiesFromModelId('openai/tts-1')).toEqual(['tts']);
    expect(inferCapabilitiesFromModelId('gpt-4o-mini-tts')).toEqual(['tts']);
    expect(inferCapabilitiesFromModelId('kokoro-82m-v1')).toEqual(['tts']);
    expect(inferCapabilitiesFromModelId('en_US-lessac-medium-piper')).toEqual(['tts']);
    expect(inferCapabilitiesFromModelId('speech-02-hd')).toEqual(['tts']);
    expect(inferCapabilitiesFromModelId('lyria-002')).toEqual(['tts']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-2.5-flash-preview-tts')).toEqual(['tts']);

    expect(inferAudioCapabilitiesFromModelId('whisper-1')).toEqual(['stt']);
    expect(inferAudioCapabilitiesFromModelId('kokoro-82m-v1')).toEqual(['tts']);
    expect(inferAudioCapabilitiesFromModelId('gpt-4o')).toEqual([]);

    expect(normalizeCapabilities(['audio'], 'whisper-1')).toEqual(['stt']);
    expect(normalizeCapabilities(['audio'], 'piper-en-us')).toEqual(['tts']);
    expect(normalizeCapabilities(['audio'], 'unknown-model')).toEqual(['stt', 'tts']);

    expect(inferCapabilitiesFromOpenAiModelEntry({ type: 'asr' }, 'custom-1')).toEqual(['stt']);
    expect(inferCapabilitiesFromOpenAiModelEntry({ type: 'tts' }, 'custom-2')).toEqual(['tts']);
    expect(inferCapabilitiesFromOpenAiModelEntry({ mode: 'audio_transcription' }, 'custom-3')).toEqual(['stt']);
    expect(inferCapabilitiesFromOpenAiModelEntry({ mode: 'audio_speech' }, 'custom-4')).toEqual(['tts']);
    expect(inferCapabilitiesFromOpenAiModelEntry({ capabilities: ['audio'] }, 'kokoro-82m')).toEqual(['tts']);
    expect(inferCapabilitiesFromOpenAiModelEntry({ capabilities: { stt: true } }, 'custom-5')).toEqual(['stt']);
    expect(inferCapabilitiesFromOpenAiModelEntry({ capabilities: { tts: true } }, 'custom-6')).toEqual(['tts']);
  });
});

describe('PA-305: Provider clients (LiveStt, OpenAI STT/TTS, Anthropic, Gemini Live)', () => {
  it('LiveSttPlannerProvider discovers ASR/TTS with sampleRateHz and tests STT WAV + TTS playable PCM', async () => {
    expect(liveSttV1Url('http://127.0.0.1:8000', '/models')).toBe('http://127.0.0.1:8000/v1/models');
    expect(liveSttV1Url('http://127.0.0.1:8000/v1/', '/models')).toBe('http://127.0.0.1:8000/v1/models');

    const seenCalls: Array<{ url: string; method: string }> = [];
    const fakePcm = Buffer.alloc(24000 * 2, 0x11); // 1.0s at 24kHz PCM16

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenCalls.push({ url, method: init?.method ?? 'GET' });
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'parakeet_realtime_eou_120m', type: 'asr', default: true },
              { id: 'kokoro-82m-v1', type: 'tts', default: true, sample_rate: 24000 },
              { id: 'en_US-lessac-piper', type: 'tts', sample_rate: 22050 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/audio/transcriptions')) {
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get('model')).toBe('parakeet_realtime_eou_120m');
        expect(form.get('response_format')).toBe('verbose_json');
        return new Response(JSON.stringify({ text: 'Hello from Pocket Agent' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/audio/speech')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.response_format).toBe('pcm');
        expect(body.model).toBe('en_US-lessac-piper');
        return new Response(fakePcm, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const provider = new LiveSttPlannerProvider({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl,
    });

    const models = await provider.listModelsDetailed();
    expect(models).toEqual([
      { id: 'parakeet_realtime_eou_120m', capabilities: ['stt'] },
      { id: 'kokoro-82m-v1', capabilities: ['tts'], sampleRateHz: 24000 },
      { id: 'en_US-lessac-piper', capabilities: ['tts'], sampleRateHz: 22050 },
    ]);

    const sttTest = await provider.test('parakeet_realtime_eou_120m', { capabilities: ['stt'] });
    expect(sttTest.ok).toBe(true);
    expect(sttTest.message).toContain('Hello from Pocket Agent');

    const ttsTest = await provider.test('en_US-lessac-piper', {
      capabilities: ['tts'],
      sampleRateHz: 22050,
    });
    expect(ttsTest.ok).toBe(true);
    expect(ttsTest.audioBase64).toBe(fakePcm.toString('base64'));
    expect(ttsTest.sampleRateHz).toBe(22050);
    expect(ttsTest.audioMimeType).toBe('audio/pcm');
    expect(ttsTest.message).toContain('22050 Hz PCM');

    // streamComplete must reject cleanly
    await expect(async () => {
      for await (const _ of provider.streamComplete('kokoro-82m-v1', [{ role: 'user', content: 'hi' }])) {
        // noop
      }
    }).rejects.toThrow(/live-stt/i);
  });

  it('PlannerLlmClient tests OpenAI-compatible STT and TTS (with pcm->mp3 fallback) and defaults dedicated provider kinds', async () => {
    const seenUrls: string[] = [];
    const fakeAudio = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    let speechCalls = 0;

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);

      if (url.endsWith('/v1/audio/transcriptions')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-audio-test');
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get('model')).toBe('whisper-1');
        expect(form.get('response_format')).toBe('json');
        return new Response(JSON.stringify({ text: 'Test dictation works.' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/audio/speech')) {
        speechCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body.model === 'tts-mp3-only' && body.response_format === 'pcm') {
          return new Response(JSON.stringify({ error: 'pcm unsupported' }), { status: 400 });
        }
        return new Response(fakeAudio, {
          status: 200,
          headers: {
            'content-type': body.response_format === 'mp3' ? 'audio/mpeg' : 'application/octet-stream',
          },
        });
      }
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'custom-server-model' }, { id: 'whisper-large-v3' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const audioClient = new PlannerLlmClient({
      baseUrl: 'http://127.0.0.1:8081',
      apiKey: 'sk-audio-test',
      providerKind: 'audio-openai',
      fetchImpl,
      retry: { maxRetries: 0 },
    });

    const discoveredAudio = await audioClient.listModelsDetailed();
    expect(discoveredAudio).toEqual([
      { id: 'custom-server-model', capabilities: ['stt', 'tts'] },
      { id: 'whisper-large-v3', capabilities: ['stt'] },
    ]);

    const sttRes = await audioClient.test('whisper-1', { capabilities: ['stt'] });
    expect(sttRes.ok).toBe(true);
    expect(sttRes.message).toContain('Test dictation works.');

    const ttsPcmRes = await audioClient.test('gpt-4o-mini-tts', { capabilities: ['tts'] });
    expect(ttsPcmRes.ok).toBe(true);
    expect(ttsPcmRes.audioMimeType).toBe('audio/pcm');
    expect(ttsPcmRes.sampleRateHz).toBe(24000);
    expect(ttsPcmRes.audioBase64).toBe(fakeAudio.toString('base64'));

    const ttsMp3Res = await audioClient.test('tts-mp3-only', { capabilities: ['tts'] });
    expect(ttsMp3Res.ok).toBe(true);
    expect(ttsMp3Res.audioMimeType).toBe('audio/mpeg');
    expect(ttsMp3Res.sampleRateHz).toBeUndefined();
    expect(speechCalls).toBe(3);

    const imageClient = new PlannerLlmClient({
      baseUrl: 'http://127.0.0.1:8082',
      apiKey: null,
      providerKind: 'image-openai',
      fetchImpl,
      retry: { maxRetries: 0 },
    });
    const discoveredImage = await imageClient.listModelsDetailed();
    expect(discoveredImage[0]).toEqual({ id: 'custom-server-model', capabilities: ['image'] });

    expect(seenUrls).toContain('http://127.0.0.1:8081/v1/audio/transcriptions');
    expect(seenUrls).toContain('http://127.0.0.1:8081/v1/audio/speech');
  });

  it('AnthropicApiPlannerProvider sends x-api-key only for official anthropic kind and discovers models with display names', async () => {
    const seenHeaders: Headers[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenHeaders.push(new Headers(init?.headers));
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', type: 'model' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/messages')) {
        return anthropicSseResponse('ok');
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const client = new AnthropicApiPlannerProvider({
      baseUrl: ANTHROPIC_PROVIDER_DEFAULTS.baseUrl,
      apiKey: 'sk-ant-api03-secret',
      providerKind: 'anthropic',
      fetchImpl,
      retry: { maxRetries: 0 },
    });

    const models = await client.listModelsDetailed();
    expect(models).toEqual([
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', capabilities: ['chat'] },
    ]);

    const testOk = await client.test('claude-sonnet-4-6', { capabilities: ['chat'] });
    expect(testOk.ok).toBe(true);
    expect(testOk.message).toBe('ok');

    for (const h of seenHeaders) {
      expect(h.get('x-api-key')).toBe('sk-ant-api03-secret');
      expect(h.get('authorization')).toBeNull();
    }

    const testNonChat = await client.test('claude-sonnet-4-6', { capabilities: ['tts'] });
    expect(testNonChat.ok).toBe(false);
  });

  it('GeminiApiPlannerProvider tests live models via ephemeral token minting and reports failures cleanly', async () => {
    expect(geminiV1AlphaUrl('https://generativelanguage.googleapis.com/v1beta', '/auth_tokens')).toBe(
      'https://generativelanguage.googleapis.com/v1alpha/auth_tokens',
    );

    const okFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://generativelanguage.googleapis.com/v1alpha/auth_tokens');
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('AIza-live-ok');
      const body = JSON.parse(String(init?.body)) as {
        bidiGenerateContentSetup?: { model?: string };
      };
      expect(body.bidiGenerateContentSetup?.model).toBe('models/gemini-2.5-flash-native-audio-preview');
      return new Response(JSON.stringify({ name: 'auth_tokens/minted-123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const okClient = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-live-ok',
      fetchImpl: okFetch,
    });
    const okRes = await okClient.test('gemini-2.5-flash-native-audio-preview', { capabilities: ['live'] });
    expect(okRes.ok).toBe(true);
    expect(okRes.message).toMatch(/ephemeral token/i);

    const errFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const errClient = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-bad',
      fetchImpl: errFetch,
    });
    const errRes = await errClient.test('gemini-2.5-flash-native-audio-preview', { capabilities: ['live'] });
    expect(errRes.ok).toBe(false);
    expect(errRes.message).toContain('API key not valid');

    const noKeyClient = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: null,
      fetchImpl: okFetch,
    });
    const noKeyRes = await noKeyClient.test('gemini-2.5-flash-native-audio-preview', { capabilities: ['live'] });
    expect(noKeyRes.ok).toBe(false);
    expect(noKeyRes.message).toMatch(/API key/i);
  });
});

describe('PA-305: Routes CRUD, discovery, per-model test, usage settings & Custom Claude isolation', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  const get = (app: TestApp, url: string) =>
    app.app.inject({ method: 'GET', url, headers: authHeaders(app.cookie) });
  const post = (app: TestApp, url: string, payload?: unknown) =>
    app.app.inject({
      method: 'POST',
      url,
      headers: authHeaders(app.cookie),
      ...(payload !== undefined ? { payload } : {}),
    });
  const patch = (app: TestApp, url: string, payload: unknown) =>
    app.app.inject({ method: 'PATCH', url, headers: authHeaders(app.cookie), payload });
  const del = (app: TestApp, url: string) =>
    app.app.inject({ method: 'DELETE', url, headers: authHeaders(app.cookie) });

  it('CRUDs, discovers, and tests openai, anthropic, gemini, live-stt, audio-openai, and image-openai end-to-end', async () => {
    const fakePngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const fakePcm = Buffer.alloc(4800, 0x22);

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      // OpenAI official
      if (url === 'https://api.openai.com/v1/models') {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'gpt-5.4' },
              { id: 'text-embedding-3-small' },
              { id: 'gpt-4o-mini-transcribe' },
              { id: 'gpt-4o-mini-tts' },
              { id: 'gpt-4o-realtime-preview' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://api.openai.com/v1/chat/completions') {
        return openAiSseResponse('ok');
      }
      if (url === 'https://api.openai.com/v1/embeddings') {
        return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Anthropic official
      if (url === 'https://api.anthropic.com/v1/models') {
        expect(new Headers(init?.headers).get('x-api-key')).toBe('sk-ant-key');
        expect(new Headers(init?.headers).get('authorization')).toBeNull();
        return new Response(
          JSON.stringify({
            data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://api.anthropic.com/v1/messages') {
        return anthropicSseResponse('ok');
      }

      // Gemini official
      if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash-native-audio-preview',
                displayName: 'Gemini Live Audio',
                supportedGenerationMethods: ['bidiGenerateContent'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://generativelanguage.googleapis.com/v1alpha/auth_tokens') {
        return new Response(JSON.stringify({ name: 'auth_tokens/live-ok-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // live-stt
      if (url === 'http://127.0.0.1:8100/v1/models') {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'parakeet_realtime_eou_120m', type: 'asr' },
              { id: 'kokoro-82m-v1', type: 'tts', sample_rate: 24000 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8100/v1/audio/transcriptions') {
        return new Response(JSON.stringify({ text: 'live stt transcript' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:8100/v1/audio/speech') {
        return new Response(fakePcm, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }

      // audio-openai
      if (url === 'http://127.0.0.1:8101/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'whisper-1' }, { id: 'tts-1' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8101/v1/audio/transcriptions') {
        return new Response(JSON.stringify({ text: 'openai audio transcript' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:8101/v1/audio/speech') {
        return new Response(fakePcm, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }

      // image-openai
      if (url === 'http://127.0.0.1:8102/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'flux-dev-custom' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8102/v1/images/generations') {
        return new Response(JSON.stringify({ data: [{ b64_json: fakePngB64 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(`unexpected url: ${url}`, { status: 404 });
    }) as unknown as typeof fetch;

    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      undefined,
      undefined,
      undefined,
      fakeFetch,
    );

    // 1. Create all 6 provider kinds (and verify fixed endpoints + default baseUrls)
    const openaiProv = (
      await post(t, '/api/planner/providers', {
        label: 'OpenAI',
        kind: 'openai',
        apiKey: 'sk-openai-key',
        endpoints: ['anthropic'], // must be ignored for openai
      })
    ).json();
    expect(openaiProv).toMatchObject({
      kind: 'openai',
      baseUrl: OPENAI_PROVIDER_DEFAULTS.baseUrl,
      endpoints: ['openai'],
      hasApiKey: true,
    });

    const anthropicProv = (
      await post(t, '/api/planner/providers', {
        label: 'Anthropic',
        kind: 'anthropic',
        apiKey: 'sk-ant-key',
        endpoints: ['openai'], // must be ignored for anthropic
      })
    ).json();
    expect(anthropicProv).toMatchObject({
      kind: 'anthropic',
      baseUrl: ANTHROPIC_PROVIDER_DEFAULTS.baseUrl,
      endpoints: ['anthropic'],
      hasApiKey: true,
    });

    const geminiProv = (
      await post(t, '/api/planner/providers', {
        label: 'Gemini',
        kind: 'gemini',
        apiKey: 'AIza-key',
      })
    ).json();

    const liveSttProv = (
      await post(t, '/api/planner/providers', {
        label: 'Local Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8100',
        endpoints: ['anthropic'],
      })
    ).json();
    expect(liveSttProv).toMatchObject({
      kind: 'live-stt',
      baseUrl: 'http://127.0.0.1:8100',
      endpoints: ['openai'],
    });

    const audioOpenAiProv = (
      await post(t, '/api/planner/providers', {
        label: 'Audio Server',
        kind: 'audio-openai',
        baseUrl: 'http://127.0.0.1:8101',
      })
    ).json();
    expect(audioOpenAiProv.kind).toBe('audio-openai');

    const imageOpenAiProv = (
      await post(t, '/api/planner/providers', {
        label: 'Image Server',
        kind: 'image-openai',
        baseUrl: 'http://127.0.0.1:8102',
      })
    ).json();
    expect(imageOpenAiProv.kind).toBe('image-openai');

    // 2. Discover across all 6 kinds
    expect((await get(t, `/api/planner/providers/${openaiProv.id}/models/discover`)).json().models).toEqual([
      { id: 'gpt-5.4', capabilities: ['chat'] },
      { id: 'text-embedding-3-small', capabilities: ['embedding'] },
      { id: 'gpt-4o-mini-transcribe', capabilities: ['stt'] },
      { id: 'gpt-4o-mini-tts', capabilities: ['tts'] },
      { id: 'gpt-4o-realtime-preview', capabilities: ['live'] },
    ]);
    expect((await get(t, `/api/planner/providers/${anthropicProv.id}/models/discover`)).json().models).toEqual([
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', capabilities: ['chat'] },
    ]);
    expect((await get(t, `/api/planner/providers/${geminiProv.id}/models/discover`)).json().models).toEqual([
      {
        id: 'gemini-2.5-flash-native-audio-preview',
        displayName: 'Gemini Live Audio',
        capabilities: ['live'],
      },
    ]);
    expect((await get(t, `/api/planner/providers/${liveSttProv.id}/models/discover`)).json().models).toEqual([
      { id: 'parakeet_realtime_eou_120m', capabilities: ['stt'] },
      { id: 'kokoro-82m-v1', capabilities: ['tts'], sampleRateHz: 24000 },
    ]);
    expect((await get(t, `/api/planner/providers/${audioOpenAiProv.id}/models/discover`)).json().models).toEqual([
      { id: 'whisper-1', capabilities: ['stt'] },
      { id: 'tts-1', capabilities: ['tts'] },
    ]);
    expect((await get(t, `/api/planner/providers/${imageOpenAiProv.id}/models/discover`)).json().models).toEqual([
      { id: 'flux-dev-custom', capabilities: ['image'] },
    ]);

    // 3. Add models & test per-model /test across all 6 provider kinds
    const openaiChat = (
      await post(t, '/api/planner/models', {
        providerId: openaiProv.id,
        modelId: 'gpt-5.4',
        label: 'GPT-5.4',
        capabilities: ['chat'],
      })
    ).json();
    const openaiEmbed = (
      await post(t, '/api/planner/models', {
        providerId: openaiProv.id,
        modelId: 'text-embedding-3-small',
        label: 'Embedding 3 Small',
        capabilities: ['embedding'],
      })
    ).json();
    const openaiLive = (
      await post(t, '/api/planner/models', {
        providerId: openaiProv.id,
        modelId: 'gpt-4o-realtime-preview',
        label: 'OpenAI Realtime',
        capabilities: ['live'],
      })
    ).json();
    const anthropicChat = (
      await post(t, '/api/planner/models', {
        providerId: anthropicProv.id,
        modelId: 'claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6',
        capabilities: ['chat'],
      })
    ).json();
    const geminiLive = (
      await post(t, '/api/planner/models', {
        providerId: geminiProv.id,
        modelId: 'gemini-2.5-flash-native-audio-preview',
        label: 'Gemini Live',
        capabilities: ['live'],
      })
    ).json();
    const liveSttAsr = (
      await post(t, '/api/planner/models', {
        providerId: liveSttProv.id,
        modelId: 'parakeet_realtime_eou_120m',
        label: 'Parakeet EOU',
        capabilities: ['stt'],
      })
    ).json();
    const liveSttTts = (
      await post(t, '/api/planner/models', {
        providerId: liveSttProv.id,
        modelId: 'kokoro-82m-v1',
        label: 'Kokoro 82M',
        capabilities: ['tts'],
        sampleRateHz: 24000,
      })
    ).json();
    expect(liveSttTts.sampleRateHz).toBe(24000);

    const audioStt = (
      await post(t, '/api/planner/models', {
        providerId: audioOpenAiProv.id,
        modelId: 'whisper-1',
        label: 'Whisper 1',
        capabilities: ['stt'],
      })
    ).json();
    const audioTts = (
      await post(t, '/api/planner/models', {
        providerId: audioOpenAiProv.id,
        modelId: 'tts-1',
        label: 'TTS 1',
        capabilities: ['tts'],
      })
    ).json();
    const imageModel = (
      await post(t, '/api/planner/models', {
        providerId: imageOpenAiProv.id,
        modelId: 'flux-dev-custom',
        label: 'Flux Dev',
        capabilities: ['image'],
      })
    ).json();

    expect((await post(t, `/api/planner/models/${openaiChat.id}/test`)).json()).toMatchObject({
      ok: true,
      message: 'ok',
    });
    expect((await post(t, `/api/planner/models/${openaiEmbed.id}/test`)).json()).toMatchObject({
      ok: true,
    });
    expect((await post(t, `/api/planner/models/${anthropicChat.id}/test`)).json()).toMatchObject({
      ok: true,
      message: 'ok',
    });
    expect((await post(t, `/api/planner/models/${geminiLive.id}/test`)).json()).toMatchObject({
      ok: true,
    });
    expect((await post(t, `/api/planner/models/${liveSttAsr.id}/test`)).json()).toMatchObject({
      ok: true,
      message: expect.stringContaining('live stt transcript'),
    });
    const liveTtsTestJson = (await post(t, `/api/planner/models/${liveSttTts.id}/test`)).json();
    expect(liveTtsTestJson).toMatchObject({
      ok: true,
      audioBase64: fakePcm.toString('base64'),
      sampleRateHz: 24000,
      audioMimeType: 'audio/pcm',
    });
    expect((await post(t, `/api/planner/models/${audioStt.id}/test`)).json()).toMatchObject({
      ok: true,
      message: expect.stringContaining('openai audio transcript'),
    });
    expect((await post(t, `/api/planner/models/${audioTts.id}/test`)).json()).toMatchObject({
      ok: true,
      audioBase64: fakePcm.toString('base64'),
      sampleRateHz: 24000,
      audioMimeType: 'audio/pcm',
    });
    expect((await post(t, `/api/planner/models/${imageModel.id}/test`)).json()).toMatchObject({
      ok: true,
      message: expect.stringContaining('Generated test image'),
    });

    // 4. Usage-assignment settings validation & auto-clear on delete
    expect((await patch(t, '/api/planner/settings', { embeddingModelRowId: openaiChat.id })).statusCode).toBe(400);
    expect((await patch(t, '/api/planner/settings', { voiceSttModelId: liveSttTts.id })).statusCode).toBe(400);
    expect((await patch(t, '/api/planner/settings', { voiceTtsModelId: liveSttAsr.id })).statusCode).toBe(400);
    // Live model on OpenAI must be refused for geminiLiveModelId (requires gemini provider)
    expect((await patch(t, '/api/planner/settings', { geminiLiveModelId: openaiLive.id })).statusCode).toBe(400);
    expect((await patch(t, '/api/planner/settings', { geminiLiveModelId: openaiChat.id })).statusCode).toBe(400);

    const setUsage = await patch(t, '/api/planner/settings', {
      embeddingModelRowId: openaiEmbed.id,
      voiceSttModelId: liveSttAsr.id,
      voiceTtsModelId: liveSttTts.id,
      geminiLiveModelId: geminiLive.id,
    });
    expect(setUsage.statusCode).toBe(200);
    expect(setUsage.json()).toMatchObject({
      embeddingModelRowId: openaiEmbed.id,
      voiceSttModelId: liveSttAsr.id,
      voiceTtsModelId: liveSttTts.id,
      geminiLiveModelId: geminiLive.id,
    });

    // Deleting a single model clears only its pointer
    expect((await del(t, `/api/planner/models/${liveSttAsr.id}`)).statusCode).toBe(204);
    expect((await get(t, '/api/planner/settings')).json()).toMatchObject({
      embeddingModelRowId: openaiEmbed.id,
      voiceSttModelId: null,
      voiceTtsModelId: liveSttTts.id,
      geminiLiveModelId: geminiLive.id,
    });

    // Deleting a provider clears pointers to its models
    expect((await del(t, `/api/planner/providers/${liveSttProv.id}`)).statusCode).toBe(204);
    expect((await get(t, '/api/planner/settings')).json()).toMatchObject({
      embeddingModelRowId: openaiEmbed.id,
      voiceSttModelId: null,
      voiceTtsModelId: null,
      geminiLiveModelId: geminiLive.id,
    });

    // 5. Custom Claude provider isolation
    // Allowed: official anthropic provider
    const ccAnthropic = await post(t, '/api/custom-claude-providers', {
      name: 'Claude Official API',
      providerId: anthropicProv.id,
      defaultModel: 'claude-sonnet-4-6',
    });
    expect(ccAnthropic.statusCode).toBe(201);

    // Refused: gemini, openai, live-stt, audio-openai, image-openai
    for (const [label, provId, modelId] of [
      ['Gemini CC', geminiProv.id, 'gemini-2.5-flash-native-audio-preview'],
      ['OpenAI CC', openaiProv.id, 'gpt-5.4'],
      ['Audio CC', audioOpenAiProv.id, 'whisper-1'],
      ['Image CC', imageOpenAiProv.id, 'flux-dev-custom'],
    ] as const) {
      const res = await post(t, '/api/custom-claude-providers', {
        name: label,
        providerId: provId,
        defaultModel: modelId,
      });
      expect(res.statusCode).toBe(400);
    }

    // Re-create live-stt and confirm Custom Claude refuses it too
    const liveStt2 = (
      await post(t, '/api/planner/providers', {
        label: 'Live STT 2',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8100',
      })
    ).json();
    const ccLiveStt = await post(t, '/api/custom-claude-providers', {
      name: 'Live STT CC',
      providerId: liveStt2.id,
      defaultModel: 'parakeet_realtime_eou_120m',
    });
    expect(ccLiveStt.statusCode).toBe(400);
  });
});
