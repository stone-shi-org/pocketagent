import type { FastifyBaseLogger } from 'fastify';
import {
  isSubscriptionProviderKind,
  type PromptCompletionResponse,
  type PromptCompletionWireMode,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import {
  decryptPlannerProviderSecret,
  readPlannerModelById,
  readPlannerProvider,
  readPlannerSettings,
  writePlannerAutocompleteModelLatencyMs,
} from '../planner/store.js';

const MAX_RECENT_PROMPTS = 5;
const MAX_RECENT_PROMPT_CHARS = 200;
const MAX_ASSISTANT_REPLY_CHARS = 600;
const MAX_COMPLETION_TOKENS = 8;
const MAX_COMPLETION_WORDS = 8;
const DEFAULT_COMPLETION_TIMEOUT_MS = 5_000;
const DEFAULT_WARMUP_TIMEOUT_MS = 10_000;
const FAILURE_LOG_COOLDOWN_MS = 60_000;
const WIRE_CACHE_TTL_MS = 30 * 60_000;

const CHAT_SYSTEM_PROMPT =
  "You are an inline prompt autocomplete engine. Continue the user's partial prompt with 3 to 8 words. " +
  'Output ONLY the continuation text with no quotes, no preamble, and no explanation. Stop at a single line.';

interface WireCapabilities {
  mode: PromptCompletionWireMode;
  sendCachePrompt: boolean;
  updatedAt: number;
}

export interface SplitPromptResult {
  /** Typed text up to and including the last whitespace boundary (or '' if no whitespace yet). */
  cutPrompt: string;
  /** Trailing partial word after the last whitespace boundary (or '' if typed text ends with space). */
  partialWord: string;
}

/**
 * Splits `typedText` at the last whitespace boundary so the model receives
 * whole-word BPE boundaries instead of an awkward partial-word token.
 *
 * - `"check the datab"` -> `{ cutPrompt: "check the ", partialWord: "datab" }`
 * - `"check the "`      -> `{ cutPrompt: "check the ", partialWord: "" }`
 * - `"check"`           -> `{ cutPrompt: "", partialWord: "check" }`
 */
export function splitTypedPromptAtLastSpace(typedText: string): SplitPromptResult {
  if (!typedText) return { cutPrompt: '', partialWord: '' };
  if (/[\t \r\n]$/.test(typedText)) {
    return { cutPrompt: typedText, partialWord: '' };
  }
  let lastSpace = -1;
  for (let i = typedText.length - 1; i >= 0; i -= 1) {
    const ch = typedText.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      lastSpace = i;
      break;
    }
  }
  if (lastSpace === -1) {
    return { cutPrompt: '', partialWord: typedText };
  }
  return {
    cutPrompt: typedText.slice(0, lastSpace + 1),
    partialWord: typedText.slice(lastSpace + 1),
  };
}

function truncateRecentPrompt(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= MAX_RECENT_PROMPT_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_RECENT_PROMPT_CHARS - 1)}…`;
}

function truncateAssistantReply(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_ASSISTANT_REPLY_CHARS) return trimmed;
  // Keep the tail of the reply where conclusions, next steps, and questions live.
  return `…${trimmed.slice(trimmed.length - (MAX_ASSISTANT_REPLY_CHARS - 1)).trimStart()}`;
}

/**
 * Builds a cache-friendly context + prompt string. Recent prompts and the
 * truncated last assistant reply stay at the stable prefix so llama.cpp's
 * `cache_prompt: true` KV cache hits across consecutive calls in a turn.
 */
export function buildAutocompleteContextPrompt(opts: {
  recentPrompts: readonly string[];
  lastAssistantReply?: string | null;
  cutPrompt: string;
}): string {
  const sections: string[] = [];
  const cleanedPrompts = opts.recentPrompts
    .map(truncateRecentPrompt)
    .filter((p) => p.length > 0)
    .slice(-MAX_RECENT_PROMPTS);
  if (cleanedPrompts.length > 0) {
    sections.push(`Recent user prompts:\n${cleanedPrompts.map((p) => `- ${p}`).join('\n')}`);
  }
  const reply = opts.lastAssistantReply ? truncateAssistantReply(opts.lastAssistantReply) : '';
  if (reply.length > 0) {
    sections.push(`Last assistant reply:\n${reply}`);
  }
  sections.push(`Next user prompt:\n${opts.cutPrompt}`);
  return sections.join('\n\n');
}

function capWordCount(text: string, maxWords: number): string {
  const trimmedEnd = text.replace(/[\t ]+$/, '');
  const leadingSpace = /^[\t ]+/.exec(trimmedEnd)?.[0] ?? '';
  const body = trimmedEnd.slice(leadingSpace.length);
  if (!body) return '';
  const tokens = body.split(/[\t ]+/);
  if (tokens.length <= maxWords) return trimmedEnd;
  return `${leadingSpace}${tokens.slice(0, maxWords).join(' ')}`;
}

/**
 * Normalizes a raw model continuation and enforces the PA-244 partial-word
 * continuation invariant:
 * - Cuts at first newline and strips control characters.
 * - Keeps ONLY answers that continue `partialWord` (case-insensitively) when
 *   `partialWord` is non-empty, stripping the matched `partialWord` prefix.
 * - Caps output at `MAX_COMPLETION_WORDS` words.
 */
export function extractCompletionSuffix(opts: {
  typedText: string;
  cutPrompt: string;
  partialWord: string;
  rawAnswer: string;
}): string {
  const { typedText, cutPrompt, partialWord, rawAnswer } = opts;
  if (!rawAnswer) return '';

  // Stop at the first line break and remove control chars.
  const newlineIdx = rawAnswer.search(/[\r\n]/);
  let candidate = (newlineIdx === -1 ? rawAnswer : rawAnswer.slice(0, newlineIdx)).replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    '',
  );

  if (!candidate.trim()) return '';

  // Strip stray outer quotes that chat-completions models sometimes emit.
  const trimmedOnce = candidate.trim();
  if (
    trimmedOnce.length >= 2 &&
    ((trimmedOnce.startsWith('"') && trimmedOnce.endsWith('"') && !cutPrompt.endsWith('"')) ||
      (trimmedOnce.startsWith('`') && trimmedOnce.endsWith('`') && !cutPrompt.endsWith('`')))
  ) {
    candidate = trimmedOnce.slice(1, -1);
  }

  // Some chat-completions models repeat `cutPrompt` before continuing it.
  if (cutPrompt.length > 0 && candidate.toLowerCase().startsWith(cutPrompt.toLowerCase())) {
    candidate = candidate.slice(cutPrompt.length);
  }

  // Since `cutPrompt` already ends at a space (or is empty), remove redundant leading spaces.
  if (cutPrompt.length === 0 || /[\t \r\n]$/.test(cutPrompt)) {
    candidate = candidate.replace(/^[\t ]+/, '');
  }

  if (partialWord.length > 0) {
    // Only keep answers that genuinely continue the partial word.
    if (!candidate.toLowerCase().startsWith(partialWord.toLowerCase())) {
      return '';
    }
    const suffix = capWordCount(candidate.slice(partialWord.length), MAX_COMPLETION_WORDS);
    return suffix.trim().length > 0 ? suffix : '';
  }

  const suffix = capWordCount(candidate, MAX_COMPLETION_WORDS);
  if (!suffix.trim()) return '';
  if (
    typedText.length > 0 &&
    !/[\t \r\n]$/.test(typedText) &&
    !/^[\t .,;:!?)\]}]/.test(suffix)
  ) {
    return ` ${suffix}`;
  }
  return suffix;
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

function isCompletionsUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501 || status === 400 || status === 422;
}

export interface PromptAutocompleteServiceOptions {
  db: Db;
  encKey?: Buffer;
  fetchImpl?: typeof fetch;
  logger: FastifyBaseLogger;
  completionTimeoutMs?: number;
  warmupTimeoutMs?: number;
}

export interface RunCompletionInput {
  text: string;
  recentPrompts: readonly string[];
  lastAssistantReply?: string | null;
  warmup?: boolean;
  signal?: AbortSignal;
}

/**
 * PA-244: Server-side model continuation service for `POST /api/complete`.
 *
 * Security & privacy invariants:
 * - Resolves `autocompleteModelId` from `planner_models` + `planner_providers`
 *   server-side; the browser never sees provider keys or upstream URLs.
 * - Refuses subscription providers (`claude-oauth`, `codex-oauth`,
 *   `antigravity-oauth`, `gemini-oauth`).
 * - Never logs draft text, context, prompts, replies, completions, or keys.
 * - Degrades silently to `{ completion: '', latencyMs: null, wireMode: null }`
 *   on error/timeout, emitting at most one warning log line per failure burst.
 */
export class PromptAutocompleteService {
  private readonly wireCache = new Map<string, WireCapabilities>();
  private readonly testLatencyCache = new Map<string, number>();
  private inFailureBurst = false;
  private lastFailureLogAt = 0;

  constructor(private readonly opts: PromptAutocompleteServiceOptions) {}

  /**
   * Called after `POST /api/planner/models/:id/test` succeeds so the
   * Autocomplete model settings card displays the measured latency right away
   * (and remembers it if the operator picks that model right after testing).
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
   * Called when `autocompleteModelId` is updated in settings. Seeds the
   * stored latency if this model was already tested in this server process.
   */
  onAutocompleteModelChanged(modelRowId: string | null): void {
    this.inFailureBurst = false;
    this.lastFailureLogAt = 0;
    if (modelRowId) {
      const cached = this.testLatencyCache.get(modelRowId);
      if (cached !== undefined) {
        writePlannerAutocompleteModelLatencyMs(this.opts.db, cached);
      }
    }
  }

  private wireKey(providerId: string, baseUrl: string, modelId: string): string {
    return `${providerId}|${baseUrl}|${modelId}`;
  }

  private getCapabilities(key: string): WireCapabilities {
    const cached = this.wireCache.get(key);
    if (cached && Date.now() - cached.updatedAt < WIRE_CACHE_TTL_MS) {
      return cached;
    }
    return { mode: 'completions', sendCachePrompt: true, updatedAt: 0 };
  }

  private setCapabilities(key: string, caps: Omit<WireCapabilities, 'updatedAt'>): void {
    this.wireCache.set(key, { ...caps, updatedAt: Date.now() });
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

  async complete(input: RunCompletionInput): Promise<PromptCompletionResponse> {
    const empty: PromptCompletionResponse = { completion: '', latencyMs: null, wireMode: null };
    if (input.signal?.aborted) return empty;

    const settings = readPlannerSettings(this.opts.db);
    const configuredId = settings.autocompleteModelId;
    if (!configuredId) return empty;

    const model = readPlannerModelById(this.opts.db, configuredId);
    if (!model) return empty;
    const provider = readPlannerProvider(this.opts.db, model.providerId);
    if (!provider || !provider.baseUrl || isSubscriptionProviderKind(provider.kind)) {
      return empty;
    }

    const { apiKey, error: secretError } = decryptPlannerProviderSecret(provider, this.opts.encKey);
    if (secretError !== null) {
      this.logFailureBurst({
        providerId: provider.id,
        modelId: model.modelId,
        wireMode: 'completions',
        errorCode: 'secret_unreadable',
      });
      return empty;
    }

    const isWarmup = input.warmup === true;
    const typedText = isWarmup ? '' : input.text;
    if (!isWarmup && typedText.trim().length === 0) return empty;

    const { cutPrompt, partialWord } = splitTypedPromptAtLastSpace(typedText);
    const contextPrompt = buildAutocompleteContextPrompt({
      recentPrompts: input.recentPrompts,
      lastAssistantReply: input.lastAssistantReply,
      cutPrompt,
    });

    const timeoutMs = isWarmup
      ? (this.opts.warmupTimeoutMs ?? DEFAULT_WARMUP_TIMEOUT_MS)
      : (this.opts.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS);
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = (): void => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) return empty;
      input.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    };
    const cacheKey = this.wireKey(provider.id, provider.baseUrl, model.modelId);
    const caps = this.getCapabilities(cacheKey);
    const maxTokens = isWarmup ? 1 : MAX_COMPLETION_TOKENS;

    const callCompletions = async (
      sendCachePrompt: boolean,
    ): Promise<
      | { ok: true; text: string; latencyMs: number }
      | { ok: false; status?: number; bodyText?: string; errorCode?: string; fallback?: boolean }
    > => {
      const startedAt = Date.now();
      const body: Record<string, unknown> = {
        model: model.modelId,
        prompt: contextPrompt,
        max_tokens: maxTokens,
        temperature: 0,
        stop: ['\n', '\r'],
        ...(sendCachePrompt ? { cache_prompt: true } : {}),
      };
      let res: Response;
      try {
        res = await fetchImpl(joinUrl(provider.baseUrl, '/completions'), {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        return { ok: false, errorCode: timedOut ? 'timeout' : classifyNetworkError(err) };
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
      const choice = (json as { choices?: Array<{ text?: unknown; message?: { content?: unknown } }> })
        ?.choices?.[0];
      if (typeof choice?.text === 'string') {
        return { ok: true, text: choice.text, latencyMs };
      }
      if (typeof choice?.message?.content === 'string') {
        return { ok: true, text: choice.message.content, latencyMs };
      }
      return { ok: false, status: res.status, fallback: true, errorCode: 'missing_choices' };
    };

    const callChatCompletions = async (
      sendCachePrompt: boolean,
    ): Promise<
      | { ok: true; text: string; latencyMs: number }
      | { ok: false; status?: number; bodyText?: string; errorCode?: string }
    > => {
      const startedAt = Date.now();
      const userContent = isWarmup
        ? `${contextPrompt}`
        : `${contextPrompt}\n\nContinue the "Next user prompt:" line directly with 3 to 8 words:`;
      const body: Record<string, unknown> = {
        model: model.modelId,
        messages: [
          { role: 'system', content: CHAT_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        max_tokens: maxTokens,
        temperature: 0,
        stop: ['\n', '\r'],
        ...(sendCachePrompt ? { cache_prompt: true } : {}),
      };
      let res: Response;
      try {
        res = await fetchImpl(joinUrl(provider.baseUrl, '/chat/completions'), {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        return { ok: false, errorCode: timedOut ? 'timeout' : classifyNetworkError(err) };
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
      const choice = (json as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> })
        ?.choices?.[0];
      const text =
        typeof choice?.message?.content === 'string'
          ? choice.message.content
          : typeof choice?.text === 'string'
            ? choice.text
            : '';
      return { ok: true, text, latencyMs };
    };

    try {
      let wireMode: PromptCompletionWireMode = caps.mode;
      let sendCachePrompt = caps.sendCachePrompt;
      let rawText = '';
      let latencyMs: number | null = null;

      if (wireMode === 'completions') {
        let res = await callCompletions(sendCachePrompt);
        if (!res.ok && sendCachePrompt && res.status !== undefined && isCachePromptRejection(res.status, res.bodyText ?? '')) {
          sendCachePrompt = false;
          res = await callCompletions(false);
        }
        if (res.ok) {
          this.setCapabilities(cacheKey, { mode: 'completions', sendCachePrompt });
          rawText = res.text;
          latencyMs = res.latencyMs;
        } else if (input.signal?.aborted) {
          return empty;
        } else if (res.fallback) {
          // Automatically fall back to `/chat/completions` when `/completions` is not passed through.
          wireMode = 'chat-completions';
          let chatRes = await callChatCompletions(sendCachePrompt);
          if (
            !chatRes.ok &&
            sendCachePrompt &&
            chatRes.status !== undefined &&
            isCachePromptRejection(chatRes.status, chatRes.bodyText ?? '')
          ) {
            sendCachePrompt = false;
            chatRes = await callChatCompletions(false);
          }
          if (chatRes.ok) {
            this.setCapabilities(cacheKey, { mode: 'chat-completions', sendCachePrompt });
            rawText = chatRes.text;
            latencyMs = chatRes.latencyMs;
          } else {
            if (!input.signal?.aborted) {
              this.logFailureBurst({
                providerId: provider.id,
                modelId: model.modelId,
                wireMode: 'chat-completions',
                ...(chatRes.status !== undefined ? { status: chatRes.status } : {}),
                ...(chatRes.errorCode !== undefined ? { errorCode: chatRes.errorCode } : {}),
              });
            }
            return empty;
          }
        } else {
          this.logFailureBurst({
            providerId: provider.id,
            modelId: model.modelId,
            wireMode: 'completions',
            ...(res.status !== undefined ? { status: res.status } : {}),
            ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
          });
          return empty;
        }
      } else {
        let chatRes = await callChatCompletions(sendCachePrompt);
        if (
          !chatRes.ok &&
          sendCachePrompt &&
          chatRes.status !== undefined &&
          isCachePromptRejection(chatRes.status, chatRes.bodyText ?? '')
        ) {
          sendCachePrompt = false;
          chatRes = await callChatCompletions(false);
        }
        if (chatRes.ok) {
          this.setCapabilities(cacheKey, { mode: 'chat-completions', sendCachePrompt });
          rawText = chatRes.text;
          latencyMs = chatRes.latencyMs;
        } else {
          if (!input.signal?.aborted) {
            this.logFailureBurst({
              providerId: provider.id,
              modelId: model.modelId,
              wireMode: 'chat-completions',
              ...(chatRes.status !== undefined ? { status: chatRes.status } : {}),
              ...(chatRes.errorCode !== undefined ? { errorCode: chatRes.errorCode } : {}),
            });
          }
          return empty;
        }
      }

      this.clearFailureBurst();
      if (isWarmup && latencyMs !== null) {
        writePlannerAutocompleteModelLatencyMs(this.opts.db, latencyMs);
        return { completion: '', latencyMs, wireMode };
      }

      const completion = extractCompletionSuffix({
        typedText,
        cutPrompt,
        partialWord,
        rawAnswer: rawText,
      });
      return { completion, latencyMs, wireMode };
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }
}
