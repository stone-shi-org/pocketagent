import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HubAgentBuildWatch,
  HubAgentBuildsHostEntry,
  HubAgentBuildsResponse,
  MarkHubAgentBuildsSeenItem,
  MarkHubAgentBuildsSeenRequest,
  MarkHubAgentBuildsSeenResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { getHubCiAgentBuilds, markHubCiAgentBuildsSeen } from '../api/hub.js';
import { summarizeCiBuilds } from './useCiBuilds.js';

/** Default Hub CI builds poll interval (~5 s, matching the Hub summary poller). */
export const HUB_CI_BUILDS_POLL_MS = 5_000;

/** Pure visibility + enabled gate for Hub CI builds polling. */
export function shouldPollHubCiBuilds(
  enabled: boolean,
  visibilityState: string | undefined,
): boolean {
  if (!enabled) return false;
  return visibilityState !== 'hidden';
}

/**
 * Filter aggregated Hub CI builds down to watches belonging to one Hub host
 * (used to show per-chat CI markers in the desktop and phone project trees).
 */
export function ciBuildsForHubHost(
  items: readonly HubAgentBuildWatch[],
  hubHostId: string | null | undefined,
): HubAgentBuildWatch[] {
  if (!hubHostId || items.length === 0) return [];
  return items.filter((item) => item.hostId === hubHostId);
}

export interface HubCiBuildsSnapshot {
  readonly data: HubAgentBuildsResponse | null;
  readonly items: HubAgentBuildWatch[];
  readonly hosts: HubAgentBuildsHostEntry[];
  readonly unseenFailedCount: number;
  readonly unseenCount: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly lastUpdatedAt: number | null;
}

export interface HubCiBuildsSubscription {
  enabled: boolean;
  pollMs?: number;
  onApiError?: ((error: unknown) => void) | undefined;
  listener: () => void;
}

export interface HubCiBuildsSubscriptionHandle {
  update: (next: {
    enabled: boolean;
    pollMs?: number;
    onApiError?: ((error: unknown) => void) | undefined;
  }) => void;
  unsubscribe: () => void;
}

export interface HubCiBuildsStoreDeps {
  fetchBuilds?: (signal?: AbortSignal) => Promise<HubAgentBuildsResponse>;
  postSeen?: (body: MarkHubAgentBuildsSeenRequest) => Promise<MarkHubAgentBuildsSeenResponse>;
  defaultPollMs?: number;
  getVisibilityState?: () => string | undefined;
  addVisibilityListener?: (onChange: () => void) => () => void;
  now?: () => number;
}

export interface HubCiBuildsStore {
  getSnapshot: () => HubCiBuildsSnapshot;
  subscribe: (sub: HubCiBuildsSubscription) => HubCiBuildsSubscriptionHandle;
  refresh: () => Promise<void>;
  markSeen: (target?: readonly MarkHubAgentBuildsSeenItem[] | readonly string[]) => Promise<void>;
  activeSubscriberCount: () => number;
  isPolling: () => boolean;
  dispose: () => void;
}

interface InternalSubscriber {
  enabled: boolean;
  pollMs: number;
  onApiError: ((error: unknown) => void) | undefined;
  listener: () => void;
}

function emptySnapshot(): HubCiBuildsSnapshot {
  return {
    data: null,
    items: [],
    hosts: [],
    unseenFailedCount: 0,
    unseenCount: 0,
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

/**
 * PA-261: Ref-counted shared poller for `GET /api/hub/ci/agent-builds`.
 *
 * Multiple Hub surfaces (floating Live Panel, LIVE dock tile, phone sheet,
 * Hub Agents dashboard `#/hub/agents`, and chat-row markers) share one ~5 s
 * timer and issue a single request per tick, pausing whenever the tab is
 * hidden or all consumers disable / unmount.
 */
export function createHubCiBuildsStore(deps: HubCiBuildsStoreDeps = {}): HubCiBuildsStore {
  const fetchBuilds = deps.fetchBuilds ?? getHubCiAgentBuilds;
  const postSeen = deps.postSeen ?? markHubCiAgentBuildsSeen;
  const defaultPollMs = deps.defaultPollMs ?? HUB_CI_BUILDS_POLL_MS;
  const getVisibilityState = deps.getVisibilityState ?? defaultGetVisibilityState;
  const addVisibilityListener = deps.addVisibilityListener ?? defaultAddVisibilityListener;
  const nowFn = deps.now ?? (() => Date.now());

  let snapshot: HubCiBuildsSnapshot = emptySnapshot();
  const subscribers = new Set<InternalSubscriber>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let intervalMs: number | null = null;
  let removeVisibility: (() => void) | null = null;
  let abortController: AbortController | null = null;
  let seq = 0;

  function emit(): void {
    for (const sub of subscribers) sub.listener();
  }

  function stopTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
      intervalMs = null;
    }
    if (abortController !== null) {
      abortController.abort();
      abortController = null;
    }
  }

  function stopVisibility(): void {
    if (removeVisibility !== null) {
      removeVisibility();
      removeVisibility = null;
    }
  }

  async function refresh(): Promise<void> {
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    const mySeq = ++seq;

    try {
      const next = await fetchBuilds(controller.signal);
      if (mySeq !== seq || controller.signal.aborted) return;
      abortController = null;
      snapshot = {
        data: next,
        items: next.items,
        hosts: next.hosts,
        unseenFailedCount: next.unseenFailedCount,
        unseenCount: next.unseenCount,
        loading: false,
        error: null,
        lastUpdatedAt: nowFn(),
      };
      emit();
    } catch (err) {
      if (controller.signal.aborted || mySeq !== seq) return;
      abortController = null;
      if (err instanceof ApiError && err.status === 404) {
        snapshot = {
          ...snapshot,
          loading: false,
          error: null,
        };
        emit();
        return;
      }
      for (const sub of subscribers) {
        if (sub.enabled) sub.onApiError?.(err);
      }
      snapshot = {
        ...snapshot,
        loading: false,
        error: err instanceof ApiError ? err.message : 'Could not load Hub CI builds.',
      };
      emit();
    }
  }

  function reconcile(): void {
    const activeSubs: InternalSubscriber[] = [];
    for (const sub of subscribers) {
      if (sub.enabled) activeSubs.push(sub);
    }

    if (activeSubs.length === 0) {
      stopTimer();
      stopVisibility();
      return;
    }

    if (removeVisibility === null) {
      removeVisibility = addVisibilityListener(() => reconcile());
    }

    if (!shouldPollHubCiBuilds(true, getVisibilityState())) {
      stopTimer();
      return;
    }

    let desiredPollMs = defaultPollMs;
    for (const sub of activeSubs) {
      if (sub.pollMs > 0 && sub.pollMs < desiredPollMs) {
        desiredPollMs = sub.pollMs;
      }
    }

    if (timer === null) {
      intervalMs = desiredPollMs;
      timer = setInterval(() => {
        void refresh();
      }, desiredPollMs);
      void refresh();
    } else if (intervalMs !== desiredPollMs) {
      clearInterval(timer);
      intervalMs = desiredPollMs;
      timer = setInterval(() => {
        void refresh();
      }, desiredPollMs);
    }
  }

  async function markSeen(
    target?: readonly MarkHubAgentBuildsSeenItem[] | readonly string[],
  ): Promise<void> {
    const now = nowFn();
    let requestBody: MarkHubAgentBuildsSeenRequest = {};
    let shouldClear: (item: HubAgentBuildWatch) => boolean = () => true;

    if (target && target.length > 0) {
      if (typeof target[0] === 'string') {
        const idSet = new Set(target as readonly string[]);
        const explicit: MarkHubAgentBuildsSeenItem[] = [];
        for (const item of snapshot.items) {
          if (!idSet.has(item.id)) continue;
          if (item.sources && item.sources.length > 0) {
            for (const src of item.sources) {
              explicit.push({ hostId: src.hostId, id: src.watchId });
            }
          } else {
            explicit.push({ hostId: item.hostId, id: item.id });
          }
        }
        requestBody = explicit.length > 0 ? { items: explicit } : { ids: [...idSet] };
        shouldClear = (item) => idSet.has(item.id);
      } else {
        const pairItems = target as readonly MarkHubAgentBuildsSeenItem[];
        const pairKeys = new Set(pairItems.map((p) => `${p.hostId}\0${p.id}`));
        const expanded: MarkHubAgentBuildsSeenItem[] = [...pairItems];
        for (const item of snapshot.items) {
          if (!pairKeys.has(`${item.hostId}\0${item.id}`)) continue;
          if (item.sources) {
            for (const src of item.sources) {
              const key = `${src.hostId}\0${src.watchId}`;
              if (!pairKeys.has(key)) {
                pairKeys.add(key);
                expanded.push({ hostId: src.hostId, id: src.watchId });
              }
            }
          }
        }
        requestBody = { items: expanded };
        shouldClear = (item) =>
          pairKeys.has(`${item.hostId}\0${item.id}`) ||
          Boolean(item.sources?.some((s) => pairKeys.has(`${s.hostId}\0${s.watchId}`)));
      }
    }

    // Optimistically clear unseen flags immediately for snappy dock/panel updates.
    const nextItems = snapshot.items.map((item) => {
      if (!item.unseen || !shouldClear(item)) return item;
      return { ...item, unseen: false, seenAt: now };
    });
    const counts = summarizeCiBuilds(nextItems);
    snapshot = {
      ...snapshot,
      data: snapshot.data
        ? {
            ...snapshot.data,
            items: nextItems,
            unseenFailedCount: counts.unseenFailed,
            unseenCount: counts.unseenTotal,
          }
        : null,
      items: nextItems,
      unseenFailedCount: counts.unseenFailed,
      unseenCount: counts.unseenTotal,
    };
    emit();

    try {
      await postSeen(requestBody);
    } catch {
      // Next poll tick reconciles with backend truth.
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (sub) => {
      const entry: InternalSubscriber = {
        enabled: sub.enabled,
        pollMs: sub.pollMs ?? defaultPollMs,
        onApiError: sub.onApiError,
        listener: sub.listener,
      };
      subscribers.add(entry);
      reconcile();
      return {
        update: (next) => {
          entry.enabled = next.enabled;
          entry.pollMs = next.pollMs ?? defaultPollMs;
          entry.onApiError = next.onApiError;
          reconcile();
        },
        unsubscribe: () => {
          subscribers.delete(entry);
          reconcile();
        },
      };
    },
    refresh,
    markSeen,
    activeSubscriberCount: () => {
      let count = 0;
      for (const sub of subscribers) {
        if (sub.enabled) count += 1;
      }
      return count;
    },
    isPolling: () => timer !== null,
    dispose: () => {
      subscribers.clear();
      stopTimer();
      stopVisibility();
    },
  };
}

/** Shared Hub CI builds store backing the Live Panel, dock badge, phone sheet, and Agents dashboard. */
export const sharedHubCiBuildsStore: HubCiBuildsStore = createHubCiBuildsStore();

export interface UseHubCiBuildsOptions {
  enabled?: boolean;
  pollMs?: number;
  onApiError?: (error: unknown) => void;
  store?: HubCiBuildsStore;
}

export interface UseHubCiBuildsResult extends HubCiBuildsSnapshot {
  readonly refresh: () => Promise<void>;
  readonly markSeen: (
    target?: readonly MarkHubAgentBuildsSeenItem[] | readonly string[],
  ) => Promise<void>;
}

/**
 * Shared React hook backed by `sharedHubCiBuildsStore` (`GET /api/hub/ci/agent-builds`).
 */
export function useHubCiBuilds({
  enabled = true,
  pollMs = HUB_CI_BUILDS_POLL_MS,
  onApiError,
  store = sharedHubCiBuildsStore,
}: UseHubCiBuildsOptions = {}): UseHubCiBuildsResult {
  const [snapshot, setSnapshot] = useState<HubCiBuildsSnapshot>(() => store.getSnapshot());
  const onApiErrorRef = useRef(onApiError);
  onApiErrorRef.current = onApiError;
  const handleRef = useRef<HubCiBuildsSubscriptionHandle | null>(null);

  useEffect(() => {
    setSnapshot(store.getSnapshot());
    const handle = store.subscribe({
      enabled,
      pollMs,
      onApiError: (err) => onApiErrorRef.current?.(err),
      listener: () => setSnapshot(store.getSnapshot()),
    });
    handleRef.current = handle;
    return () => {
      handle.unsubscribe();
      handleRef.current = null;
    };
  }, [store]);

  useEffect(() => {
    handleRef.current?.update({
      enabled,
      pollMs,
      onApiError: (err) => onApiErrorRef.current?.(err),
    });
  }, [enabled, pollMs]);

  const refresh = useCallback(() => store.refresh(), [store]);
  const markSeen = useCallback(
    (target?: readonly MarkHubAgentBuildsSeenItem[] | readonly string[]) => store.markSeen(target),
    [store],
  );

  return {
    ...snapshot,
    loading: enabled ? snapshot.loading : false,
    refresh,
    markSeen,
  };
}
