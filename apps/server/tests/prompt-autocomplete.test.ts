import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestApp, makeConfig, makeWorkspace, TEST_TOKEN, type TestApp } from './helpers.js';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import path from 'node:path';
import { isAllowedProvisionRoute, rejectForbiddenConfigKeys } from '../src/mcp-server/tools.js';
import {
  AUTOCOMPLETE_PROBE_PROMPT,
  buildAutocompleteContextPrompt,
  extractCompletionSuffix,
  isAssistantStyleReply,
  isPromptTokensSuspiciouslyHigh,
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

  it('PA-245: flags suspiciously high prompt_tokens and assistant-style replies without false positives', () => {
    // llama.cpp direct: 2 prompt tokens on "commit and " -> normal plain completion
    expect(isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, 2)).toBe(false);
    expect(isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, 8)).toBe(false);
    expect(isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, null)).toBe(false);
    expect(isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, undefined)).toBe(false);
    // OmniRoute: 31 prompt tokens on "commit and " -> wrapped in chat template
    expect(isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, 31)).toBe(true);

    // Assistant-style openings
    expect(isAssistantStyleReply("I'm sorry, but I need more")).toBe(true);
    expect(isAssistantStyleReply("I’m sorry, I can't help")).toBe(true);
    expect(isAssistantStyleReply("Sure! Here's a unit test for")).toBe(true);
    expect(isAssistantStyleReply('Sure, I can help with that')).toBe(true);
    expect(isAssistantStyleReply("Here's the continuation you asked for")).toBe(true);
    expect(isAssistantStyleReply('I can help you commit those files')).toBe(true);
    expect(isAssistantStyleReply("I can't complete that without more context")).toBe(true);
    expect(isAssistantStyleReply('Of course! Let me check')).toBe(true);
    expect(isAssistantStyleReply('Please provide more details')).toBe(true);
    expect(isAssistantStyleReply('  "Sure! Here is a summary"')).toBe(true);
    expect(isAssistantStyleReply('Based on the context, here is a')).toBe(true);
    expect(isAssistantStyleReply('Based on your conversation, I suggest')).toBe(true);
    expect(isAssistantStyleReply('According to the context:')).toBe(true);
    expect(isAssistantStyleReply('The next user prompt could be')).toBe(true);

    // Legitimate plain continuations (including lowercase "sure" / "here" / "based on the diff")
    expect(isAssistantStyleReply('push the changes to the current branch')).toBe(false);
    expect(isAssistantStyleReply('sure all tests pass before committing')).toBe(false);
    expect(isAssistantStyleReply('here is where the proxy drops frames')).toBe(false);
    expect(isAssistantStyleReply('based on the diff from yesterday')).toBe(false);
    expect(isAssistantStyleReply('filterPromptHistory in PromptBox.test.ts')).toBe(false);
    expect(isAssistantStyleReply('database migration status')).toBe(false);
    expect(isAssistantStyleReply('')).toBe(false);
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
    expect(viaHub.json()).toMatchObject({ completion: '', latencyMs: null, wireMode: null });
    expect(typeof viaHub.json().requestId).toBe('string');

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
    expect(unsetRes.json()).toMatchObject({ completion: '', latencyMs: null, wireMode: null });
    expect(typeof unsetRes.json().requestId).toBe('string');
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
      expect(res.json()).toMatchObject({ completion: '', latencyMs: null, wireMode: null });
      expect(typeof res.json().requestId).toBe('string');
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

describe('autocomplete request type setting & auto detection (PA-245)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function boot(opts: { plannerLlmFetch?: typeof fetch } = {}): Promise<TestApp> {
    const t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64') },
      undefined,
      undefined,
      undefined,
      opts.plannerLlmFetch,
    );
    cleanups.push(t.cleanup);
    return t;
  }

  async function addProviderAndModel(
    t: TestApp,
    opts: { label: string; baseUrl: string; modelId: string },
  ): Promise<{ providerId: string; modelRowId: string }> {
    const prov = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: { cookie: t.cookie },
      payload: { label: opts.label, kind: 'openai-compatible', baseUrl: opts.baseUrl },
    });
    expect(prov.statusCode).toBe(201);
    const providerId = prov.json().id as string;
    const mod = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: { cookie: t.cookie },
      payload: { providerId, modelId: opts.modelId, label: opts.modelId },
    });
    expect(mod.statusCode).toBe(201);
    return { providerId, modelRowId: mod.json().id as string };
  }

  it('Auto picks chat for OmniRoute-like (200 + high prompt_tokens), chat for Strata-like (404), and plain for llama.cpp-like', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, body });

      // 1. OmniRoute-like: HTTP 200 on /completions with 31 prompt_tokens + assistant reply
      if (url.startsWith('http://omni.fake/v1')) {
        if (url.endsWith('/chat/completions')) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'push the branch for review' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/completions')) {
          return new Response(
            JSON.stringify({
              object: 'text_completion',
              usage: { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 },
              choices: [{ text: "I'm sorry, but I need more" }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }

      // 2. Strata-like: 404 on /completions, real chat on /chat/completions
      if (url.startsWith('http://strata.fake/v1')) {
        if (url.endsWith('/chat/completions')) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'verify the deployment logs' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/completions')) {
          return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
        }
      }

      // 3. llama.cpp-like: real continuation with 2 prompt_tokens
      if (url.startsWith('http://llamacpp.fake/v1')) {
        if (url.endsWith('/completions') && !url.endsWith('/chat/completions')) {
          return new Response(
            JSON.stringify({
              object: 'text_completion',
              usage: { prompt_tokens: 2, completion_tokens: 6, total_tokens: 8 },
              choices: [{ text: 'push the changes to main' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }

      return new Response('unexpected', { status: 500 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const omni = await addProviderAndModel(t, {
      label: 'OmniRoute',
      baseUrl: 'http://omni.fake/v1',
      modelId: 'ds/deepseek-flash-none',
    });
    const strata = await addProviderAndModel(t, {
      label: 'Strata',
      baseUrl: 'http://strata.fake/v1',
      modelId: 'deepseek-v4-flash',
    });
    const llama = await addProviderAndModel(t, {
      label: 'llama.cpp',
      baseUrl: 'http://llamacpp.fake/v1',
      modelId: 'qwen2.5-0.5b',
    });

    // --- 1. OmniRoute-like -> Auto picks chat (rewritten_to_chat) ---
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: omni.modelRowId },
    });
    const omniWarm = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { warmup: true },
    });
    expect(omniWarm.statusCode).toBe(200);
    expect(omniWarm.json().wireMode).toBe('chat-completions');
    expect(calls[0]?.url).toBe('http://omni.fake/v1/completions');
    expect(calls[0]?.body.prompt).toBe(AUTOCOMPLETE_PROBE_PROMPT);
    expect(calls[1]?.url).toBe('http://omni.fake/v1/chat/completions');
    expect(calls[1]?.body.reasoning_effort).toBe('none');

    const omniSettings = (
      await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } })
    ).json();
    expect(omniSettings.autocompleteRequestType).toBe('auto');
    expect(omniSettings.autocompleteEffectiveMode).toBe('chat');
    expect(omniSettings.autocompleteDetectionReason).toBe('rewritten_to_chat');

    // Subsequent typing goes straight to /chat/completions without re-probing
    calls.length = 0;
    const omniComp = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'commit and ' },
    });
    expect(omniComp.json().completion).toBe('push the branch for review');
    expect(omniComp.json().wireMode).toBe('chat-completions');
    expect(calls.map((c) => c.url)).toEqual(['http://omni.fake/v1/chat/completions']);
    expect(calls[0]?.body.reasoning_effort).toBe('none');

    // --- 2. Strata-like -> Auto picks chat (unsupported_endpoint) ---
    calls.length = 0;
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: strata.modelRowId },
    });
    const strataComp = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'please ' },
    });
    expect(strataComp.json().completion).toBe('verify the deployment logs');
    expect(strataComp.json().wireMode).toBe('chat-completions');
    expect(calls.map((c) => c.url)).toEqual([
      'http://strata.fake/v1/completions',
      'http://strata.fake/v1/chat/completions',
    ]);
    const strataSettings = (
      await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } })
    ).json();
    expect(strataSettings.autocompleteEffectiveMode).toBe('chat');
    expect(strataSettings.autocompleteDetectionReason).toBe('unsupported_endpoint');

    // --- 3. llama.cpp-like -> Auto picks plain (probe_plain) ---
    calls.length = 0;
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: llama.modelRowId },
    });
    const llamaWarm = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { warmup: true },
    });
    expect(llamaWarm.json().wireMode).toBe('completions');
    expect(calls.map((c) => c.url)).toEqual(['http://llamacpp.fake/v1/completions']);

    const llamaSettings = (
      await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } })
    ).json();
    expect(llamaSettings.autocompleteEffectiveMode).toBe('completions');
    expect(llamaSettings.autocompleteDetectionReason).toBe('probe_plain');

    calls.length = 0;
    const llamaComp = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'commit and ' },
    });
    expect(llamaComp.json().completion).toBe('push the changes to main');
    expect(llamaComp.json().wireMode).toBe('completions');
    expect(calls.map((c) => c.url)).toEqual(['http://llamacpp.fake/v1/completions']);
  });

  it('names a 200 reply that is not OpenAI-shaped (llama.cpp native route when the base URL lacks /v1) unrecognized_response, not unsupported_endpoint', async () => {
    const urls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      // llama.cpp answers /completions (no /v1) with its own native shape: no `choices`.
      if (url === 'http://llamacpp.fake/completions') {
        return new Response(
          JSON.stringify({ index: 0, content: '100% of the code in', stop: true, tokens_evaluated: 3 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://llamacpp.fake/chat/completions') {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'push the changes to main' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const noV1 = await addProviderAndModel(t, {
      label: 'llama.cpp (no /v1)',
      baseUrl: 'http://llamacpp.fake',
      modelId: 'qwen2.5-0.5b',
    });
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: noV1.modelRowId },
    });
    const warm = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { warmup: true },
    });
    expect(warm.statusCode).toBe(200);
    expect(warm.json().wireMode).toBe('chat-completions');
    expect(urls[0]).toBe('http://llamacpp.fake/completions');

    const settings = (
      await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } })
    ).json();
    expect(settings.autocompleteEffectiveMode).toBe('chat');
    expect(settings.autocompleteDetectionReason).toBe('unrecognized_response');
  });

  it('detects assistant-style replies when usage is omitted, and flips cached plain mode to chat during normal typing', async () => {
    let phase: 'probe-no-usage-assistant' | 'probe-clean-then-typing-assistant' =
      'probe-no-usage-assistant';
    const urls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      urls.push(url);
      if (url.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'filterPromptHistory edge cases' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/completions')) {
        if (phase === 'probe-no-usage-assistant') {
          return new Response(
            JSON.stringify({ choices: [{ text: "Sure! Here's a unit test for" }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        // Phase 2: probe looks clean (no usage, non-assistant reply), but normal typing returns assistant text
        if (body.prompt === AUTOCOMPLETE_PROBE_PROMPT) {
          return new Response(
            JSON.stringify({ choices: [{ text: 'push changes now' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ text: "I'm sorry, but I need more context" }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const first = await addProviderAndModel(t, {
      label: 'NoUsageGW',
      baseUrl: 'http://nousage.fake/v1',
      modelId: 'gw-model',
    });
    const second = await addProviderAndModel(t, {
      label: 'FlipGW',
      baseUrl: 'http://flip.fake/v1',
      modelId: 'flip-model',
    });

    // Case A: probe has no usage, but answer starts with "Sure! Here's..."
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: first.modelRowId },
    });
    const resA = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'add a unit test for ' },
    });
    expect(resA.json().wireMode).toBe('chat-completions');
    expect(resA.json().completion).toBe('filterPromptHistory edge cases');
    const settingsA = (
      await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } })
    ).json();
    expect(settingsA.autocompleteEffectiveMode).toBe('chat');
    expect(settingsA.autocompleteDetectionReason).toBe('assistant_reply');

    // Case B: probe passes as plain, then normal typing hits assistant-style reply and flips cache to chat
    phase = 'probe-clean-then-typing-assistant';
    urls.length = 0;
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: second.modelRowId },
    });
    const warmB = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { warmup: true },
    });
    expect(warmB.json().wireMode).toBe('completions');
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } }))
        .json().autocompleteEffectiveMode,
    ).toBe('completions');

    urls.length = 0;
    const typingB = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'add a unit test for ' },
    });
    expect(typingB.json().wireMode).toBe('chat-completions');
    expect(typingB.json().completion).toBe('filterPromptHistory edge cases');
    expect(urls).toEqual(['http://flip.fake/v1/completions', 'http://flip.fake/v1/chat/completions']);

    // Cache is now flipped to chat: next typing call skips /completions altogether
    urls.length = 0;
    const nextB = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'add a unit test for ' },
    });
    expect(nextB.json().wireMode).toBe('chat-completions');
    expect(urls).toEqual(['http://flip.fake/v1/chat/completions']);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } }))
        .json().autocompleteDetectionReason,
    ).toBe('assistant_reply');
  });

  it('honours explicit Plain and Chat choices with zero probing, and drops reasoning_effort on 400', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let rejectReasoningEffort = true;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, body });

      if (url.endsWith('/chat/completions')) {
        if (rejectReasoningEffort && 'reasoning_effort' in body) {
          return new Response(
            JSON.stringify({ error: { message: 'Unrecognized request argument: reasoning_effort' } }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'all failing server tests' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/completions')) {
        // 404 on /completions — explicit Plain MUST NOT fall back to chat!
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const { modelRowId } = await addProviderAndModel(t, {
      label: 'StrictChat',
      baseUrl: 'http://strict.fake/v1',
      modelId: 'fast-model',
    });

    // Explicit Plain: calls /completions directly (no probe prompt, no fallback to /chat/completions)
    const plainSettings = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: modelRowId, autocompleteRequestType: 'completions' },
    });
    expect(plainSettings.statusCode).toBe(200);
    expect(plainSettings.json().autocompleteRequestType).toBe('completions');
    expect(plainSettings.json().autocompleteEffectiveMode).toBe('completions');
    expect(plainSettings.json().autocompleteDetectionReason).toBe('manual');

    const plainRes = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ' },
    });
    expect(plainRes.statusCode).toBe(200);
    expect(plainRes.json()).toMatchObject({ completion: '', latencyMs: null, wireMode: null });
    expect(typeof plainRes.json().requestId).toBe('string');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://strict.fake/v1/completions');
    expect(String(calls[0]?.body.prompt)).toContain('Next user prompt:\nrun ');
    expect(calls[0]?.body.prompt).not.toBe(AUTOCOMPLETE_PROBE_PROMPT);

    // Explicit Chat: never calls /completions; sends reasoning_effort: "none", drops on 400 and caches
    calls.length = 0;
    const chatSettings = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteRequestType: 'chat' },
    });
    expect(chatSettings.statusCode).toBe(200);
    expect(chatSettings.json().autocompleteRequestType).toBe('chat');
    expect(chatSettings.json().autocompleteEffectiveMode).toBe('chat');
    expect(chatSettings.json().autocompleteDetectionReason).toBe('manual');

    const chatRes1 = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ' },
    });
    expect(chatRes1.json().completion).toBe('all failing server tests');
    expect(chatRes1.json().wireMode).toBe('chat-completions');
    expect(calls.map((c) => c.url)).toEqual([
      'http://strict.fake/v1/chat/completions',
      'http://strict.fake/v1/chat/completions',
    ]);
    expect(calls[0]?.body.reasoning_effort).toBe('none');
    expect('reasoning_effort' in (calls[1]?.body ?? {})).toBe(false);

    // Second chat call remembers reasoning_effort was rejected -> only 1 upstream call, no reasoning_effort
    calls.length = 0;
    rejectReasoningEffort = true;
    const chatRes2 = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { text: 'run ' },
    });
    expect(chatRes2.json().completion).toBe('all failing server tests');
    expect(calls).toHaveLength(1);
    expect('reasoning_effort' in (calls[0]?.body ?? {})).toBe(false);
  });

  it('validates autocompleteRequestType, resets on model change, invalidates cache on provider baseUrl change, and refuses MCP principals', async () => {
    let baseMode: 'omni' | 'llama' = 'omni';
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'chat continuation' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/completions')) {
        if (baseMode === 'omni') {
          return new Response(
            JSON.stringify({
              usage: { prompt_tokens: 31 },
              choices: [{ text: "I'm sorry, I need more context" }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            usage: { prompt_tokens: 2 },
            choices: [{ text: 'push changes to origin' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const t = await boot({ plannerLlmFetch: mockFetch });
    const first = await addProviderAndModel(t, {
      label: 'Prov 1',
      baseUrl: 'http://gw1.fake/v1',
      modelId: 'model-a',
    });
    const second = await addProviderAndModel(t, {
      label: 'Prov 2',
      baseUrl: 'http://gw2.fake/v1',
      modelId: 'model-b',
    });

    // Validation: invalid enum rejected with 400
    const bad = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteRequestType: 'streaming' },
    });
    expect(bad.statusCode).toBe(400);

    // Select model A and set explicit chat
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: first.modelRowId },
    });
    const setChat = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteRequestType: 'chat' },
    });
    expect(setChat.statusCode).toBe(200);
    expect(setChat.json().autocompleteRequestType).toBe('chat');

    // Re-sending the same model id keeps 'chat'
    const sameModel = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: first.modelRowId },
    });
    expect(sameModel.json().autocompleteRequestType).toBe('chat');

    // Switching to model B resets autocompleteRequestType to 'auto'
    const changedModel = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { autocompleteModelId: second.modelRowId },
    });
    expect(changedModel.statusCode).toBe(200);
    expect(changedModel.json().autocompleteModelId).toBe(second.modelRowId);
    expect(changedModel.json().autocompleteRequestType).toBe('auto');
    expect(changedModel.json().autocompleteEffectiveMode).toBeNull();

    // Probe detects OmniRoute-like -> chat; editing provider baseUrl clears cache and re-probes as llama.cpp-like -> plain
    await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { warmup: true },
    });
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } }))
        .json().autocompleteEffectiveMode,
    ).toBe('chat');

    baseMode = 'llama';
    const editedProv = await t.app.inject({
      method: 'PATCH',
      url: `/api/planner/providers/${encodeURIComponent(second.providerId)}`,
      headers: { cookie: t.cookie },
      payload: { baseUrl: 'http://llama-new.fake/v1' },
    });
    expect(editedProv.statusCode).toBe(200);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } }))
        .json().autocompleteEffectiveMode,
    ).toBeNull();

    const afterEditWarm = await t.app.inject({
      method: 'POST',
      url: '/api/complete',
      headers: { cookie: t.cookie },
      payload: { warmup: true },
    });
    expect(afterEditWarm.json().wireMode).toBe('completions');
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } }))
        .json().autocompleteEffectiveMode,
    ).toBe('completions');

    // MCP refusal:
    // 1. Direct pam_ bearer token on PATCH /api/planner/settings -> 401
    const mcpIssued = t.context.mcpTokens.mint('admin-mcp', ['read', 'sessions', 'planner', 'admin']);
    const viaBearer = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { authorization: `Bearer ${mcpIssued.token}` },
      payload: { autocompleteRequestType: 'chat' },
    });
    expect(viaBearer.statusCode).toBe(401);

    // 2. rejectForbiddenConfigKeys refuses both autocompleteRequestType and autocompleteModelId
    expect(() =>
      rejectForbiddenConfigKeys({ autocompleteRequestType: 'chat' }, 'update_planner_settings'),
    ).toThrow(/autocompleteRequestType/);
    expect(() =>
      rejectForbiddenConfigKeys({ autocompleteModelId: first.modelRowId }, 'update_planner_settings'),
    ).toThrow(/autocompleteModelId/);

    // 3. In-process MCP tool `update_planner_settings` over `/mcp` refuses autocompleteRequestType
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
    const mcpSid = mcpInit.headers['mcp-session-id'];
    const mcpCall = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpIssued.token}`,
        accept: 'application/json, text/event-stream',
        ...(mcpSid ? { 'mcp-session-id': String(mcpSid) } : {}),
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'update_planner_settings',
          arguments: { patch: { autocompleteRequestType: 'chat' } },
        },
      },
    });
    expect(mcpCall.statusCode).toBe(200);
    expect(mcpCall.body).toContain('isError');
    expect(mcpCall.body).toContain('autocompleteRequestType');

    // 4. Both `provision_request` over `/mcp` and a direct in-process `request.mcpPrincipal`
    //    hitting PATCH /api/planner/settings are refused (403) without changing the stored setting.
    const provisionCall = await t.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpIssued.token}`,
        accept: 'application/json, text/event-stream',
        ...(mcpSid ? { 'mcp-session-id': String(mcpSid) } : {}),
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'provision_request',
          arguments: {
            method: 'PATCH',
            path: '/api/planner/settings',
            body: { autocompleteRequestType: 'chat' },
          },
        },
      },
    });
    expect(provisionCall.statusCode).toBe(200);
    expect(provisionCall.body).toContain('isError');
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/planner/settings', headers: { cookie: t.cookie } }))
        .json().autocompleteRequestType,
    ).toBe('auto');

    // Direct route-level guard: even if an in-process MCP principal bypasses the tool allowlist,
    // PATCH /api/planner/settings refuses autocompleteRequestType and autocompleteModelId with 403.
    const ws = makeWorkspace();
    const mcpDb = openDatabase(':memory:');
    const { app: mcpApp } = await buildApp({
      config: makeConfig({ POCKETAGENT_WORKSPACE_ROOTS: ws.root }),
      db: mcpDb,
      plannerWorkspacesRoot: path.join(ws.root, 'planner-workspaces'),
      plannerSkillsRoot: path.join(ws.root, 'planner-skills'),
      attachmentStagingDir: path.join(ws.root, 'attachment-staging'),
      browserOptions: { findExecutable: () => null },
      enableNotesSync: false,
      legacyProviderEnv: {},
      serveStatic: false,
    });
    mcpApp.addHook('preHandler', async (req) => {
      if (req.headers['x-test-mcp-principal'] === '1') {
        req.mcpPrincipal = { id: 'mcp-1', label: 'MCP', scopes: ['read', 'sessions', 'planner', 'admin'] };
      }
    });
    await mcpApp.ready();
    try {
      const mcpLogin = await mcpApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { token: TEST_TOKEN },
      });
      const mcpCookie = `${mcpLogin.cookies[0]!.name}=${mcpLogin.cookies[0]!.value}`;
      const refusedReqType = await mcpApp.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: { cookie: mcpCookie, 'x-test-mcp-principal': '1' },
        payload: { autocompleteRequestType: 'chat' },
      });
      expect(refusedReqType.statusCode).toBe(403);
      const refusedModelId = await mcpApp.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: { cookie: mcpCookie, 'x-test-mcp-principal': '1' },
        payload: { autocompleteModelId: null },
      });
      expect(refusedModelId.statusCode).toBe(403);
    } finally {
      await mcpApp.close();
      mcpDb.close();
      ws.cleanup();
    }
  });
});
