import {
  AUTOCOMPLETE_EVENTS_MAX_ROWS,
  AUTOCOMPLETE_EVENTS_RETENTION_DAYS,
  AUTOCOMPLETE_LATENCY_BUCKETS_MS,
  AUTOCOMPLETE_METRICS_RETENTION_DAYS,
  DEFAULT_AUTOCOMPLETE_SURFACE,
  type AutocompleteContextLevel,
  type AutocompleteDevice,
  type AutocompleteEventLogEntry,
  type AutocompleteEventOutcome,
  type AutocompleteMetricEventInput,
  type AutocompleteMetricSource,
  type AutocompleteServerOutcome,
  type AutocompleteStatsResponse,
  type AutocompleteStatsRow,
  type AutocompleteSurface,
  type AutocompleteSurfaceFilter,
  type PromptCompletionWireMode,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import { roundTripCostUsd, type PlannerModelPrices } from '../planner/cost.js';
import type { PlannerLlmUsage } from '../planner/llm-client.js';
import { readPlannerAutocompleteLogText } from '../planner/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_STORED_TEXT_CHARS = 4000;

const SOURCE_ORDER: Record<AutocompleteMetricSource, number> = {
  suggestion: 0,
  history: 1,
  ngram: 2,
  vocabulary: 3,
  dictionary: 4,
  model: 5,
};

const SURFACE_ORDER: Record<AutocompleteSurface, number> = {
  prompt: 0,
  note: 1,
};

/** Formats an epoch millisecond timestamp as UTC `YYYY-MM-DD`. */
export function utcDayString(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** Maps a non-negative latency (ms) into bucket index `0..9` (`9` is `> 5000ms`). */
export function latencyBucketIndex(latencyMs: number): number {
  const clamped = Math.max(0, Math.round(latencyMs));
  for (let i = 0; i < AUTOCOMPLETE_LATENCY_BUCKETS_MS.length; i += 1) {
    if (clamped <= AUTOCOMPLETE_LATENCY_BUCKETS_MS[i]!) return i;
  }
  return AUTOCOMPLETE_LATENCY_BUCKETS_MS.length;
}

/**
 * Estimates a latency percentile (e.g. `0.5` or `0.95`) from the 10-bucket
 * histogram using linear interpolation within the matching bucket.
 */
export function computeHistogramPercentile(
  counts: readonly number[],
  percentile: number,
  sumMs: number,
): number | null {
  let total = 0;
  for (const c of counts) total += c;
  if (total <= 0) return null;

  const target = Math.min(1, Math.max(0, percentile)) * total;
  let cum = 0;
  let lo = 0;
  for (let i = 0; i < counts.length; i += 1) {
    const count = counts[i] ?? 0;
    const hi =
      i < AUTOCOMPLETE_LATENCY_BUCKETS_MS.length
        ? AUTOCOMPLETE_LATENCY_BUCKETS_MS[i]!
        : Number.POSITIVE_INFINITY;
    if (count > 0 && cum + count >= target) {
      if (!Number.isFinite(hi)) {
        return Math.max(
          AUTOCOMPLETE_LATENCY_BUCKETS_MS[AUTOCOMPLETE_LATENCY_BUCKETS_MS.length - 1]!,
          Math.round(sumMs / total),
        );
      }
      const frac = Math.min(1, Math.max(0, (target - cum) / count));
      return Math.round(lo + frac * (hi - lo));
    }
    cum += count;
    if (Number.isFinite(hi)) lo = hi;
  }
  return AUTOCOMPLETE_LATENCY_BUCKETS_MS[AUTOCOMPLETE_LATENCY_BUCKETS_MS.length - 1]!;
}

function clampStoredText(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  if (text.length <= MAX_STORED_TEXT_CHARS) return text;
  return text.slice(0, MAX_STORED_TEXT_CHARS);
}

function clampTokenCount(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function clampNullableTokenCount(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

export interface ServerRequestMetricInput {
  ts?: number;
  requestId: string;
  /** PA-313: Originating surface (`'prompt'` by default, `'note'` for note editor). */
  surface?: AutocompleteSurface;
  modelId: string | null;
  wireMode: PromptCompletionWireMode | null;
  device: AutocompleteDevice;
  contextLevel: AutocompleteContextLevel;
  outcome: AutocompleteServerOutcome;
  latencyMs: number | null;
  typedPrefixChars: number;
  suggestionChars?: number;
  suggestionWords?: number;
  typedText?: string | null;
  suggestionText?: string | null;
  /** PA-308: Normalized upstream token usage (strictly server-side). */
  usage?: PlannerLlmUsage | null;
  /**
   * PA-308: Number of upstream calls that returned a usage payload for this record.
   * Defaults to `1` when `usage` is provided (`0` otherwise); pass `2` when an
   * `auto`-mode `assistant_reply` retry combines two calls that both reported usage.
   */
  usageRequests?: number;
}

export interface AutocompleteMetricsPruneResult {
  prunedMetrics: number;
  prunedEventsByAge: number;
  prunedEventsByCap: number;
}

export interface AutocompleteMetricsStoreOptions {
  retentionDays?: number;
  eventRetentionDays?: number;
  maxEventRows?: number;
}

interface AggregatedMetricsRow {
  surface: AutocompleteSurface;
  source: AutocompleteMetricSource;
  model_id: string;
  wire_mode: string;
  context_level: AutocompleteContextLevel;
  shown: number;
  accepted_full: number;
  accepted_partial: number;
  accepted_chars: number;
  dismissed: number;
  typed_through: number;
  typed_through_chars: number;
  diverged: number;
  req_answered: number;
  req_empty: number;
  req_filtered: number;
  req_error: number;
  req_timeout: number;
  req_skipped: number;
  req_warmup: number;
  lat_le_50: number;
  lat_le_100: number;
  lat_le_150: number;
  lat_le_250: number;
  lat_le_400: number;
  lat_le_600: number;
  lat_le_1000: number;
  lat_le_2000: number;
  lat_le_5000: number;
  lat_gt_5000: number;
  lat_sum_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_requests: number;
}

interface EventTableRow {
  ts: number;
  request_id: string | null;
  surface: AutocompleteSurface;
  source: AutocompleteMetricSource;
  model_id: string | null;
  wire_mode: PromptCompletionWireMode | null;
  device: AutocompleteDevice;
  context_level: AutocompleteContextLevel;
  outcome: AutocompleteEventOutcome;
  suggestion_chars: number;
  suggestion_words: number;
  typed_prefix_chars: number;
  visible_ms: number | null;
  accept_after_ms: number | null;
  accepted_chars: number;
  typed_through_chars: number;
  latency_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cache_read_tokens: number | null;
  typed_text: string | null;
  suggestion_text: string | null;
}

interface ModelLookupRow {
  id: string;
  label: string;
  provider_label: string | null;
  price_input: number | null;
  price_output: number | null;
  price_cache_read: number | null;
  price_cache_write: number | null;
}

const UPSERT_METRICS_SQL = `
  INSERT INTO autocomplete_metrics (
    day, surface, source, model_id, wire_mode, device, context_level,
    shown, accepted_full, accepted_partial, accepted_chars,
    dismissed, typed_through, typed_through_chars, diverged,
    req_answered, req_empty, req_filtered, req_error, req_timeout, req_skipped, req_warmup,
    lat_le_50, lat_le_100, lat_le_150, lat_le_250, lat_le_400,
    lat_le_600, lat_le_1000, lat_le_2000, lat_le_5000, lat_gt_5000, lat_sum_ms,
    prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, usage_requests
  ) VALUES (
    @day, @surface, @source, @model_id, @wire_mode, @device, @context_level,
    @shown, @accepted_full, @accepted_partial, @accepted_chars,
    @dismissed, @typed_through, @typed_through_chars, @diverged,
    @req_answered, @req_empty, @req_filtered, @req_error, @req_timeout, @req_skipped, @req_warmup,
    @lat_le_50, @lat_le_100, @lat_le_150, @lat_le_250, @lat_le_400,
    @lat_le_600, @lat_le_1000, @lat_le_2000, @lat_le_5000, @lat_gt_5000, @lat_sum_ms,
    @prompt_tokens, @completion_tokens, @cache_read_tokens, @cache_write_tokens, @usage_requests
  )
  ON CONFLICT (day, surface, source, model_id, wire_mode, device, context_level) DO UPDATE SET
    shown               = autocomplete_metrics.shown               + excluded.shown,
    accepted_full       = autocomplete_metrics.accepted_full       + excluded.accepted_full,
    accepted_partial    = autocomplete_metrics.accepted_partial    + excluded.accepted_partial,
    accepted_chars      = autocomplete_metrics.accepted_chars      + excluded.accepted_chars,
    dismissed           = autocomplete_metrics.dismissed           + excluded.dismissed,
    typed_through       = autocomplete_metrics.typed_through       + excluded.typed_through,
    typed_through_chars = autocomplete_metrics.typed_through_chars + excluded.typed_through_chars,
    diverged            = autocomplete_metrics.diverged            + excluded.diverged,
    req_answered        = autocomplete_metrics.req_answered        + excluded.req_answered,
    req_empty           = autocomplete_metrics.req_empty           + excluded.req_empty,
    req_filtered        = autocomplete_metrics.req_filtered        + excluded.req_filtered,
    req_error           = autocomplete_metrics.req_error           + excluded.req_error,
    req_timeout         = autocomplete_metrics.req_timeout         + excluded.req_timeout,
    req_skipped         = autocomplete_metrics.req_skipped         + excluded.req_skipped,
    req_warmup          = autocomplete_metrics.req_warmup          + excluded.req_warmup,
    lat_le_50           = autocomplete_metrics.lat_le_50           + excluded.lat_le_50,
    lat_le_100          = autocomplete_metrics.lat_le_100          + excluded.lat_le_100,
    lat_le_150          = autocomplete_metrics.lat_le_150          + excluded.lat_le_150,
    lat_le_250          = autocomplete_metrics.lat_le_250          + excluded.lat_le_250,
    lat_le_400          = autocomplete_metrics.lat_le_400          + excluded.lat_le_400,
    lat_le_600          = autocomplete_metrics.lat_le_600          + excluded.lat_le_600,
    lat_le_1000         = autocomplete_metrics.lat_le_1000         + excluded.lat_le_1000,
    lat_le_2000         = autocomplete_metrics.lat_le_2000         + excluded.lat_le_2000,
    lat_le_5000         = autocomplete_metrics.lat_le_5000         + excluded.lat_le_5000,
    lat_gt_5000         = autocomplete_metrics.lat_gt_5000         + excluded.lat_gt_5000,
    lat_sum_ms          = autocomplete_metrics.lat_sum_ms          + excluded.lat_sum_ms,
    prompt_tokens       = autocomplete_metrics.prompt_tokens       + excluded.prompt_tokens,
    completion_tokens   = autocomplete_metrics.completion_tokens   + excluded.completion_tokens,
    cache_read_tokens   = autocomplete_metrics.cache_read_tokens   + excluded.cache_read_tokens,
    cache_write_tokens  = autocomplete_metrics.cache_write_tokens  + excluded.cache_write_tokens,
    usage_requests      = autocomplete_metrics.usage_requests      + excluded.usage_requests
`;

const INSERT_EVENT_SQL = `
  INSERT INTO autocomplete_events (
    ts, request_id, surface, source, model_id, wire_mode, device, context_level,
    outcome, suggestion_chars, suggestion_words, typed_prefix_chars,
    visible_ms, accept_after_ms, accepted_chars, typed_through_chars,
    latency_ms, prompt_tokens, completion_tokens, cache_read_tokens,
    typed_text, suggestion_text
  ) VALUES (
    @ts, @request_id, @surface, @source, @model_id, @wire_mode, @device, @context_level,
    @outcome, @suggestion_chars, @suggestion_words, @typed_prefix_chars,
    @visible_ms, @accept_after_ms, @accepted_chars, @typed_through_chars,
    @latency_ms, @prompt_tokens, @completion_tokens, @cache_read_tokens,
    @typed_text, @suggestion_text
  )
`;

/**
 * PA-246: SQLite store for autocomplete daily counters (`autocomplete_metrics`)
 * and bounded event log (`autocomplete_events`).
 *
 * Privacy invariant: prompt/suggestion text is NEVER written to logs and is
 * dropped unconditionally unless `autocompleteLogText` is explicitly enabled.
 */
export class AutocompleteMetricsStore {
  private readonly retentionDays: number;
  private readonly eventRetentionDays: number;
  private readonly maxEventRows: number;

  constructor(
    private readonly db: Db,
    opts?: AutocompleteMetricsStoreOptions,
  ) {
    this.retentionDays = opts?.retentionDays ?? AUTOCOMPLETE_METRICS_RETENTION_DAYS;
    this.eventRetentionDays = opts?.eventRetentionDays ?? AUTOCOMPLETE_EVENTS_RETENTION_DAYS;
    this.maxEventRows = opts?.maxEventRows ?? AUTOCOMPLETE_EVENTS_MAX_ROWS;
  }

  /**
   * Records a validated client metrics batch atomically: upserts daily counters
   * and appends bounded event rows (dropping text when `autocompleteLogText` is off).
   */
  recordClientBatch(
    events: readonly AutocompleteMetricEventInput[],
    opts?: { logText?: boolean; now?: number },
  ): number {
    if (events.length === 0) return 0;
    const logText = opts?.logText ?? readPlannerAutocompleteLogText(this.db);
    const nowMs = opts?.now ?? Date.now();
    const maxAllowedTs = nowMs + MAX_FUTURE_CLOCK_SKEW_MS;

    const upsertStmt = this.db.prepare(UPSERT_METRICS_SQL);
    const insertEventStmt = this.db.prepare(INSERT_EVENT_SQL);

    const tx = this.db.transaction((): number => {
      for (const ev of events) {
        const ts = Math.min(ev.ts, maxAllowedTs);
        const day = utcDayString(ts);
        const surface: AutocompleteSurface = ev.surface ?? DEFAULT_AUTOCOMPLETE_SURFACE;
        // Local sources always carry null model_id / wire_mode and 'basic' context_level
        // so switching autocompleteContextLevel never splits local rows in the Settings table.
        const isModel = ev.source === 'model';
        const modelId = isModel ? ev.modelId?.trim() || null : null;
        const wireMode: PromptCompletionWireMode | null = isModel ? (ev.wireMode ?? null) : null;
        const contextLevel: AutocompleteContextLevel = isModel ? (ev.contextLevel ?? 'basic') : 'basic';

        const shownDelta = ev.alreadyCountedShown ? 0 : 1;
        const acceptedFullDelta = ev.outcome === 'accepted_full' ? 1 : 0;
        const acceptedPartialDelta = ev.outcome === 'accepted_partial' ? 1 : 0;
        const acceptedCharsDelta =
          ev.outcome === 'accepted_full' || ev.outcome === 'accepted_partial'
            ? ev.acceptedChars > 0
              ? ev.acceptedChars
              : ev.outcome === 'accepted_full'
                ? ev.suggestionChars
                : 0
            : 0;
        const dismissedDelta = ev.outcome === 'dismissed' ? 1 : 0;
        const typedThroughDelta = ev.outcome === 'typed_through' ? 1 : 0;
        const typedThroughCharsDelta = ev.outcome === 'typed_through' ? ev.typedThroughChars : 0;
        const divergedDelta = ev.outcome === 'diverged' ? 1 : 0;

        upsertStmt.run({
          day,
          surface,
          source: ev.source,
          model_id: modelId ?? '',
          wire_mode: wireMode ?? '',
          device: ev.device,
          context_level: contextLevel,
          shown: shownDelta,
          accepted_full: acceptedFullDelta,
          accepted_partial: acceptedPartialDelta,
          accepted_chars: acceptedCharsDelta,
          dismissed: dismissedDelta,
          typed_through: typedThroughDelta,
          typed_through_chars: typedThroughCharsDelta,
          diverged: divergedDelta,
          req_answered: 0,
          req_empty: 0,
          req_filtered: 0,
          req_error: 0,
          req_timeout: 0,
          req_skipped: 0,
          req_warmup: 0,
          lat_le_50: 0,
          lat_le_100: 0,
          lat_le_150: 0,
          lat_le_250: 0,
          lat_le_400: 0,
          lat_le_600: 0,
          lat_le_1000: 0,
          lat_le_2000: 0,
          lat_le_5000: 0,
          lat_gt_5000: 0,
          lat_sum_ms: 0,
          // PA-308: Token counts are strictly server-only; never accept them from clients.
          prompt_tokens: 0,
          completion_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          usage_requests: 0,
        });

        insertEventStmt.run({
          ts,
          request_id: ev.requestId?.trim() || null,
          surface,
          source: ev.source,
          model_id: modelId,
          wire_mode: wireMode,
          device: ev.device,
          context_level: contextLevel,
          outcome: ev.outcome,
          suggestion_chars: ev.suggestionChars,
          suggestion_words: ev.suggestionWords,
          typed_prefix_chars: ev.typedPrefixChars,
          visible_ms: ev.visibleMs ?? null,
          accept_after_ms: ev.acceptAfterMs ?? null,
          accepted_chars: acceptedCharsDelta,
          typed_through_chars: typedThroughCharsDelta,
          latency_ms: ev.latencyMs ?? null,
          prompt_tokens: null,
          completion_tokens: null,
          cache_read_tokens: null,
          typed_text: logText ? clampStoredText(ev.typedText) : null,
          suggestion_text: logText ? clampStoredText(ev.suggestionText) : null,
        });
      }

      this.enforceEventRowCap();
      return events.length;
    });

    return tx();
  }

  /**
   * Records one server-side completion (`POST /api/complete` or
   * `POST /api/notes/vaults/:id/complete`) request outcome, token usage,
   * and latency bucket into `autocomplete_metrics`.
   *
   * - `warmup` records `req_warmup` and token usage while staying out of the
   *   latency histogram, `requests.total`, and `attempted` / `emptyOrErrorRate`.
   * - Non-answered/non-warmup outcomes (`empty`, `filtered`, `error`, `timeout`,
   *   `skipped`) always append an event row so failures and partial-word
   *   rejections can be inspected in the JSONL export.
   * - `answered` and `warmup` emit a correlated server usage event row keyed by
   *   `request_id` only when upstream returned a `usage` payload (without
   *   double-counting `autocomplete_metrics`, which is upserted once here).
   */
  recordServerRequest(
    entry: ServerRequestMetricInput,
    opts?: { logText?: boolean },
  ): void {
    const ts = entry.ts ?? Date.now();
    const day = utcDayString(ts);
    const surface: AutocompleteSurface = entry.surface ?? DEFAULT_AUTOCOMPLETE_SURFACE;
    const modelId = entry.modelId?.trim() || null;
    const wireMode = entry.wireMode ?? null;
    const logText = opts?.logText ?? readPlannerAutocompleteLogText(this.db);
    const isWarmup = entry.outcome === 'warmup';

    const hasLatency =
      typeof entry.latencyMs === 'number' && Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0;
    const roundedLatency = hasLatency ? Math.round(entry.latencyMs!) : null;
    // Exclude warmup/probe calls from latency percentiles so cold-start loads
    // and tiny probes do not skew interactive p50/p95.
    const bucketIdx = !isWarmup && roundedLatency !== null ? latencyBucketIndex(roundedLatency) : -1;
    const latSumDelta = !isWarmup ? (roundedLatency ?? 0) : 0;

    const hasUsage = entry.usage !== null && entry.usage !== undefined;
    const promptTokens = hasUsage ? clampTokenCount(entry.usage!.promptTokens) : 0;
    const completionTokens = hasUsage ? clampTokenCount(entry.usage!.completionTokens) : 0;
    const cacheReadTokens = hasUsage ? clampTokenCount(entry.usage!.cacheReadTokens) : 0;
    const cacheWriteTokens = hasUsage ? clampTokenCount(entry.usage!.cacheWriteTokens) : 0;
    const usageRequestsDelta = hasUsage ? Math.max(1, Math.floor(entry.usageRequests ?? 1)) : 0;

    const upsertStmt = this.db.prepare(UPSERT_METRICS_SQL);
    const insertEventStmt = this.db.prepare(INSERT_EVENT_SQL);

    const tx = this.db.transaction((): void => {
      upsertStmt.run({
        day,
        surface,
        source: 'model',
        model_id: modelId ?? '',
        wire_mode: wireMode ?? '',
        device: entry.device,
        context_level: entry.contextLevel,
        shown: 0,
        accepted_full: 0,
        accepted_partial: 0,
        accepted_chars: 0,
        dismissed: 0,
        typed_through: 0,
        typed_through_chars: 0,
        diverged: 0,
        req_answered: entry.outcome === 'answered' ? 1 : 0,
        req_empty: entry.outcome === 'empty' ? 1 : 0,
        req_filtered: entry.outcome === 'filtered' ? 1 : 0,
        req_error: entry.outcome === 'error' ? 1 : 0,
        req_timeout: entry.outcome === 'timeout' ? 1 : 0,
        req_skipped: entry.outcome === 'skipped' ? 1 : 0,
        req_warmup: isWarmup ? 1 : 0,
        lat_le_50: bucketIdx === 0 ? 1 : 0,
        lat_le_100: bucketIdx === 1 ? 1 : 0,
        lat_le_150: bucketIdx === 2 ? 1 : 0,
        lat_le_250: bucketIdx === 3 ? 1 : 0,
        lat_le_400: bucketIdx === 4 ? 1 : 0,
        lat_le_600: bucketIdx === 5 ? 1 : 0,
        lat_le_1000: bucketIdx === 6 ? 1 : 0,
        lat_le_2000: bucketIdx === 7 ? 1 : 0,
        lat_le_5000: bucketIdx === 8 ? 1 : 0,
        lat_gt_5000: bucketIdx === 9 ? 1 : 0,
        lat_sum_ms: latSumDelta,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        cache_read_tokens: cacheReadTokens,
        cache_write_tokens: cacheWriteTokens,
        usage_requests: usageRequestsDelta,
      });

      const shouldInsertEvent = (entry.outcome !== 'answered' && !isWarmup) || hasUsage;
      if (shouldInsertEvent) {
        insertEventStmt.run({
          ts,
          request_id: entry.requestId,
          surface,
          source: 'model',
          model_id: modelId,
          wire_mode: wireMode,
          device: entry.device,
          context_level: entry.contextLevel,
          outcome: entry.outcome,
          suggestion_chars: entry.suggestionChars ?? 0,
          suggestion_words: entry.suggestionWords ?? 0,
          typed_prefix_chars: Math.max(0, Math.floor(entry.typedPrefixChars)),
          visible_ms: null,
          accept_after_ms: null,
          accepted_chars: 0,
          typed_through_chars: 0,
          latency_ms: roundedLatency,
          prompt_tokens: hasUsage ? promptTokens : null,
          completion_tokens: hasUsage ? completionTokens : null,
          cache_read_tokens: hasUsage ? clampNullableTokenCount(entry.usage!.cacheReadTokens) : null,
          typed_text: logText ? clampStoredText(entry.typedText) : null,
          suggestion_text: logText ? clampStoredText(entry.suggestionText) : null,
        });
        this.enforceEventRowCap();
      }
    });

    tx();
  }

  /**
   * Returns aggregated stats over the last `days` calendar days (UTC), grouped
   * per `(surface, source, modelId, wireMode, contextLevel)` so prompt and note
   * metrics never silently merge when `surface` is `'all'`.
   */
  getStats(
    days = 7,
    now = Date.now(),
    surface: AutocompleteSurfaceFilter = 'all',
  ): AutocompleteStatsResponse {
    const clampedDays = Math.min(this.retentionDays, Math.max(1, Math.floor(days)));
    const untilDay = utcDayString(now);
    const sinceDay = utcDayString(now - (clampedDays - 1) * DAY_MS);
    const filterSurface = surface === 'prompt' || surface === 'note' ? surface : null;

    const rawRows = (
      filterSurface !== null
        ? this.db
            .prepare(
              `SELECT
                 surface,
                 source,
                 model_id,
                 wire_mode,
                 context_level,
                 SUM(shown)               AS shown,
                 SUM(accepted_full)       AS accepted_full,
                 SUM(accepted_partial)    AS accepted_partial,
                 SUM(accepted_chars)      AS accepted_chars,
                 SUM(dismissed)           AS dismissed,
                 SUM(typed_through)       AS typed_through,
                 SUM(typed_through_chars) AS typed_through_chars,
                 SUM(diverged)            AS diverged,
                 SUM(req_answered)        AS req_answered,
                 SUM(req_empty)           AS req_empty,
                 SUM(req_filtered)        AS req_filtered,
                 SUM(req_error)           AS req_error,
                 SUM(req_timeout)         AS req_timeout,
                 SUM(req_skipped)         AS req_skipped,
                 SUM(req_warmup)          AS req_warmup,
                 SUM(lat_le_50)           AS lat_le_50,
                 SUM(lat_le_100)          AS lat_le_100,
                 SUM(lat_le_150)          AS lat_le_150,
                 SUM(lat_le_250)          AS lat_le_250,
                 SUM(lat_le_400)          AS lat_le_400,
                 SUM(lat_le_600)          AS lat_le_600,
                 SUM(lat_le_1000)         AS lat_le_1000,
                 SUM(lat_le_2000)         AS lat_le_2000,
                 SUM(lat_le_5000)         AS lat_le_5000,
                 SUM(lat_gt_5000)         AS lat_gt_5000,
                 SUM(lat_sum_ms)          AS lat_sum_ms,
                 SUM(prompt_tokens)       AS prompt_tokens,
                 SUM(completion_tokens)   AS completion_tokens,
                 SUM(cache_read_tokens)   AS cache_read_tokens,
                 SUM(cache_write_tokens)  AS cache_write_tokens,
                 SUM(usage_requests)      AS usage_requests
               FROM autocomplete_metrics
              WHERE day >= ? AND day <= ? AND surface = ?
              GROUP BY surface, source, model_id, wire_mode, context_level`,
            )
            .all(sinceDay, untilDay, filterSurface)
        : this.db
            .prepare(
              `SELECT
                 surface,
                 source,
                 model_id,
                 wire_mode,
                 context_level,
                 SUM(shown)               AS shown,
                 SUM(accepted_full)       AS accepted_full,
                 SUM(accepted_partial)    AS accepted_partial,
                 SUM(accepted_chars)      AS accepted_chars,
                 SUM(dismissed)           AS dismissed,
                 SUM(typed_through)       AS typed_through,
                 SUM(typed_through_chars) AS typed_through_chars,
                 SUM(diverged)            AS diverged,
                 SUM(req_answered)        AS req_answered,
                 SUM(req_empty)           AS req_empty,
                 SUM(req_filtered)        AS req_filtered,
                 SUM(req_error)           AS req_error,
                 SUM(req_timeout)         AS req_timeout,
                 SUM(req_skipped)         AS req_skipped,
                 SUM(req_warmup)          AS req_warmup,
                 SUM(lat_le_50)           AS lat_le_50,
                 SUM(lat_le_100)          AS lat_le_100,
                 SUM(lat_le_150)          AS lat_le_150,
                 SUM(lat_le_250)          AS lat_le_250,
                 SUM(lat_le_400)          AS lat_le_400,
                 SUM(lat_le_600)          AS lat_le_600,
                 SUM(lat_le_1000)         AS lat_le_1000,
                 SUM(lat_le_2000)         AS lat_le_2000,
                 SUM(lat_le_5000)         AS lat_le_5000,
                 SUM(lat_gt_5000)         AS lat_gt_5000,
                 SUM(lat_sum_ms)          AS lat_sum_ms,
                 SUM(prompt_tokens)       AS prompt_tokens,
                 SUM(completion_tokens)   AS completion_tokens,
                 SUM(cache_read_tokens)   AS cache_read_tokens,
                 SUM(cache_write_tokens)  AS cache_write_tokens,
                 SUM(usage_requests)      AS usage_requests
               FROM autocomplete_metrics
              WHERE day >= ? AND day <= ?
              GROUP BY surface, source, model_id, wire_mode, context_level`,
            )
            .all(sinceDay, untilDay)
    ) as AggregatedMetricsRow[];

    const modelRows = this.db
      .prepare(
        `SELECT m.id AS id,
                m.label AS label,
                p.label AS provider_label,
                m.price_input AS price_input,
                m.price_output AS price_output,
                m.price_cache_read AS price_cache_read,
                m.price_cache_write AS price_cache_write
           FROM planner_models m
           LEFT JOIN planner_providers p ON p.id = m.provider_id`,
      )
      .all() as ModelLookupRow[];
    const modelMap = new Map<string, ModelLookupRow>();
    for (const m of modelRows) modelMap.set(m.id, m);

    const totals: AutocompleteStatsResponse['totals'] = {
      shown: 0,
      acceptedFull: 0,
      acceptedPartial: 0,
      acceptedChars: 0,
      dismissed: 0,
      typedThrough: 0,
      typedThroughChars: 0,
      diverged: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      usageRequests: 0,
      estimatedCostUsd: null,
    };

    const rows: AutocompleteStatsRow[] = rawRows.map((row) => {
      const modelId = row.model_id || null;
      const wireMode = (row.wire_mode || null) as PromptCompletionWireMode | null;
      const lookup = modelId ? modelMap.get(modelId) : undefined;

      const prices: PlannerModelPrices | null =
        lookup && lookup.price_input !== null && lookup.price_output !== null
          ? {
              inputPricePerMTok: lookup.price_input,
              outputPricePerMTok: lookup.price_output,
              cacheReadPricePerMTok: lookup.price_cache_read,
              cacheWritePricePerMTok: lookup.price_cache_write,
            }
          : null;
      const estimatedCostUsd =
        row.source === 'model' && row.usage_requests > 0
          ? roundTripCostUsd(
              {
                promptTokens: row.prompt_tokens,
                completionTokens: row.completion_tokens,
                cacheReadTokens: row.cache_read_tokens > 0 ? row.cache_read_tokens : null,
                cacheWriteTokens: row.cache_write_tokens > 0 ? row.cache_write_tokens : null,
              },
              prices,
            )
          : null;

      totals.shown += row.shown;
      totals.acceptedFull += row.accepted_full;
      totals.acceptedPartial += row.accepted_partial;
      totals.acceptedChars += row.accepted_chars;
      totals.dismissed += row.dismissed;
      totals.typedThrough += row.typed_through;
      totals.typedThroughChars += row.typed_through_chars;
      totals.diverged += row.diverged;
      totals.promptTokens += row.prompt_tokens;
      totals.completionTokens += row.completion_tokens;
      totals.cacheReadTokens += row.cache_read_tokens;
      totals.cacheWriteTokens += row.cache_write_tokens;
      totals.usageRequests += row.usage_requests;
      if (estimatedCostUsd !== null) {
        totals.estimatedCostUsd = (totals.estimatedCostUsd ?? 0) + estimatedCostUsd;
      }

      const reqTotal =
        row.req_answered +
        row.req_empty +
        row.req_filtered +
        row.req_error +
        row.req_timeout +
        row.req_skipped;
      const attempted =
        row.req_answered + row.req_empty + row.req_filtered + row.req_error + row.req_timeout;

      const buckets = [
        row.lat_le_50,
        row.lat_le_100,
        row.lat_le_150,
        row.lat_le_250,
        row.lat_le_400,
        row.lat_le_600,
        row.lat_le_1000,
        row.lat_le_2000,
        row.lat_le_5000,
        row.lat_gt_5000,
      ];

      return {
        surface: row.surface,
        source: row.source,
        modelId,
        modelLabel: lookup?.label ?? null,
        providerLabel: lookup?.provider_label ?? null,
        wireMode,
        contextLevel: row.context_level,
        shown: row.shown,
        acceptedFull: row.accepted_full,
        acceptedPartial: row.accepted_partial,
        acceptedChars: row.accepted_chars,
        dismissed: row.dismissed,
        typedThrough: row.typed_through,
        typedThroughChars: row.typed_through_chars,
        diverged: row.diverged,
        acceptedRate:
          row.shown > 0 ? Math.min(1, (row.accepted_full + row.accepted_partial) / row.shown) : null,
        typedThroughRate: row.shown > 0 ? Math.min(1, row.typed_through / row.shown) : null,
        dismissedRate: row.shown > 0 ? Math.min(1, row.dismissed / row.shown) : null,
        requests: {
          total: reqTotal,
          answered: row.req_answered,
          empty: row.req_empty,
          filtered: row.req_filtered,
          error: row.req_error,
          timeout: row.req_timeout,
          skipped: row.req_skipped,
          warmup: row.req_warmup,
          emptyRate: attempted > 0 ? (row.req_empty + row.req_filtered) / attempted : null,
          errorRate: attempted > 0 ? (row.req_error + row.req_timeout) / attempted : null,
          emptyOrErrorRate:
            attempted > 0
              ? (row.req_empty + row.req_filtered + row.req_error + row.req_timeout) / attempted
              : null,
        },
        latencyP50Ms: computeHistogramPercentile(buckets, 0.5, row.lat_sum_ms),
        latencyP95Ms: computeHistogramPercentile(buckets, 0.95, row.lat_sum_ms),
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        cacheReadTokens: row.cache_read_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        usageRequests: row.usage_requests,
        estimatedCostUsd,
      };
    });

    rows.sort((a, b) => {
      const orderDiff = SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source];
      if (orderDiff !== 0) return orderDiff;
      const volDiff = b.shown + b.requests.total - (a.shown + a.requests.total);
      if (volDiff !== 0) return volDiff;
      const modelCmp = (a.modelLabel ?? a.modelId ?? '').localeCompare(b.modelLabel ?? b.modelId ?? '');
      if (modelCmp !== 0) return modelCmp;
      const wireCmp = (a.wireMode ?? '').localeCompare(b.wireMode ?? '');
      if (wireCmp !== 0) return wireCmp;
      const ctxCmp = a.contextLevel.localeCompare(b.contextLevel);
      if (ctxCmp !== 0) return ctxCmp;
      return SURFACE_ORDER[a.surface] - SURFACE_ORDER[b.surface];
    });

    const eventCountRow = (
      filterSurface !== null
        ? this.db
            .prepare('SELECT COUNT(*) AS count FROM autocomplete_events WHERE surface = ?')
            .get(filterSurface)
        : this.db.prepare('SELECT COUNT(*) AS count FROM autocomplete_events').get()
    ) as { count: number };

    return {
      days: clampedDays,
      sinceDay,
      untilDay,
      rows,
      eventCount: eventCountRow.count,
      totals,
    };
  }

  /** Reads bounded event log rows (newest first) for JSONL export. */
  listEvents(opts?: {
    since?: number;
    limit?: number;
    surface?: AutocompleteSurfaceFilter;
  }): AutocompleteEventLogEntry[] {
    const limit = Math.min(
      this.maxEventRows,
      Math.max(1, Math.floor(opts?.limit ?? this.maxEventRows)),
    );
    const filterSurface =
      opts?.surface === 'prompt' || opts?.surface === 'note' ? opts.surface : null;
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts?.since !== undefined) {
      conditions.push('ts >= ?');
      params.push(opts.since);
    }
    if (filterSurface !== null) {
      conditions.push('surface = ?');
      params.push(filterSurface);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT ts, request_id, surface, source, model_id, wire_mode, device, context_level,
                outcome, suggestion_chars, suggestion_words, typed_prefix_chars,
                visible_ms, accept_after_ms, accepted_chars, typed_through_chars,
                latency_ms, prompt_tokens, completion_tokens, cache_read_tokens,
                typed_text, suggestion_text
           FROM autocomplete_events
          ${whereClause}
          ORDER BY ts DESC, id DESC
          LIMIT ?`,
      )
      .all(...params) as EventTableRow[];

    return rows.map((row) => ({
      ts: row.ts,
      requestId: row.request_id,
      surface: row.surface,
      source: row.source,
      modelId: row.model_id,
      wireMode: row.wire_mode,
      device: row.device,
      contextLevel: row.context_level,
      outcome: row.outcome,
      suggestionChars: row.suggestion_chars,
      suggestionWords: row.suggestion_words,
      typedPrefixChars: row.typed_prefix_chars,
      visibleMs: row.visible_ms,
      acceptAfterMs: row.accept_after_ms,
      acceptedChars: row.accepted_chars,
      typedThroughChars: row.typed_through_chars,
      latencyMs: row.latency_ms,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      cacheReadTokens: row.cache_read_tokens,
      typedText: row.typed_text,
      suggestionText: row.suggestion_text,
    }));
  }

  clearEvents(): number {
    return this.db.prepare('DELETE FROM autocomplete_events').run().changes;
  }

  clearMetrics(): number {
    return this.db.prepare('DELETE FROM autocomplete_metrics').run().changes;
  }

  /**
   * Prunes expired rows from both tables:
   * - `autocomplete_metrics`: keeps last `retentionDays` (90 days).
   * - `autocomplete_events`: keeps last `eventRetentionDays` (14 days) AND at
   *   most `maxEventRows` (20,000 rows), whichever is smaller.
   */
  prune(now = Date.now()): AutocompleteMetricsPruneResult {
    const oldestKeptDay = utcDayString(now - (this.retentionDays - 1) * DAY_MS);
    const eventsCutoffTs = now - this.eventRetentionDays * DAY_MS;

    const tx = this.db.transaction((): AutocompleteMetricsPruneResult => {
      const prunedMetrics = this.db
        .prepare('DELETE FROM autocomplete_metrics WHERE day < ?')
        .run(oldestKeptDay).changes;
      const prunedEventsByAge = this.db
        .prepare('DELETE FROM autocomplete_events WHERE ts < ?')
        .run(eventsCutoffTs).changes;
      const prunedEventsByCap = this.enforceEventRowCap();
      return { prunedMetrics, prunedEventsByAge, prunedEventsByCap };
    });

    return tx();
  }

  private enforceEventRowCap(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM autocomplete_events')
      .get() as { count: number };
    if (row.count <= this.maxEventRows) return 0;
    return this.db
      .prepare(
        `DELETE FROM autocomplete_events
          WHERE id NOT IN (
            SELECT id FROM autocomplete_events
             ORDER BY ts DESC, id DESC
             LIMIT ?
          )`,
      )
      .run(this.maxEventRows).changes;
  }
}
