import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AutocompleteMetricEventInput,
  AutocompleteMetricsBatchRequest,
} from '@pocketagent/protocol';
import {
  AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS,
  AUTOCOMPLETE_SHOWN_DWELL_MS,
  AutocompleteImpressionTracker,
  AutocompleteMetricsCollector,
} from './autocomplete-metrics.js';

describe('AutocompleteImpressionTracker (PA-246)', () => {
  it('ignores transient ghosts flickering under 300ms and counts shown after >= 300ms', () => {
    let now = 10_000;
    const events: AutocompleteMetricEventInput[] = [];
    const tracker = new AutocompleteImpressionTracker({
      collector: { enqueue: (e) => events.push(e) },
      now: () => now,
    });

    // Flicker: ghost appears for 120ms then vanishes as user diverges -> dropped
    tracker.observe({
      text: 'Dep',
      completion: {
        source: 'history',
        fullText: 'Deploy staging',
        remainder: 'loy staging',
      },
      device: 'desktop',
    });
    now += 120;
    tracker.observe({ text: 'Dex', completion: null, device: 'desktop' });
    expect(events).toHaveLength(0);

    // Ghost stays visible for 350ms then user diverges -> counts once as diverged
    tracker.observe({
      text: 'Run',
      completion: {
        source: 'history',
        fullText: 'Run unit tests',
        remainder: ' unit tests',
      },
      device: 'desktop',
    });
    now += AUTOCOMPLETE_SHOWN_DWELL_MS + 50;
    tracker.observe({ text: 'Runx', completion: null, device: 'desktop' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      surface: 'prompt',
      source: 'history',
      device: 'desktop',
      contextLevel: 'basic',
      outcome: 'diverged',
      visibleMs: 350,
      suggestionChars: ' unit tests'.length,
      suggestionWords: 2,
      typedPrefixChars: 3,
      typedThroughChars: 0,
    });
  });

  it('counts one impression per distinct suggestion across matching keystrokes and credits typed-through', () => {
    let now = 20_000;
    const events: AutocompleteMetricEventInput[] = [];
    const tracker = new AutocompleteImpressionTracker({
      collector: { enqueue: (e) => events.push(e) },
      now: () => now,
    });

    // User types "fix the Prom" -> vocabulary offers "ptBox.tsx"
    tracker.observe({
      text: 'fix the Prom',
      completion: {
        source: 'vocabulary',
        fullText: 'fix the PromptBox.tsx',
        remainder: 'ptBox.tsx',
      },
      device: 'desktop',
    });

    // User keeps typing matching chars rapidly (each 40ms apart) -> SAME impression, zero extra shown
    const steps = ['fix the Promp', 'fix the Prompt', 'fix the PromptB', 'fix the PromptBo', 'fix the PromptBox'];
    for (const s of steps) {
      now += 40;
      tracker.observe({
        text: s,
        completion: {
          source: 'vocabulary',
          fullText: 'fix the PromptBox.tsx',
          remainder: 'fix the PromptBox.tsx'.slice(s.length),
        },
        device: 'desktop',
      });
    }
    // Still active, nothing emitted yet
    expect(events).toHaveLength(0);

    // User finishes typing the entire suggestion ("fix the PromptBox.tsx") -> ONE typed_through event
    now += 40;
    tracker.observe({ text: 'fix the PromptBox.tsx', completion: null, device: 'desktop' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'vocabulary',
      outcome: 'typed_through',
      suggestionChars: 'ptBox.tsx'.length,
      typedPrefixChars: 'fix the Prom'.length,
      typedThroughChars: 'ptBox.tsx'.length,
      acceptedChars: 0,
    });

    // Partial typed-through: user types >= 3 matching chars then diverges -> still credits typed_through
    tracker.observe({
      text: 'Dep',
      completion: {
        source: 'history',
        fullText: 'Deploy staging cluster',
        remainder: 'loy staging cluster',
      },
      device: 'desktop',
    });
    now += 100;
    tracker.observe({
      text: 'Deploy ',
      completion: {
        source: 'history',
        fullText: 'Deploy staging cluster',
        remainder: 'staging cluster',
      },
      device: 'desktop',
    });
    now += 100;
    tracker.observe({ text: 'Deploy prod', completion: null, device: 'desktop' });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      source: 'history',
      outcome: 'typed_through',
      typedThroughChars: 4, // "loy "
    });
  });

  it('tracks partial accept (Ctrl+Right) with characters taken, full accept (Tab/Use), dismiss (Esc), and model correlation metadata', () => {
    let now = 30_000;
    const events: AutocompleteMetricEventInput[] = [];
    const tracker = new AutocompleteImpressionTracker({
      collector: { enqueue: (e) => events.push(e) },
      now: () => now,
    });

    const multi = {
      source: 'history' as const,
      fullText: 'Deploy staging cluster',
      remainder: 'loy staging cluster',
    };
    tracker.observe({ text: 'Dep', completion: multi, device: 'desktop' });
    now += 400;

    // Ctrl+Right partial accept ("loy")
    tracker.recordAccept({
      completion: multi,
      text: 'Dep',
      acceptedChunk: 'loy',
      partial: true,
      device: 'desktop',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      surface: 'prompt',
      source: 'history',
      outcome: 'accepted_partial',
      acceptedChars: 3,
      visibleMs: 400,
      acceptAfterMs: 400,
    });

    // Remaining ghost appears as a fresh continuation impression; user presses Tab
    const rest = {
      source: 'history' as const,
      fullText: 'Deploy staging cluster',
      remainder: ' staging cluster',
    };
    tracker.observe({ text: 'Deploy', completion: rest, device: 'desktop' });
    now += 150;
    tracker.recordAccept({
      completion: rest,
      text: 'Deploy',
      acceptedChunk: ' staging cluster',
      partial: false,
      device: 'desktop',
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      source: 'history',
      outcome: 'accepted_full',
      acceptedChars: ' staging cluster'.length,
      visibleMs: 150,
      acceptAfterMs: 150,
    });

    // Model ghost on phone -> Esc dismiss preserves requestId, modelId, wireMode, latencyMs
    const modelGhost = {
      source: 'model' as const,
      fullText: 'Summarize deployment alerts',
      remainder: 'oyment alerts',
      requestId: 'req-99',
      modelId: 'mod-1',
      wireMode: 'chat-completions' as const,
      latencyMs: 180,
    };
    tracker.observe({ text: 'Summarize depl', completion: modelGhost, device: 'phone' });
    now += 500;
    tracker.recordDismiss({ completion: modelGhost, text: 'Summarize depl', device: 'phone' });
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      source: 'model',
      requestId: 'req-99',
      modelId: 'mod-1',
      wireMode: 'chat-completions',
      device: 'phone',
      contextLevel: 'basic',
      outcome: 'dismissed',
      latencyMs: 180,
      visibleMs: 500,
      acceptAfterMs: null,
    });
  });

  it('snapshots an active >= 300ms ghost on flush without double-counting shown if later accepted', () => {
    let now = 40_000;
    const events: AutocompleteMetricEventInput[] = [];
    const tracker = new AutocompleteImpressionTracker({
      collector: { enqueue: (e) => events.push(e) },
      now: () => now,
    });

    const ghost = {
      source: 'ngram' as const,
      fullText: 'please review staging metrics',
      remainder: 'metrics',
    };
    tracker.observe({ text: 'please review staging ', completion: ghost, device: 'desktop' });

    // Snapshot before 300ms -> nothing emitted
    now += 100;
    tracker.snapshotIfShown();
    expect(events).toHaveLength(0);

    // Snapshot after 300ms -> emits one `shown` event
    now += 250;
    tracker.snapshotIfShown();
    expect(events).toHaveLength(1);
    expect(events[0]!.outcome).toBe('shown');
    expect(events[0]!.alreadyCountedShown).toBeUndefined();

    // Repeated snapshot is a no-op
    now += 100;
    tracker.snapshotIfShown();
    expect(events).toHaveLength(1);

    // User later presses Tab -> sets alreadyCountedShown: true so server does not double-count `shown`
    now += 200;
    tracker.recordAccept({
      completion: ghost,
      text: 'please review staging ',
      acceptedChunk: 'metrics',
      partial: false,
      device: 'desktop',
    });
    expect(events).toHaveLength(2);
    expect(events[1]!.outcome).toBe('accepted_full');
    expect(events[1]!.alreadyCountedShown).toBe(true);
  });
});

describe('AutocompleteMetricsCollector (PA-246)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeEvent(i: number): AutocompleteMetricEventInput {
    return {
      ts: 1_700_000_000_000 + i,
      surface: 'prompt',
      source: 'history',
      device: 'desktop',
      contextLevel: 'basic',
      outcome: 'accepted_full',
      suggestionChars: 10,
      suggestionWords: 2,
      typedPrefixChars: 3,
      visibleMs: 400,
      acceptAfterMs: 400,
      acceptedChars: 10,
      typedThroughChars: 0,
    };
  }

  it('sends nothing when empty, flushes periodically every 30s, and drops failed batches without throwing', async () => {
    const sent: Array<{ body: AutocompleteMetricsBatchRequest; keepalive?: boolean }> = [];
    let shouldFail = false;
    const send = vi.fn(async (body: AutocompleteMetricsBatchRequest, opts?: { keepalive?: boolean }) => {
      sent.push({ body, ...(opts?.keepalive ? { keepalive: true } : {}) });
      if (shouldFail) throw new Error('offline');
      return { recorded: body.events.length };
    });

    const collector = new AutocompleteMetricsCollector({
      send,
      bindLifecycle: false,
    });

    // Empty flush -> zero requests
    expect(await collector.flush()).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // Enqueue 2 events -> zero immediate requests (no request per keystroke!)
    collector.enqueue(makeEvent(1));
    collector.enqueue(makeEvent(2));
    expect(send).not.toHaveBeenCalled();

    // Advance 30s -> flushes 1 batch
    await vi.advanceTimersByTimeAsync(AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent[0]!.body.events).toHaveLength(2);
    expect(collector.pendingCount).toBe(0);

    // Next 30s with nothing queued -> zero requests
    await vi.advanceTimersByTimeAsync(AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(1);

    // Fire-and-forget on error: batch is dropped, queue emptied, no exception thrown
    shouldFail = true;
    collector.enqueue(makeEvent(3));
    expect(await collector.flush()).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(collector.pendingCount).toBe(0);

    collector.dispose();
  });

  it('enforces bounded in-memory queue (drops oldest) and caps batch byte size under 64 KB', async () => {
    const sent: AutocompleteMetricsBatchRequest[] = [];
    const collector = new AutocompleteMetricsCollector({
      send: async (body) => {
        sent.push(body);
        return { recorded: body.events.length };
      },
      maxQueueSize: 5,
      maxBatchBytes: 1024,
      bindLifecycle: false,
    });

    for (let i = 0; i < 9; i += 1) {
      collector.enqueue(makeEvent(i));
    }
    // Only the newest 5 survived in the bounded queue
    expect(collector.pendingCount).toBe(5);
    await collector.flush({ drainAll: true });
    const allTs = sent.flatMap((b) => b.events.map((e) => e.ts));
    expect(allTs).toEqual([
      1_700_000_000_004,
      1_700_000_000_005,
      1_700_000_000_006,
      1_700_000_000_007,
      1_700_000_000_008,
    ]);
    for (const batch of sent) {
      expect(new TextEncoder().encode(JSON.stringify(batch)).byteLength).toBeLessThanOrEqual(1024);
    }

    collector.dispose();
  });

  it('flushes with keepalive: true on visibilitychange (hidden) and pagehide', async () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    let visibilityState: 'visible' | 'hidden' = 'visible';

    const fakeDoc = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (type: string, fn: () => void) => {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    const fakeWin = {
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    const origDoc = globalThis.document;
    const origWin = globalThis.window;
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });

    try {
      const calls: Array<{ count: number; keepalive?: boolean }> = [];
      const collector = new AutocompleteMetricsCollector({
        send: async (body, opts) => {
          calls.push({ count: body.events.length, keepalive: opts?.keepalive });
          return { recorded: body.events.length };
        },
        bindLifecycle: true,
      });

      // Hidden while empty -> sends nothing
      visibilityState = 'hidden';
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      await Promise.resolve();
      expect(calls).toHaveLength(0);

      // Enqueue event then transition to hidden -> flushes with keepalive: true
      visibilityState = 'visible';
      collector.enqueue(makeEvent(10));
      visibilityState = 'hidden';
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      await Promise.resolve();
      expect(calls).toEqual([{ count: 1, keepalive: true }]);

      // Enqueue event then fire pagehide -> flushes with keepalive: true
      collector.enqueue(makeEvent(11));
      for (const fn of winListeners.get('pagehide') ?? []) fn();
      await Promise.resolve();
      expect(calls).toEqual([
        { count: 1, keepalive: true },
        { count: 1, keepalive: true },
      ]);

      collector.dispose();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
    }
  });
});
