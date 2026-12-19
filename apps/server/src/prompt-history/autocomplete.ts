import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
  isSubscriptionProviderKind,
  type AutocompleteContextLevel,
  type AutocompleteDetectionReason,
  type AutocompleteDevice,
  type AutocompleteEffectiveMode,
  type AutocompleteRequestType,
  type AutocompleteServerOutcome,
  type PromptCompletionResponse,
  type PromptCompletionWireMode,
  type PromptVocabularyResponse,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import {
  decryptPlannerProviderSecret,
  readPlannerModelById,
  readPlannerProvider,
  readPlannerSettings,
  writePlannerAutocompleteModelLatencyMs,
} from '../planner/store.js';
import { geminiV1BetaUrl, stripGeminiModelPrefix } from '../planner/gemini-api.js';
import { parseGeminiUsageMetadata } from '../planner/gemini-common.js';
import { parseUsage, type PlannerLlmUsage } from '../planner/llm-client.js';
import type { AutocompleteMetricsStore } from './metrics-store.js';
import {
  buildRichAutocompleteContextPrompt,
  type RichConversationTail,
  type RichProjectWords,
} from './rich-context.js';
import { collectProjectVocabulary } from './vocabulary.js';

const MAX_RECENT_PROMPTS = 5;
const MAX_RECENT_PROMPT_CHARS = 200;
const MAX_ASSISTANT_REPLY_CHARS = 600;
const MAX_COMPLETION_TOKENS = 8;
const MAX_COMPLETION_WORDS = 8;
const DEFAULT_COMPLETION_TIMEOUT_MS = 5_000;
const DEFAULT_WARMUP_TIMEOUT_MS = 10_000;
const FAILURE_LOG_COOLDOWN_MS = 60_000;
const WIRE_CACHE_TTL_MS = 30 * 60_000;
const VOCAB_CACHE_TTL_MS = 60_000;
const VOCAB_CACHE_MAX_ENTRIES = 64;
const CHAT_TAIL_CACHE_MAX_ENTRIES = 64;
const SESSION_TAIL_CACHE_MAX_ENTRIES = 64;

/**
 * PA-245: Short fixed plain-completion probe prompt.
 *
 * Kept intentionally tiny (~2-3 tokens on standard BPE/SPM tokenizers) so a
 * gateway that wraps `/v1/completions` into a chat template (e.g. OmniRoute,
 * measured 31 prompt tokens vs 2 direct on llama.cpp) stands out unambiguously
 * in `usage.prompt_tokens`. Uses `MAX_COMPLETION_TOKENS` (8) rather than 1 so
 * an assistant-style reply ("I'm sorry...", "Sure!...") is also visible when
 * `usage` is omitted.
 */
export const AUTOCOMPLETE_PROBE_PROMPT = 'commit and ';
export const PROBE_TOKEN_RATIO_THRESHOLD = 3;
export const PROBE_TOKEN_CONSTANT_SLACK = 8;

const CHAT_SYSTEM_PROMPT =
  "You are an inline prompt autocomplete engine. Continue the user's partial prompt with 3 to 8 words. " +
  'Output ONLY the continuation text with no quotes, no preamble, and no explanation. Stop at a single line.';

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

export interface SplitPromptResult {
  /** Typed text up to and including the last whitespace boundary (or '' if no whitespace yet). */
  cutPrompt: string;
  /** Trailing partial word after the last whitespace boundary (or '' if typed text ends with space). */
  partialWord: string;
}

/**
 * Estimates a generous token count for a short plain-completion probe prompt.
 */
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
 * continuing the partial prompt.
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

export interface PromptAutocompleteServiceOptions {
  db: Db;
  encKey?: Buffer;
  fetchImpl?: typeof fetch;
  logger: FastifyBaseLogger;
  metrics?: AutocompleteMetricsStore;
  completionTimeoutMs?: number;
  warmupTimeoutMs?: number;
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

export interface AutocompleteEffectiveStatus {
  effectiveMode: AutocompleteEffectiveMode | null;
  detectionReason: AutocompleteDetectionReason | null;
}

/**
 * PA-244 / PA-245: Server-side model continuation service for `POST /api/complete`.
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
  private readonly autoProbeCache = new Map<string, AutoProbeResult>();
  private readonly paramFlagsCache = new Map<string, EndpointParamFlags>();
  private readonly inFlightProbes = new Map<string, InFlightProbe>();
  private readonly testLatencyCache = new Map<string, number>();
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
   * Called when `autocompleteModelId` changes in settings. Clears cached auto
   * probe results so the newly selected model is probed fresh, resets failure
   * burst throttling, and seeds latency if this model was already tested.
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
   * Called when `autocompleteRequestType` is changed in settings. Keeps any
   * cached probe result for the current `(provider, baseUrl, model)` intact so
   * switching Auto -> Chat -> Auto does not waste a duplicate probe, while
   * clearing failure-burst suppression.
   */
  onAutocompleteRequestTypeChanged(_requestType: AutocompleteRequestType): void {
    this.inFailureBurst = false;
    this.lastFailureLogAt = 0;
  }

  /**
   * Clears cached auto-probe results and optional-param flags for a provider
   * (e.g. when its base URL, credentials, or endpoints change, or it is deleted).
   */
  invalidateProvider(providerId: string): void {
    const prefix = `${providerId}|`;
    for (const key of this.autoProbeCache.keys()) {
      if (key.startsWith(prefix)) this.autoProbeCache.delete(key);
    }
    for (const key of this.paramFlagsCache.keys()) {
      if (key.startsWith(prefix)) this.paramFlagsCache.delete(key);
    }
  }

  /** Clears all cached probe results, optional-param flags, and rich-context caches. */
  invalidateAll(): void {
    this.autoProbeCache.clear();
    this.paramFlagsCache.clear();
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

  /**
   * PA-245: Returns the currently active wire mode and why it was chosen so the
   * Settings card can display it (e.g. "Using: Chat. This endpoint converts
   * plain completions to chat.").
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
      temperature: 0,
      stop: ['\n', '\r'],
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
    contextPrompt: string;
    isWarmup: boolean;
    maxTokens: number;
    sendReasoningEffort: boolean;
    signal: AbortSignal;
    wasTimedOut: () => boolean;
  }): Promise<
    | { ok: true; text: string; usage: PlannerLlmUsage | null; latencyMs: number }
    | { ok: false; status?: number; bodyText?: string; errorCode?: string }
  > {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const startedAt = Date.now();
    const userContent = opts.isWarmup
      ? `${opts.contextPrompt}`
      : `${opts.contextPrompt}\n\nContinue the "Next user prompt:" line directly with 3 to 8 words:`;
    const body: Record<string, unknown> = {
      model: opts.modelId,
      messages: [
        { role: 'system', content: CHAT_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
      max_tokens: opts.maxTokens,
      temperature: 0,
      stop: ['\n', '\r'],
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
    contextPrompt: string;
    isWarmup: boolean;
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
    const userContent = opts.isWarmup
      ? `${opts.contextPrompt}`
      : `${opts.contextPrompt}\n\nContinue the "Next user prompt:" line directly with 3 to 8 words:`;

    // Give extra token headroom when thinking cannot be completely disabled
    // (e.g. Gemini 3 Flash-Lite with `thinkingLevel: 'minimal'`), while
    // `extractCompletionSuffixWithReason` still caps output at `MAX_COMPLETION_WORDS = 8`.
    const maxOutputTokens =
      opts.thinkingMode === 'budget_zero'
        ? opts.isWarmup
          ? 1
          : 16
        : opts.isWarmup
          ? 32
          : 128;

    const generationConfig: Record<string, unknown> = {
      temperature: 0,
      stopSequences: ['\n', '\r'],
      maxOutputTokens,
      ...(opts.thinkingMode === 'budget_zero'
        ? { thinkingConfig: { thinkingBudget: 0 } }
        : opts.thinkingMode === 'level_minimal'
          ? { thinkingConfig: { thinkingLevel: 'minimal' } }
          : {}),
    };

    const body = {
      systemInstruction: {
        parts: [{ text: CHAT_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userContent }],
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

  /**
   * PA-253: Calls native Gemini `:generateContent` with `thinkingBudget: 0` by
   * default, falling back to `thinkingLevel: 'minimal'` and then omitting
   * `thinkingConfig` when a model rejects the parameter, caching the working
   * mode per `(provider, baseUrl, model)`.
   */
  private async callGeminiWithThinkingFallback(opts: {
    cacheKey: string;
    baseUrl: string;
    apiKey: string | null;
    modelId: string;
    contextPrompt: string;
    isWarmup: boolean;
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

  /**
   * Calls `/v1/completions` with automatic `cache_prompt` rejection fallback
   * (persisting `sendCachePrompt: false` when the endpoint rejects the extra field).
   */
  private async callCompletionsWithParamFallback(opts: {
    cacheKey: string;
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    prompt: string;
    maxTokens: number;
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

  /**
   * Calls `/v1/chat/completions` with `reasoning_effort: "none"` (PA-245),
   * dropping it on a 400/422 the same way `cache_prompt` is dropped on
   * `/v1/completions` and remembering the capability per `(provider, baseUrl, model)`.
   */
  private async callChatWithParamFallback(opts: {
    cacheKey: string;
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    contextPrompt: string;
    isWarmup: boolean;
    maxTokens: number;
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

  /**
   * PA-245: Runs (or joins an in-flight) short fixed plain-completion probe for
   * `(provider, baseUrl, model)` and caches the detected wire mode & reason.
   */
  private async runAutoProbe(opts: {
    cacheKey: string;
    baseUrl: string;
    headers: Record<string, string>;
    modelId: string;
    modelRowId: string;
    device: AutocompleteDevice;
    contextLevel: AutocompleteContextLevel;
    timeoutMs: number;
    signal?: AbortSignal;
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
            maxTokens: MAX_COMPLETION_TOKENS,
            signal: controller.signal,
            wasTimedOut: () => timedOut,
          });
          if (res.ok) {
            // PA-308: Record the probe once inside the deduplicated flight so
            // concurrent callers sharing this probe never double-count tokens.
            if (this.opts.metrics) {
              try {
                this.opts.metrics.recordServerRequest({
                  requestId: crypto.randomUUID(),
                  modelId: opts.modelRowId,
                  wireMode: 'completions',
                  device: opts.device,
                  contextLevel: opts.contextLevel,
                  outcome: 'warmup',
                  latencyMs: res.latencyMs,
                  typedPrefixChars: 0,
                  usage: res.usage,
                });
              } catch {
                // Metrics failures must never affect completion responses or typing.
              }
            }
            // Rule 2: bloated `usage.prompt_tokens` exposes chat-template wrapping.
            if (isPromptTokensSuspiciouslyHigh(AUTOCOMPLETE_PROBE_PROMPT, res.usage?.promptTokens)) {
              this.setAutoProbe(opts.cacheKey, 'chat-completions', 'rewritten_to_chat');
              return {
                ok: true,
                mode: 'chat-completions',
                reason: 'rewritten_to_chat',
                latencyMs: res.latencyMs,
              };
            }
            // Rule 3: assistant-style opening fallback when `usage` is absent/low.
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
          // Rule 1: 404/405/501/400/422 (or non-completions response) -> chat.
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
          // Transient error (5xx, 401/403/429, network) -> do not cache a mode.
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

  async complete(input: RunCompletionInput): Promise<PromptCompletionResponse> {
    const empty: PromptCompletionResponse = { completion: '', latencyMs: null, wireMode: null };
    if (input.signal?.aborted) return empty;

    const isWarmup = input.warmup === true;
    const typedText = isWarmup ? '' : input.text;
    const device: AutocompleteDevice = input.device ?? 'desktop';
    const settings = readPlannerSettings(this.opts.db);
    // PA-247: The server's stored `autocompleteContextLevel` setting is strictly
    // authoritative — callers can never opt into `'rich'` without server opt-in
    // and stale tabs on other devices cannot override a Settings change.
    const contextLevel: AutocompleteContextLevel =
      settings.autocompleteContextLevel ?? DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL;
    const requestId = isWarmup ? null : crypto.randomUUID();
    const requestStartedAt = Date.now();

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

    const configuredId = settings.autocompleteModelId;
    if (!configuredId) {
      if (!isWarmup && typedText.trim().length > 0) {
        recordMetric('skipped', { modelId: null, wireMode: null, latencyMs: null });
        return { ...empty, requestId, contextLevel };
      }
      return { ...empty, contextLevel };
    }

    const model = readPlannerModelById(this.opts.db, configuredId);
    if (!model) {
      if (!isWarmup && typedText.trim().length > 0) {
        recordMetric('skipped', { modelId: null, wireMode: null, latencyMs: null });
        return { ...empty, requestId, contextLevel };
      }
      return { ...empty, contextLevel };
    }
    const provider = readPlannerProvider(this.opts.db, model.providerId);
    if (!provider || !provider.baseUrl || isSubscriptionProviderKind(provider.kind)) {
      if (!isWarmup && typedText.trim().length > 0) {
        recordMetric('skipped', { modelId: null, wireMode: null, latencyMs: null });
        return { ...empty, requestId, contextLevel };
      }
      return { ...empty, contextLevel };
    }

    const requestType = settings.autocompleteRequestType;
    const { apiKey, error: secretError } = decryptPlannerProviderSecret(provider, this.opts.encKey);
    if (secretError !== null) {
      const secretWireMode: PromptCompletionWireMode =
        provider.kind === 'gemini'
          ? 'gemini'
          : requestType === 'chat'
            ? 'chat-completions'
            : 'completions';
      this.logFailureBurst({
        providerId: provider.id,
        modelId: model.modelId,
        wireMode: secretWireMode,
        errorCode: 'secret_unreadable',
      });
      recordMetric('error', { modelId: model.id, wireMode: secretWireMode, latencyMs: null });
      return isWarmup
        ? { ...empty, contextLevel }
        : { ...empty, requestId, modelId: model.id, contextLevel };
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
            contextWindow: model.contextWindow ?? null,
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

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    };
    const cacheKey = this.wireKey(provider.id, provider.baseUrl, model.modelId);
    const maxTokens = isWarmup ? 1 : MAX_COMPLETION_TOKENS;

    const recordUpstreamFailure = (
      failedWireMode: PromptCompletionWireMode,
      errorCode?: string,
      partialUsage?: PlannerLlmUsage | null,
      partialUsageRequests?: number,
    ): PromptCompletionResponse => {
      // Client-aborted requests (`AbortController`) have no upstream `usage`
      // response; reported token totals are therefore a lower bound for cloud APIs.
      if (input.signal?.aborted) return empty;
      const isTimeout = timedOut || errorCode === 'timeout';
      recordMetric(isTimeout ? 'timeout' : 'error', {
        modelId: model.id,
        wireMode: failedWireMode,
        latencyMs: Math.max(0, Date.now() - requestStartedAt),
        ...(partialUsage !== undefined ? { usage: partialUsage } : {}),
        ...(partialUsageRequests !== undefined ? { usageRequests: partialUsageRequests } : {}),
      });
      return isWarmup
        ? { ...empty, contextLevel }
        : { ...empty, requestId, modelId: model.id, contextLevel };
    };

    try {
      let wireMode: PromptCompletionWireMode;
      let rawText = '';
      let latencyMs: number | null = null;
      let usage: PlannerLlmUsage | null = null;
      let usageRequests = 0;

      if (provider.kind === 'gemini') {
        // PA-253: Native Gemini `:generateContent` — skip `/completions` auto-probe.
        wireMode = 'gemini';
        const geminiRes = await this.callGeminiWithThinkingFallback({
          cacheKey,
          baseUrl: provider.baseUrl,
          apiKey,
          modelId: model.modelId,
          contextPrompt,
          isWarmup,
          signal: controller.signal,
          wasTimedOut: () => timedOut,
        });
        if (!geminiRes.ok) {
          if (!input.signal?.aborted) {
            this.logFailureBurst({
              providerId: provider.id,
              modelId: model.modelId,
              wireMode: 'gemini',
              ...(geminiRes.status !== undefined ? { status: geminiRes.status } : {}),
              ...(geminiRes.errorCode !== undefined ? { errorCode: geminiRes.errorCode } : {}),
            });
          }
          return recordUpstreamFailure('gemini', geminiRes.errorCode);
        }
        rawText = geminiRes.text;
        latencyMs = geminiRes.latencyMs;
        usage = geminiRes.usage;
        usageRequests = geminiRes.usage ? 1 : 0;
      } else if (requestType === 'completions') {
        // Explicit Plain completion: always /v1/completions, no probing, no fallback.
        wireMode = 'completions';
        const res = await this.callCompletionsWithParamFallback({
          cacheKey,
          baseUrl: provider.baseUrl,
          headers,
          modelId: model.modelId,
          prompt: contextPrompt,
          maxTokens,
          signal: controller.signal,
          wasTimedOut: () => timedOut,
        });
        if (!res.ok) {
          if (!input.signal?.aborted) {
            this.logFailureBurst({
              providerId: provider.id,
              modelId: model.modelId,
              wireMode: 'completions',
              ...(res.status !== undefined ? { status: res.status } : {}),
              ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
            });
          }
          return recordUpstreamFailure('completions', res.errorCode);
        }
        rawText = res.text;
        latencyMs = res.latencyMs;
        usage = res.usage;
        usageRequests = res.usage ? 1 : 0;
      } else if (requestType === 'chat') {
        // Explicit Chat: always /v1/chat/completions, no probing.
        wireMode = 'chat-completions';
        const chatRes = await this.callChatWithParamFallback({
          cacheKey,
          baseUrl: provider.baseUrl,
          headers,
          modelId: model.modelId,
          contextPrompt,
          isWarmup,
          maxTokens,
          signal: controller.signal,
          wasTimedOut: () => timedOut,
        });
        if (!chatRes.ok) {
          if (!input.signal?.aborted) {
            this.logFailureBurst({
              providerId: provider.id,
              modelId: model.modelId,
              wireMode: 'chat-completions',
              ...(chatRes.status !== undefined ? { status: chatRes.status } : {}),
              ...(chatRes.errorCode !== undefined ? { errorCode: chatRes.errorCode } : {}),
            });
          }
          return recordUpstreamFailure('chat-completions', chatRes.errorCode);
        }
        rawText = chatRes.text;
        latencyMs = chatRes.latencyMs;
        usage = chatRes.usage;
        usageRequests = chatRes.usage ? 1 : 0;
      } else {
        // Auto mode: probe once per (provider, baseUrl, model), then use cached mode.
        const cached = this.getAutoProbe(cacheKey);
        if (!cached) {
          const probe = await this.runAutoProbe({
            cacheKey,
            baseUrl: provider.baseUrl,
            headers,
            modelId: model.modelId,
            modelRowId: model.id,
            device,
            contextLevel,
            timeoutMs,
            signal: controller.signal,
          });
          if (!probe.ok) {
            if (!input.signal?.aborted) {
              this.logFailureBurst({
                providerId: provider.id,
                modelId: model.modelId,
                wireMode: 'completions',
                ...(probe.status !== undefined ? { status: probe.status } : {}),
                ...(probe.errorCode !== undefined ? { errorCode: probe.errorCode } : {}),
              });
            }
            return recordUpstreamFailure('completions', probe.errorCode);
          }
          if (isWarmup && probe.mode === 'completions') {
            this.clearFailureBurst();
            writePlannerAutocompleteModelLatencyMs(this.opts.db, probe.latencyMs);
            return { completion: '', latencyMs: probe.latencyMs, wireMode: 'completions', contextLevel };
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
            prompt: contextPrompt,
            maxTokens,
            signal: controller.signal,
            wasTimedOut: () => timedOut,
          });
          if (res.ok) {
            usage = res.usage;
            usageRequests = res.usage ? 1 : 0;
            if (!isWarmup && isAssistantStyleReply(res.text)) {
              // PA-245 / PA-308: During normal typing, an assistant-style plain reply
              // flips the cached mode to chat and retries via /v1/chat/completions;
              // sum usage from both calls so the first call's tokens are not dropped.
              this.setAutoProbe(cacheKey, 'chat-completions', 'assistant_reply');
              wireMode = 'chat-completions';
              const chatRes = await this.callChatWithParamFallback({
                cacheKey,
                baseUrl: provider.baseUrl,
                headers,
                modelId: model.modelId,
                contextPrompt,
                isWarmup: false,
                maxTokens,
                signal: controller.signal,
                wasTimedOut: () => timedOut,
              });
              if (!chatRes.ok) {
                if (!input.signal?.aborted) {
                  this.logFailureBurst({
                    providerId: provider.id,
                    modelId: model.modelId,
                    wireMode: 'chat-completions',
                    ...(chatRes.status !== undefined ? { status: chatRes.status } : {}),
                    ...(chatRes.errorCode !== undefined ? { errorCode: chatRes.errorCode } : {}),
                  });
                }
                return recordUpstreamFailure('chat-completions', chatRes.errorCode, usage, usageRequests);
              }
              rawText = chatRes.text;
              latencyMs = chatRes.latencyMs;
              usage = sumUsage(usage, chatRes.usage);
              usageRequests += chatRes.usage ? 1 : 0;
            } else {
              rawText = res.text;
              latencyMs = res.latencyMs;
            }
          } else if (input.signal?.aborted) {
            return empty;
          } else if (res.fallback) {
            this.setAutoProbe(cacheKey, 'chat-completions', completionsFallbackReason(res));
            wireMode = 'chat-completions';
            const chatRes = await this.callChatWithParamFallback({
              cacheKey,
              baseUrl: provider.baseUrl,
              headers,
              modelId: model.modelId,
              contextPrompt,
              isWarmup,
              maxTokens,
              signal: controller.signal,
              wasTimedOut: () => timedOut,
            });
            if (!chatRes.ok) {
              if (!input.signal?.aborted) {
                this.logFailureBurst({
                  providerId: provider.id,
                  modelId: model.modelId,
                  wireMode: 'chat-completions',
                  ...(chatRes.status !== undefined ? { status: chatRes.status } : {}),
                  ...(chatRes.errorCode !== undefined ? { errorCode: chatRes.errorCode } : {}),
                });
              }
              return recordUpstreamFailure('chat-completions', chatRes.errorCode);
            }
            rawText = chatRes.text;
            latencyMs = chatRes.latencyMs;
            usage = chatRes.usage;
            usageRequests = chatRes.usage ? 1 : 0;
          } else {
            this.logFailureBurst({
              providerId: provider.id,
              modelId: model.modelId,
              wireMode: 'completions',
              ...(res.status !== undefined ? { status: res.status } : {}),
              ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
            });
            return recordUpstreamFailure('completions', res.errorCode);
          }
        } else {
          const chatRes = await this.callChatWithParamFallback({
            cacheKey,
            baseUrl: provider.baseUrl,
            headers,
            modelId: model.modelId,
            contextPrompt,
            isWarmup,
            maxTokens,
            signal: controller.signal,
            wasTimedOut: () => timedOut,
          });
          if (!chatRes.ok) {
            if (!input.signal?.aborted) {
              this.logFailureBurst({
                providerId: provider.id,
                modelId: model.modelId,
                wireMode: 'chat-completions',
                ...(chatRes.status !== undefined ? { status: chatRes.status } : {}),
                ...(chatRes.errorCode !== undefined ? { errorCode: chatRes.errorCode } : {}),
              });
            }
            return recordUpstreamFailure('chat-completions', chatRes.errorCode);
          }
          rawText = chatRes.text;
          latencyMs = chatRes.latencyMs;
          usage = chatRes.usage;
          usageRequests = chatRes.usage ? 1 : 0;
        }
      }

      this.clearFailureBurst();
      if (isWarmup) {
        recordMetric('warmup', {
          modelId: model.id,
          wireMode,
          latencyMs,
          usage,
          usageRequests,
        });
        if (latencyMs !== null) {
          writePlannerAutocompleteModelLatencyMs(this.opts.db, latencyMs);
        }
        return { completion: '', latencyMs, wireMode, contextLevel };
      }

      const rawContainsFenceEcho =
        builtRich !== null &&
        (rawText.includes('<<<CONVERSATION') ||
          rawText.includes('<<<END') ||
          (builtRich.nonce.length >= 8 && rawText.includes(builtRich.nonce.slice(0, 8))));
      const extracted = rawContainsFenceEcho
        ? ({ completion: '', reason: 'filtered' } as const)
        : extractCompletionSuffixWithReason({
            typedText,
            cutPrompt,
            partialWord,
            rawAnswer: rawText,
          });
      recordMetric(extracted.reason, {
        modelId: model.id,
        wireMode,
        latencyMs,
        usage,
        usageRequests,
        ...(extracted.reason === 'answered'
          ? {
              suggestionChars: extracted.completion.length,
              suggestionWords: countSuggestionWords(extracted.completion),
            }
          : extracted.reason === 'filtered'
            ? { suggestionText: rawText }
            : {}),
      });
      return {
        completion: extracted.completion,
        latencyMs,
        wireMode,
        requestId,
        modelId: model.id,
        contextLevel,
      };
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }
}
