import { z } from 'zod';
import {
  AutocompleteContextLevel,
  AutocompleteDevice,
  PromptCompletionWireMode,
} from './prompt-history.js';

/**
 * PA-246: Autocomplete metrics (daily counters + bounded event log) schemas.
 *
 * Privacy invariants:
 * - Prompt text, drafts, and completions are never written to server logs.
 * - `typedText` and `suggestionText` are optional debugging fields that the
 *   server unconditionally drops unless `autocompleteLogText` is explicitly
 *   enabled by a human operator.
 * - `contextLevel` starts at `'basic'` now so PA-247 (`'rich'`) can be measured
 *   directly against this baseline.
 */

export const AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS = 200;
export const AUTOCOMPLETE_METRICS_MAX_BATCH_BYTES = 64 * 1024;
export const AUTOCOMPLETE_METRICS_RETENTION_DAYS = 90;
export const AUTOCOMPLETE_EVENTS_RETENTION_DAYS = 14;
export const AUTOCOMPLETE_EVENTS_MAX_ROWS = 20_000;

/** Upper bounds (ms) for server-side latency histogram buckets. */
export const AUTOCOMPLETE_LATENCY_BUCKETS_MS = [
  50, 100, 150, 250, 400, 600, 1000, 2000, 5000,
] as const;

export const AutocompleteSurface = z.enum(['prompt', 'note']);
export type AutocompleteSurface = z.infer<typeof AutocompleteSurface>;

export const DEFAULT_AUTOCOMPLETE_SURFACE: AutocompleteSurface = 'prompt';

export const AutocompleteSurfaceFilter = z.enum(['all', 'prompt', 'note']);
export type AutocompleteSurfaceFilter = z.infer<typeof AutocompleteSurfaceFilter>;

export const AutocompleteMetricSource = z.enum([
  'suggestion',
  'history',
  'ngram',
  'vocabulary',
  'dictionary',
  'model',
]);
export type AutocompleteMetricSource = z.infer<typeof AutocompleteMetricSource>;

export const AutocompleteClientOutcome = z.enum([
  'shown',
  'accepted_full',
  'accepted_partial',
  'dismissed',
  'typed_through',
  'diverged',
]);
export type AutocompleteClientOutcome = z.infer<typeof AutocompleteClientOutcome>;

export const AutocompleteServerOutcome = z.enum([
  'answered',
  'empty',
  'filtered',
  'error',
  'timeout',
  'skipped',
  'warmup',
]);
export type AutocompleteServerOutcome = z.infer<typeof AutocompleteServerOutcome>;

export const AutocompleteEventOutcome = z.enum([
  'shown',
  'accepted_full',
  'accepted_partial',
  'dismissed',
  'typed_through',
  'diverged',
  'answered',
  'empty',
  'filtered',
  'error',
  'timeout',
  'skipped',
  'warmup',
]);
export type AutocompleteEventOutcome = z.infer<typeof AutocompleteEventOutcome>;

/**
 * Note (PA-308): Token/usage counts are strictly server-only and deliberately
 * omitted from this schema (Zod strips any unknown client-supplied token fields,
 * and `AutocompleteMetricsStore.recordClientBatch` always writes 0/null).
 */
export const AutocompleteMetricEventInput = z.object({
  ts: z.number().int().nonnegative(),
  requestId: z.string().max(128).nullable().optional(),
  surface: AutocompleteSurface.optional().default('prompt'),
  source: AutocompleteMetricSource,
  modelId: z.string().max(200).nullable().optional(),
  wireMode: PromptCompletionWireMode.nullable().optional(),
  device: AutocompleteDevice,
  contextLevel: AutocompleteContextLevel.optional().default('basic'),
  outcome: AutocompleteClientOutcome,
  suggestionChars: z.number().int().min(0).max(100_000).optional().default(0),
  suggestionWords: z.number().int().min(0).max(20_000).optional().default(0),
  typedPrefixChars: z.number().int().min(0).max(100_000).optional().default(0),
  visibleMs: z.number().int().min(0).max(86_400_000).nullable().optional(),
  acceptAfterMs: z.number().int().min(0).max(86_400_000).nullable().optional(),
  acceptedChars: z.number().int().min(0).max(100_000).optional().default(0),
  typedThroughChars: z.number().int().min(0).max(100_000).optional().default(0),
  latencyMs: z.number().int().min(0).max(600_000).nullable().optional(),
  /**
   * True when an earlier periodic/visibility flush already recorded a `shown`
   * snapshot for this exact impression so the server avoids double-counting `shown`.
   */
  alreadyCountedShown: z.boolean().optional(),
  /** Optional debug fields — dropped server-side when `autocompleteLogText` is off. */
  typedText: z.string().max(4000).nullable().optional(),
  suggestionText: z.string().max(4000).nullable().optional(),
});
export type AutocompleteMetricEventInput = z.infer<typeof AutocompleteMetricEventInput>;

export const AutocompleteMetricsBatchRequest = z.object({
  events: z.array(AutocompleteMetricEventInput).max(AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS),
});
export type AutocompleteMetricsBatchRequest = z.infer<typeof AutocompleteMetricsBatchRequest>;

export const AutocompleteMetricsBatchResponse = z.object({
  recorded: z.number().int().nonnegative(),
});
export type AutocompleteMetricsBatchResponse = z.infer<typeof AutocompleteMetricsBatchResponse>;

export const AutocompleteEventLogEntry = z.object({
  ts: z.number().int(),
  requestId: z.string().nullable(),
  surface: AutocompleteSurface,
  source: AutocompleteMetricSource,
  modelId: z.string().nullable(),
  wireMode: PromptCompletionWireMode.nullable(),
  device: AutocompleteDevice,
  contextLevel: AutocompleteContextLevel,
  outcome: AutocompleteEventOutcome,
  suggestionChars: z.number().int().nonnegative(),
  suggestionWords: z.number().int().nonnegative(),
  typedPrefixChars: z.number().int().nonnegative(),
  visibleMs: z.number().int().nonnegative().nullable(),
  acceptAfterMs: z.number().int().nonnegative().nullable(),
  acceptedChars: z.number().int().nonnegative(),
  typedThroughChars: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative().nullable(),
  /** PA-308: Total input tokens (including cached input); strictly server-recorded. */
  promptTokens: z.number().int().nonnegative().nullable(),
  /** PA-308: Total generated output tokens (including thinking/reasoning tokens); strictly server-recorded. */
  completionTokens: z.number().int().nonnegative().nullable(),
  /** PA-308: Cached input tokens read when reported upstream; strictly server-recorded. */
  cacheReadTokens: z.number().int().nonnegative().nullable(),
  typedText: z.string().nullable(),
  suggestionText: z.string().nullable(),
});
export type AutocompleteEventLogEntry = z.infer<typeof AutocompleteEventLogEntry>;

export const AutocompleteRequestStats = z.object({
  /** Sum of non-warmup outcomes (`answered + empty + filtered + error + timeout + skipped`). */
  total: z.number().int().nonnegative(),
  answered: z.number().int().nonnegative(),
  empty: z.number().int().nonnegative(),
  filtered: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  timeout: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  /** PA-308: Warmup and auto-probe upstream calls; excluded from `total`, `attempted`, and rates. */
  warmup: z.number().int().nonnegative(),
  /** `(empty + filtered) / attempted`, or `null` when no request was attempted. */
  emptyRate: z.number().nullable(),
  /** `(error + timeout) / attempted`, or `null` when no request was attempted. */
  errorRate: z.number().nullable(),
  /** `(empty + filtered + error + timeout) / attempted`, or `null` when no request was attempted. */
  emptyOrErrorRate: z.number().nullable(),
});
export type AutocompleteRequestStats = z.infer<typeof AutocompleteRequestStats>;

export const AutocompleteStatsRow = z.object({
  surface: AutocompleteSurface,
  source: AutocompleteMetricSource,
  modelId: z.string().nullable(),
  modelLabel: z.string().nullable(),
  providerLabel: z.string().nullable(),
  wireMode: PromptCompletionWireMode.nullable(),
  contextLevel: AutocompleteContextLevel,
  shown: z.number().int().nonnegative(),
  acceptedFull: z.number().int().nonnegative(),
  acceptedPartial: z.number().int().nonnegative(),
  acceptedChars: z.number().int().nonnegative(),
  dismissed: z.number().int().nonnegative(),
  typedThrough: z.number().int().nonnegative(),
  typedThroughChars: z.number().int().nonnegative(),
  diverged: z.number().int().nonnegative(),
  acceptedRate: z.number().nullable(),
  typedThroughRate: z.number().nullable(),
  dismissedRate: z.number().nullable(),
  requests: AutocompleteRequestStats,
  latencyP50Ms: z.number().int().nonnegative().nullable(),
  latencyP95Ms: z.number().int().nonnegative().nullable(),
  /** PA-308: Total prompt/input tokens (including cached input). */
  promptTokens: z.number().int().nonnegative(),
  /** PA-308: Total generated completion/output tokens (including reasoning/thinking). */
  completionTokens: z.number().int().nonnegative(),
  /** PA-308: Cached input tokens read. */
  cacheReadTokens: z.number().int().nonnegative(),
  /** PA-308: Cached input tokens written. */
  cacheWriteTokens: z.number().int().nonnegative(),
  /** PA-308: Upstream calls that returned a usage payload (0 distinguishes omitted usage from 0 tokens). */
  usageRequests: z.number().int().nonnegative(),
  /** PA-308: Estimated USD cost from Settings → Models prices, or `null` when unpriced / no usage. */
  estimatedCostUsd: z.number().nonnegative().nullable(),
});
export type AutocompleteStatsRow = z.infer<typeof AutocompleteStatsRow>;

export const AutocompleteStatsResponse = z.object({
  days: z.number().int().min(1).max(AUTOCOMPLETE_METRICS_RETENTION_DAYS),
  sinceDay: z.string(),
  untilDay: z.string(),
  rows: z.array(AutocompleteStatsRow),
  eventCount: z.number().int().nonnegative(),
  totals: z.object({
    shown: z.number().int().nonnegative(),
    acceptedFull: z.number().int().nonnegative(),
    acceptedPartial: z.number().int().nonnegative(),
    acceptedChars: z.number().int().nonnegative(),
    dismissed: z.number().int().nonnegative(),
    typedThrough: z.number().int().nonnegative(),
    typedThroughChars: z.number().int().nonnegative(),
    diverged: z.number().int().nonnegative(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    usageRequests: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().nullable(),
  }),
});
export type AutocompleteStatsResponse = z.infer<typeof AutocompleteStatsResponse>;

export const ClearAutocompleteMetricsResponse = z.object({
  deleted: z.number().int().nonnegative(),
});
export type ClearAutocompleteMetricsResponse = z.infer<typeof ClearAutocompleteMetricsResponse>;
