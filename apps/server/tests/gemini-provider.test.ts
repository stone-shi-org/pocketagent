import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AutocompleteEffectiveMode,
  CreatePlannerModelRequest,
  DiscoverPlannerModelsResponse,
  GEMINI_PROVIDER_DEFAULTS,
  PLANNER_MODEL_CAPABILITIES,
  PlannerModel,
  PlannerModelCapability,
  PlannerProviderKind,
  PlannerProviderTemplatePayload,
  PromptCompletionWireMode,
  UpdatePlannerModelRequest,
  effectivePlannerModelCapabilities,
  isApiKeyProviderKind,
  isSubscriptionProviderKind,
  plannerModelHasCapability,
} from '@pocketagent/protocol';
import { openDatabase } from '../src/db/index.js';
import {
  GeminiApiPlannerProvider,
  buildGeminiApiRequest,
  geminiV1BetaUrl,
  isGeminiThinkingModel,
} from '../src/planner/gemini-api.js';
import {
  SKIP_THOUGHT_SIGNATURE_SENTINEL,
  clearGeminiThoughtSignatureCacheForTests,
} from '../src/planner/gemini-common.js';
import { PlannerLlmClient } from '../src/planner/llm-client.js';
import {
  deriveGeminiModelCapabilities,
  inferCapabilitiesFromModelId,
  inferCapabilitiesFromOpenAiModelEntry,
} from '../src/planner/model-capabilities.js';
import {
  insertPlannerModel,
  insertPlannerProvider,
  readPlannerModels,
  readPlannerProviders,
} from '../src/planner/store.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

const ENC_KEY = Buffer.alloc(32, 0x33).toString('base64');

function geminiSseResponse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('PA-253: Protocol schemas & capability helpers', () => {
  it('supports kind: gemini as an API-key (non-subscription) provider and capability tags', () => {
    expect(PlannerProviderKind.parse('gemini')).toBe('gemini');
    expect(isApiKeyProviderKind('gemini')).toBe(true);
    expect(isSubscriptionProviderKind('gemini')).toBe(false);
    expect(isSubscriptionProviderKind('gemini-oauth')).toBe(true);

    expect(GEMINI_PROVIDER_DEFAULTS.baseUrl).toBe('https://generativelanguage.googleapis.com');
    expect(GEMINI_PROVIDER_DEFAULTS.defaultModels).toContain('gemini-2.5-flash-lite');

    expect(PLANNER_MODEL_CAPABILITIES).toEqual(['chat', 'image', 'embedding', 'live', 'stt', 'tts']);
    expect(PlannerModelCapability.parse('embedding')).toBe('embedding');

    // Legacy null/undefined defaults to ['chat']
    expect(effectivePlannerModelCapabilities(null)).toEqual(['chat']);
    expect(effectivePlannerModelCapabilities(undefined)).toEqual(['chat']);
    expect(plannerModelHasCapability({ capabilities: null }, 'chat')).toBe(true);
    expect(plannerModelHasCapability({ capabilities: null }, 'embedding')).toBe(false);
    expect(plannerModelHasCapability({ capabilities: ['embedding'] }, 'chat')).toBe(false);
    expect(plannerModelHasCapability({ capabilities: ['chat', 'image'] }, 'chat')).toBe(true);

    expect(PromptCompletionWireMode.parse('gemini')).toBe('gemini');
    expect(AutocompleteEffectiveMode.parse('gemini')).toBe('gemini');

    const createParsed = CreatePlannerModelRequest.parse({
      modelId: 'gemini-embedding-001',
      label: 'Gemini Embedding 001',
      capabilities: ['embedding'],
    });
    expect(createParsed.capabilities).toEqual(['embedding']);

    const updateParsed = UpdatePlannerModelRequest.parse({ capabilities: ['chat', 'image'] });
    expect(updateParsed.capabilities).toEqual(['chat', 'image']);

    const modelParsed = PlannerModel.parse({
      id: 'm1',
      providerId: 'p1',
      modelId: 'gemini-2.5-flash',
      label: 'Gemini 2.5 Flash',
      sortOrder: 0,
      createdAt: 1,
      capabilities: ['chat'],
    });
    expect(modelParsed.capabilities).toEqual(['chat']);

    const discoverParsed = DiscoverPlannerModelsResponse.parse({
      modelIds: ['gemini-2.5-flash', 'gemini-embedding-001'],
      models: [
        {
          id: 'gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          capabilities: ['chat'],
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
        },
        {
          id: 'gemini-embedding-001',
          capabilities: ['embedding'],
          contextWindow: 2048,
        },
      ],
    });
    expect(discoverParsed.models).toHaveLength(2);
    // Backwards-compatible shape without `models`
    expect(DiscoverPlannerModelsResponse.parse({ modelIds: ['gpt-4o'] }).modelIds).toEqual(['gpt-4o']);

    const tpl = PlannerProviderTemplatePayload.parse({
      label: 'Gemini AI Studio',
      kind: 'gemini',
      baseUrl: GEMINI_PROVIDER_DEFAULTS.baseUrl,
      models: [
        {
          modelId: 'gemini-2.5-flash-lite',
          label: 'Flash-Lite',
          capabilities: ['chat'],
        },
        {
          modelId: 'gemini-embedding-001',
          label: 'Embedding',
          capabilities: ['embedding'],
        },
      ],
    });
    expect(tpl.kind).toBe('gemini');
    expect(tpl.models[1]?.capabilities).toEqual(['embedding']);
  });
});

describe('PA-253: DB migration from pre-PA-253 schema', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('widens planner_providers CHECK constraint even when gemini-oauth is already present and adds capabilities_json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-253-mig-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');

    // First create a real database and then downgrade planner_providers & planner_models
    // to the exact pre-PA-253 schema (which had `gemini-oauth` and `opencode-go` in CHECK,
    // no `'gemini'`, and no `capabilities_json` on `planner_models`).
    const seed = openDatabase(dbPath);
    seed.close();

    const raw = new Database(dbPath);
    raw.pragma('foreign_keys = OFF');
    raw.exec(`
      DROP TABLE planner_models;
      DROP TABLE planner_providers;
      CREATE TABLE planner_providers (
        id                TEXT PRIMARY KEY,
        label             TEXT NOT NULL,
        kind              TEXT NOT NULL DEFAULT 'openai-compatible' CHECK (kind IN ('openai-compatible', 'deepseek', 'opencode-zen', 'opencode-go', 'claude-oauth', 'codex-oauth', 'gemini-oauth', 'antigravity-oauth')),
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
        supports_pdf      INTEGER
      );
      INSERT INTO planner_providers (id, label, kind, base_url, endpoints_json, sort_order, created_at)
      VALUES ('legacy-1', 'OmniRoute', 'openai-compatible', 'https://omni.local/v1', '["openai"]', 0, 1000);
      INSERT INTO planner_models (id, provider_id, model_id, label, sort_order, created_at)
      VALUES ('legacy-m1', 'legacy-1', 'gpt-4o-mini', 'GPT-4o Mini', 0, 1000);
    `);
    raw.close();

    // Re-open with openDatabase: must widen CHECK and add capabilities_json while preserving rows.
    const migrated = openDatabase(dbPath);
    try {
      const legacyModels = readPlannerModels(migrated);
      expect(legacyModels).toHaveLength(1);
      expect(legacyModels[0]?.capabilities).toBeNull();

      const gem = insertPlannerProvider(migrated, {
        id: 'gem-1',
        label: 'Gemini AI Studio',
        kind: 'gemini',
        baseUrl: GEMINI_PROVIDER_DEFAULTS.baseUrl,
        secretCiphertext: null,
        sortOrder: 1,
        createdAt: 2000,
      });
      expect(gem.kind).toBe('gemini');
      expect(readPlannerProviders(migrated).map((p) => p.kind)).toEqual(['openai-compatible', 'gemini']);

      const emb = insertPlannerModel(migrated, {
        id: 'gem-m1',
        providerId: gem.id,
        modelId: 'gemini-embedding-001',
        label: 'Gemini Embedding 001',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['embedding'],
        sortOrder: 0,
        createdAt: 2001,
      });
      expect(emb.capabilities).toEqual(['embedding']);
    } finally {
      migrated.close();
    }
  });
});

describe('PA-253: Native Gemini translator, client, discovery & capability mapping', () => {
  afterEach(() => {
    clearGeminiThoughtSignatureCacheForTests();
  });

  it('builds native v1beta URLs and requests with top-level systemInstruction, inlineData, thoughtSignature, and thinkingConfig', () => {
    expect(geminiV1BetaUrl('https://generativelanguage.googleapis.com', '/models')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(geminiV1BetaUrl('https://generativelanguage.googleapis.com/v1beta/', '/models')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(geminiV1BetaUrl('https://proxy.example.com/gemini/', '/models')).toBe(
      'https://proxy.example.com/gemini/v1beta/models',
    );

    expect(isGeminiThinkingModel('gemini-2.5-flash')).toBe(true);
    expect(isGeminiThinkingModel('gemini-3-flash-preview')).toBe(true);
    expect(isGeminiThinkingModel('gemini-2.0-flash')).toBe(false);

    const { body, toolNameMap } = buildGeminiApiRequest({
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'system', content: 'You are a helpful Pocket Agent.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this image and PDF.' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            {
              type: 'file',
              file: { filename: 'doc.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' },
            },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'mcp/read file', arguments: '{"path":"/tmp/a"}' },
              thoughtSignature: 'sig-abc-123',
            },
            {
              id: 'call_legacy',
              type: 'function',
              function: { name: 'mcp/read file', arguments: '{"path":"/tmp/b"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'hello world' },
        { role: 'tool', tool_call_id: 'call_legacy', content: 'second output' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'mcp/read file',
            description: 'Read a file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string', format: 'uri' } },
              additionalProperties: false,
              required: ['path'],
            },
          },
        },
      ],
      options: { effort: 'medium', maxTokens: 4096 },
    });

    // Native top-level systemInstruction (NOT Antigravity's default system or user-turn injection)
    expect(body.systemInstruction).toEqual({
      parts: [{ text: 'You are a helpful Pocket Agent.' }],
    });
    expect(JSON.stringify(body)).not.toContain('Antigravity');

    // Multimodal image + PDF inlineData
    expect(body.contents[0]).toEqual({
      role: 'user',
      parts: [
        { text: 'Inspect this image and PDF.' },
        { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
        { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0x' } },
      ],
    });

    // Tool call thoughtSignature replay + sentinel fallback
    expect(body.contents[1]?.role).toBe('model');
    expect(body.contents[1]?.parts[0]).toMatchObject({
      thoughtSignature: 'sig-abc-123',
      functionCall: { id: 'call_1', name: 'mcp_read_file', args: { path: '/tmp/a' } },
    });
    expect(body.contents[1]?.parts[1]).toMatchObject({
      thoughtSignature: SKIP_THOUGHT_SIGNATURE_SENTINEL,
      functionCall: { id: 'call_legacy', name: 'mcp_read_file', args: { path: '/tmp/b' } },
    });
    expect(toolNameMap.get('mcp_read_file')).toBe('mcp/read file');

    // Consecutive tool responses merged into one user turn
    expect(body.contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { id: 'call_1', name: 'mcp_read_file', response: { result: 'hello world' } } },
        { functionResponse: { id: 'call_legacy', name: 'mcp_read_file', response: { result: 'second output' } } },
      ],
    });

    // Gemini 2.5 uses thinkingBudget; schema cleaned of unsupported keywords
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 4096,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 3072 },
    });
    expect(body.tools?.[0]?.functionDeclarations[0]?.parameters).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    });

    // Gemini 3 uses thinkingLevel instead of thinkingBudget
    const g3 = buildGeminiApiRequest({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'hi' }],
      options: { effort: 'high' },
    });
    expect(g3.body.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
    });
  });

  it('paginates GET /v1beta/models with x-goog-api-key header, returns all models with capabilities and token limits', async () => {
    const seenUrls: string[] = [];
    const seenHeaders: Array<Headers> = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      seenHeaders.push(new Headers(init?.headers));

      if (!url.includes('pageToken=')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash-lite',
                displayName: 'Gemini 2.5 Flash-Lite',
                supportedGenerationMethods: ['generateContent', 'countTokens'],
                inputTokenLimit: 1_048_576,
                outputTokenLimit: 65_536,
              },
              {
                name: 'models/gemini-embedding-001',
                displayName: 'Gemini Embedding 001',
                supportedGenerationMethods: ['embedContent', 'batchEmbedContents'],
                inputTokenLimit: 2048,
                outputTokenLimit: 1,
              },
            ],
            nextPageToken: 'page-2-token',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash-native-audio-preview',
              displayName: 'Gemini 2.5 Flash Live Audio',
              supportedGenerationMethods: ['bidiGenerateContent'],
              inputTokenLimit: 131_072,
              outputTokenLimit: 8_192,
            },
            {
              name: 'models/imagen-3.0-generate-002',
              displayName: 'Imagen 3',
              supportedGenerationMethods: ['predict'],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-test-secret-key',
      fetchImpl,
    });

    const models = await client.listModelsDetailed();
    expect(seenUrls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=page-2-token',
    ]);
    for (const url of seenUrls) {
      expect(url).not.toContain('key=');
      expect(url).not.toContain('AIza-test-secret-key');
    }
    for (const h of seenHeaders) {
      expect(h.get('x-goog-api-key')).toBe('AIza-test-secret-key');
    }

    expect(models).toEqual([
      {
        id: 'gemini-2.5-flash-lite',
        displayName: 'Gemini 2.5 Flash-Lite',
        capabilities: ['chat'],
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
      },
      {
        id: 'gemini-embedding-001',
        displayName: 'Gemini Embedding 001',
        capabilities: ['embedding'],
        contextWindow: 2048,
        maxOutputTokens: 1,
      },
      {
        id: 'gemini-2.5-flash-native-audio-preview',
        displayName: 'Gemini 2.5 Flash Live Audio',
        capabilities: ['live'],
        contextWindow: 131_072,
        maxOutputTokens: 8_192,
      },
      {
        id: 'imagen-3.0-generate-002',
        displayName: 'Imagen 3',
        capabilities: ['image'],
      },
    ]);
  });

  it('streams thinking, text, tool calls with thoughtSignature, cached usage, and retries transient 503', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      );
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('AIza-stream-key');
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: 503, message: 'Service overloaded' } }), {
          status: 503,
        });
      }
      return geminiSseResponse([
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ thought: true, text: 'Planning step...' }],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { text: 'Checking now.' },
                  {
                    thoughtSignature: 'sig-live-999',
                    functionCall: { id: 'fc_1', name: 'bash', args: { command: 'ls' } },
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 1200,
            candidatesTokenCount: 45,
            thoughtsTokenCount: 30,
            cachedContentTokenCount: 800,
          },
        },
      ]);
    }) as unknown as typeof fetch;

    const client = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-stream-key',
      fetchImpl,
      retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 10 },
    });

    const events = [];
    for await (const ev of client.streamComplete('gemini-2.5-flash', [{ role: 'user', content: 'hi' }])) {
      events.push(ev);
    }

    expect(calls).toBe(2);
    expect(events.map((e) => e.type)).toEqual(['retry', 'thinking_delta', 'text_delta', 'done']);
    const done = events.at(-1);
    expect(done).toMatchObject({
      type: 'done',
      content: 'Checking now.',
      reasoning: 'Planning step...',
      finishReason: 'tool_calls',
      usage: {
        promptTokens: 1200,
        completionTokens: 75,
        cacheReadTokens: 800,
        cacheWriteTokens: null,
      },
      toolCalls: [
        {
          id: 'fc_1',
          type: 'function',
          thoughtSignature: 'sig-live-999',
          function: { name: 'bash', arguments: '{"command":"ls"}' },
        },
      ],
    });
  });

  it('tests chat models via streamGenerateContent, embedding-only models via embedContent, and live models via v1alpha auth_tokens', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes(':embedContent')) {
        return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3, 0.4] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/v1alpha/auth_tokens')) {
        return new Response(JSON.stringify({ name: 'auth_tokens/test-ephemeral-token-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return geminiSseResponse([
        {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' },
          ],
        },
      ]);
    }) as unknown as typeof fetch;

    const client = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-test',
      fetchImpl,
    });

    const chatRes = await client.test('gemini-2.5-flash-lite', { capabilities: ['chat'] });
    expect(chatRes.ok).toBe(true);
    expect(chatRes.message).toBe('ok');

    const embRes = await client.test('gemini-embedding-001', { capabilities: ['embedding'] });
    expect(embRes.ok).toBe(true);
    expect(embRes.message).toContain('4-dimension embedding');

    const liveRes = await client.test('gemini-2.5-flash-native-audio-preview', { capabilities: ['live'] });
    expect(liveRes.ok).toBe(true);
    expect(liveRes.message).toMatch(/ephemeral token/i);

    expect(seenUrls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:streamGenerateContent?alt=sse',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
      'https://generativelanguage.googleapis.com/v1alpha/auth_tokens',
    ]);
  });

  it('tests Gemini image models via :generateContent (with TEXT+IMAGE fallback) and Imagen via :predict, and OpenAI-compatible image models via /images/generations', async () => {
    const fakePngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const seenCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let nanoAttempts = 0;

    const geminiFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      seenCalls.push({ url, body });

      if (url.includes(':predict')) {
        return new Response(
          JSON.stringify({
            predictions: [{ bytesBase64Encoded: fakePngB64, mimeType: 'image/png' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      nanoAttempts += 1;
      if (nanoAttempts === 1) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: 'Model requires TEXT and IMAGE modalities' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ inlineData: { mimeType: 'image/png', data: fakePngB64 } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const geminiClient = new GeminiApiPlannerProvider({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza-img-test',
      fetchImpl: geminiFetch,
    });

    const nanoRes = await geminiClient.test('gemini-nano-banana-3', { capabilities: ['image'] });
    expect(nanoRes.ok).toBe(true);
    expect(nanoRes.message).toMatch(/Generated test image \(image\/png/i);

    const imagenRes = await geminiClient.test('imagen-3.0-generate-002', { capabilities: ['image'] });
    expect(imagenRes.ok).toBe(true);
    expect(imagenRes.message).toMatch(/Generated test image \(image\/png/i);

    expect(seenCalls.map((c) => c.url)).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict',
    ]);
    expect(
      (seenCalls[0]?.body.generationConfig as { responseModalities?: string[] })?.responseModalities,
    ).toEqual(['IMAGE']);
    expect(
      (seenCalls[1]?.body.generationConfig as { responseModalities?: string[] })?.responseModalities,
    ).toEqual(['TEXT', 'IMAGE']);

    const openAiUrls: string[] = [];
    const openAiFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      openAiUrls.push(url);
      return new Response(JSON.stringify({ data: [{ b64_json: fakePngB64 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const openAiClient = new PlannerLlmClient({
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: null,
      fetchImpl: openAiFetch,
    });
    const localImgRes = await openAiClient.test('z-image-turbo', { capabilities: ['image'] });
    expect(localImgRes.ok).toBe(true);
    expect(localImgRes.message).toMatch(/Generated test image/i);
    expect(openAiUrls).toEqual(['http://127.0.0.1:1234/v1/images/generations']);
  });

  it('infers capabilities cleanly for Gemini supportedGenerationMethods and OpenAI-compatible models', () => {
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-2.5-pro')).toEqual(['chat']);
    expect(deriveGeminiModelCapabilities(['embedContent'], 'gemini-embedding-001')).toEqual(['embedding']);
    expect(deriveGeminiModelCapabilities(['bidiGenerateContent'], 'gemini-live-2.5')).toEqual(['live']);
    expect(deriveGeminiModelCapabilities(['predict'], 'imagen-3.0')).toEqual(['image']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-nano-banana-2.1')).toEqual(['image']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-nano-banana-3')).toEqual(['image']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'nano-banana-pro-preview')).toEqual(['image']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-2.5-flash-image')).toEqual(['image']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-3-pro-image-preview')).toEqual(['image']);
    expect(deriveGeminiModelCapabilities(['generateContent'], 'gemini-2.5-flash-preview-tts')).toEqual(['tts']);

    expect(inferCapabilitiesFromModelId('BAAI/bge-large-en-v1.5')).toEqual(['embedding']);
    expect(inferCapabilitiesFromModelId('openai/text-embedding-3-small')).toEqual(['embedding']);
    expect(inferCapabilitiesFromModelId('openai/gpt-4o-realtime-preview')).toEqual(['live']);
    expect(inferCapabilitiesFromModelId('openai/dall-e-3')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('gemini-nano-banana-2.1')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('gemini-nano-banana-3')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('gemini-2.5-flash-image')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('qwen-image-2.1')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('z-image-turbo')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('flux.2-klein-4b')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('openai/whisper-1')).toEqual(['stt']);
    expect(inferCapabilitiesFromModelId('openai/tts-1')).toEqual(['tts']);
    expect(inferCapabilitiesFromModelId('ds/deepseek-flash-none')).toEqual(['chat']);

    expect(
      inferCapabilitiesFromOpenAiModelEntry({ capabilities: ['chat', 'image'] }, 'custom-model'),
    ).toEqual(['chat', 'image']);
    expect(
      inferCapabilitiesFromOpenAiModelEntry({ type: 'embedding' }, 'custom-v1'),
    ).toEqual(['embedding']);
  });
});

describe('PA-253: Routes, Custom Claude isolation, and Gemini prompt autocomplete + metrics', () => {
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

  it('CRUDs a gemini provider, isolates Custom Claude, discovers models with metadata, and edits capabilities on any provider', async () => {
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('generativelanguage.googleapis.com/v1beta/models')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash-lite',
                displayName: 'Gemini 2.5 Flash-Lite',
                supportedGenerationMethods: ['generateContent'],
                inputTokenLimit: 1_048_576,
                outputTokenLimit: 65_536,
              },
              {
                name: 'models/gemini-embedding-001',
                displayName: 'Gemini Embedding 001',
                supportedGenerationMethods: ['embedContent'],
                inputTokenLimit: 2048,
                outputTokenLimit: 1,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('omniroute.local/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'ds/deepseek-flash-none' },
              { id: 'text-embedding-3-small' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      undefined,
      undefined,
      undefined,
      fakeFetch,
    );

    // 1. Create gemini provider with default baseUrl and encrypted write-only key;
    // passing endpoints: ['anthropic'] must be ignored for gemini.
    const createRes = await post(t, '/api/planner/providers', {
      label: 'Gemini (Google AI Studio)',
      kind: 'gemini',
      apiKey: 'AIza-secret-live-123',
      endpoints: ['anthropic'],
    });
    expect(createRes.statusCode).toBe(201);
    const geminiProv = createRes.json();
    expect(geminiProv).toMatchObject({
      label: 'Gemini (Google AI Studio)',
      kind: 'gemini',
      baseUrl: GEMINI_PROVIDER_DEFAULTS.baseUrl,
      hasApiKey: true,
      keyUnreadable: false,
    });
    expect(geminiProv.endpoints).not.toContain('anthropic');
    expect(JSON.stringify(geminiProv)).not.toContain('AIza-secret-live-123');

    // 2. Custom Claude refuses linking to a gemini provider
    const ccRes = await post(t, '/api/custom-claude-providers', {
      name: 'Should Fail',
      providerId: geminiProv.id,
      defaultModel: 'gemini-2.5-flash-lite',
    });
    expect(ccRes.statusCode).toBe(400);

    // 3. Discover models returns both modelIds and enriched models[]
    const discGem = await get(t, `/api/planner/providers/${geminiProv.id}/models/discover`);
    expect(discGem.statusCode).toBe(200);
    expect(discGem.json()).toEqual({
      modelIds: ['gemini-2.5-flash-lite', 'gemini-embedding-001'],
      models: [
        {
          id: 'gemini-2.5-flash-lite',
          displayName: 'Gemini 2.5 Flash-Lite',
          capabilities: ['chat'],
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
        },
        {
          id: 'gemini-embedding-001',
          displayName: 'Gemini Embedding 001',
          capabilities: ['embedding'],
          contextWindow: 2048,
          maxOutputTokens: 1,
        },
      ],
    });

    // 4. Create chat + embedding models on gemini and verify non-chat models are refused for title/autocomplete
    const chatModelRes = await post(t, '/api/planner/models', {
      providerId: geminiProv.id,
      modelId: 'gemini-2.5-flash-lite',
      label: 'Gemini 2.5 Flash-Lite',
      capabilities: ['chat'],
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
    });
    expect(chatModelRes.statusCode).toBe(201);
    const chatModel = chatModelRes.json();

    const embModelRes = await post(t, '/api/planner/models', {
      providerId: geminiProv.id,
      modelId: 'gemini-embedding-001',
      label: 'Gemini Embedding 001',
      capabilities: ['embedding'],
    });
    expect(embModelRes.statusCode).toBe(201);
    const embModel = embModelRes.json();

    expect((await patch(t, '/api/planner/settings', { autocompleteModelId: embModel.id })).statusCode).toBe(400);
    expect((await patch(t, '/api/planner/settings', { titleModelId: embModel.id })).statusCode).toBe(400);
    const setAc = await patch(t, '/api/planner/settings', { autocompleteModelId: chatModel.id });
    expect(setAc.statusCode).toBe(200);
    expect(setAc.json().autocompleteEffectiveMode).toBe('gemini');

    // 5. OpenAI-compatible (OmniRoute) discovery returns ID-inferred capabilities and model capabilities are editable
    const omniProv = (
      await post(t, '/api/planner/providers', {
        label: 'OmniRoute',
        kind: 'openai-compatible',
        baseUrl: 'https://omniroute.local/v1',
      })
    ).json();

    const discOmni = await get(t, `/api/planner/providers/${omniProv.id}/models/discover`);
    expect(discOmni.statusCode).toBe(200);
    expect(discOmni.json().models).toEqual([
      { id: 'ds/deepseek-flash-none', capabilities: ['chat'] },
      { id: 'text-embedding-3-small', capabilities: ['embedding'] },
    ]);

    const omniModel = (
      await post(t, '/api/planner/models', {
        providerId: omniProv.id,
        modelId: 'custom/my-model',
        label: 'My Omni Model',
      })
    ).json();
    expect(omniModel.capabilities).toBeNull();

    const editedOmniModel = (
      await patch(t, `/api/planner/models/${omniModel.id}`, {
        capabilities: ['chat', 'image'],
      })
    ).json();
    expect(editedOmniModel.capabilities).toEqual(['chat', 'image']);
  });

  it('runs native Gemini autocomplete (skipping /completions probe), caches thinkingConfig fallback, supports basic & rich context, and records wireMode: gemini metrics', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    let rejectBudgetZero = false;

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, headers, body });

      // Never hit /completions or /chat/completions for native Gemini
      if (url.endsWith('/completions') || url.endsWith('/chat/completions')) {
        throw new Error(`Unexpected OpenAI endpoint hit: ${url}`);
      }

      const genCfg = (body.generationConfig ?? {}) as {
        thinkingConfig?: { thinkingBudget?: number; thinkingLevel?: string };
      };
      if (rejectBudgetZero && genCfg.thinkingConfig?.thinkingBudget === 0) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'thinkingBudget is not supported on Gemini 3 models; use thinkingLevel instead.',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  // Any thought part must be ignored so reasoning never leaks into ghost text
                  { thought: true, text: 'Let me think about this...' },
                  { text: 'database connection pool and retry logic in server' },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      undefined,
      undefined,
      undefined,
      fakeFetch,
    );

    const gemProv = (
      await post(t, '/api/planner/providers', {
        label: 'Gemini AI Studio',
        kind: 'gemini',
        apiKey: 'AIza-ac-key-789',
      })
    ).json();

    const flashLite = (
      await post(t, '/api/planner/models', {
        providerId: gemProv.id,
        modelId: 'gemini-2.5-flash-lite',
        label: 'Gemini 2.5 Flash-Lite',
        capabilities: ['chat'],
      })
    ).json();

    const g3Lite = (
      await post(t, '/api/planner/models', {
        providerId: gemProv.id,
        modelId: 'gemini-3-flash-lite-preview',
        label: 'Gemini 3 Flash-Lite',
        capabilities: ['chat'],
      })
    ).json();

    // Select Gemini 2.5 Flash-Lite -> immediately resolves to effectiveMode: 'gemini'
    const settingsRes = await patch(t, '/api/planner/settings', {
      autocompleteModelId: flashLite.id,
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.json().autocompleteEffectiveMode).toBe('gemini');
    expect(requests).toHaveLength(0);

    // 1. Basic context completion with default thinkingBudget: 0
    const basicRes = await post(t, '/api/complete', {
      text: 'check the datab',
      recentPrompts: ['inspect postgres logs'],
    });
    expect(basicRes.statusCode).toBe(200);
    expect(basicRes.json()).toMatchObject({
      completion: 'ase connection pool and retry logic in server',
      wireMode: 'gemini',
      modelId: flashLite.id,
      contextLevel: 'basic',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
    );
    expect(requests[0]!.url).not.toContain('key=');
    expect(requests[0]!.headers.get('x-goog-api-key')).toBe('AIza-ac-key-789');
    expect(requests[0]!.headers.get('authorization')).toBeNull();
    expect(requests[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: expect.stringContaining('inline prompt autocomplete') }] },
      generationConfig: {
        temperature: 0,
        stopSequences: ['\n', '\r'],
        thinkingConfig: { thinkingBudget: 0 },
      },
    });

    // 2. Rich context mode also works over native Gemini
    await patch(t, '/api/planner/settings', { autocompleteContextLevel: 'rich' });
    const richRes = await post(t, '/api/complete', {
      text: 'check the datab',
      recentUserPrompts: ['fix auth migration'],
      touchedFiles: ['apps/server/src/db/index.ts'],
    });
    expect(richRes.statusCode).toBe(200);
    expect(richRes.json()).toMatchObject({
      wireMode: 'gemini',
      contextLevel: 'rich',
    });
    const richPromptText = JSON.stringify(requests[1]!.body.contents);
    expect(richPromptText).toContain('<<<CONVERSATION');

    // 3. Thinking fallback for Gemini 3 Flash-Lite rejecting thinkingBudget: 0 -> falls back to thinkingLevel: 'minimal' and caches it
    rejectBudgetZero = true;
    await patch(t, '/api/planner/settings', {
      autocompleteModelId: g3Lite.id,
      autocompleteContextLevel: 'basic',
    });
    requests.length = 0;

    const firstG3 = await post(t, '/api/complete', { text: 'check the datab' });
    expect(firstG3.statusCode).toBe(200);
    expect(firstG3.json()).toMatchObject({
      wireMode: 'gemini',
      modelId: g3Lite.id,
      completion: 'ase connection pool and retry logic in server',
    });
    expect(requests).toHaveLength(2);
    expect((requests[0]!.body.generationConfig as { thinkingConfig?: unknown }).thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
    expect((requests[1]!.body.generationConfig as { thinkingConfig?: unknown }).thinkingConfig).toEqual({
      thinkingLevel: 'minimal',
    });
    expect((requests[1]!.body.generationConfig as { maxOutputTokens?: number }).maxOutputTokens).toBeGreaterThan(16);

    // Second call uses cached thinkingLevel: 'minimal' in a single request!
    const secondG3 = await post(t, '/api/complete', { text: 'check the datab' });
    expect(secondG3.statusCode).toBe(200);
    expect(requests).toHaveLength(3);
    expect((requests[2]!.body.generationConfig as { thinkingConfig?: unknown }).thinkingConfig).toEqual({
      thinkingLevel: 'minimal',
    });

    // 4. Verify 7-day autocomplete metrics & client batch record wireMode: 'gemini'
    const batchRes = await post(t, '/api/autocomplete/metrics', {
      events: [
        {
          ts: Date.now(),
          requestId: firstG3.json().requestId,
          source: 'model',
          modelId: g3Lite.id,
          wireMode: 'gemini',
          device: 'desktop',
          contextLevel: 'basic',
          outcome: 'accepted_full',
          suggestionChars: 45,
          suggestionWords: 8,
          typedPrefixChars: 15,
          acceptedChars: 45,
        },
      ],
    });
    expect(batchRes.statusCode).toBe(200);

    const statsRes = await get(t, '/api/autocomplete/stats?days=7');
    expect(statsRes.statusCode).toBe(200);
    const geminiRows = (statsRes.json().rows as Array<{ wireMode: string | null; modelId: string | null; requests: { answered: number }; shown: number; acceptedFull: number }>).filter(
      (r) => r.wireMode === 'gemini',
    );
    expect(geminiRows.length).toBeGreaterThanOrEqual(2);
    const g3Row = geminiRows.find((r) => r.modelId === g3Lite.id);
    expect(g3Row).toMatchObject({
      wireMode: 'gemini',
      shown: 1,
      acceptedFull: 1,
      requests: expect.objectContaining({ answered: 2 }),
    });

    const eventsRes = await get(t, '/api/autocomplete/events');
    expect(eventsRes.statusCode).toBe(200);
    expect(eventsRes.body).toContain('"wireMode":"gemini"');
    // Privacy invariant: autocompleteLogText is off by default, so draft/suggestion text is never persisted
    expect(eventsRes.body).not.toContain('check the datab');
    expect(eventsRes.body).not.toContain('connection pool');
  });

  it('streams a full Pocket Agent chat turn with thinking, tool-call thoughtSignature round-tripping, and cached token usage over native Gemini', async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    let round = 0;

    const fakeFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      round += 1;
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requestBodies.push(parsedBody);

      if (round === 1) {
        return geminiSseResponse([
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { thought: true, text: 'Let me check the workspace files.' },
                    {
                      thoughtSignature: 'sig-turn-1-xyz',
                      functionCall: {
                        id: 'gem_call_1',
                        name: 'list_files',
                        args: { path: '.' },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 500,
              candidatesTokenCount: 20,
              thoughtsTokenCount: 15,
              cachedContentTokenCount: 200,
            },
          },
        ]);
      }

      return geminiSseResponse([
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Workspace inspected successfully.' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 650,
            candidatesTokenCount: 12,
            thoughtsTokenCount: 0,
            cachedContentTokenCount: 450,
          },
        },
      ]);
    }) as unknown as typeof fetch;

    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      undefined,
      undefined,
      undefined,
      fakeFetch,
    );

    const gemProv = (
      await post(t, '/api/planner/providers', {
        label: 'Gemini AI Studio',
        kind: 'gemini',
        apiKey: 'AIza-chat-turn-key',
      })
    ).json();

    const chatModel = (
      await post(t, '/api/planner/models', {
        providerId: gemProv.id,
        modelId: 'gemini-2.5-flash',
        label: 'Gemini 2.5 Flash',
        capabilities: ['chat'],
      })
    ).json();

    const chatRes = await post(t, '/api/planner/chats', { title: 'Gemini Turn Test' });
    expect(chatRes.statusCode).toBe(201);
    const chat = chatRes.json();

    const turnEvents = [];
    for await (const ev of t.app.pocket.plannerChats.sendMessage(chat.id, 'List files here', {
      modelId: chatModel.id,
    })) {
      turnEvents.push(ev);
    }

    expect(round).toBe(2);
    // Round 1 sent native top-level systemInstruction and no Anthropic cache_control
    expect(requestBodies[0]?.systemInstruction).toBeDefined();
    expect(JSON.stringify(requestBodies[0])).not.toContain('cache_control');

    // Round 2 replayed thoughtSignature from round 1 on the model functionCall part
    expect(JSON.stringify(requestBodies[1]?.contents)).toContain('sig-turn-1-xyz');

    const thinkingEvents = turnEvents.filter((e) => e.kind === 'thinking_delta' || e.kind === 'thinking');
    expect(thinkingEvents.length).toBeGreaterThan(0);

    const toolUse = turnEvents.find((e) => e.kind === 'tool_use');
    expect(toolUse).toMatchObject({
      kind: 'tool_use',
      name: 'list_files',
      thoughtSignature: 'sig-turn-1-xyz',
    });

    const textEvent = turnEvents.find((e) => e.kind === 'text' && !e.interim);
    expect(textEvent).toMatchObject({
      kind: 'text',
      text: 'Workspace inspected successfully.',
    });

    const turnComplete = turnEvents.find((e) => e.kind === 'turn_complete');
    expect(turnComplete).toMatchObject({
      kind: 'turn_complete',
      isError: false,
      cacheReadTokens: 650,
    });
  });
});
