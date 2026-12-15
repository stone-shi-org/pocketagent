/**
 * PA-253: Native Google AI Studio (Gemini) REST API provider (`kind: 'gemini'`).
 *
 * Talks directly to `<baseUrl>/v1beta` (default `https://generativelanguage.googleapis.com`)
 * authenticating via the `x-goog-api-key` header (never a `?key=` query param):
 * - Chat / streaming: `POST <baseUrl>/v1beta/models/<model>:streamGenerateContent?alt=sse`
 * - Model discovery: paginated `GET <baseUrl>/v1beta/models` (following `nextPageToken`)
 * - Embedding test: `POST <baseUrl>/v1beta/models/<model>:embedContent`
 */

import {
  GEMINI_PROVIDER_DEFAULTS,
  type DiscoveredPlannerModel,
  type PlannerModelCapability,
} from '@pocketagent/protocol';
import { isContextOverflowMessage, isQuotaMessage, isRetryableStatus } from './llm-errors.js';
import {
  DEFAULT_LLM_RETRY_POLICY,
  PlannerLlmError,
  abortableSleep,
  type PlannerChatMessage,
  type PlannerLlmProvider,
  type PlannerLlmRetryPolicy,
  type PlannerLlmStreamEvent,
  type PlannerLlmStreamOptions,
  type PlannerLlmTestOptions,
  type PlannerLlmTestResult,
} from './llm-client.js';
import { buildGeminiLiveTokenRequest } from './gemini-live.js';
import {
  GeminiSseParser,
  buildGeminiContents,
  buildGeminiFunctionDeclarations,
  parseGeminiRetryResetInfo,
  type GeminiContent,
  type GeminiFunctionDeclaration,
} from './gemini-common.js';
import { deriveGeminiModelCapabilities } from './model-capabilities.js';

const MAX_MODEL_LIST_PAGES = 20;
const EMBED_TEST_TIMEOUT_MS = 10_000;
const EMBED_BATCH_TIMEOUT_MS = 30_000;
const GEMINI_BATCH_EMBED_MAX_REQUESTS = 100;
const LIVE_TOKEN_TEST_TIMEOUT_MS = 15_000;
const IMAGE_TEST_TIMEOUT_MS = 60_000;
const LIST_MODELS_TIMEOUT_MS = 15_000;

/**
 * Strips any leading `models/` prefix from a Gemini resource name so callers
 * can pass either `gemini-2.5-flash` or `models/gemini-2.5-flash`.
 */
export function stripGeminiModelPrefix(model: string): string {
  return model.trim().replace(/^models\//, '');
}

/**
 * Resolves a native Gemini `v1beta` endpoint URL from an operator-configured
 * `baseUrl` (default `https://generativelanguage.googleapis.com`).
 * Accepts base URLs with or without a trailing slash or `/v1beta` suffix so
 * custom mirrors/proxies work either way without doubling `/v1beta/v1beta`.
 */
export function geminiV1BetaUrl(baseUrl: string, pathSuffix: string): string {
  let base = (baseUrl.trim() || GEMINI_PROVIDER_DEFAULTS.baseUrl).replace(/\/+$/, '');
  if (base.endsWith('/v1beta')) {
    base = base.slice(0, -'/v1beta'.length);
  } else if (base.endsWith('/v1alpha')) {
    base = base.slice(0, -'/v1alpha'.length);
  }
  return `${base}/v1beta${pathSuffix}`;
}

export function geminiV1AlphaUrl(baseUrl: string, pathSuffix: string): string {
  let base = (baseUrl.trim() || GEMINI_PROVIDER_DEFAULTS.baseUrl).replace(/\/+$/, '');
  if (base.endsWith('/v1beta')) {
    base = base.slice(0, -'/v1beta'.length);
  } else if (base.endsWith('/v1alpha')) {
    base = base.slice(0, -'/v1alpha'.length);
  }
  return `${base}/v1alpha${pathSuffix}`;
}

export type GeminiEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high';

export function normalizeGeminiEffort(raw: string | null | undefined): GeminiEffortLevel | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'off' || lower === 'none') return 'none';
  if (lower === 'minimal') return 'minimal';
  if (lower === 'low') return 'low';
  if (lower === 'medium') return 'medium';
  if (lower === 'high' || lower === 'xhigh' || lower === 'max' || lower === 'ultra') return 'high';
  return null;
}

export function isGeminiThinkingModel(modelId: string): boolean {
  const lower = stripGeminiModelPrefix(modelId).toLowerCase();
  return (
    lower.includes('thinking') ||
    lower.startsWith('gemini-2.5-') ||
    /^gemini-[3-9](?:\b|[.-])/.test(lower)
  );
}

function isGemini3OrNewer(modelId: string): boolean {
  const lower = stripGeminiModelPrefix(modelId).toLowerCase();
  return /^gemini-[3-9](?:\b|[.-])/.test(lower);
}

const GEMINI_25_THINKING_BUDGETS: Readonly<Record<GeminiEffortLevel, number>> = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 24576,
};

export interface GeminiApiRequestBody {
  systemInstruction?: {
    parts: Array<{ text: string }>;
  };
  contents: GeminiContent[];
  tools?: Array<{
    functionDeclarations: GeminiFunctionDeclaration[];
  }>;
  toolConfig?: {
    functionCallingConfig: {
      mode: 'AUTO' | 'NONE';
    };
  };
  generationConfig?: Record<string, unknown>;
}

export interface BuiltGeminiApiRequest {
  body: GeminiApiRequestBody;
  toolNameMap: ReadonlyMap<string, string>;
}

/**
 * Converts Pocket Agent's OpenAI-shaped `PlannerChatMessage[]` and tool schemas
 * into a native Gemini REST API (`v1beta`) `GenerateContentRequest` body.
 *
 * Unlike `buildAntigravityGeminiRequest`, this sends the caller's system prompt
 * in native top-level `systemInstruction`, preserves exact model IDs without
 * Antigravity aliases, and omits `v1internal` envelopes.
 */
export function buildGeminiApiRequest(params: {
  model: string;
  messages: PlannerChatMessage[];
  tools?: unknown[];
  options?: PlannerLlmStreamOptions;
}): BuiltGeminiApiRequest {
  const bareModel = stripGeminiModelPrefix(params.model);
  const { functionDeclarations, toolNameMap, reverseToolNameMap } = buildGeminiFunctionDeclarations(
    params.tools,
  );
  const { systemChunks, contents } = buildGeminiContents({
    messages: params.messages,
    reverseToolNameMap,
  });

  if (contents.length === 0 || contents[0]!.role !== 'user') {
    contents.unshift({
      role: 'user',
      parts: [{ text: '.' }],
    });
  }

  for (const turn of contents) {
    if (turn.parts.length === 0) {
      turn.parts.push({ text: '.' });
    }
  }

  // Thinking models reject a conversation ending on a `model` turn without a thought block.
  if (
    contents.length > 1 &&
    contents[contents.length - 1]!.role === 'model' &&
    isGeminiThinkingModel(bareModel)
  ) {
    contents.pop();
  }

  const generationConfig: Record<string, unknown> = {};
  const maxOutputTokens =
    typeof params.options?.maxTokens === 'number' && params.options.maxTokens > 0
      ? params.options.maxTokens
      : undefined;
  if (maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = maxOutputTokens;
  }

  const normalizedEffort = normalizeGeminiEffort(params.options?.effort);
  const effectiveEffort: GeminiEffortLevel | null =
    params.options?.thinking === false ? 'none' : normalizedEffort;

  if (isGeminiThinkingModel(bareModel)) {
    const lowerModel = bareModel.toLowerCase();
    const isPro = /(?:^|-)pro(?:$|-)/.test(lowerModel);
    if (effectiveEffort !== null) {
      if (isGemini3OrNewer(bareModel)) {
        if (effectiveEffort === 'none') {
          generationConfig.thinkingConfig = {
            includeThoughts: false,
            thinkingLevel: isPro ? 'LOW' : 'MINIMAL',
          };
        } else {
          const level =
            effectiveEffort === 'minimal'
              ? isPro
                ? 'LOW'
                : 'MINIMAL'
              : effectiveEffort.toUpperCase();
          generationConfig.thinkingConfig = {
            includeThoughts: true,
            thinkingLevel: level,
          };
        }
      } else if (effectiveEffort === 'none') {
        // Gemini 2.5 Pro does not support disabling thinking via `thinkingBudget: 0`;
        // Flash / Flash-Lite do.
        if (isPro || lowerModel.includes('thinking')) {
          generationConfig.thinkingConfig = { includeThoughts: false };
        } else {
          generationConfig.thinkingConfig = {
            includeThoughts: false,
            thinkingBudget: 0,
          };
        }
      } else {
        const rawBudget = GEMINI_25_THINKING_BUDGETS[effectiveEffort] ?? 8192;
        const budget =
          maxOutputTokens !== undefined && maxOutputTokens > 2048
            ? Math.min(rawBudget, Math.max(1024, maxOutputTokens - 1024))
            : rawBudget;
        generationConfig.thinkingConfig = {
          includeThoughts: true,
          thinkingBudget: budget,
        };
      }
    } else if (params.options?.thinking === true) {
      generationConfig.thinkingConfig = { includeThoughts: true };
    }
  }

  const body: GeminiApiRequestBody = {
    ...(systemChunks.length > 0
      ? {
          systemInstruction: {
            parts: [{ text: systemChunks.join('\n\n') }],
          },
        }
      : {}),
    contents,
    ...(functionDeclarations.length > 0
      ? {
          tools: [{ functionDeclarations }],
          toolConfig: {
            functionCallingConfig: {
              mode: params.options?.forbidToolCalls ? 'NONE' : 'AUTO',
            },
          },
        }
      : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };

  return { body, toolNameMap };
}

/**
 * Formats an upstream Google AI Studio / Gemini REST API error response into a
 * clear operator-facing message without leaking keys.
 */
export function formatGeminiApiErrorMessage(
  status: number,
  bodyText: string,
  headers?: Headers,
): string {
  let rawMessage = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<
      string,
      unknown
    >;
    if (typeof err.message === 'string' && err.message.trim()) {
      rawMessage = err.message.trim();
    }
  } catch {
    // Keep raw text.
  }

  if (status === 429) {
    const { resetLabel } = parseGeminiRetryResetInfo(bodyText, headers);
    if (resetLabel && !rawMessage.toLowerCase().includes('retry')) {
      return `Gemini API rate limit / quota exhausted (429): ${rawMessage} (retry in ${resetLabel}).`;
    }
    return `Gemini API rate limit / quota exhausted (429): ${rawMessage || 'Too Many Requests'}`;
  }

  return `Gemini API error (${status}): ${rawMessage.slice(0, 500) || `HTTP ${status}`}`;
}

export interface GeminiApiPlannerProviderOptions {
  baseUrl: string;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
  retry?: Partial<PlannerLlmRetryPolicy>;
}

export class GeminiApiPlannerProvider implements PlannerLlmProvider {
  constructor(private readonly opts: GeminiApiPlannerProviderOptions) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.opts.apiKey ? { 'x-goog-api-key': this.opts.apiKey } : {}),
      ...extra,
    };
  }

  /**
   * Paginated `GET <baseUrl>/v1beta/models` authenticated via `x-goog-api-key`.
   * Returns ALL models (stripping the `models/` prefix) with derived capability
   * tags and token limits — never filtered down to chat-only models.
   */
  async listModelsDetailed(): Promise<DiscoveredPlannerModel[]> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const discovered: DiscoveredPlannerModel[] = [];
    const seenIds = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | null = null;

    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
      const query = pageToken
        ? `?pageSize=1000&pageToken=${encodeURIComponent(pageToken)}`
        : '?pageSize=1000';
      const url = geminiV1BetaUrl(this.opts.baseUrl, `/models${query}`);

      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'GET',
          headers: this.authHeaders({ accept: 'application/json' }),
          signal: AbortSignal.timeout(LIST_MODELS_TIMEOUT_MS),
        });
      } catch (err) {
        throw new PlannerLlmError(`Could not reach the Gemini API endpoint: ${(err as Error).message}`);
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new PlannerLlmError(formatGeminiApiErrorMessage(res.status, bodyText, res.headers), res.status);
      }

      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch (err) {
        throw new PlannerLlmError(
          `Gemini API /v1beta/models response was not valid JSON: ${(err as Error).message}`,
        );
      }

      const payload = parsed as {
        models?: unknown;
        nextPageToken?: unknown;
      };
      const items = Array.isArray(payload.models) ? payload.models : [];

      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const entry = rawItem as {
          name?: unknown;
          displayName?: unknown;
          supportedGenerationMethods?: unknown;
          inputTokenLimit?: unknown;
          outputTokenLimit?: unknown;
        };
        const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
        if (!rawName) continue;
        const id = stripGeminiModelPrefix(rawName);
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);

        const displayName =
          typeof entry.displayName === 'string' && entry.displayName.trim().length > 0
            ? entry.displayName.trim()
            : undefined;
        const methods = Array.isArray(entry.supportedGenerationMethods)
          ? entry.supportedGenerationMethods.filter((m): m is string => typeof m === 'string')
          : undefined;
        const capabilities = deriveGeminiModelCapabilities(methods, id);
        const contextWindow =
          typeof entry.inputTokenLimit === 'number' &&
          Number.isInteger(entry.inputTokenLimit) &&
          entry.inputTokenLimit > 0
            ? entry.inputTokenLimit
            : undefined;
        const maxOutputTokens =
          typeof entry.outputTokenLimit === 'number' &&
          Number.isInteger(entry.outputTokenLimit) &&
          entry.outputTokenLimit > 0
            ? entry.outputTokenLimit
            : undefined;

        discovered.push({
          id,
          ...(displayName !== undefined ? { displayName } : {}),
          capabilities,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        });
      }

      const nextToken =
        typeof payload.nextPageToken === 'string' && payload.nextPageToken.trim().length > 0
          ? payload.nextPageToken.trim()
          : null;
      if (!nextToken || seenPageTokens.has(nextToken)) {
        break;
      }
      seenPageTokens.add(nextToken);
      pageToken = nextToken;
    }

    return discovered;
  }

  async listModels(): Promise<string[]> {
    const models = await this.listModelsDetailed();
    return models.map((m) => m.id);
  }

  /**
   * Minimal single-input embedding call against `:embedContent`, used when
   * testing an embedding-only Gemini model from Settings.
   */
  async embedText(model: string, text: string, signal?: AbortSignal): Promise<{ embedding: number[] }> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const bareModel = stripGeminiModelPrefix(model);
    const url = geminiV1BetaUrl(
      this.opts.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:embedContent`,
    );

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: this.authHeaders({
          'content-type': 'application/json',
          accept: 'application/json',
        }),
        body: JSON.stringify({
          content: {
            parts: [{ text }],
          },
        }),
        signal: signal ?? AbortSignal.timeout(EMBED_TEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new PlannerLlmError(`Could not reach the Gemini embedding endpoint: ${(err as Error).message}`);
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new PlannerLlmError(formatGeminiApiErrorMessage(res.status, bodyText, res.headers), res.status);
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (err) {
      throw new PlannerLlmError(
        `Gemini embedding endpoint response was not valid JSON: ${(err as Error).message}`,
      );
    }

    const values = (parsed as { embedding?: { values?: unknown } })?.embedding?.values;
    if (!Array.isArray(values) || !values.every((v) => typeof v === 'number')) {
      throw new PlannerLlmError('Gemini embedding endpoint returned a malformed embedding.');
    }
    return { embedding: values as number[] };
  }

  /**
   * PA-306: Batch-capable native Gemini embeddings for Memory and Notes/Document
   * semantic search (`:embedContent` for single input, `:batchEmbedContents` for
   * multiple inputs, chunked to Google's 100-request batch cap).
   */
  async embed(
    model: string,
    input: string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ embeddings: number[][] }> {
    if (input.length === 0) {
      return { embeddings: [] };
    }
    const timeoutMs =
      typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : EMBED_BATCH_TIMEOUT_MS;
    const signal = opts?.signal ?? AbortSignal.timeout(timeoutMs);

    if (input.length === 1) {
      const { embedding } = await this.embedText(model, input[0]!, signal);
      return { embeddings: [embedding] };
    }

    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const bareModel = stripGeminiModelPrefix(model);
    const modelResource = `models/${bareModel}`;
    const url = geminiV1BetaUrl(
      this.opts.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:batchEmbedContents`,
    );

    const allEmbeddings: number[][] = [];
    for (let offset = 0; offset < input.length; offset += GEMINI_BATCH_EMBED_MAX_REQUESTS) {
      const slice = input.slice(offset, offset + GEMINI_BATCH_EMBED_MAX_REQUESTS);
      const sliceSignal = opts?.signal ?? AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: this.authHeaders({
            'content-type': 'application/json',
            accept: 'application/json',
          }),
          body: JSON.stringify({
            requests: slice.map((text) => ({
              model: modelResource,
              content: {
                parts: [{ text }],
              },
            })),
          }),
          signal: sliceSignal,
        });
      } catch (err) {
        throw new PlannerLlmError(`Could not reach the Gemini batch embedding endpoint: ${(err as Error).message}`);
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new PlannerLlmError(formatGeminiApiErrorMessage(res.status, bodyText, res.headers), res.status);
      }

      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch (err) {
        throw new PlannerLlmError(
          `Gemini batch embedding endpoint response was not valid JSON: ${(err as Error).message}`,
        );
      }

      const rawEmbeddings = (parsed as { embeddings?: unknown })?.embeddings;
      if (!Array.isArray(rawEmbeddings)) {
        throw new PlannerLlmError('Gemini batch embedding endpoint response had no "embeddings" array.');
      }
      if (rawEmbeddings.length !== slice.length) {
        throw new PlannerLlmError(
          `Gemini batch embedding endpoint returned ${rawEmbeddings.length} embeddings for ${slice.length} inputs.`,
        );
      }
      for (const entry of rawEmbeddings) {
        const values = (entry as { values?: unknown } | null)?.values;
        if (!Array.isArray(values) || !values.every((v) => typeof v === 'number')) {
          throw new PlannerLlmError('Gemini batch embedding endpoint returned a malformed embedding.');
        }
        allEmbeddings.push(values as number[]);
      }
    }

    return { embeddings: allEmbeddings };
  }

  /**
   * Minimal single-image generation call used when testing an `image`-only
   * Gemini model (Imagen via `:predict`, or Nano Banana / Gemini Flash Image
   * via `:generateContent` with `responseModalities: ['IMAGE']`) from Settings.
   */
  async generateTestImage(
    model: string,
    signal?: AbortSignal,
  ): Promise<{ mimeType: string; byteLength: number }> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const bareModel = stripGeminiModelPrefix(model);
    const isImagen = /\bimagen/i.test(bareModel) || bareModel.toLowerCase().includes('imagen');
    const prompt = 'A small solid blue circle on a plain white background.';

    if (isImagen) {
      const url = geminiV1BetaUrl(
        this.opts.baseUrl,
        `/models/${encodeURIComponent(bareModel)}:predict`,
      );
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: this.authHeaders({
            'content-type': 'application/json',
            accept: 'application/json',
          }),
          body: JSON.stringify({
            instances: [{ prompt }],
            parameters: {
              sampleCount: 1,
              outputOptions: { mimeType: 'image/png' },
            },
          }),
          signal: signal ?? AbortSignal.timeout(IMAGE_TEST_TIMEOUT_MS),
        });
      } catch (err) {
        throw new PlannerLlmError(`Could not reach the Gemini Imagen endpoint: ${(err as Error).message}`);
      }
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new PlannerLlmError(formatGeminiApiErrorMessage(res.status, bodyText, res.headers), res.status);
      }
      const parsed = (await res.json()) as {
        predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
      };
      const pred = parsed.predictions?.[0];
      if (!pred?.bytesBase64Encoded) {
        throw new PlannerLlmError('Gemini Imagen endpoint returned no image data.');
      }
      return {
        mimeType: pred.mimeType || 'image/png',
        byteLength: Buffer.from(pred.bytesBase64Encoded, 'base64').byteLength,
      };
    }

    const url = geminiV1BetaUrl(
      this.opts.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:generateContent`,
    );
    const callGenerateContent = async (modalities: string[]): Promise<Response> => {
      try {
        return await fetchImpl(url, {
          method: 'POST',
          headers: this.authHeaders({
            'content-type': 'application/json',
            accept: 'application/json',
          }),
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { responseModalities: modalities },
          }),
          signal: signal ?? AbortSignal.timeout(IMAGE_TEST_TIMEOUT_MS),
        });
      } catch (err) {
        throw new PlannerLlmError(`Could not reach the Gemini image endpoint: ${(err as Error).message}`);
      }
    };

    let res = await callGenerateContent(['IMAGE']);
    // Some Gemini image-generation preview models require both TEXT and IMAGE modalities.
    if (res.status === 400) {
      const retryRes = await callGenerateContent(['TEXT', 'IMAGE']);
      if (retryRes.ok) {
        res = retryRes;
      }
    }
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new PlannerLlmError(formatGeminiApiErrorMessage(res.status, bodyText, res.headers), res.status);
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (err) {
      throw new PlannerLlmError(
        `Gemini image endpoint response was not valid JSON: ${(err as Error).message}`,
      );
    }

    const candidates = (parsed as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { data?: string; mimeType?: string };
            inline_data?: { data?: string; mime_type?: string };
          }>;
        };
      }>;
    }).candidates;
    const parts = candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      const data = part.inlineData?.data ?? part.inline_data?.data;
      if (data) {
        const mimeType = part.inlineData?.mimeType ?? part.inline_data?.mime_type ?? 'image/png';
        return {
          mimeType,
          byteLength: Buffer.from(data, 'base64').byteLength,
        };
      }
    }

    throw new PlannerLlmError('Gemini image model returned no inline image data.');
  }

  /**
   * PA-305: Verifies a `live`-tagged Gemini model by minting a single-use
   * ephemeral token against `POST <baseUrl>/v1alpha/auth_tokens` (the exact
   * pre-flight step Gemini Live uses before opening its WebSocket).
   */
  async testLiveModel(model: string, signal?: AbortSignal): Promise<{ tokenName: string }> {
    if (!this.opts.apiKey || !this.opts.apiKey.trim()) {
      throw new PlannerLlmError('Gemini API key is required to verify Gemini Live ephemeral token minting.');
    }
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const bareModel = stripGeminiModelPrefix(model);
    const url = geminiV1AlphaUrl(this.opts.baseUrl, '/auth_tokens');
    const body = buildGeminiLiveTokenRequest({
      model: bareModel,
      voice: null,
      systemInstruction: 'Connection test.',
      functionDeclarations: [],
      now: Date.now(),
    });

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: this.authHeaders({
          'content-type': 'application/json',
          accept: 'application/json',
        }),
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(LIVE_TOKEN_TEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new PlannerLlmError(`Could not reach the Gemini Live token endpoint: ${(err as Error).message}`);
    }

    const bodyText = await res.text().catch(() => '');
    if (!res.ok) {
      throw new PlannerLlmError(formatGeminiApiErrorMessage(res.status, bodyText, res.headers), res.status);
    }

    let name: unknown;
    try {
      name = (JSON.parse(bodyText) as { name?: unknown })?.name;
    } catch {
      name = undefined;
    }
    if (typeof name !== 'string' || !name.startsWith('auth_tokens/')) {
      throw new PlannerLlmError('Gemini Live token endpoint answered without an ephemeral token.');
    }
    return { tokenName: name };
  }

  async test(
    model: string,
    opts?: PlannerLlmTestOptions,
  ): Promise<PlannerLlmTestResult> {
    const startedAt = Date.now();
    const explicitCaps: readonly PlannerModelCapability[] | null = opts?.capabilities ?? null;

    if (explicitCaps !== null && !explicitCaps.includes('chat')) {
      if (explicitCaps.includes('embedding')) {
        try {
          const { embedding } = await this.embedText(model, 'ok');
          return {
            ok: true,
            message: `Received a ${embedding.length}-dimension embedding.`,
            latencyMs: Date.now() - startedAt,
          };
        } catch (err) {
          const message = err instanceof PlannerLlmError ? err.message : (err as Error).message;
          return { ok: false, message, latencyMs: Date.now() - startedAt };
        }
      }
      if (explicitCaps.includes('image')) {
        try {
          const { mimeType, byteLength } = await this.generateTestImage(model);
          const kb = Math.max(1, Math.round(byteLength / 1024));
          return {
            ok: true,
            message: `Generated test image (${mimeType}, ${kb} KB).`,
            latencyMs: Date.now() - startedAt,
          };
        } catch (err) {
          const message = err instanceof PlannerLlmError ? err.message : (err as Error).message;
          return { ok: false, message, latencyMs: Date.now() - startedAt };
        }
      }
      if (explicitCaps.includes('live')) {
        try {
          await this.testLiveModel(model);
          return {
            ok: true,
            message: 'Verified Gemini Live ephemeral token minting.',
            latencyMs: Date.now() - startedAt,
          };
        } catch (err) {
          const message = err instanceof PlannerLlmError ? err.message : (err as Error).message;
          return { ok: false, message, latencyMs: Date.now() - startedAt };
        }
      }
      const label = explicitCaps.length > 0 ? explicitCaps.join(', ') : 'non-chat';
      return {
        ok: false,
        message: `Models tagged as ${label} cannot be tested over chat, embedding, image, or live endpoints.`,
        latencyMs: 0,
      };
    }

    try {
      let content: string | null = null;
      for await (const chunk of this.streamComplete(
        model,
        [{ role: 'user', content: 'Reply with exactly one word: ok' }],
        undefined,
        undefined,
        { maxTokens: 256, thinking: false, effort: 'none' },
      )) {
        if (chunk.type === 'done') content = chunk.content;
      }
      return {
        ok: true,
        message: content ? content.trim().slice(0, 200) : '(empty reply)',
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      const message = err instanceof PlannerLlmError ? err.message : (err as Error).message;
      return { ok: false, message, latencyMs: Date.now() - startedAt };
    }
  }

  async *streamComplete(
    model: string,
    messages: PlannerChatMessage[],
    tools?: unknown[],
    signal?: AbortSignal,
    options?: PlannerLlmStreamOptions,
  ): AsyncGenerator<PlannerLlmStreamEvent> {
    const policy = { ...DEFAULT_LLM_RETRY_POLICY, ...this.opts.retry };
    for (let attempt = 0; ; attempt += 1) {
      let streamedAnything = false;
      try {
        for await (const event of this.streamOnce(model, messages, tools, signal, options)) {
          if (event.type !== 'done') streamedAnything = true;
          yield event;
        }
        return;
      } catch (err) {
        if (signal?.aborted) throw err;
        const error = err instanceof PlannerLlmError ? err : new PlannerLlmError((err as Error).message);
        if (streamedAnything || !error.retryable || attempt >= policy.maxRetries) throw error;
        let delayMs: number;
        if (error.retryAfterMs !== null) {
          if (error.retryAfterMs > policy.maxDelayMs) throw error;
          delayMs = error.retryAfterMs;
        } else {
          delayMs = Math.min(policy.baseDelayMs * 2 ** attempt, policy.maxDelayMs) * (1 - Math.random() * 0.25);
        }
        delayMs = Math.round(delayMs);
        yield {
          type: 'retry',
          attempt: attempt + 1,
          maxRetries: policy.maxRetries,
          delayMs,
          reason: error.message,
        };
        await abortableSleep(delayMs, signal);
      }
    }
  }

  private async *streamOnce(
    model: string,
    messages: PlannerChatMessage[],
    tools: unknown[] | undefined,
    externalSignal: AbortSignal | undefined,
    options: PlannerLlmStreamOptions | undefined,
  ): AsyncGenerator<PlannerLlmStreamEvent> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const bareModel = stripGeminiModelPrefix(model);
    const url = geminiV1BetaUrl(
      this.opts.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:streamGenerateContent?alt=sse`,
    );

    const { body, toolNameMap } = buildGeminiApiRequest({
      model: bareModel,
      messages,
      tools,
      options,
    });

    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const idleMs = options?.idleTimeoutMs ?? 0;
    let idledOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = (): void => {
      if (idleMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idledOut = true;
        controller.abort();
      }, idleMs);
    };
    const idleError = (): PlannerLlmError =>
      new PlannerLlmError(`Gemini API sent nothing for ${Math.round(idleMs / 1000)}s.`, undefined, {
        retryable: true,
      });

    try {
      armIdle();
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: this.authHeaders({
            'content-type': 'application/json',
            accept: 'text/event-stream',
          }),
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (idledOut) throw idleError();
        throw new PlannerLlmError(`Could not reach the Gemini API endpoint: ${(err as Error).message}`, undefined, {
          retryable: !controller.signal.aborted,
        });
      }
      armIdle();

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const msg = formatGeminiApiErrorMessage(res.status, bodyText, res.headers);
        const { retryAfterMs } = parseGeminiRetryResetInfo(bodyText, res.headers);
        if (isContextOverflowMessage(bodyText)) {
          throw new PlannerLlmError(msg, res.status, { contextOverflow: true });
        }
        if (isQuotaMessage(bodyText)) {
          throw new PlannerLlmError(msg, res.status, { retryable: false, retryAfterMs });
        }
        throw new PlannerLlmError(msg, res.status, {
          retryable: isRetryableStatus(res.status),
          retryAfterMs,
        });
      }

      const reader = res.body?.getReader();
      if (!reader) {
        throw new PlannerLlmError('Gemini API returned no readable stream body.');
      }

      const decoder = new TextDecoder();
      const parser = new GeminiSseParser(toolNameMap, (status, errBody) =>
        formatGeminiApiErrorMessage(status, errBody),
      );
      try {
        while (true) {
          let readResult: { done: boolean; value?: Uint8Array };
          try {
            readResult = await reader.read();
          } catch (err) {
            if (idledOut) throw idleError();
            if (controller.signal.aborted) {
              throw new PlannerLlmError('Aborted.');
            }
            throw new PlannerLlmError(`Gemini API stream read failed: ${(err as Error).message}`, undefined, {
              retryable: true,
            });
          }
          if (readResult.done) break;
          armIdle();
          if (readResult.value) {
            const chunk = decoder.decode(readResult.value, { stream: true });
            const events = parser.feed(chunk);
            for (const ev of events) {
              yield ev;
            }
          }
        }
        const tail = decoder.decode();
        if (tail) {
          for (const ev of parser.feed(tail)) {
            yield ev;
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (!parser.hasSeenChunk) {
        throw new PlannerLlmError('Gemini API closed the stream without sending any chunks.', undefined, {
          retryable: true,
        });
      }

      const completion = parser.finish();
      yield { type: 'done', ...completion };
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
