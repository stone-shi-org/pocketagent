import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import {
  buildAutocompleteContextPrompt,
  extractCompletionSuffix,
  splitTypedPromptAtLastSpace,
} from '../src/prompt-history/autocomplete.js';

describe('prompt autocomplete pure helpers (PA-244)', () => {
  it('splits typed prompt at the last whitespace boundary', () => {
    expect(splitTypedPromptAtLastSpace('check the datab')).toEqual({
      cutPrompt: 'check the ',
      partialWord: 'datab',
    });
    expect(splitTypedPromptAtLastSpace('check the ')).toEqual({
      cutPrompt: 'check the ',
      partialWord: '',
    });
    expect(splitTypedPromptAtLastSpace('check')).toEqual({
      cutPrompt: '',
      partialWord: 'check',
    });
    expect(splitTypedPromptAtLastSpace('')).toEqual({
      cutPrompt: '',
      partialWord: '',
    });
  });

  it('keeps only answers that continue the partial word and strips newlines/quotes', () => {
    // Partial word continues cleanly
    expect(
      extractCompletionSuffix({
        typedText: 'check the datab',
        cutPrompt: 'check the ',
        partialWord: 'datab',
        rawAnswer: 'database connection pool\nignored second line',
      }),
    ).toBe('ase connection pool');

    // Non-matching answer is discarded
    expect(
      extractCompletionSuffix({
        typedText: 'check the datab',
        cutPrompt: 'check the ',
        partialWord: 'datab',
        rawAnswer: 'server logs right now',
      }),
    ).toBe('');

    // Trailing space: avoids double spaces and strips stray quotes
    expect(
      extractCompletionSuffix({
        typedText: 'check the ',
        cutPrompt: 'check the ',
        partialWord: '',
        rawAnswer: ' "failing unit tests" ',
      }),
    ).toBe('failing unit tests');

    // Chat-completions model repeating cutPrompt is stripped cleanly
    expect(
      extractCompletionSuffix({
        typedText: 'check the datab',
        cutPrompt: 'check the ',
        partialWord: 'datab',
        rawAnswer: 'check the database health metrics',
      }),
    ).toBe('ase health metrics');
  });

  it('builds cache-friendly context with recent prompts, truncated reply, and cutPrompt last', () => {
    const prompt = buildAutocompleteContextPrompt({
      recentPrompts: ['Run pnpm test', 'Check build status'],
      lastAssistantReply: 'All 42 tests passed with zero warnings.',
      cutPrompt: 'Now deploy to ',
    });
    expect(prompt).toContain('Recent user prompts:\n- Run pnpm test\n- Check build status');
    expect(prompt).toContain('Last assistant reply:\nAll 42 tests passed with zero warnings.');
    expect(prompt.endsWith('Next user prompt:\nNow deploy to ')).toBe(true);
  });
});

describe('autocomplete model setting & POST /api/complete (PA-244)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function boot(opts: {
    plannerLlmFetch?: typeof fetch;
    loggerStream?: NodeJS.WritableStream;
  } = {}): Promise<TestApp> {
    const t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64') },
      undefined,
      undefined,
      undefined,
      opts.plannerLlmFetch,
      undefined,
      undefined,
      opts.loggerStream,
    );
    cleanups.push(t.cleanup);
    return t;
  }

  async function createProviderAndModel(
    t: TestApp,
    opts: {
      kind?: 'openai-compatible' | 'claude-oauth' | 'codex-oauth' | 'antigravity-oauth';
      label?: string;
      baseUrl?: string;
      apiKey?: string;
      modelId?: string;
    } = {},
  ): Promise<{ providerId: string; modelRowId: string }> {
    const kind = opts.kind ?? 'openai-compatible';
    const provRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: { cookie: t.cookie },
      payload: {
        label: opts.label ?? `Provider ${kind}`,
        kind,
        ...(kind === 'openai-compatible'
          ? {
              baseUrl: opts.baseUrl ?? 'http://omniroute.local/v1',
              ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
            }
          : {}),
      },
    });
    expect(provRes.statusCode).toBe(201);
    const providerId = provRes.json().id as string;

    const modelRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: { cookie: t.cookie },
      payload: {
        providerId,
        modelId: opts.modelId ?? 'llamacpp/qwen2.5-0.5b',
        label: 'Qwen 2.5 0.5B',
      },
    });
    expect(modelRes.statusCode).toBe(201);
    return { providerId, modelRowId: modelRes.json().id as string };
  }

  it('validates autocompleteModelId (uncatalogued -> 400, subscription providers refused -> 400, cleared on model/provider delete)', async () => {
    const t = await boot();

    // Defaults to null
    const initial = await t.app.inject({
      method: 'GET',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().autocompleteModelId).toBeNull();
    expect(initial.json().autocompleteModelLatencyMs).toBeNull();

    // Uncatalogued id -> 400
    const unknown = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: 'does-not-exist' },
    });
    expect(unknown.statusCode).toBe(400);

    // Subscription providers refused -> 400
    for (const kind of ['claude-oauth', 'codex-oauth', 'antigravity-oauth'] as const) {
      const { modelRowId } = await createProviderAndModel(t, {
        kind,
        modelId: `model-${kind}`,
      });
      const refused = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: { cookie: t.cookie },
        payload: { autocompleteModelId: modelRowId },
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error.message).toMatch(/Subscription providers/i);
    }

    // Valid OpenAI-compatible model succeeds
    const { providerId, modelRowId } = await createProviderAndModel(t, {
      kind: 'openai-compatible',
      baseUrl: 'http://omniroute.local/v1',
      modelId: 'llamacpp/qwen2.5-0.5b',
    });
    const saved = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().autocompleteModelId).toBe(modelRowId);

    // Deleting the model row clears autocompleteModelId
    const delModel = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/models/${encodeURIComponent(modelRowId)}`,
      headers: { cookie: t.cookie },
    });
    expect(delModel.statusCode).toBe(204);
    const afterModelDelete = await t.app.inject({
      method: 'GET',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
    });
    expect(afterModelDelete.json().autocompleteModelId).toBeNull();

    // Deleting the provider also clears autocompleteModelId
    const secondModel = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: { cookie: t.cookie },
      payload: { providerId, modelId: 'llamacpp/qwen2.5-0.5b', label: 'Qwen 2' },
    });
    const secondId = secondModel.json().id as string;
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: secondId },
    });
    const delProvider = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/providers/${encodeURIComponent(providerId)}`,
      headers: { cookie: t.cookie },
    });
    expect(delProvider.statusCode).toBe(204);
    const afterProviderDelete = await t.app.inject({
      method: 'GET',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
    });
    expect(afterProviderDelete.json().autocompleteModelId).toBeNull();
  });

  it('enforces auth boundary on POST /api/complete (cookie + hub allowed; pam_, pax_, master bearer, in-process MCP refused)', async () => {
    const t = await boot();

    // Unauthenticated -> 401
    expect(
      (await t.app.inject({ method: 'POST', url: '/api/complete', payload: { text: 'hello' } }))
        .statusCode,
    ).toBe(401);

    // Master token as Bearer -> 401
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/complete',
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { text: 'hello' },
        })
      ).statusCode,
    ).toBe(401);

    // MCP token (pam_) -> 401
    const mcpIssued = t.context.mcpTokens.mint('agent-token', ['read', 'sessions', 'planner', 'admin']);
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/complete',
          headers: { authorization: `Bearer ${mcpIssued.token}` },
          payload: { text: 'hello' },
        })
      ).statusCode,
    ).toBe(401);

    // Page Watch token (pax_) -> 401
    const paxIssued = t.context.pageWatchTokens.mint('ext-token');
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/complete',
          headers: { authorization: `Bearer ${paxIssued.token}` },
          payload: { text: 'hello' },
        })
      ).statusCode,
    ).toBe(401);

    // Bound Hub credential (pah_) -> 200
    const bindRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'test-hub' },
    });
    expect(bindRes.statusCode).toBe(200);
    const hubToken = bindRes.json().token as string;
    const viaHub = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { authorization: `Bearer ${hubToken}` },
      payload: { text: 'hello world' },
    });
    expect(viaHub.statusCode).toBe(200);
    expect(viaHub.json()).toEqual({ completion: '', latencyMs: null, wireMode: null });

    // Cookie session -> 200
    const viaCookie = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'hello world' },
    });
    expect(viaCookie.statusCode).toBe(200);

    // Not allowlisted for Hub template provisioning
    expect(isAllowedProvisionRoute('POST', '/api/complete')).toBe(false);

    // Not exposed as an MCP tool on `/mcp`
    const mcpInit = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpIssued.token}`,
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        },
      },
    });
    expect(mcpInit.statusCode).toBe(200);
    const sessionId = mcpInit.headers['mcp-session-id'];
    const mcpToolsRes = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpIssued.token}`,
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': String(sessionId) } : {}),
      },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    expect(mcpToolsRes.statusCode).toBe(200);
    expect(mcpToolsRes.body).not.toContain('complete_prompt');
    expect(mcpToolsRes.body).not.toContain('/api/complete');
  });

  it('prefers /v1/completions with cache_prompt, cuts at last space, filters non-continuing answers, and records warmup + test latency', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const hdrs = new Headers(init?.headers);
      calls.push({ url, body, auth: hdrs.get('authorization') });

      if (url.endsWith('/chat/completions') && Array.isArray(body.messages)) {
        // Model row Test button uses streaming /chat/completions
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'pong' } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }

      if (url.endsWith('/completions')) {
        const prompt = String(body.prompt ?? '');
        if (body.max_tokens === 1) {
          return new Response(
            JSON.stringify({ choices: [{ text: 'ok' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (prompt.includes('Now check the ')) {
          return new Response(
            JSON.stringify({ choices: [{ text: 'database migration status\nnext line' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ text: 'unrelated answer' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('not found', { status: 404 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const { modelRowId } = await createProviderAndModel(t, {
      baseUrl: 'http://omniroute.local/v1',
      apiKey: 'secret-omni-key',
      modelId: 'llamacpp/qwen2.5-0.5b',
    });

    // When autocompleteModelId is unset, ZERO upstream calls are made.
    const unsetRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'Now check the datab' },
    });
    expect(unsetRes.statusCode).toBe(200);
    expect(unsetRes.json()).toEqual({ completion: '', latencyMs: null, wireMode: null });
    expect(calls).toHaveLength(0);

    // Configure autocomplete model
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId },
    });

    // Seed scope prompt history
    await t.app.inject({
      method: 'POST',
      url: '/api/prompt-history',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: 'Run all server tests' },
    });

    // Model row Test button records latency
    const testRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/models/${encodeURIComponent(modelRowId)}/test`,
      headers: { cookie: t.cookie },
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json().ok).toBe(true);
    const afterTestSettings = await t.app.inject({
      method: 'GET',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
    });
    expect(typeof afterTestSettings.json().autocompleteModelLatencyMs).toBe('number');

    // Warm-up call hits /v1/completions with max_tokens=1 and persists latency
    const warmRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', warmup: true },
    });
    expect(warmRes.statusCode).toBe(200);
    expect(warmRes.json().completion).toBe('');
    expect(warmRes.json().wireMode).toBe('completions');
    expect(typeof warmRes.json().latencyMs).toBe('number');

    // Completion cuts at last space and keeps continuation of partial word "datab"
    const compRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: {
        scope: 'planner',
        text: 'Now check the datab',
        lastAssistantReply: 'Tests are green and migrations are pending.',
      },
    });
    expect(compRes.statusCode).toBe(200);
    expect(compRes.json().completion).toBe('ase migration status');
    expect(compRes.json().wireMode).toBe('completions');

    const compCall = calls[calls.length - 1]!;
    expect(compCall.url).toBe('http://omniroute.local/v1/completions');
    expect(compCall.auth).toBe('Bearer secret-omni-key');
    expect(compCall.body.max_tokens).toBeLessThanOrEqual(8);
    expect(compCall.body.temperature).toBe(0);
    expect(compCall.body.cache_prompt).toBe(true);
    expect(compCall.body.stop).toEqual(['\n', '\r']);
    expect(String(compCall.body.prompt)).toContain('Run all server tests');
    expect(String(compCall.body.prompt)).toContain('migrations are pending.');
    expect(String(compCall.body.prompt).endsWith('Next user prompt:\nNow check the ')).toBe(true);

    // Non-matching partial word answer is discarded
    const mismatchRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { scope: 'planner', text: 'Inspect the config' },
    });
    expect(mismatchRes.statusCode).toBe(200);
    expect(mismatchRes.json().completion).toBe('');
  });

  it('automatically falls back to /v1/chat/completions when /v1/completions is unsupported and remembers the fallback', async () => {
    const urls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (url.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'deployment logs for errors' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/completions')) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      return new Response('bad', { status: 500 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const { modelRowId } = await createProviderAndModel(t, {
      baseUrl: 'http://omniroute.local/v1',
      modelId: 'llamacpp/qwen2.5-0.5b',
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId },
    });

    // First call tries /completions -> 404 -> falls back to /chat/completions
    const first = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'Inspect the depl' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().completion).toBe('oyment logs for errors');
    expect(first.json().wireMode).toBe('chat-completions');
    expect(urls).toEqual([
      'http://omniroute.local/v1/completions',
      'http://omniroute.local/v1/chat/completions',
    ]);

    // Second call goes straight to /chat/completions without wasting a 404 probe
    urls.length = 0;
    const second = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'Inspect the depl' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().completion).toBe('oyment logs for errors');
    expect(urls).toEqual(['http://omniroute.local/v1/chat/completions']);
  });

  it('degrades silently on upstream failure with one log line per burst and never logs draft text, context, or completions', async () => {
    const logChunks: string[] = [];
    const loggerStream = new PassThrough();
    loggerStream.on('data', (chunk) => logChunks.push(String(chunk)));

    const SECRET_DRAFT = 'SUPER_SECRET_DRAFT_TOKEN_9911';
    const SECRET_REPLY = 'SUPER_SECRET_ASSISTANT_REPLY_8822';
    const mockFetch: typeof fetch = async () => {
      return new Response('upstream failure echoing ' + SECRET_DRAFT, { status: 503 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch, loggerStream });
    const { modelRowId } = await createProviderAndModel(t, {
      baseUrl: 'http://omniroute.local/v1',
      modelId: 'llamacpp/qwen2.5-0.5b',
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId },
    });

    // Fire 3 consecutive failing requests in one burst
    for (let i = 0; i < 3; i += 1) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/complete',
        headers: { cookie: t.cookie },
        payload: { text: SECRET_DRAFT, lastAssistantReply: SECRET_REPLY },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ completion: '', latencyMs: null, wireMode: null });
    }

    const allLogs = logChunks.join('');
    const failureLines = allLogs
      .split('\n')
      .filter((line) => line.includes('autocomplete model request failed'));
    expect(failureLines).toHaveLength(1);
    expect(allLogs).not.toContain(SECRET_DRAFT);
    expect(allLogs).not.toContain(SECRET_REPLY);
  });

  it('propagates abort signal to the upstream fetch cleanly', async () => {
    let upstreamAborted = false;
    const mockFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig) {
          sig.addEventListener('abort', () => {
            upstreamAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
      });

    const t = await boot({ plannerLlmFetch: mockFetch });
    const { modelRowId } = await createProviderAndModel(t, {
      baseUrl: 'http://omniroute.local/v1',
      modelId: 'llamacpp/qwen2.5-0.5b',
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId },
    });

    const ac = new AbortController();
    const pending = t.context.promptAutocomplete.complete({
      text: 'Inspect the logs',
      recentPrompts: [],
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const res = await pending;
    expect(upstreamAborted).toBe(true);
    expect(res).toEqual({ completion: '', latencyMs: null, wireMode: null });
  });
});
