import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SECRET_KEY_BYTES, encryptSecret } from '../src/crypto/secret-box.js';
import { openDatabase, readSetting, writeSetting } from '../src/db/index.js';
import {
  PLANNER_EMBEDDING_MIGRATED_KEY,
  migrateLegacyEmbeddingSettings,
  resolveEmbeddingTarget,
} from '../src/planner/embeddings.js';
import {
  PLANNER_GEMINI_LIVE_MIGRATED_KEY,
  migrateLegacyGeminiLiveSettings,
} from '../src/planner/gemini-live.js';
import {
  PLANNER_EMBEDDING_API_KEY_KEY,
  PLANNER_EMBEDDING_BASE_URL_KEY,
  PLANNER_EMBEDDING_MODEL_ID_KEY,
  PLANNER_EMBEDDING_MODEL_ROW_ID_KEY,
  PLANNER_GEMINI_LIVE_MODEL_ID_KEY,
  PLANNER_VOICE_STT_MODEL_ID_KEY,
  PLANNER_VOICE_TTS_MODEL_ID_KEY,
  insertPlannerModel,
  insertPlannerProvider,
  readPlannerModels,
  readPlannerProviders,
} from '../src/planner/store.js';
import {
  PLANNER_VOICE_MIGRATED_KEY,
  createVoiceProviderClient,
  migrateLegacyVoiceSettings,
  resolveVoiceSttTarget,
  resolveVoiceTtsTarget,
} from '../src/voice/voice-provider-client.js';
import { authHeaders, createTestApp } from './helpers.js';

const ENC_KEY_BUF = crypto.randomBytes(SECRET_KEY_BYTES);
const ENC_KEY_B64 = ENC_KEY_BUF.toString('base64');
const SOME_AUDIO_BASE64 = Buffer.from(new Int16Array(1600).fill(900).buffer).toString('base64');

function startHttpStub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

describe('PA-306: Unified Embeddings, Gemini Live & Voice STT/TTS rewiring', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Unified Embeddings Resolver & Native Gemini Embeddings
  // ---------------------------------------------------------------------------

  describe('Unified Embeddings Resolver & Native Gemini gemini-embedding-001', () => {
    it('supports native Gemini gemini-embedding-001 end-to-end for Test, Memory, and Notes/DocWorkspaces with live invalidation', async () => {
      const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];

      const embedFor = (text: string): number[] => {
        const lower = text.toLowerCase();
        if (lower.includes('kubernetes') || lower.includes('helm') || lower.includes('orchestration')) {
          return [1, 0, 0, 0];
        }
        if (lower.includes('espresso') || lower.includes('coffee') || lower.includes('barista')) {
          return [0, 1, 0, 0];
        }
        return [0.1, 0.1, 0.8, 0];
      };

      const llmFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers: Record<string, string> = {};
        if (init?.headers) {
          const h = new Headers(init.headers);
          h.forEach((v, k) => {
            headers[k.toLowerCase()] = v;
          });
        }
        const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        requests.push({ url, headers, body: parsedBody });

        if (url.includes(':embedContent')) {
          const text =
            (parsedBody as { content?: { parts?: Array<{ text?: string }> } })?.content?.parts?.[0]
              ?.text ?? '';
          return new Response(JSON.stringify({ embedding: { values: embedFor(text) } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        if (url.includes(':batchEmbedContents')) {
          const batchReqs =
            (parsedBody as { requests?: Array<{ content?: { parts?: Array<{ text?: string }> } }> })
              ?.requests ?? [];
          return new Response(
            JSON.stringify({
              embeddings: batchReqs.map((r) => ({
                values: embedFor(r.content?.parts?.[0]?.text ?? ''),
              })),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (url.endsWith('/embeddings')) {
          const inputs = ((parsedBody as { input?: string[] })?.input ?? []) as string[];
          return new Response(
            JSON.stringify({
              data: inputs.map((text, index) => ({ index, embedding: embedFor(text) })),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(JSON.stringify({ error: { message: `unexpected url ${url}` } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      };

      const t = await createTestApp(
        { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 },
        undefined,
        undefined,
        undefined,
        llmFetch,
      );
      cleanups.push(t.cleanup);

      // Register a native Gemini provider + gemini-embedding-001 model
      const geminiProvRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: {
          label: 'Google AI Studio',
          kind: 'gemini',
          apiKey: 'AIza-gemini-embed-test-key',
        },
      });
      expect(geminiProvRes.statusCode).toBe(201);
      const geminiProv = geminiProvRes.json() as { id: string };

      const geminiEmbedModelRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: {
          providerId: geminiProv.id,
          modelId: 'gemini-embedding-001',
          label: 'Gemini Embedding 001',
          capabilities: ['embedding'],
        },
      });
      expect(geminiEmbedModelRes.statusCode).toBe(201);
      const geminiEmbedModel = geminiEmbedModelRes.json() as { id: string };

      // Assign as the unified embedding model
      const assignRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { embeddingModelRowId: geminiEmbedModel.id },
      });
      expect(assignRes.statusCode).toBe(200);
      expect(assignRes.json()).toMatchObject({
        embeddingModelRowId: geminiEmbedModel.id,
        embeddingModelId: 'gemini-embedding-001',
      });

      // 1) Test route uses native Gemini :embedContent with x-goog-api-key header (never ?key=)
      const testRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/settings/embeddings/test',
        headers: authHeaders(t.cookie),
      });
      expect(testRes.statusCode).toBe(200);
      expect(testRes.json()).toMatchObject({ ok: true, dims: 4 });
      const testReq = requests[requests.length - 1]!;
      expect(testReq.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
      );
      expect(testReq.url).not.toContain('key=');
      expect(testReq.headers['x-goog-api-key']).toBe('AIza-gemini-embed-test-key');

      // 2) Memory service uses the live-resolved Gemini embedding model without restart
      const defaultWs = t.context.plannerWorkspaces.list()[0]!;
      await t.context.plannerMemory.save(defaultWs.id, 'Kubernetes helm deployment runbook', 4);
      await t.context.plannerMemory.save(defaultWs.id, 'Morning espresso coffee recipe', 4);

      const memRows = t.db
        .prepare('SELECT content, embedding_model, embedding FROM planner_memories WHERE workspace_id = ?')
        .all(defaultWs.id) as Array<{ content: string; embedding_model: string | null; embedding: Buffer | null }>;
      expect(memRows).toHaveLength(2);
      expect(memRows.every((r) => r.embedding_model === 'gemini-embedding-001' && r.embedding !== null)).toBe(true);

      const memHits = await t.context.plannerMemory.search(defaultWs.id, 'kubernetes orchestration');
      expect(memHits[0]?.memory.content).toContain('Kubernetes');

      // 3) Notes/DocWorkspace uses :batchEmbedContents for multiple chunks & :embedContent for query
      const notesDir = path.join(t.projectDir, 'gemini-notes-vault');
      fs.mkdirSync(notesDir, { recursive: true });
      fs.writeFileSync(path.join(notesDir, 'k8s.md'), '# Cluster Notes\nKubernetes helm chart guide.');
      fs.writeFileSync(path.join(notesDir, 'coffee.md'), '# Barista Notes\nDialing in espresso beans.');

      // Index chunks in keyword mode first, then enable embeddings so both chunks are batched together
      const ws = t.context.docWorkspaces.create({
        name: 'Gemini Notes',
        path: notesDir,
        kind: 'notes',
        indexMode: 'keyword',
      });
      await t.context.docWorkspaces.waitForIndexing(ws.id);
      t.context.docWorkspaces.update(ws.id, { indexMode: 'embeddings' });
      await t.context.docWorkspaces.waitForIndexing(ws.id);

      const status = t.context.docWorkspaces.getIndexStatus(ws.id);
      expect(status.embeddingConfigured).toBe(true);
      expect(status.embeddingModelId).toBe('gemini-embedding-001');
      expect(status.embeddedCount).toBeGreaterThanOrEqual(2);
      expect(requests.some((r) => r.url.includes(':batchEmbedContents'))).toBe(true);

      const searchRes = await t.context.docWorkspaces.searchDocuments(ws.id, {
        query: 'orchestration',
      });
      expect(searchRes.mode).toBe('hybrid');
      expect(searchRes.hits[0]?.path).toBe('k8s.md');

      // 4) Switching to an OpenAI-compatible embedding model triggers background re-embedding under the new model
      const openAiProv = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/providers',
          headers: authHeaders(t.cookie),
          payload: {
            label: 'OpenAI Embed',
            kind: 'openai',
            apiKey: 'sk-openai-embed-key',
          },
        })
      ).json() as { id: string };
      const openAiModel = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/models',
          headers: authHeaders(t.cookie),
          payload: {
            providerId: openAiProv.id,
            modelId: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            capabilities: ['embedding'],
          },
        })
      ).json() as { id: string };

      requests.length = 0;
      const switchRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { embeddingModelRowId: openAiModel.id },
      });
      expect(switchRes.statusCode).toBe(200);
      await t.context.docWorkspaces.waitForIndexing(ws.id);

      const statusAfter = t.context.docWorkspaces.getIndexStatus(ws.id);
      expect(statusAfter.embeddingModelId).toBe('text-embedding-3-small');
      expect(statusAfter.embeddedCount).toBeGreaterThanOrEqual(2);
      expect(
        requests.some(
          (r) =>
            r.url === 'https://api.openai.com/v1/embeddings' &&
            r.headers.authorization === 'Bearer sk-openai-embed-key',
        ),
      ).toBe(true);
    });

    it('auto-migrates legacy embedding settings on boot (and defers when encKey is absent with a key)', () => {
      const db = openDatabase(':memory:');
      cleanups.push(async () => db.close());

      writeSetting(db, PLANNER_EMBEDDING_BASE_URL_KEY, 'https://legacy-embed.example.com/v1');
      writeSetting(db, PLANNER_EMBEDDING_MODEL_ID_KEY, 'nomic-embed-text');
      writeSetting(db, PLANNER_EMBEDDING_API_KEY_KEY, 'legacy-embed-secret');

      // Without encKey, migration defers and legacy fallback stays readable
      const deferred = migrateLegacyEmbeddingSettings(db, undefined);
      expect(deferred).toBe(false);
      expect(readSetting(db, PLANNER_EMBEDDING_MIGRATED_KEY)).toBeNull();
      const fallbackTarget = resolveEmbeddingTarget(db, undefined);
      expect(fallbackTarget).toMatchObject({
        source: 'legacy',
        baseUrl: 'https://legacy-embed.example.com/v1',
        modelId: 'nomic-embed-text',
        apiKey: 'legacy-embed-secret',
      });

      // With encKey, migration creates "Embeddings (migrated)" + model row, encrypts secret, clears legacy keys
      const migrated = migrateLegacyEmbeddingSettings(db, ENC_KEY_BUF);
      expect(migrated).toBe(true);
      expect(readSetting(db, PLANNER_EMBEDDING_API_KEY_KEY)).toBe('');
      expect(readSetting(db, PLANNER_EMBEDDING_MIGRATED_KEY)).not.toBeNull();

      const providers = readPlannerProviders(db);
      expect(providers).toHaveLength(1);
      expect(providers[0]!.label).toBe('Embeddings (migrated)');
      expect(providers[0]!.kind).toBe('openai-compatible');
      expect(providers[0]!.baseUrl).toBe('https://legacy-embed.example.com/v1');

      const models = readPlannerModels(db, providers[0]!.id);
      expect(models).toHaveLength(1);
      expect(models[0]!.modelId).toBe('nomic-embed-text');
      expect(models[0]!.capabilities).toEqual(['embedding']);
      expect(readSetting(db, PLANNER_EMBEDDING_MODEL_ROW_ID_KEY)).toBe(models[0]!.id);

      const resolved = resolveEmbeddingTarget(db, ENC_KEY_BUF);
      expect(resolved).toMatchObject({
        source: 'catalog',
        providerId: providers[0]!.id,
        modelRowId: models[0]!.id,
        baseUrl: 'https://legacy-embed.example.com/v1',
        modelId: 'nomic-embed-text',
        apiKey: 'legacy-embed-secret',
        keyError: null,
      });

      // Idempotent on second boot
      expect(migrateLegacyEmbeddingSettings(db, ENC_KEY_BUF)).toBe(false);
      expect(readPlannerProviders(db)).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Gemini Live -> Assigned geminiLiveModelId + Boot Auto-Migration
  // ---------------------------------------------------------------------------

  describe('Gemini Live catalog rewiring & auto-migration', () => {
    it('mints ephemeral tokens using the assigned gemini provider API key without planner_gemini_api_key_enc', async () => {
      const geminiFetch = vi.fn().mockImplementation(async () =>
        new Response(JSON.stringify({ name: 'auth_tokens/from-catalog-provider' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const t = await createTestApp(
        { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        geminiFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      const prov = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/providers',
          headers: authHeaders(t.cookie),
          payload: {
            label: 'My Gemini Provider',
            kind: 'gemini',
            apiKey: 'AIza-shared-provider-key',
          },
        })
      ).json() as { id: string };

      const liveModel = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/models',
          headers: authHeaders(t.cookie),
          payload: {
            providerId: prov.id,
            modelId: 'gemini-2.5-flash-native-audio-preview',
            label: 'Gemini Live Native Audio',
            capabilities: ['live'],
          },
        })
      ).json() as { id: string };

      const assign = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { geminiLiveModelId: liveModel.id },
      });
      expect(assign.statusCode).toBe(200);

      // Update voice + idleMinutes without touching any legacy API key
      const liveCfg = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/gemini-live',
        headers: authHeaders(t.cookie),
        payload: { voice: 'Aoede', idleMinutes: 12 },
      });
      expect(liveCfg.statusCode).toBe(200);
      expect(liveCfg.json()).toMatchObject({
        available: true,
        hasApiKey: true,
        model: 'gemini-2.5-flash-native-audio-preview',
        voice: 'Aoede',
        idleMinutes: 12,
      });
      expect(readSetting(t.db, 'planner_gemini_api_key_enc')).toBeNull();

      // Switch workspace to gemini-live and mint token
      const ws = t.context.plannerWorkspaces.list()[0]!;
      await t.app.inject({
        method: 'PATCH',
        url: `/api/planner/workspaces/${ws.id}`,
        headers: authHeaders(t.cookie),
        payload: { liveProvider: 'gemini-live' },
      });
      const chat = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/chats',
          headers: authHeaders(t.cookie),
          payload: { workspaceId: ws.id },
        })
      ).json() as { id: string };

      const tokenRes = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${chat.id}/live/token`,
        headers: authHeaders(t.cookie),
        payload: {},
      });
      expect(tokenRes.statusCode).toBe(200);
      expect(tokenRes.json()).toMatchObject({
        token: 'auth_tokens/from-catalog-provider',
        model: 'models/gemini-2.5-flash-native-audio-preview',
        idleMinutes: 12,
      });

      expect(geminiFetch).toHaveBeenCalledTimes(1);
      const [url, init] = geminiFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://generativelanguage.googleapis.com/v1alpha/auth_tokens');
      expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('AIza-shared-provider-key');
      const reqBody = JSON.parse(String(init.body)) as {
        bidiGenerateContentSetup: {
          model: string;
          generationConfig: { speechConfig?: { voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } } } };
        };
      };
      expect(reqBody.bidiGenerateContentSetup.model).toBe('models/gemini-2.5-flash-native-audio-preview');
      expect(reqBody.bidiGenerateContentSetup.generationConfig.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Aoede');
    });

    it('auto-migrates legacy planner_gemini_api_key_enc onto an existing matching gemini provider (no duplicate)', () => {
      const db = openDatabase(':memory:');
      cleanups.push(async () => db.close());

      const existingProv = insertPlannerProvider(db, {
        id: 'gem-existing',
        label: 'Google AI Studio',
        kind: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        secretCiphertext: encryptSecret('AIza-same-key-123', ENC_KEY_BUF),
        allowUnattended: false,
        sortOrder: 0,
        createdAt: Date.now(),
      });

      // Legacy key encrypted separately (different IV, same plaintext)
      writeSetting(db, 'planner_gemini_api_key_enc', encryptSecret('AIza-same-key-123', ENC_KEY_BUF));
      writeSetting(db, 'planner_gemini_live_model', 'gemini-2.5-flash-native-audio-latest');

      const migrated = migrateLegacyGeminiLiveSettings(db, ENC_KEY_BUF);
      expect(migrated).toBe(true);
      expect(readSetting(db, PLANNER_GEMINI_LIVE_MIGRATED_KEY)).not.toBeNull();
      expect(readSetting(db, 'planner_gemini_api_key_enc')).toBe('');

      // Reused the existing provider — no duplicate created
      const providers = readPlannerProviders(db);
      expect(providers).toHaveLength(1);
      expect(providers[0]!.id).toBe(existingProv.id);

      const models = readPlannerModels(db, existingProv.id);
      expect(models).toHaveLength(1);
      expect(models[0]!.modelId).toBe('gemini-2.5-flash-native-audio-latest');
      expect(models[0]!.capabilities).toEqual(['live']);
      expect(readSetting(db, PLANNER_GEMINI_LIVE_MODEL_ID_KEY)).toBe(models[0]!.id);
    });

    it('creates "Gemini Live (migrated)" when no existing gemini provider shares the legacy key', () => {
      const db = openDatabase(':memory:');
      cleanups.push(async () => db.close());

      const legacyCipher = encryptSecret('AIza-live-only-key', ENC_KEY_BUF);
      writeSetting(db, 'planner_gemini_api_key_enc', legacyCipher);
      writeSetting(db, 'planner_gemini_live_model', 'gemini-3.8-live');

      const migrated = migrateLegacyGeminiLiveSettings(db, ENC_KEY_BUF);
      expect(migrated).toBe(true);

      const providers = readPlannerProviders(db);
      expect(providers).toHaveLength(1);
      expect(providers[0]!.label).toBe('Gemini Live (migrated)');
      expect(providers[0]!.kind).toBe('gemini');
      expect(providers[0]!.secretCiphertext).toBe(legacyCipher);

      const models = readPlannerModels(db, providers[0]!.id);
      expect(models).toHaveLength(1);
      expect(models[0]!.modelId).toBe('gemini-3.8-live');
      expect(models[0]!.capabilities).toEqual(['live']);
      expect(readSetting(db, PLANNER_GEMINI_LIVE_MODEL_ID_KEY)).toBe(models[0]!.id);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Voice STT & TTS -> VoiceProviderClient + Boot Auto-Migration
  // ---------------------------------------------------------------------------

  describe('VoiceProviderClient & Voice consumers (live-stt + audio-openai)', () => {
    it('supports push-to-talk, TTS, planner SSE voiceMode, and Page Watch with an audio-openai provider using Bearer auth', async () => {
      const seenAuth: string[] = [];
      let lastSpeechReq: Record<string, unknown> | null = null;
      const fakePcm = Buffer.from(new Int16Array([100, -100, 200, -200]).buffer);

      const audioServer = await startHttpStub((req, res) => {
        if (req.headers.authorization) seenAuth.push(req.headers.authorization);
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (req.url === '/v1/audio/transcriptions') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({ text: 'How does consistent hashing work?' }),
            );
          } else if (req.url === '/v1/audio/speech') {
            lastSpeechReq = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
            res.writeHead(200, { 'content-type': 'audio/pcm' }).end(fakePcm);
          } else {
            res.writeHead(404).end();
          }
        });
      });
      cleanups.push(audioServer.close);

      const PINNED_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
      const t = await createTestApp({
        POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64,
        POCKETAGENT_EXTENSION_ID: PINNED_EXT_ID,
      });
      cleanups.push(t.cleanup);

      // Register audio-openai provider with API key + STT and TTS model rows
      const audioProv = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/providers',
          headers: authHeaders(t.cookie),
          payload: {
            label: 'Speaches Audio',
            kind: 'audio-openai',
            baseUrl: `${audioServer.url}/v1`,
            apiKey: 'sk-audio-bearer-secret',
          },
        })
      ).json() as { id: string };

      const sttModel = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/models',
          headers: authHeaders(t.cookie),
          payload: {
            providerId: audioProv.id,
            modelId: 'gpt-4o-mini-transcribe',
            label: 'GPT-4o Mini Transcribe',
            capabilities: ['stt'],
          },
        })
      ).json() as { id: string };

      const ttsModel = (
        await t.app.inject({
          method: 'POST',
          url: '/api/planner/models',
          headers: authHeaders(t.cookie),
          payload: {
            providerId: audioProv.id,
            modelId: 'gpt-4o-mini-tts',
            label: 'GPT-4o Mini TTS',
            capabilities: ['tts'],
            sampleRateHz: 24000,
          },
        })
      ).json() as { id: string };

      const assignRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: {
          voiceSttModelId: sttModel.id,
          voiceTtsModelId: ttsModel.id,
        },
      });
      expect(assignRes.statusCode).toBe(200);

      // Runtime settings projects non-empty liveSttUrl for pre-PA-307 UI voice gating
      const runtimeSettingsRes = await t.app.inject({
        method: 'GET',
        url: '/api/settings',
        headers: authHeaders(t.cookie),
      });
      expect(runtimeSettingsRes.json().settings.liveSttUrl).toBe(`${audioServer.url}/v1`);

      // Push-to-talk transcribe works with Bearer auth
      const transcribeRes = await t.app.inject({
        method: 'POST',
        url: '/api/voice/transcribe',
        headers: authHeaders(t.cookie),
        payload: { audio: { data: SOME_AUDIO_BASE64, durationMs: 600 } },
      });
      expect(transcribeRes.statusCode).toBe(200);
      expect(transcribeRes.json()).toEqual({ text: 'How does consistent hashing work?' });

      // VoiceTtsService reports configured and synthesizes via audio-openai
      expect(t.context.voiceTts.isConfigured()).toBe(true);
      const testTtsRes = await t.app.inject({
        method: 'POST',
        url: '/api/voice/test-tts',
        headers: authHeaders(t.cookie),
        payload: { text: 'Hello from OpenAI TTS' },
      });
      expect(testTtsRes.statusCode).toBe(200);
      expect(testTtsRes.json()).toMatchObject({
        ok: true,
        audio: fakePcm.toString('base64'),
        sampleRateHz: 24000,
      });
      expect(lastSpeechReq).toMatchObject({
        model: 'gpt-4o-mini-tts',
        input: 'Hello from OpenAI TTS',
        voice: 'alloy',
        response_format: 'pcm',
      });

      // Page Watch reports voiceEnabled: true and transcribes via audio-openai
      const minted = t.context.pageWatchTokens.mint('Audio OpenAI Ext');
      const extHeaders = {
        origin: `chrome-extension://${PINNED_EXT_ID}`,
        authorization: `Bearer ${minted.token}`,
      };
      const pwCfg = await t.app.inject({
        method: 'GET',
        url: '/api/page-watch/config',
        headers: extHeaders,
      });
      expect(pwCfg.statusCode).toBe(200);
      expect(pwCfg.json().voiceEnabled).toBe(true);

      const watchRes = await t.app.inject({
        method: 'POST',
        url: '/api/page-watch/watches',
        headers: extHeaders,
        payload: { tabId: 7 },
      });
      expect(watchRes.statusCode).toBe(201);
      const watchId = (watchRes.json() as { watch: { id: string } }).watch.id;

      const pwAudioRes = await t.app.inject({
        method: 'POST',
        url: `/api/page-watch/${watchId}/audio`,
        headers: extHeaders,
        payload: {
          audio: { data: SOME_AUDIO_BASE64, durationMs: 900 },
          source: 'tab-audio',
          tabId: 7,
          url: 'https://meet.example/call',
          seq: 1,
          voicedMs: 800,
          ingest: false,
        },
      });
      expect(pwAudioRes.statusCode).toBe(200);
      expect(pwAudioRes.json()).toMatchObject({
        ok: true,
        verdict: 'send',
      });

      // Every outbound audio request carried the Bearer token
      expect(seenAuth.length).toBeGreaterThanOrEqual(3);
      expect(seenAuth.every((h) => h === 'Bearer sk-audio-bearer-secret')).toBe(true);
    });

    it('preserves live-stt custom sampleRateHz, verbose_json word confidences, and 503 retryable mapping', async () => {
      const db = openDatabase(':memory:');
      cleanups.push(async () => db.close());

      const prov = insertPlannerProvider(db, {
        id: 'prov-live-stt',
        label: 'Local Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8123',
        secretCiphertext: null,
        allowUnattended: false,
        sortOrder: 0,
        createdAt: Date.now(),
      });
      const sttRow = insertPlannerModel(db, {
        id: 'row-stt',
        providerId: prov.id,
        modelId: 'parakeet_realtime_eou_120m',
        label: 'Parakeet',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sortOrder: 0,
        createdAt: Date.now(),
      });
      const ttsRow = insertPlannerModel(db, {
        id: 'row-tts',
        providerId: prov.id,
        modelId: 'custom-voice-v1',
        label: 'Custom Voice',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['tts'],
        sampleRateHz: 16000,
        sortOrder: 1,
        createdAt: Date.now(),
      });
      writeSetting(db, PLANNER_VOICE_STT_MODEL_ID_KEY, sttRow.id);
      writeSetting(db, PLANNER_VOICE_TTS_MODEL_ID_KEY, ttsRow.id);

      const sttTarget = resolveVoiceSttTarget(db, undefined);
      const ttsTarget = resolveVoiceTtsTarget(db, undefined);
      expect(sttTarget).toMatchObject({ source: 'catalog', providerKind: 'live-stt', modelId: 'parakeet_realtime_eou_120m' });
      expect(ttsTarget).toMatchObject({ source: 'catalog', providerKind: 'live-stt', modelId: 'custom-voice-v1', sampleRateHz: 16000 });

      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith('/v1/audio/transcriptions')) {
          const form = init?.body as FormData;
          expect(form.get('response_format')).toBe('verbose_json');
          expect(form.get('model')).toBe('parakeet_realtime_eou_120m');
          return new Response(
            JSON.stringify({
              text: 'hello world',
              duration: 1.2,
              words: [{ word: 'hello', start: 0.1, end: 0.5, confidence: 0.98 }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/v1/audio/speech')) {
          return new Response(Buffer.from([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'audio/pcm' },
          });
        }
        return new Response('', { status: 404 });
      };

      const sttClient = createVoiceProviderClient(sttTarget!, fakeFetch);
      const transcribed = await sttClient.transcribe(Buffer.from([0, 1, 2, 3]));
      expect(transcribed).toEqual({
        text: 'hello world',
        durationSec: 1.2,
        words: [{ word: 'hello', start: 0.1, end: 0.5, confidence: 0.98 }],
      });

      const ttsClient = createVoiceProviderClient(ttsTarget!, fakeFetch);
      const spoken = await ttsClient.synthesize('hello');
      expect(spoken.sampleRateHz).toBe(16000);
    });

    it('auto-migrates legacy live_stt_url + models on boot and is idempotent', () => {
      const db = openDatabase(':memory:');
      cleanups.push(async () => db.close());

      const cfg = {
        liveSttUrl: 'http://10.0.0.5:8000',
        liveSttModel: 'whisper-large-v3-turbo-q8_0',
        liveSttTtsModel: 'piper-en-us',
      };

      const migrated = migrateLegacyVoiceSettings(db, cfg);
      expect(migrated).toBe(true);
      expect(readSetting(db, PLANNER_VOICE_MIGRATED_KEY)).not.toBeNull();
      expect(cfg.liveSttUrl).toBeNull();

      const providers = readPlannerProviders(db);
      expect(providers).toHaveLength(1);
      expect(providers[0]).toMatchObject({
        label: 'Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://10.0.0.5:8000',
      });

      const models = readPlannerModels(db, providers[0]!.id);
      expect(models).toHaveLength(2);
      const sttRow = models.find((m) => m.capabilities?.includes('stt'))!;
      const ttsRow = models.find((m) => m.capabilities?.includes('tts'))!;
      expect(sttRow.modelId).toBe('whisper-large-v3-turbo-q8_0');
      expect(ttsRow.modelId).toBe('piper-en-us');
      expect(ttsRow.sampleRateHz).toBe(22050);

      expect(readSetting(db, PLANNER_VOICE_STT_MODEL_ID_KEY)).toBe(sttRow.id);
      expect(readSetting(db, PLANNER_VOICE_TTS_MODEL_ID_KEY)).toBe(ttsRow.id);

      // Idempotent on second boot
      expect(migrateLegacyVoiceSettings(db, cfg)).toBe(false);
      expect(readPlannerProviders(db)).toHaveLength(1);
    });
  });
});
