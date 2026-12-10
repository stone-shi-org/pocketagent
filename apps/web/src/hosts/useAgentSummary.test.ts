import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  aggregateHubAgentSummaries,
  type AgentStatusSummary,
  type HubAgentSummaryResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { createAgentSummaryStore } from './useAgentSummary.js';

function makeStandalone(running = 1): AgentStatusSummary {
  return {
    needYou: 0,
    running,
    unread: 0,
    idle: 0,
    queued: 0,
    byKind: {
      coding: { needYou: 0, running, unread: 0, idle: 0 },
      pocket: { needYou: 0, running: 0, unread: 0 },
    },
    computedAt: Date.now(),
  };
}

function makeHub(running = 2): HubAgentSummaryResponse {
  return aggregateHubAgentSummaries([
    {
      hostId: 'dev01',
      label: 'dev01',
      online: true,
      platform: 'linux',
      status: 'ok',
      fetchedAt: Date.now(),
      summary: makeStandalone(running),
    },
  ]);
}

describe('useAgentSummary shared poller store (PA-252)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one poller across three mounted consumers (tile, panel, dashboard) with one request per tick', async () => {
    let tickNum = 0;
    const fetchHub = vi.fn(async () => makeHub(++tickNum));
    const fetchStandalone = vi.fn(async () => makeStandalone(1));
    const store = createAgentSummaryStore({
      fetchHub,
      fetchStandalone,
      defaultPollMs: 5_000,
      getVisibilityState: () => 'visible',
      addVisibilityListener: () => () => undefined,
    });

    const l1 = vi.fn();
    const l2 = vi.fn();
    const l3 = vi.fn();

    // Consumer 1 (LIVE tile) starts polling and triggers 1 immediate fetch.
    const sub1 = store.subscribe({ source: 'hub', enabled: true, listener: l1 });
    // Consumers 2 & 3 (floating panel + HubAgentsDashboardPage) join the active poller.
    const sub2 = store.subscribe({ source: 'hub', enabled: true, listener: l2 });
    const sub3 = store.subscribe({ source: 'hub', enabled: true, listener: l3 });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchHub).toHaveBeenCalledTimes(1);
    expect(fetchStandalone).not.toHaveBeenCalled();
    expect(store.activeSubscriberCount('hub')).toBe(3);
    expect(store.getSnapshot('hub').totals?.running).toBe(1);
    expect(l1).toHaveBeenCalledTimes(1);
    expect(l2).toHaveBeenCalledTimes(1);
    expect(l3).toHaveBeenCalledTimes(1);

    // One 5 s tick -> exactly 1 more request shared across all 3 consumers.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchHub).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot('hub').totals?.running).toBe(2);

    // Unsubscribing two consumers leaves polling running for the third.
    sub1.unsubscribe();
    sub2.unsubscribe();
    expect(store.activeSubscriberCount('hub')).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchHub).toHaveBeenCalledTimes(3);

    // Unsubscribing the last consumer stops the timer completely.
    sub3.unsubscribe();
    expect(store.activeSubscriberCount('hub')).toBe(0);
    expect(store.isPolling('hub')).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchHub).toHaveBeenCalledTimes(3);

    store.dispose();
  });

  it('pauses polling while document is hidden and refreshes immediately upon return to visible', async () => {
    let visibility: 'visible' | 'hidden' = 'visible';
    const visibilityListeners = new Set<() => void>();
    const fireVisibility = (): void => {
      for (const cb of visibilityListeners) cb();
    };
    const removeListener = vi.fn();
    const fetchHub = vi.fn(async () => makeHub(3));

    const store = createAgentSummaryStore({
      fetchHub,
      defaultPollMs: 5_000,
      getVisibilityState: () => visibility,
      addVisibilityListener: (cb) => {
        visibilityListeners.add(cb);
        return () => {
          visibilityListeners.delete(cb);
          removeListener();
        };
      },
    });

    const sub = store.subscribe({ source: 'hub', enabled: true, listener: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchHub).toHaveBeenCalledTimes(1);

    // Tab goes hidden: polling stops and stays silent across multiple intervals.
    visibility = 'hidden';
    fireVisibility();
    expect(store.isPolling('hub')).toBe(false);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchHub).toHaveBeenCalledTimes(1);

    // Tab returns to visible: immediate refresh + 5 s interval resumes.
    visibility = 'visible';
    fireVisibility();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.isPolling('hub')).toBe(true);
    expect(fetchHub).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchHub).toHaveBeenCalledTimes(3);

    sub.unsubscribe();
    expect(removeListener).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('polls standalone /api/agents/summary, notifies onApiError, and preserves last-good data across transient errors', async () => {
    let failNext = false;
    const fetchStandalone = vi.fn(async () => {
      if (failNext) throw new ApiError('Unauthorized', 401, 'unauthorized');
      return makeStandalone(4);
    });
    const onApiError = vi.fn();
    const store = createAgentSummaryStore({
      fetchStandalone,
      defaultPollMs: 5_000,
      getVisibilityState: () => 'visible',
      addVisibilityListener: () => () => undefined,
    });

    const sub = store.subscribe({
      source: 'standalone',
      enabled: true,
      onApiError,
      listener: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot('standalone').totals?.running).toBe(4);
    expect(store.getSnapshot('standalone').error).toBeNull();

    failNext = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onApiError).toHaveBeenCalledTimes(1);
    // Keeps last-good totals so transient failures do not blank the panel or tile.
    expect(store.getSnapshot('standalone').totals?.running).toBe(4);
    expect(store.getSnapshot('standalone').error).toBe('Unauthorized');

    sub.unsubscribe();
    store.dispose();
  });
});
