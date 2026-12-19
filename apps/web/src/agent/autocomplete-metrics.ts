/**
 * PA-246: Client-side autocomplete metrics tracker & batched async collector.
 *
 * Invariants:
 * - Zero network requests per keystroke: flushes only on the ~30s background
 *   timer, on `visibilitychange` (hidden) / `pagehide` with `keepalive: true`,
 *   or when explicitly flushed before loading Settings stats.
 * - Nothing is sent when there is nothing to report.
 * - Fire-and-forget with a bounded in-memory queue: a network failure drops
 *   the batch and never affects typing, ghost rendering, or sending a prompt.
 * - Never changes what is suggested and never accepts/sends anything.
 */

import {
  AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS,
  DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
  DEFAULT_AUTOCOMPLETE_SURFACE,
  type AutocompleteContextLevel,
  type AutocompleteDevice,
  type AutocompleteMetricEventInput,
  type AutocompleteMetricSource,
  type AutocompleteMetricsBatchRequest,
  type AutocompleteSurface,
  type PromptCompletionWireMode,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { DEFAULT_HOST_ID } from '../api/host.js';

/** Dwell threshold before an unacted ghost counts as `shown`. */
export const AUTOCOMPLETE_SHOWN_DWELL_MS = 300;
/** Minimum matching characters typed manually before partial typing credits `typed_through`. */
export const AUTOCOMPLETE_TYPED_THROUGH_MIN_CHARS = 3;
/** Background batch flush cadence (ms). */
export const AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS = 30_000;
/** Bounded in-memory queue cap (drops oldest on overflow). */
export const AUTOCOMPLETE_METRICS_MAX_QUEUE = 200;
/** Conservative serialized JSON byte cap (under both 64 KB server and `keepalive` limits). */
export const AUTOCOMPLETE_METRICS_MAX_SERIALIZED_BYTES = 60 * 1024;

export interface ObservedCompletion {
  fullText: string;
  remainder: string;
  source: AutocompleteMetricSource;
  requestId?: string | null;
  modelId?: string | null;
  wireMode?: PromptCompletionWireMode | null;
  latencyMs?: number | null;
}

export interface ObserveSnapshot {
  text: string;
  completion: ObservedCompletion | null;
  device: AutocompleteDevice;
  contextLevel?: AutocompleteContextLevel;
  includeText?: boolean;
}

export type AutocompleteMetricsSender = (
  body: AutocompleteMetricsBatchRequest,
  opts?: { keepalive?: boolean },
) => Promise<unknown>;

export interface AutocompleteMetricsCollectorOptions {
  send: AutocompleteMetricsSender;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  maxBatchEvents?: number;
  maxBatchBytes?: number;
  now?: () => number;
  /** Attach document `visibilitychange` and window `pagehide` listeners (default true). */
  bindLifecycle?: boolean;
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8Bytes(str: string): number {
  return textEncoder ? textEncoder.encode(str).byteLength : str.length * 2;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function clampClientText(text: string): string {
  return text.length <= 4000 ? text : text.slice(0, 4000);
}

interface ActiveImpression {
  source: AutocompleteMetricSource;
  modelId: string | null;
  wireMode: PromptCompletionWireMode | null;
  requestId: string | null;
  latencyMs: number | null;
  device: AutocompleteDevice;
  contextLevel: AutocompleteContextLevel;
  fullText: string;
  startText: string;
  initialRemainder: string;
  lastText: string;
  typedThroughChars: number;
  shownAt: number;
  shownReported: boolean;
}

function isSameSuggestion(active: ActiveImpression, completion: ObservedCompletion): boolean {
  if (active.source !== completion.source) return false;
  if (active.requestId && completion.requestId && active.requestId !== completion.requestId) {
    return false;
  }
  return active.fullText.toLowerCase() === completion.fullText.toLowerCase();
}

export interface AutocompleteImpressionTrackerOptions {
  collector: Pick<AutocompleteMetricsCollector, 'enqueue'>;
  /** PA-313: Originating surface (`'prompt'` by default, `'note'` for note editor). */
  surface?: AutocompleteSurface;
  now?: () => number;
  getIncludeText?: () => boolean;
}

/**
 * Per-`PromptBox` state machine tracking a single active ghost impression and
 * emitting canonical events into an `AutocompleteMetricsCollector`.
 *
 * Guarantees:
 * - A ghost flickering for `< 300 ms` without accept, dismiss, or typed-through
 *   is ignored (not counted as `shown` or `diverged`).
 * - Typing into the same distinct suggestion keeps ONE impression (`shown = 1`),
 *   accumulating `typedThroughChars` rather than counting per keystroke.
 * - `Ctrl/Alt+Right` records `accepted_partial` with exact `acceptedChars` and
 *   starts a fresh continuation impression for any remaining ghost.
 * - Periodic/visibility flushes snapshot an active `>= 300 ms` impression as
 *   `shown` once and set `alreadyCountedShown` on any subsequent terminal event
 *   so `shown` is never double-counted.
 */
export class AutocompleteImpressionTracker {
  private active: ActiveImpression | null = null;
  private readonly surface: AutocompleteSurface;
  private readonly now: () => number;
  private readonly getIncludeText: () => boolean;

  constructor(private readonly opts: AutocompleteImpressionTrackerOptions) {
    this.surface = opts.surface ?? DEFAULT_AUTOCOMPLETE_SURFACE;
    this.now = opts.now ?? (() => Date.now());
    this.getIncludeText = opts.getIncludeText ?? (() => false);
  }

  observe(snapshot: ObserveSnapshot): void {
    const now = this.now();
    const includeText = snapshot.includeText ?? this.getIncludeText();
    const next = snapshot.completion;

    if (this.active === null) {
      if (next !== null && next.remainder.length > 0) {
        this.active = this.createActive(snapshot, next, now);
      }
      return;
    }

    if (next !== null && next.remainder.length > 0 && isSameSuggestion(this.active, next)) {
      if (
        snapshot.text.length > this.active.lastText.length &&
        this.active.fullText.toLowerCase().startsWith(snapshot.text.toLowerCase())
      ) {
        const matched = Math.max(0, snapshot.text.length - this.active.startText.length);
        this.active.typedThroughChars = Math.min(
          this.active.initialRemainder.length,
          Math.max(this.active.typedThroughChars, matched),
        );
      }
      this.active.lastText = snapshot.text;
      this.active.device = snapshot.device;
      return;
    }

    // Active ghost vanished or was replaced by a different suggestion.
    this.finalizeOnTransition(this.active, snapshot.text, now, includeText);
    this.active = next !== null && next.remainder.length > 0
      ? this.createActive(snapshot, next, now)
      : null;
  }

  recordAccept(opts: {
    completion: ObservedCompletion;
    text: string;
    acceptedChunk: string;
    partial: boolean;
    device: AutocompleteDevice;
    contextLevel?: AutocompleteContextLevel;
    includeText?: boolean;
  }): void {
    const now = this.now();
    const includeText = opts.includeText ?? this.getIncludeText();

    let matchActive: ActiveImpression | null = null;
    if (this.active !== null) {
      if (isSameSuggestion(this.active, opts.completion)) {
        matchActive = this.active;
      } else {
        this.finalizeOnTransition(this.active, opts.text, now, includeText);
      }
    }

    const shownAt = matchActive ? matchActive.shownAt : now;
    const visibleMs = Math.max(0, Math.round(now - shownAt));
    const startText = matchActive ? matchActive.startText : opts.text;
    const initialRemainder = matchActive ? matchActive.initialRemainder : opts.completion.remainder;
    const isModel = opts.completion.source === 'model';

    this.opts.collector.enqueue({
      ts: now,
      requestId: isModel ? (opts.completion.requestId ?? matchActive?.requestId ?? null) : null,
      surface: this.surface,
      source: opts.completion.source,
      modelId: isModel ? (opts.completion.modelId ?? matchActive?.modelId ?? null) : null,
      wireMode: isModel ? (opts.completion.wireMode ?? matchActive?.wireMode ?? null) : null,
      device: opts.device,
      contextLevel: opts.contextLevel ?? matchActive?.contextLevel ?? DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
      outcome: opts.partial ? 'accepted_partial' : 'accepted_full',
      suggestionChars: initialRemainder.length,
      suggestionWords: countWords(initialRemainder),
      typedPrefixChars: startText.length,
      visibleMs,
      acceptAfterMs: visibleMs,
      acceptedChars: opts.acceptedChunk.length,
      typedThroughChars: 0,
      latencyMs: isModel ? (opts.completion.latencyMs ?? matchActive?.latencyMs ?? null) : null,
      ...(matchActive?.shownReported ? { alreadyCountedShown: true } : {}),
      ...(includeText
        ? {
            typedText: clampClientText(startText),
            suggestionText: clampClientText(initialRemainder),
          }
        : {}),
    });

    this.active = null;
  }

  recordDismiss(opts: {
    completion: ObservedCompletion;
    text: string;
    device: AutocompleteDevice;
    contextLevel?: AutocompleteContextLevel;
    includeText?: boolean;
  }): void {
    const now = this.now();
    const includeText = opts.includeText ?? this.getIncludeText();

    let matchActive: ActiveImpression | null = null;
    if (this.active !== null) {
      if (isSameSuggestion(this.active, opts.completion)) {
        matchActive = this.active;
      } else {
        this.finalizeOnTransition(this.active, opts.text, now, includeText);
      }
    }

    const shownAt = matchActive ? matchActive.shownAt : now;
    const visibleMs = Math.max(0, Math.round(now - shownAt));
    const startText = matchActive ? matchActive.startText : opts.text;
    const initialRemainder = matchActive ? matchActive.initialRemainder : opts.completion.remainder;
    const isModel = opts.completion.source === 'model';

    this.opts.collector.enqueue({
      ts: now,
      requestId: isModel ? (opts.completion.requestId ?? matchActive?.requestId ?? null) : null,
      surface: this.surface,
      source: opts.completion.source,
      modelId: isModel ? (opts.completion.modelId ?? matchActive?.modelId ?? null) : null,
      wireMode: isModel ? (opts.completion.wireMode ?? matchActive?.wireMode ?? null) : null,
      device: opts.device,
      contextLevel: opts.contextLevel ?? matchActive?.contextLevel ?? DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
      outcome: 'dismissed',
      suggestionChars: initialRemainder.length,
      suggestionWords: countWords(initialRemainder),
      typedPrefixChars: startText.length,
      visibleMs,
      acceptAfterMs: null,
      acceptedChars: 0,
      typedThroughChars: 0,
      latencyMs: isModel ? (opts.completion.latencyMs ?? matchActive?.latencyMs ?? null) : null,
      ...(matchActive?.shownReported ? { alreadyCountedShown: true } : {}),
      ...(includeText
        ? {
            typedText: clampClientText(startText),
            suggestionText: clampClientText(initialRemainder),
          }
        : {}),
    });

    this.active = null;
  }

  recordSend(sentText: string, includeText?: boolean): void {
    if (this.active === null) return;
    const now = this.now();
    this.finalizeOnTransition(
      this.active,
      sentText,
      now,
      includeText ?? this.getIncludeText(),
    );
    this.active = null;
  }

  /**
   * Called right before a periodic or visibility flush: if an active ghost has
   * already stayed visible `>= 300 ms` and has not yet been counted, records a
   * `shown` event now and marks it so any later accept/dismiss won't double-count.
   */
  snapshotIfShown(): void {
    if (this.active === null || this.active.shownReported) return;
    const now = this.now();
    const visibleMs = Math.max(0, Math.round(now - this.active.shownAt));
    if (visibleMs < AUTOCOMPLETE_SHOWN_DWELL_MS) return;

    this.active.shownReported = true;
    const includeText = this.getIncludeText();
    const isModel = this.active.source === 'model';
    this.opts.collector.enqueue({
      ts: now,
      requestId: isModel ? this.active.requestId : null,
      surface: this.surface,
      source: this.active.source,
      modelId: isModel ? this.active.modelId : null,
      wireMode: isModel ? this.active.wireMode : null,
      device: this.active.device,
      contextLevel: this.active.contextLevel,
      outcome: 'shown',
      suggestionChars: this.active.initialRemainder.length,
      suggestionWords: countWords(this.active.initialRemainder),
      typedPrefixChars: this.active.startText.length,
      visibleMs,
      acceptAfterMs: null,
      acceptedChars: 0,
      typedThroughChars: 0,
      latencyMs: isModel ? this.active.latencyMs : null,
      ...(includeText
        ? {
            typedText: clampClientText(this.active.startText),
            suggestionText: clampClientText(this.active.initialRemainder),
          }
        : {}),
    });
  }

  reset(): void {
    this.snapshotIfShown();
    this.active = null;
  }

  private createActive(
    snapshot: ObserveSnapshot,
    completion: ObservedCompletion,
    now: number,
  ): ActiveImpression {
    const isModel = completion.source === 'model';
    return {
      source: completion.source,
      modelId: isModel ? (completion.modelId ?? null) : null,
      wireMode: isModel ? (completion.wireMode ?? null) : null,
      requestId: isModel ? (completion.requestId ?? null) : null,
      latencyMs: isModel ? (completion.latencyMs ?? null) : null,
      device: snapshot.device,
      contextLevel: snapshot.contextLevel ?? DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
      fullText: completion.fullText,
      startText: snapshot.text,
      initialRemainder: completion.remainder,
      lastText: snapshot.text,
      typedThroughChars: 0,
      shownAt: now,
      shownReported: false,
    };
  }

  private finalizeOnTransition(
    active: ActiveImpression,
    nextText: string,
    now: number,
    includeText: boolean,
  ): void {
    const visibleMs = Math.max(0, Math.round(now - active.shownAt));
    const lowerFull = active.fullText.toLowerCase();
    const lowerNext = nextText.toLowerCase();

    const fullyMatched =
      active.initialRemainder.length > 0 &&
      nextText.length >= active.fullText.length &&
      lowerNext.startsWith(lowerFull);
    if (fullyMatched) {
      active.typedThroughChars = active.initialRemainder.length;
    } else if (nextText.length > active.lastText.length && lowerFull.startsWith(lowerNext)) {
      const matched = Math.max(0, nextText.length - active.startText.length);
      active.typedThroughChars = Math.min(
        active.initialRemainder.length,
        Math.max(active.typedThroughChars, matched),
      );
    }

    const isTypedThrough =
      fullyMatched || active.typedThroughChars >= AUTOCOMPLETE_TYPED_THROUGH_MIN_CHARS;
    if (!isTypedThrough && visibleMs < AUTOCOMPLETE_SHOWN_DWELL_MS && !active.shownReported) {
      // Transient flicker under 300ms — drop without incrementing `shown` or `diverged`.
      return;
    }

    const isModel = active.source === 'model';
    this.opts.collector.enqueue({
      ts: now,
      requestId: isModel ? active.requestId : null,
      surface: this.surface,
      source: active.source,
      modelId: isModel ? active.modelId : null,
      wireMode: isModel ? active.wireMode : null,
      device: active.device,
      contextLevel: active.contextLevel,
      outcome: isTypedThrough ? 'typed_through' : 'diverged',
      suggestionChars: active.initialRemainder.length,
      suggestionWords: countWords(active.initialRemainder),
      typedPrefixChars: active.startText.length,
      visibleMs,
      acceptAfterMs: null,
      acceptedChars: 0,
      typedThroughChars: isTypedThrough ? active.typedThroughChars : 0,
      latencyMs: isModel ? active.latencyMs : null,
      ...(active.shownReported ? { alreadyCountedShown: true } : {}),
      ...(includeText
        ? {
            typedText: clampClientText(active.startText),
            suggestionText: clampClientText(active.initialRemainder),
          }
        : {}),
    });
  }
}

/**
 * In-memory batched metrics collector for one PocketAgent host.
 */
export class AutocompleteMetricsCollector {
  private readonly queue: AutocompleteMetricEventInput[] = [];
  private readonly trackers = new Set<AutocompleteImpressionTracker>();
  private sender: AutocompleteMetricsSender;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly maxBatchEvents: number;
  private readonly maxBatchBytes: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private readonly onVisibilityChange: (() => void) | null = null;
  private readonly onPageHide: (() => void) | null = null;

  constructor(opts: AutocompleteMetricsCollectorOptions) {
    this.sender = opts.send;
    this.flushIntervalMs = opts.flushIntervalMs ?? AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS;
    this.maxQueueSize = opts.maxQueueSize ?? AUTOCOMPLETE_METRICS_MAX_QUEUE;
    this.maxBatchEvents = Math.min(
      opts.maxBatchEvents ?? AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS,
      AUTOCOMPLETE_METRICS_MAX_BATCH_EVENTS,
    );
    this.maxBatchBytes = opts.maxBatchBytes ?? AUTOCOMPLETE_METRICS_MAX_SERIALIZED_BYTES;

    if (opts.bindLifecycle !== false) {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        this.onVisibilityChange = () => {
          if (document.visibilityState === 'hidden') {
            void this.flush({ keepalive: true });
          }
        };
        document.addEventListener('visibilitychange', this.onVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        this.onPageHide = () => {
          void this.flush({ keepalive: true });
        };
        window.addEventListener('pagehide', this.onPageHide);
      }
    }
  }

  setSender(send: AutocompleteMetricsSender): void {
    this.sender = send;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  registerTracker(tracker: AutocompleteImpressionTracker): void {
    if (this.disposed) return;
    this.trackers.add(tracker);
    this.ensureTimer();
  }

  unregisterTracker(tracker: AutocompleteImpressionTracker): void {
    try {
      tracker.reset();
    } catch {
      /* never throw on unmount */
    }
    this.trackers.delete(tracker);
  }

  enqueue(event: AutocompleteMetricEventInput): void {
    if (this.disposed) return;
    this.queue.push(event);
    if (this.queue.length > this.maxQueueSize) {
      this.queue.splice(0, this.queue.length - this.maxQueueSize);
    }
    this.ensureTimer();
  }

  /**
   * Flushes queued events (plus any active `>= 300 ms` impressions) as one
   * bounded POST batch. Sends nothing when there is nothing to report.
   * Fire-and-forget: any send failure drops the batch and resolves `false`.
   */
  async flush(opts?: { keepalive?: boolean; drainAll?: boolean }): Promise<boolean> {
    if (this.disposed) return false;
    for (const tracker of this.trackers) {
      try {
        tracker.snapshotIfShown();
      } catch {
        /* never affect typing/lifecycle */
      }
    }
    if (this.queue.length === 0) return false;

    let sentAny = false;
    do {
      const batch = this.takeBoundedBatch();
      if (batch.length === 0) break;
      sentAny = true;
      try {
        await this.sender(
          { events: batch },
          opts?.keepalive ? { keepalive: true } : undefined,
        );
      } catch {
        // Fire-and-forget: drop the failed batch without affecting UX.
        return false;
      }
    } while (opts?.drainAll && this.queue.length > 0);

    return sentAny;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.onVisibilityChange && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (this.onPageHide && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageHide);
    }
    this.trackers.clear();
    this.queue.length = 0;
  }

  private ensureTimer(): void {
    if (this.timer !== null || this.disposed || this.flushIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
  }

  private takeBoundedBatch(): AutocompleteMetricEventInput[] {
    const batch: AutocompleteMetricEventInput[] = [];
    // `{"events":[]}` is 13 bytes; reserve 16 bytes for framing overhead.
    let bytes = 16;

    while (this.queue.length > 0 && batch.length < this.maxBatchEvents) {
      const next = this.queue[0]!;
      const serialized = JSON.stringify(next);
      const itemBytes = utf8Bytes(serialized) + (batch.length > 0 ? 1 : 0);

      if (bytes + itemBytes > this.maxBatchBytes) {
        if (batch.length > 0) break;
        // Single event somehow exceeded byte budget: drop optional text fields to keep queue moving.
        const stripped: AutocompleteMetricEventInput = {
          ...next,
          typedText: null,
          suggestionText: null,
        };
        this.queue.shift();
        if (utf8Bytes(JSON.stringify(stripped)) + 16 <= this.maxBatchBytes) {
          batch.push(stripped);
        }
        break;
      }

      this.queue.shift();
      batch.push(next);
      bytes += itemBytes;
    }

    return batch;
  }
}

const hostCollectors = new Map<string, AutocompleteMetricsCollector>();

function keyFor(hostId: string): string {
  return hostId || DEFAULT_HOST_ID;
}

export function getAutocompleteMetricsCollector(
  hostId: string,
  api: Pick<ApiClient, 'postAutocompleteMetrics'>,
): AutocompleteMetricsCollector {
  const k = keyFor(hostId);
  const existing = hostCollectors.get(k);
  if (existing) {
    existing.setSender((body, opts) => api.postAutocompleteMetrics(body, opts));
    return existing;
  }
  const created = new AutocompleteMetricsCollector({
    send: (body, opts) => api.postAutocompleteMetrics(body, opts),
  });
  hostCollectors.set(k, created);
  return created;
}

export async function flushAutocompleteMetrics(hostId: string): Promise<boolean> {
  const existing = hostCollectors.get(keyFor(hostId));
  if (!existing) return false;
  return existing.flush({ drainAll: true });
}

export function resetAutocompleteMetricsCollectors(): void {
  for (const collector of hostCollectors.values()) {
    collector.dispose();
  }
  hostCollectors.clear();
}
