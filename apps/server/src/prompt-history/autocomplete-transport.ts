import type { FastifyBaseLogger } from 'fastify';
import {
  isSubscriptionProviderKind,
  type AutocompleteDetectionReason,
  type AutocompleteEffectiveMode,
  type AutocompleteRequestType,
  type PromptCompletionWireMode,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import {
  decryptPlannerProviderSecret,
  readPlannerModelById,
  readPlannerProvider,
  readPlannerSettings,
  writePlannerAutocompleteModelLatencyMs,
  type PlannerSettingsSnapshot,
} from '../planner/store.js';
import { geminiV1BetaUrl, stripGeminiModelPrefix } from '../planner/gemini-api.js';
import { parseGeminiUsageMetadata } from '../planner/gemini-common.js';
import { parseUsage, type PlannerLlmUsage } from '../planner/llm-client.js';

const PROBE_MAX_TOKENS = 8;
const DEFAULT_COMPLETION_TIMEOUT_MS = 5_000;
const DEFAULT_WARMUP_TIMEOUT_MS = 10_000;
const FAILURE_LOG_COOLDOWN_MS = 60_000;
const WIRE_CACHE_TTL_MS = 30 * 60_000;
const DEFAULT_STOP_SEQUENCES: readonly string[] = ['\n', '\r'];

/**
 * PA-245: Short fixed plain-completion probe prompt.
 *
 * Kept intentionally tiny (~2-3 tokens on standard BPE/SPM tokenizers) so a
 * gateway that wraps `/v1/completions` into a chat template (e.g. OmniRoute,
 * measured 31 prompt tokens vs 2 direct on llama.cpp) stands out unambiguously
 * in `usage.prompt_tokens`. Uses `PROBE_MAX_TOKENS` (8) rather than 1 so an
 * assistant-style reply ("I'm sorry...", "Sure!...") is also visible when
 * `usage` is omitted.
 */
export const AUTOCOMPLETE_PROBE_PROMPT = 'commit and ';
export const PROBE_TOKEN_RATIO_THRESHOLD = 3;
export const PROBE_TOKEN_CONSTANT_SLACK = 8;

/**
 * PA-245: Patterns matching assistant-style conversational replies returned by
 * gateways that rewrite plain `/v1/completions` requests into chat messages.
 *
 * Lowercase mid-sentence continuations like `"sure all tests pass"` or
 * `"here is where it fails"` deliberately do NOT match; conversational
 * preambles (`"I'm sorry..."`, `"Sure!..."`, `"Here's..."`, `"I can..."`, ...)
 * do.
 */
const ASSISTANT_REPLY_PATTERNS: readonly RegExp[] = [
  /^(?:i['’]m|i am)\s+(?:sorry|afraid|unable|not sure|happy to|glad to)\b/i,
  /^sorry\s*[!,.:]/i,
  /^(?:i\s+apologize|apologies\s*[!,.:]|unfortunately\s*,)/i,
  /^(?:i\s+cannot|i\s+can['’]t|i\s+don['’]t\s+have|i\s+do\s+not\s+have)\b/i,
  /^I\s+can\b/,
  /^I(?:'d|’d|\s+would)\s+(?:be\s+(?:happy|glad)|need|recommend|suggest)\b/,
  /^(?:Sure|Certainly|Absolutely|Of course)(?:\b|[!,.:])/,
  /^(?:sure|certainly|absolutely|of course)\s*[!,.:]/i,
  /^Here(?:'s|’s|\s+is|\s+are)\b/,
  /^Based\s+on\s+(?:the\s+(?:context|conversation|chat|history|previous|above|recent|provided)|your\s+(?:context|conversation|history|previous|recent|last))\b/i,
  /^(?:According\s+to|Given)\s+the\s+(?:context|conversation|chat|history|previous|above|provided)\b/i,
  /^(?:The\s+)?(?:next\s+user\s+prompt|continuation|completion)\s*(?:could\s+be|might\s+be|would\s+be|is|:)/i,
  /^(?:As an AI|How can I (?:help|assist)|Hello\s*[!,]|Hi(?:\s+there)?\s*[!,])/i,
  /^(?:Please provide|Could you (?:please\s+)?(?:provide|clarify|share|specify))\b/,
  /^(?:It (?:looks|seems) like (?:you|your))\b/,
];

type AutoDetectionReason = Exclude<AutocompleteDetectionReason, 'manual'>;

interface AutoProbeResult {
  mode: PromptCompletionWireMode;
  reason: AutoDetectionReason;
  updatedAt: number;
}

type GeminiThinkingMode = 'budget_zero' | 'level_minimal' | 'omit';

interface EndpointParamFlags {
  sendCachePrompt: boolean;
  sendReasoningEffort: boolean;
  geminiThinkingMode: GeminiThinkingMode;
  updatedAt: number;
}

type ProbeOutcome =
  | {
      ok: true;
      mode: PromptCompletionWireMode;
      reason: AutoDetectionReason;
      latencyMs: number;
    }
  | {
      ok: false;
      status?: number;
      errorCode?: string;
    };

interface InFlightProbe {
  promise: Promise<ProbeOutcome>;
  controller: AbortController;
  waiters: Set<symbol>;
}

/** Estimates a generous token count for a short plain-completion probe prompt. */
export function estimatePromptTokens(prompt: string): number {
  const trimmed = prompt.trim();
  if (!trimmed) return 1;
  const words = trimmed.split(/\s+/).length;
  const byChars = Math.ceil(prompt.length / 4);
  return Math.max(words, byChars, 1);
}

/**
 * PA-245: Returns true when `usage.prompt_tokens` is far above what `prompt`
 * alone can account for (> 3x expected + small constant), indicating the
 * gateway wrapped the plain prompt in a chat template.
 */
export function isPromptTokensSuspiciouslyHigh(
  prompt: string,
  reportedPromptTokens: number | null | undefined,
): boolean {
  if (
    typeof reportedPromptTokens !== 'number' ||
    !Number.isFinite(reportedPromptTokens) ||
    reportedPromptTokens <= 0
  ) {
    return false;
  }
  const expected = estimatePromptTokens(prompt);
  const threshold = expected * PROBE_TOKEN_RATIO_THRESHOLD + PROBE_TOKEN_CONSTANT_SLACK;
  return reportedPromptTokens > threshold;
}

/**
 * PA-245: Returns true when a plain-completion response opens like a chat
 * assistant ("I'm sorry...", "Sure!...", "Here's...", "I can...") rather than
 * continuing the partial text.
 */
export function isAssistantStyleReply(rawAnswer: string): boolean {
  if (!rawAnswer) return false;
  const cleaned = rawAnswer
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trimStart()
    .replace(/^["'`]+/, '')
    .trimStart();
  if (!cleaned) return false;
  const newlineIdx = cleaned.search(/[\r\n]/);
  const firstLine = newlineIdx === -1 ? cleaned : cleaned.slice(0, newlineIdx);
  if (!firstLine) return false;
  return ASSISTANT_REPLY_PATTERNS.some((pattern) => pattern.test(firstLine));
}

function joinUrl(base: string, suffix: string): string {
  return base.replace(/\/+$/, '') + suffix;
}

function classifyNetworkError(err: unknown): string {
  if (!err || typeof err !== 'object') return 'unknown';
  const e = err as { name?: string; code?: string; cause?: { code?: string } };
  if (e.name === 'AbortError') return 'aborted';
  if (typeof e.code === 'string' && e.code) return e.code;
  if (typeof e.cause?.code === 'string' && e.cause.code) return e.cause.code;
  return e.name || 'network_error';
}

function isCachePromptRejection(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /cache_prompt|additional properties|extra inputs|unrecognized|unknown field/i.test(bodyText);
}

/**
 * PA-245: Why a plain-completion attempt fell back to chat. A 200 whose body
 * is not OpenAI-shaped (`missing_choices` / `invalid_json`) is not "the endpoint
 * lacks completions": it is usually a base URL missing `/v1`, where llama.cpp
 * answers its own native `/completions` route with `{ content }`. Naming it
 * separately keeps the Settings card from sending the operator the wrong way.
 */
function completionsFallbackReason(res: { errorCode?: string }): 'unsupported_endpoint' | 'unrecognized_response' {
  return res.errorCode === 'missing_choices' || res.errorCode === 'invalid_json'
    ? 'unrecognized_response'
    : 'unsupported_endpoint';
}

function isCompletionsUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501 || status === 400 || status === 422;
}

function readUsageFromJson(json: unknown): PlannerLlmUsage | null {
  if (!json || typeof json !== 'object') return null;
  const raw = (json as { usage?: unknown }).usage;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : null;
  // Require at least one finite non-negative token counter so an empty `{}`
  // or `{ prompt_tokens: null }` placeholder does not bump `usage_requests`.
  const hasAnyTokenField = [
    u.prompt_tokens,
    u.input_tokens,
    u.completion_tokens,
    u.output_tokens,
    u.cache_read_input_tokens,
    u.cache_creation_input_tokens,
    details?.cached_tokens,
    details?.cache_write_tokens,
  ].some((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (!hasAnyTokenField) return null;
  return parseUsage(raw);
}

function addNullableTokens(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const hasA = a !== null && a !== undefined;
  const hasB = b !== null && b !== undefined;
  if (!hasA && !hasB) return null;
  return (hasA ? a : 0) + (hasB ? b : 0);
}

function sumUsage(a: PlannerLlmUsage | null, b: PlannerLlmUsage | null): PlannerLlmUsage | null {
  if (!a) return b;
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cacheReadTokens: addNullableTokens(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: addNullableTokens(a.cacheWriteTokens, b.cacheWriteTokens),
  };
}

export type ResolvedAutocompleteModel = NonNullable<ReturnType<typeof readPlannerModelById>>;
export type ResolvedAutocompleteProvider = NonNullable<ReturnType<typeof readPlannerProvider>>;

export interface ResolvedAutocompleteTarget {
  settings: PlannerSettingsSnapshot;
  model: ResolvedAutocompleteModel;
  provider: ResolvedAutocompleteProvider;
  apiKey: string | null;
  requestType: AutocompleteRequestType;
}

export type ResolveAutocompleteTargetResult =
  | ({ ok: true } & ResolvedAutocompleteTarget)
  | { ok: false; reason: 'unconfigured'; settings: PlannerSettingsSnapshot }
  | {
      ok: false;
      reason: 'secret_unreadable';
      settings: PlannerSettingsSnapshot;
      model: ResolvedAutocompleteModel;
      provider: ResolvedAutocompleteProvider;
      wireMode: PromptCompletionWireMode;
    };

export interface AutocompleteEffectiveStatus {
  effectiveMode: AutocompleteEffectiveMode | null;
  detectionReason: AutocompleteDetectionReason | null;
}

export interface AutocompleteTransportOptions {
  db: Db;
  encKey?: Buffer;
  fetchImpl?: typeof fetch;
  logger: FastifyBaseLogger;
  completionTimeoutMs?: number;
  warmupTimeoutMs?: number;
}

export interface AutocompleteGenerateInput {
  /** Plain prompt sent to `/v1/completions`. */
  plainPrompt: string;
  /** System instruction for `/v1/chat/completions` and native Gemini `:generateContent`. */
  systemPrompt: string;
  /** User message content for `/v1/chat/completions` and native Gemini `:generateContent`. */
  chatUserPrompt: string;
  /** Max output tokens for OpenAI-compatible endpoints. */
  maxTokens: number;
  /**
   * Explicit Gemini `maxOutputTokens` override per thinking mode.
   * Defaults to prompt-bar budgets (`budgetZero`: 1/16, `withThinkingHeadroom`: 32/128).
   */
  geminiMaxOutputTokens?: {
    budgetZero: number;
    withThinkingHeadroom: number;
  };
  /** Stop sequences (defaults to `['\n', '\r']`). */
  stop?: readonly string[];
  /** Sampling temperature (defaults to `0`). */
  temperature?: number;
  /** True for lightweight focus warm-up calls. */
  isWarmup: boolean;
  /** Caller-supplied abort signal, propagated to upstream fetches and probes. */
  signal?: AbortSignal;
  /** Pre-resolved target from `resolveTarget()` so callers need not re-read/decrypt twice. */
  target?: ResolvedAutocompleteTarget;
  /**
   * PA-308: Invoked once inside a deduplicated auto-probe flight when the probe
   * returns an HTTP 200 payload, so concurrent callers sharing the probe never
   * double-count probe tokens.
   */
  onProbeResult?: (probe: {
    wireMode: 'completions';
    latencyMs: number;
    usage: PlannerLlmUsage | null;
  }) => void;
}

export type AutocompleteGenerateResult =
  | {
      ok: true;
      text: string;
      latencyMs: number;
      wireMode: PromptCompletionWireMode;
      model: ResolvedAutocompleteModel;
      /** PA-308: Normalized upstream token usage (summed across auto-mode retry calls). */
      usage: PlannerLlmUsage | null;
      /** PA-308: Number of upstream calls that returned a usage payload (0, 1, or 2). */
      usageRequests: number;
      /** True when a warm-up call completed during the initial plain-completion probe. */
      warmupProbeOnly?: boolean;
    }
  | {
      ok: false;
      reason: 'aborted' | 'unconfigured' | 'secret_unreadable' | 'timeout' | 'error';
      model: ResolvedAutocompleteModel | null;
      wireMode: PromptCompletionWireMode | null;
      latencyMs: number | null;
      /** PA-308: Partial usage from an earlier upstream call before a retry failed. */
      usage?: PlannerLlmUsage | null;
      usageRequests?: number;
      status?: number;
      errorCode?: string;
    };

/**
 * PA-311 (extracted from PA-244 / PA-245 / PA-253): Domain-agnostic LLM
 * transport shared by prompt-bar autocomplete (`POST /api/complete`) and Notes
 * inline autocomplete (`POST /api/notes/vaults/:id/complete`).
 *
 * Security & privacy invariants:
 * - Resolves `autocompleteModelId` from `planner_models` + `planner_providers`
 *   server-side; browsers never see provider keys or upstream URLs.
 * - Refuses subscription OAuth providers (`claude-oauth`, `codex-oauth`,
 *   `antigravity-oauth`, `gemini-oauth`).
 * - Shares wire-mode auto-probe caching and optional-param rejection flags
 *   (`cache_prompt`, `reasoning_effort`, Gemini `thinkingConfig`) across
 *   callers so switching surfaces never duplicates probes.
 * - NEVER logs prompt text, note text, completions, response bodies, or keys;
 *   failure-burst warnings carry ids, wireMode, status, and errorCode only.
 * - Never touches prompt history or note storage.
 */
export class AutocompleteTransport {
  private readonly autoProbeCache = new Map<string, AutoProbeResult>();
  private readonly paramFlagsCache = new Map<string, EndpointParamFlags>();
  private readonly inFlightProbes = new Map<string, InFlightProbe>();
  private readonly testLatencyCache = new Map<string, number>();
  private inFailureBurst = false;
  private lastFailureLogAt = 0;

  constructor(private readonly opts: AutocompleteTransportOptions) {}

  /**
   * Called after `POST /api/planner/models/:id/test` succeeds so the
   * Autocomplete model settings card displays the measured latency right away.
   */
  recordTestLatency(modelRowId: string, latencyMs: number): void {
    const rounded = Math.max(0, Math.round(latencyMs));
    this.testLatencyCache.set(modelRowId, rounded);
    const settings = readPlannerSettings(this.opts.db);
    if (settings.autocompleteModelId === modelRowId) {
      writePlannerAutocompleteModelLatencyMs(this.opts.db, rounded);
    }
  }

  /**
   * Called when `autocompleteModelId` changes in settings. Clears cached auto
   * probe results, resets failure-burst throttling, and seeds latency if this
   * model was already tested.
   */
  onAutocompleteModelChanged(modelRowId: string | null): void {
    this.inFailureBurst = false;
    this.lastFailureLogAt = 0;
    this.autoProbeCache.clear();
    if (modelRowId) {
      const cached = this.testLatencyCache.get(modelRowId);
      if (cached !== undefined) {
        writePlannerAutocompleteModelLatencyMs(this.opts.db, cached);
      }
    }
  }

  /**
   * Called when `autocompleteRequestType` is changed in settings. Keeps cached
   * probe results intact while clearing failure-burst suppression.
   */
  onAutocompleteRequestTypeChanged(_requestType: AutocompleteRequestType): void {
    this.inFailureBurst = false;
    this.lastFailureLogAt = 0;
  }

  /** Clears cached probe results and optional-param flags for a provider. */
  invalidateProvider(providerId: string): void {
    const prefix = `${providerId}|`;
    for (const key of this.autoProbeCache.keys()) {
      if (key.startsWith(prefix)) this.autoProbeCache.delete(key);
    }
    for (const key of this.paramFlagsCache.keys()) {
      if (key.startsWith(prefix)) this.paramFlagsCache.delete(key);
    }
  }

  /** Clears all cached probe results and optional-param flags. */
  invalidateAll(): void {
    this.autoProbeCache.clear();
    this.paramFlagsCache.clear();
  }

  /**
   * Resolves the currently configured `autocompleteModelId`, rejecting missing
   * rows, missing base URLs, and subscription OAuth providers, and decrypting
   * the provider secret (throttling failure logs on decryption errors).
   */
  resolveTarget(existingSettings?: PlannerSettingsSnapshot): ResolveAutocompleteTargetResult {
    const settings = existingSettings ?? readPlannerSettings(this.opts.db);
    const configuredId = settings.autocompleteModelId;
    if (!configuredId) {
      return { ok: false, reason: 'unconfigured', settings };
    }
    const model = readPlannerModelById(this.opts.db, configuredId);
    if (!model) {
      return { ok: false, reason: 'unconfigured', settings };
    }
    const provider = readPlannerProvider(this.opts.db, model.providerId);
    if (!provider || !provider.baseUrl || isSubscriptionProviderKind(provider.kind)) {
      return { ok: false, reason: 'unconfigured', settings };
    }
    const requestType = settings.autocompleteRequestType;
    const { apiKey, error: secretError } = decryptPlannerProviderSecret(provider, this.opts.encKey);
    if (secretError !== null) {
      const wireMode: PromptCompletionWireMode =
        provider.kind === 'gemini'
          ? 'gemini'
          : requestType === 'chat'
            ? 'chat-completions'
            : 'completions';
      this.logFailureBurst({
        providerId: provider.id,
        modelId: model.modelId,
        wireMode,
        errorCode: 'secret_unreadable',
      });
      return { ok: false, reason: 'secret_unreadable', settings, model, provider, wireMode };
    }
    return { ok: true, settings, model, provider, apiKey, requestType };
  }

  /**
   * PA-245: Returns the currently active wire mode and why it was chosen for
   * the Settings card.
   */
  getEffectiveStatus(): AutocompleteEffectiveStatus {
    const settings = readPlannerSettings(this.opts.db);
    const configuredId = settings.autocompleteModelId;
    if (!configuredId) {
      return { effectiveMode: null, detectionReason: null };
    }
    const model = readPlannerModelById(this.opts.db, configuredId);
    if (!model) {
      return { effectiveMode: null, detectionReason: null };
    }
    const provider = readPlannerProvider(this.opts.db, model.providerId);
    if (!provider || !provider.baseUrl || isSubscriptionProviderKind(provider.kind)) {
      return { effectiveMode: null, detectionReason: null };
    }
    if (provider.kind === 'gemini') {
      return { effectiveMode: 'gemini', detectionReason: null };
    }
    if (settings.autocompleteRequestType === 'completions') {
      return { effectiveMode: 'completions', detectionReason: 'manual' };
    }
    if (settings.autocompleteRequestType === 'chat') {
      return { effectiveMode: 'chat', detectionReason: 'manual' };
    }
    const cacheKey = this.wireKey(provider.id, provider.baseUrl, model.modelId);
    const cached = this.getAutoProbe(cacheKey);
    if (!cached) {
      return { effectiveMode: null, detectionReason: null };
    }
    return {
      effectiveMode: cached.mode === 'completions' ? 'completions' : 'chat',
      detectionReason: cached.reason,
    };
  }

  private wireKey(providerId: string, baseUrl: string, modelId: string): string {
    return `${providerId}|${baseUrl}|${modelId}`;
  }

  private getAutoProbe(key: string): AutoProbeResult | null {
    const cached = this.autoProbeCache.get(key);
    if (cached && Date.now() - cached.updatedAt < WIRE_CACHE_TTL_MS) {
      return cached;
    }
    return null;
  }

  private setAutoProbe(key: string, mode: PromptCompletionWireMode, reason: AutoDetectionReason): void {
    this.autoProbeCache.set(key, { mode, reason, updatedAt: Date.now() });
  }

  private getParamFlags(key: string): EndpointParamFlags {
    const cached = this.paramFlagsCache.get(key);
    if (cached && Date.now() - cached.updatedAt < WIRE_CACHE_TTL_MS) {
      return cached;
    }
    return {
      sendCachePrompt: true,
      sendReasoningEffort: true,
      geminiThinkingMode: 'budget_zero',
      updatedAt: 0,
    };
  }

  private setParamFlags(
    key: string,
    patch: Partial<Pick<EndpointParamFlags, 'sendCachePrompt' | 'sendReasoningEffort' | 'geminiThinkingMode'>>,
  ): void {
    const prev = this.getParamFlags(key);
    this.paramFlagsCache.set(key, {
      sendCachePrompt: patch.sendCachePrompt ?? prev.sendCachePrompt,
      sendReasoningEffort: patch.sendReasoningEffort ?? prev.sendReasoningEffort,
      geminiThinkingMode: patch.geminiThinkingMode ?? prev.geminiThinkingMode,
      updatedAt: Date.now(),
    });
  }

  private logFailureBurst(meta: {
    providerId: string;
    modelId: string;
    wireMode: PromptCompletionWireMode;
    status?: number;
    errorCode?: string;
  }): void {
    const now = Date.now();
    if (!this.inFailureBurst || now - this.lastFailureLogAt >= FAILURE_LOG_COOLDOWN_MS) {
      this.inFailureBurst = true;
      this.lastFailureLogAt = now;
      this.opts.logger.warn(
        {
          providerId: meta.providerId,
          modelId: meta.modelId,
          wireMode: meta.wireMode,
          ...(meta.status !== undefined ? { status: meta.status } : {}),
          ...(meta.errorCode !== undefined ? { errorCode: meta.errorCode } : {}),
        },
        'autocomplete model request failed; degrading silently to local completion',
      );
    }
  }

  private clearFailureBurst(): void {
    this.inFailureBurst = false;
  }

  private async postCompletions(opts: {
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    prompt: string;
    maxTokens: number;
    temperature: number;
    stop: readonly string[];
    sendCachePrompt: boolean;
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string; fallback?: boolean }
  > {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const startedAt = Date.now();
    const body: Record<string, unknown> = {
      model: opts.modelId,
      prompt: opts.prompt,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      stop: [...opts.stop],
      ...(opts.sendCachePrompt ? { cache_prompt: true } : {}),
    };
    let res: Response;
    try {
      res = await fetchImpl(joinUrl(opts.baseUrl, '/completions'), {
        method: 'POST',
        headers: opts.headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      return { ok: false, errorCode: opts.wasTimedOut() ? 'timeout' : classifyNetworkError(err) };
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        bodyText,
        fallback: isCompletionsUnsupportedStatus(res.status),
      };
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return { ok: false, status: res.status, fallback: true, errorCode: 'invalid_json' };
    }
    const usage = readUsageFromJson(json);
    const choice = (json as { choices?: Array<{ text?: unknown; message?: { content?: unknown } }> })
      ?.choices?.[0];
    if (typeof choice?.text === 'string') {
      return { ok: true, text: choice.text, usage, latencyMs };
    }
    if (typeof choice?.message?.content === 'string') {
      return { ok: true, text: choice.message.content, usage, latencyMs };
    }
    return { ok: false, status: res.status, fallback: true, errorCode: 'missing_choices' };
  }

  private async postChatCompletions(opts: {
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    systemPrompt: string;
    userContent: string;
    maxTokens: number;
    temperature: number;
    stop: readonly string[];
    sendReasoningEffort: boolean;
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string }
  > {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const startedAt = Date.now();
    const body: Record<string, unknown> = {
      model: opts.modelId,
      messages: [
        { role: 'system', content: opts.systemPrompt },
        { role: 'user', content: opts.userContent },
      ],
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      stop: [...opts.stop],
      ...(opts.sendReasoningEffort ? { reasoning_effort: 'none' } : {}),
    };
    let res: Response;
    try {
      res = await fetchImpl(joinUrl(opts.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: opts.headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      return { ok: false, errorCode: opts.wasTimedOut() ? 'timeout' : classifyNetworkError(err) };
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return { ok: false, status: res.status, bodyText };
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return { ok: false, status: res.status, errorCode: 'invalid_json' };
    }
    const usage = readUsageFromJson(json);
    const choice = (json as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> })
      ?.choices?.[0];
    const text =
      typeof choice?.message?.content === 'string'
        ? choice.message.content
        : typeof choice?.text === 'string'
          ? choice.text
          : '';
    return { ok: true, text, usage, latencyMs };
  }

  private async postGeminiGenerateContent(opts: {
    baseUrl: string;
    apiKey: string | null;
    modelId: string;
    systemPrompt: string;
    userContent: string;
    isWarmup: boolean;
    temperature: number;
    stop: readonly string[];
    geminiMaxOutputTokens?: { budgetZero: number; withThinkingHeadroom: number };
    thinkingMode: GeminiThinkingMode;
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string }
  > {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const startedAt = Date.now();
    const bareModel = stripGeminiModelPrefix(opts.modelId);
    const url = geminiV1BetaUrl(
      opts.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:generateContent`,
    );

    // Give extra token headroom when thinking cannot be completely disabled
    // (e.g. Gemini 3 Flash-Lite with `thinkingLevel: 'minimal'`).
    const budgetZeroTokens = opts.geminiMaxOutputTokens?.budgetZero ?? (opts.isWarmup ? 1 : 16);
    const headroomTokens =
      opts.geminiMaxOutputTokens?.withThinkingHeadroom ?? (opts.isWarmup ? 32 : 128);
    const maxOutputTokens = opts.thinkingMode === 'budget_zero' ? budgetZeroTokens : headroomTokens;

    const generationConfig: Record<string, unknown> = {
      temperature: opts.temperature,
      stopSequences: [...opts.stop],
      maxOutputTokens,
      ...(opts.thinkingMode === 'budget_zero'
        ? { thinkingConfig: { thinkingBudget: 0 } }
        : opts.thinkingMode === 'level_minimal'
          ? { thinkingConfig: { thinkingLevel: 'minimal' } }
          : {}),
    };

    const body = {
      systemInstruction: {
        parts: [{ text: opts.systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: opts.userContent }],
        },
      ],
      generationConfig,
    };

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(opts.apiKey ? { 'x-goog-api-key': opts.apiKey } : {}),
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      return { ok: false, errorCode: opts.wasTimedOut() ? 'timeout' : classifyNetworkError(err) };
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return { ok: false, status: res.status, bodyText };
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return { ok: false, status: res.status, errorCode: 'invalid_json' };
    }
    const candidates = (
      json as {
        candidates?: Array<{
          content?: {
            parts?: Array<{ text?: unknown; thought?: unknown }>;
          };
        }>;
      }
    )?.candidates;
    const parts = candidates?.[0]?.content?.parts;
    const textChunks: string[] = [];
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (part && part.thought !== true && typeof part.text === 'string' && part.text.length > 0) {
          textChunks.push(part.text);
        }
      }
    }
    const usage = parseGeminiUsageMetadata((json as { usageMetadata?: unknown })?.usageMetadata);
    return { ok: true, text: textChunks.join(''), usage, latencyMs };
  }

  private async callGeminiWithThinkingFallback(opts: {
    cacheKey: string;
    baseUrl: string;
    apiKey: string | null;
    modelId: string;
    systemPrompt: string;
    userContent: string;
    isWarmup: boolean;
    temperature: number;
    stop: readonly string[];
    geminiMaxOutputTokens?: { budgetZero: number; withThinkingHeadroom: number };
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string }
  > {
    const initialMode = this.getParamFlags(opts.cacheKey).geminiThinkingMode;
    let res = await this.postGeminiGenerateContent({ ...opts, thinkingMode: initialMode });
    if (res.ok) {
      this.setParamFlags(opts.cacheKey, { geminiThinkingMode: initialMode });
      return res;
    }

    if ((res.status === 400 || res.status === 422) && !opts.signal.aborted) {
      const bodyText = res.bodyText ?? '';
      const thinkingUnsupported =
        /unknown name\s*["']?thinkingconfig|thinking is not supported/i.test(bodyText);

      if (initialMode === 'budget_zero') {
        if (!thinkingUnsupported) {
          const minimalRes = await this.postGeminiGenerateContent({
            ...opts,
            thinkingMode: 'level_minimal',
          });
          if (minimalRes.ok) {
            this.setParamFlags(opts.cacheKey, { geminiThinkingMode: 'level_minimal' });
            return minimalRes;
          }
          res = minimalRes;
          if ((minimalRes.status !== 400 && minimalRes.status !== 422) || opts.signal.aborted) {
            return res;
          }
        }
        const omitRes = await this.postGeminiGenerateContent({ ...opts, thinkingMode: 'omit' });
        if (omitRes.ok) {
          this.setParamFlags(opts.cacheKey, { geminiThinkingMode: 'omit' });
        }
        return omitRes;
      }

      if (initialMode === 'level_minimal') {
        const omitRes = await this.postGeminiGenerateContent({ ...opts, thinkingMode: 'omit' });
        if (omitRes.ok) {
          this.setParamFlags(opts.cacheKey, { geminiThinkingMode: 'omit' });
        }
        return omitRes;
      }
    }

    return res;
  }

  private async callCompletionsWithParamFallback(opts: {
    cacheKey: string;
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    prompt: string;
    maxTokens: number;
    temperature: number;
    stop: readonly string[];
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string; fallback?: boolean }
  > {
    let sendCachePrompt = this.getParamFlags(opts.cacheKey).sendCachePrompt;
    let res = await this.postCompletions({ ...opts, sendCachePrompt });
    if (
      !res.ok &&
      sendCachePrompt &&
      res.status !== undefined &&
      isCachePromptRejection(res.status, res.bodyText ?? '') &&
      !opts.signal.aborted
    ) {
      sendCachePrompt = false;
      this.setParamFlags(opts.cacheKey, { sendCachePrompt: false });
      res = await this.postCompletions({ ...opts, sendCachePrompt: false });
    } else if (res.ok) {
      this.setParamFlags(opts.cacheKey, { sendCachePrompt });
    }
    return res;
  }

  private async callChatWithParamFallback(opts: {
    cacheKey: string;
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    systemPrompt: string;
    userContent: string;
    maxTokens: number;
    temperature: number;
    stop: readonly string[];
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string }
  > {
    const sendReasoningEffort = this.getParamFlags(opts.cacheKey).sendReasoningEffort;
    let res = await this.postChatCompletions({ ...opts, sendReasoningEffort });
    if (
      !res.ok &&
      sendReasoningEffort &&
      (res.status === 400 || res.status === 422) &&
      !opts.signal.aborted
    ) {
      const retry = await this.postChatCompletions({ ...opts, sendReasoningEffort: false });
      if (retry.ok) {
        this.setParamFlags(opts.cacheKey, { sendReasoningEffort: false });
      }
      res = retry;
    } else if (res.ok) {
      this.setParamFlags(opts.cacheKey, { sendReasoningEffort });
    }
    return res;
  }

  private async runAutoProbe(opts: {
    cacheKey: string;
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onProbeResult?: (probe: {
      wireMode: 'completions';
      latencyMs: number;
      usage: PlannerLlmUsage | null;
    }) => void;
  }): Promise<ProbeOutcome> {
    const cached = this.getAutoProbe(opts.cacheKey);
    if (cached) {
      return { ok: true, mode: cached.mode, reason: cached.reason, latencyMs: 0 };
    }
    if (opts.signal?.aborted) {
      return { ok: false, errorCode: 'aborted' };
    }

    let entry = this.inFlightProbes.get(opts.cacheKey);
    if (!entry) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, opts.timeoutMs);

      const promise = (async (): Promise<ProbeOutcome> => {
        try {
          const res = await this.callCompletionsWithParamFallback({
            cacheKey: opts.cacheKey,
            baseUrl: opts.baseUrl,
            headers: opts.headers,
            modelId: opts.modelId,
            prompt: AUTOCOMPLETE_PROBE_PROMPT,
            maxTokens: PROBE_MAX_TOKENS,
            temperature: 0,
            stop: DEFAULT_STOP_SEQUENCES,
            signal: controller.signal,
            wasTimedOut: () => timedOut,
          });
          if (res.ok) {
            // PA-308: Notify once inside the deduplicated flight so concurrent callers
            // sharing this probe never double-count tokens.
            try {
              opts.onProbeResult?.({
                wireMode: 'completions',
                latencyMs: res.latencyMs,
                usage: res.usage,
              });
            } catch {
              // Metrics failures must never affect completion responses or typing.
            }
            if (isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, res.usage?.promptTokens)) {
              this.setAutoProbe(opts.cacheKey, 'chat-completions', 'rewritten_to_chat');
              return {
                ok: true,
                mode: 'chat-completions',
                reason: 'rewritten_to_chat',
                latencyMs: res.latencyMs,
              };
            }
            if (isAssistantStyleReply(res.text)) {
              this.setAutoProbe(opts.cacheKey, 'chat-completions', 'assistant_reply');
              return {
                ok: true,
                mode: 'chat-completions',
                reason: 'assistant_reply',
                latencyMs: res.latencyMs,
              };
            }
            this.setAutoProbe(opts.cacheKey, 'completions', 'probe_plain');
            return {
              ok: true,
              mode: 'completions',
              reason: 'probe_plain',
              latencyMs: res.latencyMs,
            };
          }
          if (controller.signal.aborted) {
            return { ok: false, errorCode: timedOut ? 'timeout' : 'aborted' };
          }
          if (res.fallback) {
            const fallbackReason = completionsFallbackReason(res);
            this.setAutoProbe(opts.cacheKey, 'chat-completions', fallbackReason);
            return {
              ok: true,
              mode: 'chat-completions',
              reason: fallbackReason,
              latencyMs: 0,
            };
          }
          return {
            ok: false,
            ...(res.status !== undefined ? { status: res.status } : {}),
            ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
          };
        } finally {
          clearTimeout(timer);
          if (this.inFlightProbes.get(opts.cacheKey) === entry) {
            this.inFlightProbes.delete(opts.cacheKey);
          }
        }
      })();

      entry = { promise, controller, waiters: new Set<symbol>() };
      this.inFlightProbes.set(opts.cacheKey, entry);
    }

    const waiterId = Symbol('probe-waiter');
    entry.waiters.add(waiterId);

    const callerSignal = opts.signal;
    if (!callerSignal) {
      try {
        return await entry.promise;
      } finally {
        entry.waiters.delete(waiterId);
      }
    }

    return new Promise<ProbeOutcome>((resolve) => {
      const cleanup = (): void => {
        entry.waiters.delete(waiterId);
        callerSignal.removeEventListener('abort', onCallerAbort);
      };
      const onCallerAbort = (): void => {
        cleanup();
        if (entry.waiters.size === 0) {
          entry.controller.abort();
        }
        resolve({ ok: false, errorCode: 'aborted' });
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      void entry.promise.then((outcome) => {
        if (!callerSignal.aborted) {
          cleanup();
          resolve(outcome);
        }
      });
    });
  }

  /**
   * Executes one completion or warm-up request against the configured
   * `autocompleteModelId` across Gemini `:generateContent`, `/v1/completions`,
   * or `/v1/chat/completions` with probing, parameter fallbacks, timeouts,
   * abort propagation, and throttled failure logging.
   */
  async generate(input: AutocompleteGenerateInput): Promise<AutocompleteGenerateResult> {
    if (input.signal?.aborted) {
      return { ok: false, reason: 'aborted', model: null, wireMode: null, latencyMs: null };
    }

    let target = input.target;
    if (!target) {
      const resolved = this.resolveTarget();
      if (!resolved.ok) {
        if (resolved.reason === 'secret_unreadable') {
          return {
            ok: false,
            reason: 'secret_unreadable',
            model: resolved.model,
            wireMode: resolved.wireMode,
            latencyMs: null,
          };
        }
        return { ok: false, reason: 'unconfigured', model: null, wireMode: null, latencyMs: null };
      }
      target = resolved;
    }

    const { model, provider, apiKey, requestType } = target;
    const { isWarmup, maxTokens, plainPrompt, systemPrompt, chatUserPrompt } = input;
    const temperature = input.temperature ?? 0;
    const stop = input.stop ?? DEFAULT_STOP_SEQUENCES;
    const requestStartedAt = Date.now();

    const timeoutMs = isWarmup
      ? (this.opts.warmupTimeoutMs ?? DEFAULT_WARMUP_TIMEOUT_MS)
      : (this.opts.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS);
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = (): void => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) {
        return { ok: false, reason: 'aborted', model, wireMode: null, latencyMs: null };
      }
      input.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    };
    const cacheKey = this.wireKey(provider.id, provider.baseUrl, model.modelId);

    const fail = (
      failedWireMode: PromptCompletionWireMode,
      meta: { status?: number; errorCode?: string },
      partialUsage?: PlannerLlmUsage | null,
      partialUsageRequests?: number,
    ): AutocompleteGenerateResult => {
      // Client-aborted requests (`AbortController`) have no upstream `usage`
      // response; reported token totals are therefore a lower bound for cloud APIs.
      if (input.signal?.aborted) {
        return { ok: false, reason: 'aborted', model, wireMode: null, latencyMs: null };
      }
      this.logFailureBurst({
        providerId: provider.id,
        modelId: model.modelId,
        wireMode: failedWireMode,
        ...(meta.status !== undefined ? { status: meta.status } : {}),
        ...(meta.errorCode !== undefined ? { errorCode: meta.errorCode } : {}),
      });
      const isTimeout = timedOut || meta.errorCode === 'timeout';
      return {
        ok: false,
        reason: isTimeout ? 'timeout' : 'error',
        model,
        wireMode: failedWireMode,
        latencyMs: Math.max(0, Date.now() - requestStartedAt),
        ...(partialUsage !== undefined ? { usage: partialUsage } : {}),
        ...(partialUsageRequests !== undefined ? { usageRequests: partialUsageRequests } : {}),
        ...(meta.status !== undefined ? { status: meta.status } : {}),
        ...(meta.errorCode !== undefined ? { errorCode: meta.errorCode } : {}),
      };
    };

    try {
      let wireMode: PromptCompletionWireMode;
      let rawText = '';
      let latencyMs = 0;
      let usage: PlannerLlmUsage | null = null;
      let usageRequests = 0;

      if (provider.kind === 'gemini') {
        wireMode = 'gemini';
        const geminiRes = await this.callGeminiWithThinkingFallback({
          cacheKey,
          baseUrl: provider.baseUrl,
          apiKey,
          modelId: model.modelId,
          systemPrompt,
          userContent: chatUserPrompt,
          isWarmup,
          temperature,
          stop,
          ...(input.geminiMaxOutputTokens ? { geminiMaxOutputTokens: input.geminiMaxOutputTokens } : {}),
          signal: controller.signal,
          wasTimedOut: () => timedOut,
        });
        if (!geminiRes.ok) return fail('gemini', geminiRes);
        rawText = geminiRes.text;
        latencyMs = geminiRes.latencyMs;
        usage = geminiRes.usage;
        usageRequests = geminiRes.usage ? 1 : 0;
      } else if (requestType === 'completions') {
        wireMode = 'completions';
        const res = await this.callCompletionsWithParamFallback({
          cacheKey,
          baseUrl: provider.baseUrl,
          headers,
          modelId: model.modelId,
          prompt: plainPrompt,
          maxTokens,
          temperature,
          stop,
          signal: controller.signal,
          wasTimedOut: () => timedOut,
        });
        if (!res.ok) return fail('completions', res);
        rawText = res.text;
        latencyMs = res.latencyMs;
        usage = res.usage;
        usageRequests = res.usage ? 1 : 0;
      } else if (requestType === 'chat') {
        wireMode = 'chat-completions';
        const chatRes = await this.callChatWithParamFallback({
          cacheKey,
          baseUrl: provider.baseUrl,
          headers,
          modelId: model.modelId,
          systemPrompt,
          userContent: chatUserPrompt,
          maxTokens,
          temperature,
          stop,
          signal: controller.signal,
          wasTimedOut: () => timedOut,
        });
        if (!chatRes.ok) return fail('chat-completions', chatRes);
        rawText = chatRes.text;
        latencyMs = chatRes.latencyMs;
        usage = chatRes.usage;
        usageRequests = chatRes.usage ? 1 : 0;
      } else {
        const cached = this.getAutoProbe(cacheKey);
        if (!cached) {
          const probe = await this.runAutoProbe({
            cacheKey,
            baseUrl: provider.baseUrl,
            headers,
            modelId: model.modelId,
            timeoutMs,
            signal: controller.signal,
            ...(input.onProbeResult ? { onProbeResult: input.onProbeResult } : {}),
          });
          if (!probe.ok) return fail('completions', probe);
          if (isWarmup && probe.mode === 'completions') {
            this.clearFailureBurst();
            writePlannerAutocompleteModelLatencyMs(this.opts.db, probe.latencyMs);
            return {
              ok: true,
              text: '',
              latencyMs: probe.latencyMs,
              wireMode: 'completions',
              model,
              usage: null,
              usageRequests: 0,
              warmupProbeOnly: true,
            };
          }
          wireMode = probe.mode;
        } else {
          wireMode = cached.mode;
        }

        if (wireMode === 'completions') {
          const res = await this.callCompletionsWithParamFallback({
            cacheKey,
            baseUrl: provider.baseUrl,
            headers,
            modelId: model.modelId,
            prompt: plainPrompt,
            maxTokens,
            temperature,
            stop,
            signal: controller.signal,
            wasTimedOut: () => timedOut,
          });
          if (res.ok) {
            usage = res.usage;
            usageRequests = res.usage ? 1 : 0;
            if (!isWarmup && isAssistantStyleReply(res.text)) {
              // PA-245 / PA-308: Sum usage from both calls so the first call's
              // tokens are not dropped when flipping from plain to chat.
              this.setAutoProbe(cacheKey, 'chat-completions', 'assistant_reply');
              wireMode = 'chat-completions';
              const chatRes = await this.callChatWithParamFallback({
                cacheKey,
                baseUrl: provider.baseUrl,
                headers,
                modelId: model.modelId,
                systemPrompt,
                userContent: chatUserPrompt,
                maxTokens,
                temperature,
                stop,
                signal: controller.signal,
                wasTimedOut: () => timedOut,
              });
              if (!chatRes.ok) return fail('chat-completions', chatRes, usage, usageRequests);
              rawText = chatRes.text;
              latencyMs = chatRes.latencyMs;
              usage = sumUsage(usage, chatRes.usage);
              usageRequests += chatRes.usage ? 1 : 0;
            } else {
              rawText = res.text;
              latencyMs = res.latencyMs;
            }
          } else if (input.signal?.aborted) {
            return { ok: false, reason: 'aborted', model, wireMode: null, latencyMs: null };
          } else if (res.fallback) {
            this.setAutoProbe(cacheKey, 'chat-completions', completionsFallbackReason(res));
            wireMode = 'chat-completions';
            const chatRes = await this.callChatWithParamFallback({
              cacheKey,
              baseUrl: provider.baseUrl,
              headers,
              modelId: model.modelId,
              systemPrompt,
              userContent: chatUserPrompt,
              maxTokens,
              temperature,
              stop,
              signal: controller.signal,
              wasTimedOut: () => timedOut,
            });
            if (!chatRes.ok) return fail('chat-completions', chatRes);
            rawText = chatRes.text;
            latencyMs = chatRes.latencyMs;
            usage = chatRes.usage;
            usageRequests = chatRes.usage ? 1 : 0;
          } else {
            return fail('completions', res);
          }
        } else {
          const chatRes = await this.callChatWithParamFallback({
            cacheKey,
            baseUrl: provider.baseUrl,
            headers,
            modelId: model.modelId,
            systemPrompt,
            userContent: chatUserPrompt,
            maxTokens,
            temperature,
            stop,
            signal: controller.signal,
            wasTimedOut: () => timedOut,
          });
          if (!chatRes.ok) return fail('chat-completions', chatRes);
          rawText = chatRes.text;
          latencyMs = chatRes.latencyMs;
          usage = chatRes.usage;
          usageRequests = chatRes.usage ? 1 : 0;
        }
      }

      this.clearFailureBurst();
      if (isWarmup) {
        writePlannerAutocompleteModelLatencyMs(this.opts.db, latencyMs);
      }
      return { ok: true, text: rawText, latencyMs, wireMode, model, usage, usageRequests };
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }
}
