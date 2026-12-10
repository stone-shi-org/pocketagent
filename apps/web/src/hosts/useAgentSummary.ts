import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentStatusSummary,
  HubAgentSummaryResponse,
  HubAgentSummaryTotals,
} from '@pocketagent/protocol';
import { ApiError, api } from '../api/client.js';
import { getHubAgentSummary } from '../api/hub.js';

/** Default polling interval shared by the Hub dashboard, floating mini panel, and LIVE dock tile. */
export const AGENT_SUMMARY_POLL_MS = 5_000;

export type AgentSummarySource = 'hub' | 'standalone';

/**
 * Pure gate deciding whether polling should run right now.
 * Paused whenever no consumer is enabled or the browser tab itself is hidden.
 */
export function shouldPollAgentSummary(
  enabled: boolean,
  visibilityState: string | undefined,
): boolean {
  if (!enabled) return false;
  return visibilityState !== 'hidden';
}

export interface AgentSummarySnapshot {
  readonly source: AgentSummarySource;
  /** Raw Hub response when `source === 'hub'`, null otherwise. */
  readonly hubData: HubAgentSummaryResponse | null;
  /** Raw standalone response when `source === 'standalone'`, null otherwise. */
  readonly standaloneData: AgentStatusSummary | null;
  /** Normalized totals across both modes (`hubData.totals` or standalone summary). */
  readonly totals: HubAgentSummaryTotals | null;
  readonly loading: boolean;
  readonly error: string | null;
  /** Epoch ms when the last successful summary was received by this browser. */
  readonly lastUpdatedAt: number | null;
}

export interface AgentSummarySubscription {
  source: AgentSummarySource;
  enabled: boolean;
  pollMs?: number;
  onApiError?: ((error: unknown) => void) | undefined;
  listener: () => void;
}

export interface AgentSummarySubscriptionHandle {
  update: (next: {
    enabled: boolean;
    pollMs?: number;
    onApiError?: ((error: unknown) => void) | undefined;
  }) => void;
  unsubscribe: () => void;
}

export interface AgentSummaryStoreDeps {
  fetchHub?: (signal?: AbortSignal) => Promise<HubAgentSummaryResponse>;
  fetchStandalone?: (signal?: AbortSignal) => Promise<AgentStatusSummary>;
  defaultPollMs?: number;
  getVisibilityState?: () => string | undefined;
  addVisibilityListener?: (onChange: () => void) => () => void;
  now?: () => number;
}

export interface AgentSummaryStore {
  getSnapshot: (source: AgentSummarySource) => AgentSummarySnapshot;
  subscribe: (sub: AgentSummarySubscription) => AgentSummarySubscriptionHandle;
  refresh: (source: AgentSummarySource) => Promise<void>;
  activeSubscriberCount: (source: AgentSummarySource) => number;
  isPolling: (source: AgentSummarySource) => boolean;
  dispose: () => void;
}

interface InternalSubscriber {
  enabled: boolean;
  pollMs: number;
  onApiError: ((error: unknown) => void) | undefined;
  listener: () => void;
}

interface ChannelState {
  readonly source: AgentSummarySource;
  snapshot: AgentSummarySnapshot;
  readonly subscribers: Set<InternalSubscriber>;
  timer: ReturnType<typeof setInterval> | null;
  intervalMs: number | null;
  removeVisibility: (() => void) | null;
  abortController: AbortController | null;
  seq: number;
}

function emptySnapshot(source: AgentSummarySource): AgentSummarySnapshot {
  return {
    source,
    hubData: null,
    standaloneData: null,
    totals: null,
    loading: true,
    error: null,
    lastUpdatedAt: null,
  };
}

function defaultAddVisibilityListener(onChange: () => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

function defaultGetVisibilityState(): string | undefined {
  return typeof document === 'undefined' ? undefined : document.visibilityState;
}

function standaloneToTotals(summary: AgentStatusSummary): HubAgentSummaryTotals {
  return {
    needYou: summary.needYou,
    running: summary.running,
    unread: summary.unread,
    idle: summary.idle,
    queued: summary.queued,
    byKind: summary.byKind,
  };
}

/**
 * PA-252 (Epic PA-249): ref-counted shared poller for agent status summaries.
 *
 * Mounting the Hub Agents dashboard (PA-251), the floating mini status panel,
 * and the LIVE dock tile / phone pill together shares a single 5 s timer and
 * costs exactly one HTTP request per tick (`GET /api/hub/agents/summary` behind
 * a Hub, or `GET /api/agents/summary` standalone). Polling pauses automatically
 * whenever `document.visibilityState === 'hidden'` or all subscribers disable /
 * unmount, and refreshes immediately upon returning to visible.
 */
export function createAgentSummaryStore(deps: AgentSummaryStoreDeps = {}): AgentSummaryStore {
  const fetchHub = deps.fetchHub ?? getHubAgentSummary;
  const fetchStandalone = deps.fetchStandalone ?? ((signal?: AbortSignal) => api.getAgentSummary(signal));
  const defaultPollMs = deps.defaultPollMs ?? AGENT_SUMMARY_POLL_MS;
  const getVisibilityState = deps.getVisibilityState ?? defaultGetVisibilityState;
  const addVisibilityListener = deps.addVisibilityListener ?? defaultAddVisibilityListener;
  const nowFn = deps.now ?? (() => Date.now());

  const channels: Record<AgentSummarySource, ChannelState> = {
    hub: {
      source: 'hub',
      snapshot: emptySnapshot('hub'),
      subscribers: new Set(),
      timer: null,
      intervalMs: null,
      removeVisibility: null,
      abortController: null,
      seq: 0,
    },
    standalone: {
      source: 'standalone',
      snapshot: emptySnapshot('standalone'),
      subscribers: new Set(),
      timer: null,
      intervalMs: null,
      removeVisibility: null,
      abortController: null,
      seq: 0,
    },
  };

  function emit(channel: ChannelState): void {
    for (const sub of channel.subscribers) {
      sub.listener();
    }
  }

  function stopTimer(channel: ChannelState): void {
    if (channel.timer !== null) {
      clearInterval(channel.timer);
      channel.timer = null;
      channel.intervalMs = null;
    }
    if (channel.abortController !== null) {
      channel.abortController.abort();
      channel.abortController = null;
    }
  }

  function stopVisibility(channel: ChannelState): void {
    if (channel.removeVisibility !== null) {
      channel.removeVisibility();
      channel.removeVisibility = null;
    }
  }

  async function refreshChannel(channel: ChannelState): Promise<void> {
    channel.abortController?.abort();
    const controller = new AbortController();
    channel.abortController = controller;
    const seq = ++channel.seq;

    try {
      if (channel.source === 'hub') {
        const next = await fetchHub(controller.signal);
        if (seq !== channel.seq || controller.signal.aborted) return;
        channel.abortController = null;
        channel.snapshot = {
          source: 'hub',
          hubData: next,
          standaloneData: null,
          totals: next.totals,
          loading: false,
          error: null,
          lastUpdatedAt: nowFn(),
        };
      } else {
        const next = await fetchStandalone(controller.signal);
        if (seq !== channel.seq || controller.signal.aborted) return;
        channel.abortController = null;
        channel.snapshot = {
          source: 'standalone',
          hubData: null,
          standaloneData: next,
          totals: standaloneToTotals(next),
          loading: false,
          error: null,
          lastUpdatedAt: nowFn(),
        };
      }
      emit(channel);
    } catch (err) {
      if (controller.signal.aborted || seq !== channel.seq) return;
      channel.abortController = null;
      for (const sub of channel.subscribers) {
        if (sub.enabled) sub.onApiError?.(err);
      }
      channel.snapshot = {
        ...channel.snapshot,
        loading: false,
        error: err instanceof ApiError ? err.message : 'Could not load agent status summary.',
      };
      emit(channel);
    }
  }

  function reconcile(channel: ChannelState): void {
    const activeSubs: InternalSubscriber[] = [];
    for (const sub of channel.subscribers) {
      if (sub.enabled) activeSubs.push(sub);
    }

    if (activeSubs.length === 0) {
      stopTimer(channel);
      stopVisibility(channel);
      return;
    }

    if (channel.removeVisibility === null) {
      channel.removeVisibility = addVisibilityListener(() => reconcile(channel));
    }

    if (!shouldPollAgentSummary(true, getVisibilityState())) {
      stopTimer(channel);
      return;
    }

    let desiredPollMs = defaultPollMs;
    for (const sub of activeSubs) {
      if (sub.pollMs > 0 && sub.pollMs < desiredPollMs) {
        desiredPollMs = sub.pollMs;
      }
    }

    if (channel.timer === null) {
      channel.intervalMs = desiredPollMs;
      channel.timer = setInterval(() => {
        void refreshChannel(channel);
      }, desiredPollMs);
      void refreshChannel(channel);
    } else if (channel.intervalMs !== desiredPollMs) {
      clearInterval(channel.timer);
      channel.intervalMs = desiredPollMs;
      channel.timer = setInterval(() => {
        void refreshChannel(channel);
      }, desiredPollMs);
    }
  }

  return {
    getSnapshot: (source) => channels[source].snapshot,
    subscribe: (sub) => {
      const channel = channels[sub.source];
      const entry: InternalSubscriber = {
        enabled: sub.enabled,
        pollMs: sub.pollMs ?? defaultPollMs,
        onApiError: sub.onApiError,
        listener: sub.listener,
      };
      channel.subscribers.add(entry);
      reconcile(channel);
      return {
        update: (next) => {
          entry.enabled = next.enabled;
          entry.pollMs = next.pollMs ?? defaultPollMs;
          entry.onApiError = next.onApiError;
          reconcile(channel);
        },
        unsubscribe: () => {
          channel.subscribers.delete(entry);
          reconcile(channel);
        },
      };
    },
    refresh: (source) => refreshChannel(channels[source]),
    activeSubscriberCount: (source) => {
      let count = 0;
      for (const sub of channels[source].subscribers) {
        if (sub.enabled) count += 1;
      }
      return count;
    },
    isPolling: (source) => channels[source].timer !== null,
    dispose: () => {
      for (const channel of Object.values(channels)) {
        channel.subscribers.clear();
        stopTimer(channel);
        stopVisibility(channel);
      }
    },
  };
}

/** Process-wide shared store used by every mounted dashboard, panel, and LIVE dock surface. */
export const sharedAgentSummaryStore: AgentSummaryStore = createAgentSummaryStore();

export interface UseAgentSummaryOptions {
  /** Which endpoint to poll: `'hub'` (`/api/hub/agents/summary`) or `'standalone'` (`/api/agents/summary`). */
  source: AgentSummarySource;
  /** False pauses this consumer's demand on the shared poller (defaults to true). */
  enabled?: boolean;
  /** Poll interval in milliseconds (defaults to 5 000 ms). */
  pollMs?: number;
  /** Shared API error handler (e.g. drops 401 back to the login screen). */
  onApiError?: (error: unknown) => void;
  /** When true, also ticks `now` once per second so `"updated Ns ago"` stays fresh. */
  trackClock?: boolean;
  /** Optional store override for tests. */
  store?: AgentSummaryStore;
}

export interface AgentSummaryState extends AgentSummarySnapshot {
  /** Current clock epoch ms (ticks every 1 s when `trackClock` is enabled). */
  readonly now: number;
  readonly refresh: () => Promise<void>;
}

/**
 * Shared React hook backed by the ref-counted `AgentSummaryStore`.
 * Multiple mounted components (Hub dashboard, floating mini panel, LIVE dock
 * tile / phone pill) share one poller and issue one request per tick.
 */
export function useAgentSummary({
  source,
  enabled = true,
  pollMs = AGENT_SUMMARY_POLL_MS,
  onApiError,
  trackClock = false,
  store = sharedAgentSummaryStore,
}: UseAgentSummaryOptions): AgentSummaryState {
  const [snapshot, setSnapshot] = useState<AgentSummarySnapshot>(() => store.getSnapshot(source));
  const [now, setNow] = useState<number>(() => Date.now());
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  const onApiErrorRef = useRef(onApiError);
  onApiErrorRef.current = onApiError;
  const handleRef = useRef<AgentSummarySubscriptionHandle | null>(null);

  // Subscribe once per (store, source) pair; keep `enabled` / `pollMs` in sync via `update`.
  useEffect(() => {
    setSnapshot(store.getSnapshot(source));
    const handle = store.subscribe({
      source,
      enabled,
      pollMs,
      onApiError: (err) => onApiErrorRef.current?.(err),
      listener: () => {
        const next = store.getSnapshot(source);
        setSnapshot(next);
        if (next.lastUpdatedAt !== null) {
          setNow(Date.now());
        }
      },
    });
    handleRef.current = handle;
    return () => {
      handle.unsubscribe();
      handleRef.current = null;
    };
    // `enabled` and `pollMs` are pushed to the live subscription handle in the effect below
    // so toggling them never tears down and re-adds the subscription unnecessarily.
  }, [store, source]);

  useEffect(() => {
    handleRef.current?.update({
      enabled,
      pollMs,
      onApiError: (err) => onApiErrorRef.current?.(err),
    });
  }, [enabled, pollMs]);

  useEffect(() => {
    if (!trackClock || typeof document === 'undefined') return;
    const onVisibility = (): void => {
      setVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [trackClock]);

  useEffect(() => {
    if (!trackClock || !enabled || !visible || snapshot.lastUpdatedAt === null) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [trackClock, enabled, visible, snapshot.lastUpdatedAt]);

  const refresh = useCallback(() => store.refresh(source), [store, source]);

  return {
    ...snapshot,
    loading: enabled ? snapshot.loading : false,
    now,
    refresh,
  };
}
