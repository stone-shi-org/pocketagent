import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LIVE_STT_GRPC_PORT,
  DiscoverPlannerModelsResponse,
  DiscoveredPlannerModel,
  MCP_SCOPES,
  PlannerModel,
  PlannerProvider,
  PlannerSettingsDto,
  SttStreamingMode,
  TestPlannerModelResponse,
  UpdatePlannerModelRequest,
  UpdatePlannerProviderRequest,
  UpdatePlannerSettingsRequest,
  deriveLiveSttGrpcAddress,
  effectiveSttStreamingMode,
  parseLiveSttGrpcHostPort,
} from '@pocketagent/protocol';
import { openDatabase } from '../src/db/index.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { rejectForbiddenConfigKeys } from '../src/mcp-server/tools.js';
import { LiveSttPlannerProvider, liveSttOriginUrl } from '../src/planner/live-stt-provider.js';
import {
  deletePlannerModel,
  deletePlannerProvider,
  insertPlannerModel,
  insertPlannerProvider,
  readPlannerModelById,
  readPlannerProvider,
  readPlannerProviders,
  readPlannerSettings,
  updatePlannerModel,
  updatePlannerProvider,
  writePlannerNoteDictationLanguage,
  writePlannerNoteDictationSttModelId,
  writePlannerVoiceSttModelId,
} from '../src/planner/store.js';
import {
  clearDiscoveredLiveSttGrpcPort,
  recordDiscoveredLiveSttGrpcPort,
  resolveNoteDictationSttTarget,
} from '../src/voice/voice-provider-client.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

const ENC_KEY = Buffer.alloc(32, 0x36).toString('base64');

function post(t: TestApp, url: string, payload?: unknown) {
  return t.app.inject({
    method: 'POST',
    url,
    headers: authHeaders(t.cookie),
    payload,
  });
}

function patch(t: TestApp, url: string, payload?: unknown) {
  return t.app.inject({
    method: 'PATCH',
    url,
    headers: authHeaders(t.cookie),
    payload,
  });
}

function get(t: TestApp, url: string) {
  return t.app.inject({
    method: 'GET',
    url,
    headers: authHeaders(t.cookie),
  });
}

describe('PA-316: Protocol STT catalog schemas & gRPC address derivation helpers', () => {
  it('validates STT streaming metadata, provider grpcUrl, and note dictation settings', () => {
    expect(SttStreamingMode.options).toEqual(['batch', 'live_stt_grpc', 'openai_realtime']);
    expect(effectiveSttStreamingMode(null)).toBe('batch');
    expect(effectiveSttStreamingMode(undefined)).toBe('batch');
    expect(effectiveSttStreamingMode('live_stt_grpc')).toBe('live_stt_grpc');
    expect(effectiveSttStreamingMode('openai_realtime')).toBe('openai_realtime');

    const model = PlannerModel.parse({
      id: 'm1',
      providerId: 'p1',
      modelId: 'realtime_eou_120m-v1',
      label: 'Parakeet EOU',
      sortOrder: 0,
      createdAt: 1000,
      capabilities: ['stt'],
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: true,
      sttHasPunctuation: false,
      sttMultilingual: false,
    });
    expect(model.sttStreamingMode).toBe('live_stt_grpc');
    expect(model.sttHasEou).toBe(true);
    expect(model.sttHasPunctuation).toBe(false);
    expect(model.sttMultilingual).toBe(false);

    const discovered = DiscoveredPlannerModel.parse({
      id: 'nemotron-3.5-asr-streaming-0.6b',
      capabilities: ['stt'],
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: false,
      sttHasPunctuation: true,
      sttMultilingual: true,
    });
    expect(discovered.sttMultilingual).toBe(true);

    const provider = PlannerProvider.parse({
      id: 'p1',
      label: 'Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://127.0.0.1:8000',
      grpcUrl: '10.0.0.5:50055',
      hasApiKey: false,
      allowUnattended: false,
      sortOrder: 0,
      createdAt: 1000,
    });
    expect(provider.grpcUrl).toBe('10.0.0.5:50055');

    expect(
      UpdatePlannerProviderRequest.parse({ grpcUrl: '10.0.0.5:50055' }).grpcUrl,
    ).toBe('10.0.0.5:50055');
    expect(UpdatePlannerModelRequest.parse({ sttStreamingMode: 'openai_realtime' }).sttStreamingMode).toBe(
      'openai_realtime',
    );
    expect(
      DiscoverPlannerModelsResponse.parse({
        modelIds: ['realtime_eou_120m-v1'],
        discoveredGrpcPort: 50052,
        discoveredGrpcAddress: '127.0.0.1:50052',
      }).discoveredGrpcPort,
    ).toBe(50052);
    expect(
      TestPlannerModelResponse.parse({
        ok: true,
        message: 'Transcribed: "ok"',
        latencyMs: 42,
        grpcReachable: true,
        grpcAddress: '127.0.0.1:50051',
        grpcMessage: 'gRPC reachable at 127.0.0.1:50051',
      }).grpcReachable,
    ).toBe(true);

    expect(
      UpdatePlannerSettingsRequest.parse({
        noteDictationSttModelId: 'm1',
        noteDictationLanguage: 'en-US',
      }),
    ).toEqual({
      noteDictationSttModelId: 'm1',
      noteDictationLanguage: 'en-US',
    });
    expect(
      UpdatePlannerSettingsRequest.parse({
        noteDictationSttModelId: null,
        noteDictationLanguage: '  ',
      }),
    ).toEqual({
      noteDictationSttModelId: null,
      noteDictationLanguage: '',
    });
    expect(
      UpdatePlannerSettingsRequest.safeParse({ noteDictationLanguage: 'invalid language!' }).success,
    ).toBe(false);
    expect(PlannerSettingsDto.shape.noteDictationSttModelId).toBeDefined();
    expect(PlannerSettingsDto.shape.noteDictationLanguage).toBeDefined();
  });

  it('derives effective live-stt gRPC addresses respecting precedence and IPv6/port edge cases', () => {
    expect(DEFAULT_LIVE_STT_GRPC_PORT).toBe(50051);
    expect(deriveLiveSttGrpcAddress('http://127.0.0.1:8000')).toBe('127.0.0.1:50051');
    expect(deriveLiveSttGrpcAddress('https://voice.lan:8443/v1', null, null)).toBe('voice.lan:50051');
    expect(deriveLiveSttGrpcAddress('http://127.0.0.1:8000', null, 50055)).toBe('127.0.0.1:50055');
    expect(deriveLiveSttGrpcAddress('http://127.0.0.1:8000', '10.0.0.9:50099', 50055)).toBe(
      '10.0.0.9:50099',
    );
    expect(deriveLiveSttGrpcAddress('http://127.0.0.1:8000', 'grpc://10.0.0.9:80/', 50055)).toBe(
      '10.0.0.9:80',
    );
    expect(deriveLiveSttGrpcAddress('http://127.0.0.1:8000', '10.0.0.9', 50055)).toBe(
      '10.0.0.9:50055',
    );
    expect(deriveLiveSttGrpcAddress('http://[::1]:8000')).toBe('[::1]:50051');
    expect(deriveLiveSttGrpcAddress('http://127.0.0.1:8000', '[::1]:50060')).toBe('[::1]:50060');
    expect(deriveLiveSttGrpcAddress('')).toBeNull();

    expect(parseLiveSttGrpcHostPort('127.0.0.1:50051')).toEqual({ host: '127.0.0.1', port: 50051 });
    expect(parseLiveSttGrpcHostPort('[::1]:50060')).toEqual({ host: '::1', port: 50060 });
    expect(parseLiveSttGrpcHostPort('10.0.0.5:80')).toEqual({ host: '10.0.0.5', port: 80 });
    expect(parseLiveSttGrpcHostPort('10.0.0.5:99999')).toBeNull();
  });
});

describe('PA-316: LiveSttPlannerProvider discovery, /api/config probe, and gRPC test indicator', () => {
  it('maps live-stt /v1/models streaming_capable, has_eou, has_punctuation, and multilingual fields', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'realtime_eou_120m-v1',
                type: 'asr',
                streaming_capable: true,
                has_eou: true,
                has_punctuation: false,
                multilingual: false,
              },
              {
                id: 'nemotron-3.5-asr-streaming-0.6b',
                type: 'asr',
                streaming_capable: true,
                has_eou: false,
                has_punctuation: true,
                multilingual: true,
              },
              {
                id: 'whisper-large-v3-turbo',
                type: 'asr',
                streaming_capable: false,
                has_eou: false,
                has_punctuation: true,
                multilingual: true,
              },
              {
                id: 'parakeet-tdt-0.6b-v3',
                type: 'asr',
                streaming_capable: false,
                has_punctuation: true,
                multilingual: true,
              },
              {
                id: 'kokoro-82m-v1',
                type: 'tts',
                sample_rate: 24000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const provider = new LiveSttPlannerProvider({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl,
    });

    const models = await provider.listModelsDetailed();
    expect(models).toEqual([
      {
        id: 'realtime_eou_120m-v1',
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: true,
        sttHasPunctuation: false,
        sttMultilingual: false,
      },
      {
        id: 'nemotron-3.5-asr-streaming-0.6b',
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: false,
        sttHasPunctuation: true,
        sttMultilingual: true,
      },
      {
        id: 'whisper-large-v3-turbo',
        capabilities: ['stt'],
        sttStreamingMode: 'batch',
        sttHasEou: false,
        sttHasPunctuation: true,
        sttMultilingual: true,
      },
      {
        id: 'parakeet-tdt-0.6b-v3',
        capabilities: ['stt'],
        sttStreamingMode: 'batch',
        sttHasPunctuation: true,
        sttMultilingual: true,
      },
      {
        id: 'kokoro-82m-v1',
        capabilities: ['tts'],
        sampleRateHz: 24000,
      },
    ]);
  });

  it('probes GET /api/config for grpc_port best-effort and degrades cleanly when absent', async () => {
    expect(liveSttOriginUrl('http://127.0.0.1:8000/v1/', '/api/config')).toBe(
      'http://127.0.0.1:8000/api/config',
    );

    const fetchWithConfig = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'http://127.0.0.1:8000/api/config') {
        return new Response(JSON.stringify({ grpc_port: 50055 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const p1 = new LiveSttPlannerProvider({
      baseUrl: 'http://127.0.0.1:8000/v1',
      fetchImpl: fetchWithConfig,
    });
    expect(await p1.probeConfig()).toEqual({ grpcPort: 50055 });

    const fetchMissing = vi.fn(async () => new Response('not found', { status: 404 })) as unknown as typeof fetch;
    const p2 = new LiveSttPlannerProvider({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl: fetchMissing,
    });
    expect(await p2.probeConfig()).toEqual({ grpcPort: null });

    const fetchBoom = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const p3 = new LiveSttPlannerProvider({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl: fetchBoom,
    });
    expect(await p3.probeConfig()).toEqual({ grpcPort: null });
  });

  it('preserves batch testStt and reports gRPC reachability when sttStreamingMode is live_stt_grpc', async () => {
    // Spin up a real ephemeral TCP server to verify the default TCP probe works end-to-end
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as net.AddressInfo;
    const openPort = address.port;

    try {
      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/v1/audio/transcriptions')) {
          return new Response(JSON.stringify({ text: 'hello notes' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/api/config')) {
          return new Response(JSON.stringify({ grpc_port: openPort }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

      // 1. Live gRPC port discovered via /api/config -> reachable
      const liveProvider = new LiveSttPlannerProvider({
        baseUrl: 'http://127.0.0.1:8000',
        fetchImpl,
      });
      const streamingRes = await liveProvider.test('realtime_eou_120m-v1', {
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
      });
      expect(streamingRes.ok).toBe(true);
      expect(streamingRes.message).toContain('hello notes');
      expect(streamingRes.grpcReachable).toBe(true);
      expect(streamingRes.grpcAddress).toBe(`127.0.0.1:${openPort}`);
      expect(streamingRes.grpcMessage).toContain(`gRPC reachable at 127.0.0.1:${openPort}`);

      // 2. Batch mode skips gRPC probe entirely
      const batchRes = await liveProvider.test('whisper-large-v3', {
        capabilities: ['stt'],
        sttStreamingMode: 'batch',
      });
      expect(batchRes.ok).toBe(true);
      expect(batchRes.grpcReachable).toBeUndefined();
      expect(batchRes.grpcAddress).toBeUndefined();

      // 3. Unreachable gRPC target preserves batch ok:true and reports grpcReachable:false
      const unreachableProvider = new LiveSttPlannerProvider({
        baseUrl: 'http://127.0.0.1:8000',
        grpcUrl: '10.0.0.99:50099',
        fetchImpl,
        probeGrpcReachable: vi.fn(async () => ({ reachable: false, error: 'ECONNREFUSED' })),
      });
      const unreachableRes = await unreachableProvider.test('realtime_eou_120m-v1', {
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
      });
      expect(unreachableRes.ok).toBe(true);
      expect(unreachableRes.grpcReachable).toBe(false);
      expect(unreachableRes.grpcAddress).toBe('10.0.0.99:50099');
      expect(unreachableRes.grpcMessage).toContain('gRPC unreachable at 10.0.0.99:50099');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('PA-316: SQLite migrations preserve existing rows and support new STT/gRPC columns', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearDiscoveredLiveSttGrpcPort();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates pre-PA-316 planner_providers and planner_models preserving existing rows and staying idempotent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-316-mig-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');

    const seed = openDatabase(dbPath);
    seed.close();

    // Downgrade planner_providers & planner_models to exact pre-PA-316 (PA-305) schema
    const raw = new Database(dbPath);
    raw.pragma('foreign_keys = OFF');
    raw.exec(`
      DROP TABLE planner_models;
      DROP TABLE planner_providers;
      CREATE TABLE planner_providers (
        id                TEXT PRIMARY KEY,
        label             TEXT NOT NULL,
        kind              TEXT NOT NULL DEFAULT 'openai-compatible' CHECK (kind IN ('openai-compatible', 'openai', 'anthropic', 'deepseek', 'opencode-zen', 'opencode-go', 'gemini', 'live-stt', 'audio-openai', 'image-openai', 'ideogram', 'claude-oauth', 'codex-oauth', 'gemini-oauth', 'antigravity-oauth')),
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
        capabilities_json TEXT,
        sample_rate_hz    INTEGER
      );
      INSERT INTO planner_providers (id, label, kind, base_url, endpoints_json, sort_order, created_at)
      VALUES ('prov-live', 'Local Live-STT', 'live-stt', 'http://127.0.0.1:8000', '["openai"]', 0, 1000);
      INSERT INTO planner_models (id, provider_id, model_id, label, sort_order, created_at, capabilities_json, sample_rate_hz)
      VALUES
        ('m-legacy-stt', 'prov-live', 'whisper-large-v3', 'Whisper', 0, 1000, '["stt"]', NULL),
        ('m-legacy-tts', 'prov-live', 'kokoro-82m-v1', 'Kokoro', 1, 1001, '["tts"]', 24000);
    `);
    raw.close();

    // First open: applies additive PA-316 columns without losing existing rows
    const migrated = openDatabase(dbPath);
    try {
      const prov = readPlannerProvider(migrated, 'prov-live');
      expect(prov).not.toBeNull();
      expect(prov?.baseUrl).toBe('http://127.0.0.1:8000');
      expect(prov?.grpcUrl).toBeNull();

      const legacyStt = readPlannerModelById(migrated, 'm-legacy-stt');
      expect(legacyStt).toMatchObject({
        id: 'm-legacy-stt',
        modelId: 'whisper-large-v3',
        capabilities: ['stt'],
        sttStreamingMode: null,
        sttHasEou: null,
        sttHasPunctuation: null,
        sttMultilingual: null,
      });

      const legacyTts = readPlannerModelById(migrated, 'm-legacy-tts');
      expect(legacyTts?.sampleRateHz).toBe(24000);

      // Update & insert with new PA-316 fields
      updatePlannerProvider(migrated, 'prov-live', { grpcUrl: '10.0.0.8:50055' });
      expect(readPlannerProvider(migrated, 'prov-live')?.grpcUrl).toBe('10.0.0.8:50055');

      const streamingRow = insertPlannerModel(migrated, {
        id: 'm-eou',
        providerId: 'prov-live',
        modelId: 'realtime_eou_120m-v1',
        label: 'Parakeet EOU',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: true,
        sttHasPunctuation: false,
        sttMultilingual: false,
        sortOrder: 2,
        createdAt: 2000,
      });
      expect(streamingRow).toMatchObject({
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: true,
        sttHasPunctuation: false,
        sttMultilingual: false,
      });

      updatePlannerModel(migrated, 'm-legacy-stt', { sttStreamingMode: 'batch', sttMultilingual: true });
      expect(readPlannerModelById(migrated, 'm-legacy-stt')).toMatchObject({
        sttStreamingMode: 'batch',
        sttMultilingual: true,
      });
    } finally {
      migrated.close();
    }

    // Second open: strictly idempotent
    const reopened = openDatabase(dbPath);
    try {
      expect(readPlannerProviders(reopened)).toHaveLength(1);
      expect(readPlannerProvider(reopened, 'prov-live')?.grpcUrl).toBe('10.0.0.8:50055');
      expect(readPlannerModelById(reopened, 'm-eou')?.sttStreamingMode).toBe('live_stt_grpc');
      expect(readPlannerModelById(reopened, 'm-eou')?.sttHasEou).toBe(true);
      expect(readPlannerModelById(reopened, 'm-eou')?.sttHasPunctuation).toBe(false);
    } finally {
      reopened.close();
    }
  });
});

describe('PA-316: resolveNoteDictationSttTarget resolver', () => {
  afterEach(() => {
    clearDiscoveredLiveSttGrpcPort();
  });

  it('inherits voiceSttModelId when unset, derives default :50051 gRPC target, respects discovered port & explicit grpcUrl, and handles openai_realtime', () => {
    const db = openDatabase(':memory:');
    try {
      const liveProv = insertPlannerProvider(db, {
        id: 'p-live',
        label: 'Local Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://voice.lan:8000',
        secretCiphertext: null,
        sortOrder: 0,
        createdAt: 1000,
      });
      const oaiProv = insertPlannerProvider(db, {
        id: 'p-oai',
        label: 'Realtime Gateway',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9000/v1',
        secretCiphertext: null,
        sortOrder: 1,
        createdAt: 1001,
      });

      const eouModel = insertPlannerModel(db, {
        id: 'm-eou',
        providerId: liveProv.id,
        modelId: 'realtime_eou_120m-v1',
        label: 'Parakeet EOU',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: true,
        sttHasPunctuation: false,
        sttMultilingual: false,
        sortOrder: 0,
        createdAt: 1000,
      });
      const nemotronModel = insertPlannerModel(db, {
        id: 'm-nemotron',
        providerId: liveProv.id,
        modelId: 'nemotron-3.5-asr-streaming-0.6b',
        label: 'Nemotron ASR',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: false,
        sttHasPunctuation: true,
        sttMultilingual: true,
        sortOrder: 1,
        createdAt: 1001,
      });
      const realtimeModel = insertPlannerModel(db, {
        id: 'm-lfm',
        providerId: oaiProv.id,
        modelId: 'lfm2.5-audio-1.5b-realtime',
        label: 'LFM Realtime',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'openai_realtime',
        sortOrder: 2,
        createdAt: 1002,
      });

      // Unconfigured returns null
      expect(resolveNoteDictationSttTarget(db, undefined)).toBeNull();

      // Set voiceSttModelId only -> note dictation inherits it and derives :50051 from baseUrl
      writePlannerVoiceSttModelId(db, eouModel.id);
      writePlannerNoteDictationLanguage(db, 'en-US');

      const inherited = resolveNoteDictationSttTarget(db, undefined);
      expect(inherited).not.toBeNull();
      expect(inherited).toMatchObject({
        source: 'catalog',
        selectionSource: 'voice_stt',
        providerId: liveProv.id,
        providerKind: 'live-stt',
        modelRowId: eouModel.id,
        modelId: 'realtime_eou_120m-v1',
        sttStreamingMode: 'live_stt_grpc',
        capabilities: {
          hasEou: true,
          hasPunctuation: false,
          multilingual: false,
        },
        grpcUrl: null,
        grpcTarget: 'voice.lan:50051',
        language: 'en-US',
      });
      expect(inherited?.model?.id).toBe(eouModel.id);
      expect(inherited?.provider?.id).toBe(liveProv.id);

      // Discovered grpc_port (cached or passed in opts) overrides default :50051
      recordDiscoveredLiveSttGrpcPort(liveProv.id, 50052);
      expect(resolveNoteDictationSttTarget(db, undefined)?.grpcTarget).toBe('voice.lan:50052');
      expect(
        resolveNoteDictationSttTarget(db, undefined, { discoveredGrpcPort: 50059 })?.grpcTarget,
      ).toBe('voice.lan:50059');

      // Explicit provider.grpcUrl overrides both discovered grpc_port and default :50051
      updatePlannerProvider(db, liveProv.id, { grpcUrl: '10.0.0.42:50077' });
      const withExplicitGrpc = resolveNoteDictationSttTarget(db, undefined, {
        discoveredGrpcPort: 50059,
      });
      expect(withExplicitGrpc?.grpcUrl).toBe('10.0.0.42:50077');
      expect(withExplicitGrpc?.grpcTarget).toBe('10.0.0.42:50077');

      // Explicit noteDictationSttModelId overrides voiceSttModelId
      writePlannerNoteDictationSttModelId(db, nemotronModel.id);
      const explicitLive = resolveNoteDictationSttTarget(db, undefined);
      expect(explicitLive).toMatchObject({
        selectionSource: 'note_dictation',
        modelRowId: nemotronModel.id,
        modelId: 'nemotron-3.5-asr-streaming-0.6b',
        sttStreamingMode: 'live_stt_grpc',
        capabilities: {
          hasEou: false,
          hasPunctuation: true,
          multilingual: true,
        },
        grpcTarget: '10.0.0.42:50077',
      });

      // OpenAI-compatible realtime model returns openai_realtime and null grpcTarget
      writePlannerNoteDictationSttModelId(db, realtimeModel.id);
      const explicitRealtime = resolveNoteDictationSttTarget(db, undefined);
      expect(explicitRealtime).toMatchObject({
        selectionSource: 'note_dictation',
        providerKind: 'openai-compatible',
        modelRowId: realtimeModel.id,
        modelId: 'lfm2.5-audio-1.5b-realtime',
        sttStreamingMode: 'openai_realtime',
        capabilities: {
          hasEou: null,
          hasPunctuation: null,
          multilingual: null,
        },
        grpcTarget: null,
      });

      // Deleting the assigned dictation model clears noteDictationSttModelId back to null (inherits voiceStt)
      expect(deletePlannerModel(db, realtimeModel.id)).toBe(true);
      expect(readPlannerSettings(db).noteDictationSttModelId).toBeNull();
      expect(resolveNoteDictationSttTarget(db, undefined)?.selectionSource).toBe('voice_stt');

      // Deleting the owning provider clears both voiceSttModelId and noteDictationSttModelId
      writePlannerNoteDictationSttModelId(db, nemotronModel.id);
      expect(deletePlannerProvider(db, liveProv.id)).toBe(true);
      expect(readPlannerSettings(db).noteDictationSttModelId).toBeNull();
      expect(readPlannerSettings(db).voiceSttModelId).toBeNull();
      expect(resolveNoteDictationSttTarget(db, undefined)).toBeNull();

      // Legacy fallback still works when neither catalog pointer is set
      const legacy = resolveNoteDictationSttTarget(db, undefined, {
        legacyConfig: { liveSttUrl: 'http://192.168.1.20:8000', liveSttModel: 'whisper-small' },
      });
      expect(legacy).toMatchObject({
        source: 'legacy',
        selectionSource: 'legacy',
        baseUrl: 'http://192.168.1.20:8000',
        modelId: 'whisper-small',
        sttStreamingMode: 'batch',
        grpcTarget: '192.168.1.20:50051',
        language: 'en-US',
      });
    } finally {
      db.close();
    }
  });
});

describe('PA-316: Planner routes, discovery /api/config, and MCP mutation refusal', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    clearDiscoveredLiveSttGrpcPort();
    while (apps.length > 0) {
      await apps.pop()!.cleanup();
    }
  });

  it('persists grpcUrl, STT metadata, discovers /api/config grpc_port, validates note dictation settings, and refuses MCP mutations', async () => {
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'http://127.0.0.1:8100/v1/models') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'realtime_eou_120m-v1',
                type: 'asr',
                streaming_capable: true,
                has_eou: true,
                has_punctuation: false,
                multilingual: false,
              },
              {
                id: 'nemotron-3.5-asr-streaming-0.6b',
                type: 'asr',
                streaming_capable: true,
                has_eou: false,
                has_punctuation: true,
                multilingual: true,
              },
              {
                id: 'whisper-large-v3',
                type: 'asr',
                streaming_capable: false,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8100/api/config') {
        return new Response(JSON.stringify({ grpc_port: 50056 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      undefined,
      undefined,
      undefined,
      fakeFetch,
    );
    apps.push(t);

    // 1. Create live-stt provider without explicit grpcUrl, discover models + /api/config grpc_port
    const liveProv = (
      await post(t, '/api/planner/providers', {
        label: 'Local Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8100',
      })
    ).json();
    expect(liveProv.grpcUrl).toBeNull();

    const discRes = await get(t, `/api/planner/providers/${liveProv.id}/models/discover`);
    expect(discRes.statusCode).toBe(200);
    expect(discRes.json()).toMatchObject({
      discoveredGrpcPort: 50056,
      discoveredGrpcAddress: '127.0.0.1:50056',
      models: [
        {
          id: 'realtime_eou_120m-v1',
          capabilities: ['stt'],
          sttStreamingMode: 'live_stt_grpc',
          sttHasEou: true,
          sttHasPunctuation: false,
          sttMultilingual: false,
        },
        {
          id: 'nemotron-3.5-asr-streaming-0.6b',
          capabilities: ['stt'],
          sttStreamingMode: 'live_stt_grpc',
          sttHasEou: false,
          sttHasPunctuation: true,
          sttMultilingual: true,
        },
        {
          id: 'whisper-large-v3',
          capabilities: ['stt'],
          sttStreamingMode: 'batch',
        },
      ],
    });

    // 2. Save & update grpcUrl on live-stt provider
    const patchedProv = (
      await patch(t, `/api/planner/providers/${liveProv.id}`, {
        grpcUrl: '10.0.0.20:50070',
      })
    ).json();
    expect(patchedProv.grpcUrl).toBe('10.0.0.20:50070');

    // Clear grpcUrl back to null
    const clearedProv = (
      await patch(t, `/api/planner/providers/${liveProv.id}`, {
        grpcUrl: '',
      })
    ).json();
    expect(clearedProv.grpcUrl).toBeNull();

    // 3. Create catalogued STT & TTS models and edit sttStreamingMode
    const sttModel = (
      await post(t, '/api/planner/models', {
        providerId: liveProv.id,
        modelId: 'realtime_eou_120m-v1',
        label: 'Parakeet EOU',
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: true,
        sttHasPunctuation: false,
        sttMultilingual: false,
      })
    ).json();
    expect(sttModel).toMatchObject({
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: true,
      sttHasPunctuation: false,
      sttMultilingual: false,
    });

    const ttsModel = (
      await post(t, '/api/planner/models', {
        providerId: liveProv.id,
        modelId: 'kokoro-82m-v1',
        label: 'Kokoro TTS',
        capabilities: ['tts'],
      })
    ).json();

    const oaiProv = (
      await post(t, '/api/planner/providers', {
        label: 'Realtime OpenAI Gateway',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8200/v1',
      })
    ).json();
    const lfmModel = (
      await post(t, '/api/planner/models', {
        providerId: oaiProv.id,
        modelId: 'lfm2.5-audio-1.5b-realtime',
        label: 'LFM Realtime',
        capabilities: ['stt'],
      })
    ).json();
    expect(lfmModel.sttStreamingMode).toBeNull();

    const patchedLfm = (
      await patch(t, `/api/planner/models/${lfmModel.id}`, {
        sttStreamingMode: 'openai_realtime',
      })
    ).json();
    expect(patchedLfm.sttStreamingMode).toBe('openai_realtime');

    // 4. Validate PATCH /api/planner/settings for noteDictationSttModelId & noteDictationLanguage
    expect(
      (await patch(t, '/api/planner/settings', { noteDictationSttModelId: ttsModel.id })).statusCode,
    ).toBe(400);
    expect(
      (await patch(t, '/api/planner/settings', { noteDictationSttModelId: 'missing-id' })).statusCode,
    ).toBe(400);
    expect(
      (await patch(t, '/api/planner/settings', { noteDictationLanguage: 'not a tag!' })).statusCode,
    ).toBe(400);

    const savedSettings = (
      await patch(t, '/api/planner/settings', {
        noteDictationSttModelId: sttModel.id,
        noteDictationLanguage: 'zh-CN',
      })
    ).json();
    expect(savedSettings).toMatchObject({
      noteDictationSttModelId: sttModel.id,
      noteDictationLanguage: 'zh-CN',
    });

    // Clear back to inherit + auto-detect
    const resetSettings = (
      await patch(t, '/api/planner/settings', {
        noteDictationSttModelId: null,
        noteDictationLanguage: '',
      })
    ).json();
    expect(resetSettings).toMatchObject({
      noteDictationSttModelId: null,
      noteDictationLanguage: '',
    });

    // 5. Refuse MCP mutations to noteDictationSttModelId and noteDictationLanguage
    expect(() =>
      rejectForbiddenConfigKeys({ noteDictationSttModelId: sttModel.id }, 'update_planner_settings'),
    ).toThrow(/noteDictationSttModelId/);
    expect(() =>
      rejectForbiddenConfigKeys({ noteDictationLanguage: 'en-US' }, 'update_planner_settings'),
    ).toThrow(/noteDictationLanguage/);

    const internalApi = (
      t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const principal = { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] };

    const mcpModelRes = await internalApi.request<{ error: { code: string } }>(
      principal,
      'PATCH',
      '/api/planner/settings',
      { noteDictationSttModelId: sttModel.id },
    );
    expect(mcpModelRes.status).toBe(403);
    expect(mcpModelRes.body.error.code).toBe('forbidden');

    const mcpLangRes = await internalApi.request<{ error: { code: string } }>(
      principal,
      'PATCH',
      '/api/planner/settings',
      { noteDictationLanguage: 'en-US' },
    );
    expect(mcpLangRes.status).toBe(403);
    expect(mcpLangRes.body.error.code).toBe('forbidden');

    // Confirm settings remained untouched after refused MCP attempts
    const afterMcp = (await get(t, '/api/planner/settings')).json();
    expect(afterMcp.noteDictationSttModelId).toBeNull();
    expect(afterMcp.noteDictationLanguage).toBe('');
  });
});
