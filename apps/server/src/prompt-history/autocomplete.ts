import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
  type AutocompleteContextLevel,
  type AutocompleteDevice,
  type AutocompleteRequestType,
  type AutocompleteServerOutcome,
  type PromptCompletionResponse,
  type PromptCompletionWireMode,
  type PromptVocabularyResponse,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { PlannerLlmUsage } from '../planner/llm-client.js';
import {
  AutocompleteTransport,
  isAssistantStyleReply,
  type AutocompleteEffectiveStatus,
} from './autocomplete-transport.js';
import type { AutocompleteMetricsStore } from './metrics-store.js';
import {
  buildRichAutocompleteContextPrompt,
  type RichConversationTail,
  type RichProjectWords,
} from './rich-context.js';
import { collectProjectVocabulary } from './vocabulary.js';

export {
  AUTOCOMPLETE_PROBE_PROMPT,
  AutocompleteTransport,
  PROBE_TOKEN_CONSTANT_SLACK,
  PROBE_TOKEN_RATIO_THRESHOLD,
  estimatePromptTokens,
  isAssistantStyleReply,
  isPromptTokensSuspiciouslyHigh,
  type AutocompleteEffectiveStatus,
  type AutocompleteTransportOptions,
} from './autocomplete-transport.js';

const MAX_RECENT_PROMPTS = 5;
const MAX_RECENT_PROMPT_CHARS = 200;
const MAX_ASSISTANT_REPLY_CHARS = 600;
const MAX_COMPLETION_TOKENS = 8;
const MAX_COMPLETION_WORDS = 8;
const VOCAB_CACHE_TTL_MS = 60_000;
const VOCAB_CACHE_MAX_ENTRIES = 64;
const CHAT_TAIL_CACHE_MAX_ENTRIES = 64;
const SESSION_TAIL_CACHE_MAX_ENTRIES = 64;

const CHAT_SYSTEM_PROMPT =
  "You are an inline prompt autocomplete engine. Output ONLY the 3 to 8 literal words that immediately follow the user's partial prompt. " +
  'Never respond conversationally, never explain, and never use meta-preambles such as "Based on...", "Here is...", "Sure...", or "I can...". ' +
  'No quotes. Single line only.';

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

export interface ExtractedCompletionResult {
  completion: string;
  reason: 'answered' | 'empty' | 'filtered';
}

function countSuggestionWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * PA-244 / PA-246: Normalizes a raw model continuation, enforces the
 * partial-word continuation invariant, and distinguishes `empty` (model said
 * nothing) from `filtered` (non-empty answer discarded by the partial-word
 * rule) for server-side request metrics.
 */
export function extractCompletionSuffixWithReason(opts: {
  typedText: string;
  cutPrompt: string;
  partialWord: string;
  rawAnswer: string;
}): ExtractedCompletionResult {
  const { typedText, cutPrompt, partialWord, rawAnswer } = opts;
  if (!rawAnswer) return { completion: '', reason: 'empty' };

  // Stop at the first line break and remove control chars.
  const newlineIdx = rawAnswer.search(/[\r\n]/);
  let candidate = (newlineIdx === -1 ? rawAnswer : rawAnswer.slice(0, newlineIdx)).replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    '',
  );

  if (!candidate.trim()) return { completion: '', reason: 'empty' };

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

  if (!candidate.trim()) return { completion: '', reason: 'empty' };

  if (partialWord.length > 0) {
    // Only keep answers that genuinely continue the partial word.
    if (!candidate.toLowerCase().startsWith(partialWord.toLowerCase())) {
      return { completion: '', reason: 'filtered' };
    }
    const suffix = capWordCount(candidate.slice(partialWord.length), MAX_COMPLETION_WORDS);
    return suffix.trim().length > 0
      ? { completion: suffix, reason: 'answered' }
      : { completion: '', reason: 'empty' };
  }

  const suffix = capWordCount(candidate, MAX_COMPLETION_WORDS);
  if (!suffix.trim()) return { completion: '', reason: 'empty' };
  if (
    typedText.length > 0 &&
    !/[\t \r\n]$/.test(typedText) &&
    !/^[\t .,;:!?)\]}]/.test(suffix)
  ) {
    return { completion: ` ${suffix}`, reason: 'answered' };
  }
  return { completion: suffix, reason: 'answered' };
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
  return extractCompletionSuffixWithReason(opts).completion;
}

export interface PromptAutocompleteServiceOptions {
  db: Db;
  encKey?: Buffer;
  fetchImpl?: typeof fetch;
  logger: FastifyBaseLogger;
  metrics?: AutocompleteMetricsStore;
  completionTimeoutMs?: number;
  warmupTimeoutMs?: number;
  /** Optional shared transport instance so probe caches are shared with note autocomplete. */
  transport?: AutocompleteTransport;
}

export interface RunCompletionRichContext {
  projectWords?: RichProjectWords | null;
  topPrompts?: readonly string[];
  recentPrompts?: readonly string[];
  conversationTail?: Partial<RichConversationTail> | null;
  nonceSeed?: string;
  nonce?: string;
}

export interface RunCompletionInput {
  text: string;
  recentPrompts: readonly string[];
  lastAssistantReply?: string | null;
  warmup?: boolean;
  device?: AutocompleteDevice;
  /**
   * PA-247: Ignored — the server's `autocompleteContextLevel` setting is
   * strictly authoritative so callers can never escalate from `'basic'` to `'rich'`.
   */
  contextLevel?: AutocompleteContextLevel;
  /** PA-247: Rich context payload (ignored when server `autocompleteContextLevel` is `'basic'`). */
  richContext?: RunCompletionRichContext;
  signal?: AbortSignal;
}

/**
 * PA-244 / PA-245: Server-side model continuation service for `POST /api/complete`.
 *
 * Security & privacy invariants:
 * - Resolves `autocompleteModelId` from `planner_models` + `planner_providers`
 *   server-side via the shared `AutocompleteTransport`; the browser never sees
 *   provider keys or upstream URLs.
 * - Refuses subscription providers (`claude-oauth`, `codex-oauth`,
 *   `antigravity-oauth`, `gemini-oauth`).
 * - Never touches note content.
 * - Never logs draft text, context, prompts, replies, completions, or keys.
 * - Degrades silently to `{ completion: '', latencyMs: null, wireMode: null }`
 *   on error/timeout, emitting at most one warning log line per failure burst.
 */
export class PromptAutocompleteService {
  readonly transport: AutocompleteTransport;
  private readonly projectVocabCache = new Map<
    string,
    { vocab: PromptVocabularyResponse; expiresAt: number }
  >();
  private readonly chatTailCache = new Map<
    string,
    { lastActivityAt: number; tail: RichConversationTail }
  >();
  private readonly sessionTailCache = new Map<
    string,
    { lastSeq: number; tail: RichConversationTail }
  >();

  constructor(private readonly opts: PromptAutocompleteServiceOptions) {
    this.transport =
      opts.transport ??
      new AutocompleteTransport({
        db: opts.db,
        ...(opts.encKey !== undefined ? { encKey: opts.encKey } : {}),
        ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
        logger: opts.logger,
        ...(opts.completionTimeoutMs !== undefined
          ? { completionTimeoutMs: opts.completionTimeoutMs }
          : {}),
        ...(opts.warmupTimeoutMs !== undefined ? { warmupTimeoutMs: opts.warmupTimeoutMs } : {}),
      });
  }

  recordTestLatency(modelRowId: string, latencyMs: number): void {
    this.transport.recordTestLatency(modelRowId, latencyMs);
  }

  onAutocompleteModelChanged(modelRowId: string | null): void {
    this.transport.onAutocompleteModelChanged(modelRowId);
  }

  onAutocompleteRequestTypeChanged(requestType: AutocompleteRequestType): void {
    this.transport.onAutocompleteRequestTypeChanged(requestType);
  }

  invalidateProvider(providerId: string): void {
    this.transport.invalidateProvider(providerId);
  }

  /** Clears all cached probe results, optional-param flags, and rich-context caches. */
  invalidateAll(): void {
    this.transport.invalidateAll();
    this.projectVocabCache.clear();
    this.chatTailCache.clear();
    this.sessionTailCache.clear();
  }

  /**
   * PA-247: Short-TTL per-instance cache around `collectProjectVocabulary` so
   * rich autocomplete requests never spawn git subprocesses on every typing pause.
   */
  async getProjectVocabulary(projectDir: string): Promise<PromptVocabularyResponse> {
    const now = Date.now();
    const cached = this.projectVocabCache.get(projectDir);
    if (cached && cached.expiresAt > now) {
      return cached.vocab;
    }
    const vocab = await collectProjectVocabulary(projectDir);
    if (this.projectVocabCache.size >= VOCAB_CACHE_MAX_ENTRIES) {
      const oldestKey = this.projectVocabCache.keys().next().value;
      if (oldestKey !== undefined) this.projectVocabCache.delete(oldestKey);
    }
    this.projectVocabCache.set(projectDir, { vocab, expiresAt: now + VOCAB_CACHE_TTL_MS });
    return vocab;
  }

  /**
   * PA-247: Caches the extracted conversation tail for a Pocket Agent chat
   * keyed by `(chatId, lastActivityAt)` so consecutive keystrokes avoid
   * re-reading the JSONL transcript from disk.
   */
  getCachedChatTail(chatId: string, lastActivityAt: number): RichConversationTail | null {
    const cached = this.chatTailCache.get(chatId);
    if (cached && cached.lastActivityAt === lastActivityAt) {
      return cached.tail;
    }
    return null;
  }

  setCachedChatTail(chatId: string, lastActivityAt: number, tail: RichConversationTail): void {
    if (this.chatTailCache.size >= CHAT_TAIL_CACHE_MAX_ENTRIES) {
      const oldestKey = this.chatTailCache.keys().next().value;
      if (oldestKey !== undefined) this.chatTailCache.delete(oldestKey);
    }
    this.chatTailCache.set(chatId, { lastActivityAt, tail });
  }

  /**
   * PA-247: Caches the extracted conversation tail for a live structured coding
   * session keyed by `(sessionId, lastSeq)` so consecutive typing pauses do not
   * replay `EventBuffer` when no new events have arrived.
   */
  getCachedSessionTail(sessionId: string, lastSeq: number): RichConversationTail | null {
    const cached = this.sessionTailCache.get(sessionId);
    if (cached && cached.lastSeq === lastSeq) {
      return cached.tail;
    }
    return null;
  }

  setCachedSessionTail(sessionId: string, lastSeq: number, tail: RichConversationTail): void {
    if (this.sessionTailCache.size >= SESSION_TAIL_CACHE_MAX_ENTRIES) {
      const oldestKey = this.sessionTailCache.keys().next().value;
      if (oldestKey !== undefined) this.sessionTailCache.delete(oldestKey);
    }
    this.sessionTailCache.set(sessionId, { lastSeq, tail });
  }

  getEffectiveStatus(): AutocompleteEffectiveStatus {
    return this.transport.getEffectiveStatus();
  }

  async complete(input: RunCompletionInput): Promise<PromptCompletionResponse> {
    const empty: PromptCompletionResponse = { completion: '', latencyMs: null, wireMode: null };
    if (input.signal?.aborted) return empty;

    const isWarmup = input.warmup === true;
    const typedText = isWarmup ? '' : input.text;
    const device: AutocompleteDevice = input.device ?? 'desktop';
    const resolved = this.transport.resolveTarget();
    const contextLevel: AutocompleteContextLevel =
      resolved.settings.autocompleteContextLevel ?? DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL;
    const requestId = isWarmup ? null : crypto.randomUUID();

    const recordMetric = (
      outcome: AutocompleteServerOutcome,
      meta: {
        modelId: string | null;
        wireMode: PromptCompletionWireMode | null;
        latencyMs: number | null;
        suggestionChars?: number;
        suggestionWords?: number;
        suggestionText?: string | null;
        usage?: PlannerLlmUsage | null;
        usageRequests?: number;
      },
    ): void => {
      if (!this.opts.metrics) return;
      // PA-308: Warmup requests only record `warmup` (token spend + req_warmup),
      // never `error`/`timeout`, so they cannot inflate `emptyOrErrorRate`.
      if (isWarmup && outcome !== 'warmup') return;
      const metricRequestId = requestId ?? (outcome === 'warmup' ? crypto.randomUUID() : null);
      if (!metricRequestId) return;
      try {
        this.opts.metrics.recordServerRequest({
          requestId: metricRequestId,
          modelId: meta.modelId,
          wireMode: meta.wireMode,
          device,
          contextLevel,
          outcome,
          latencyMs: meta.latencyMs,
          typedPrefixChars: typedText.length,
          ...(meta.suggestionChars !== undefined ? { suggestionChars: meta.suggestionChars } : {}),
          ...(meta.suggestionWords !== undefined ? { suggestionWords: meta.suggestionWords } : {}),
          typedText,
          ...(meta.suggestionText !== undefined ? { suggestionText: meta.suggestionText } : {}),
          ...(meta.usage !== undefined ? { usage: meta.usage } : {}),
          ...(meta.usageRequests !== undefined ? { usageRequests: meta.usageRequests } : {}),
        });
      } catch {
        // Metrics failures must never affect completion responses or typing.
      }
    };

    if (!resolved.ok) {
      if (resolved.reason === 'secret_unreadable') {
        recordMetric('error', {
          modelId: resolved.model.id,
          wireMode: resolved.wireMode,
          latencyMs: null,
        });
        return isWarmup
          ? { ...empty, contextLevel }
          : { ...empty, requestId, modelId: resolved.model.id, contextLevel };
      }
      if (!isWarmup && typedText.trim().length > 0) {
        recordMetric('skipped', { modelId: null, wireMode: null, latencyMs: null });
        return { ...empty, requestId, contextLevel };
      }
      return { ...empty, contextLevel };
    }

    if (!isWarmup && typedText.trim().length === 0) return { ...empty, contextLevel };

    const { cutPrompt, partialWord } = splitTypedPromptAtLastSpace(typedText);
    const builtRich =
      contextLevel === 'rich'
        ? buildRichAutocompleteContextPrompt({
            projectWords: input.richContext?.projectWords ?? null,
            topPrompts: input.richContext?.topPrompts ?? [],
            recentPrompts: input.richContext?.recentPrompts ?? input.recentPrompts,
            conversationTail: input.richContext?.conversationTail ?? {
              lastAssistantReply: input.lastAssistantReply ?? null,
            },
            cutPrompt,
            contextWindow: resolved.model.contextWindow ?? null,
            ...(input.richContext?.nonceSeed !== undefined
              ? { nonceSeed: input.richContext.nonceSeed }
              : {}),
            ...(input.richContext?.nonce !== undefined
              ? { nonce: input.richContext.nonce }
              : {}),
          })
        : null;
    const contextPrompt =
      builtRich !== null
        ? builtRich.prompt
        : buildAutocompleteContextPrompt({
            recentPrompts: input.recentPrompts,
            lastAssistantReply: input.lastAssistantReply,
            cutPrompt,
          });
    const chatUserPrompt = isWarmup
      ? `${contextPrompt}`
      : `${contextPrompt}\n\nOutput ONLY the 3 to 8 literal words that immediately continue the "Next user prompt:" line (no explanation, no preamble):`;

    const gen = await this.transport.generate({
      plainPrompt: contextPrompt,
      systemPrompt: CHAT_SYSTEM_PROMPT,
      chatUserPrompt,
      maxTokens: isWarmup ? 1 : MAX_COMPLETION_TOKENS,
      isWarmup,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      target: resolved,
      onProbeResult: (probe) => {
        if (!this.opts.metrics) return;
        this.opts.metrics.recordServerRequest({
          requestId: crypto.randomUUID(),
          modelId: resolved.model.id,
          wireMode: probe.wireMode,
          device,
          contextLevel,
          outcome: 'warmup',
          latencyMs: probe.latencyMs,
          typedPrefixChars: 0,
          usage: probe.usage,
        });
      },
    });

    if (!gen.ok) {
      if (gen.reason === 'aborted' || input.signal?.aborted) return empty;
      recordMetric(gen.reason === 'timeout' ? 'timeout' : 'error', {
        modelId: resolved.model.id,
        wireMode: gen.wireMode,
        latencyMs: gen.latencyMs,
        ...(gen.usage !== undefined ? { usage: gen.usage } : {}),
        ...(gen.usageRequests !== undefined ? { usageRequests: gen.usageRequests } : {}),
      });
      return isWarmup
        ? { ...empty, contextLevel }
        : { ...empty, requestId, modelId: resolved.model.id, contextLevel };
    }

    if (isWarmup) {
      if (!gen.warmupProbeOnly) {
        recordMetric('warmup', {
          modelId: resolved.model.id,
          wireMode: gen.wireMode,
          latencyMs: gen.latencyMs,
          usage: gen.usage,
          usageRequests: gen.usageRequests,
        });
      }
      return { completion: '', latencyMs: gen.latencyMs, wireMode: gen.wireMode, contextLevel };
    }

    const rawText = gen.text;
    const rawContainsFenceEcho =
      builtRich !== null &&
      (rawText.includes('<<<CONVERSATION') ||
        rawText.includes('<<<END') ||
        (builtRich.nonce.length >= 8 && rawText.includes(builtRich.nonce.slice(0, 8))));
    const extracted =
      rawContainsFenceEcho || isAssistantStyleReply(rawText)
        ? ({ completion: '', reason: 'filtered' } as const)
        : extractCompletionSuffixWithReason({
            typedText,
            cutPrompt,
            partialWord,
            rawAnswer: rawText,
          });
    const finalResult =
      extracted.reason === 'answered' && isAssistantStyleReply(extracted.completion)
        ? ({ completion: '', reason: 'filtered' } as const)
        : extracted;
    recordMetric(finalResult.reason, {
      modelId: resolved.model.id,
      wireMode: gen.wireMode,
      latencyMs: gen.latencyMs,
      usage: gen.usage,
      usageRequests: gen.usageRequests,
      ...(finalResult.reason === 'answered'
        ? {
            suggestionChars: finalResult.completion.length,
            suggestionWords: countSuggestionWords(finalResult.completion),
          }
        : finalResult.reason === 'filtered'
          ? { suggestionText: rawText }
          : {}),
    });
    return {
      completion: finalResult.completion,
      latencyMs: gen.latencyMs,
      wireMode: gen.wireMode,
      requestId,
      modelId: resolved.model.id,
      contextLevel,
    };
  }
}
