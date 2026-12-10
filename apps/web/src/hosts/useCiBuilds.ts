import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentBuildWatch, AgentBuildsListResponse } from '@pocketagent/protocol';
import { ApiError, createApiClient } from '../api/client.js';
import { DEFAULT_HOST, type HostEndpoint } from '../api/host.js';

export const CI_BUILDS_POLL_MS = 10_000;

export interface CiBuildsSummaryCounts {
  failed: number;
  running: number;
  queued: number;
  passed: number;
  cancelled: number;
  unseenFailed: number;
  unseenTotal: number;
}

/**
 * Pure summary counter for the Builds section header strip (`▼n ▶n △n`) and
 * the LIVE pill's failed-build alert badge.
 */
export function summarizeCiBuilds(items: readonly AgentBuildWatch[]): CiBuildsSummaryCounts {
  let failed = 0;
  let running = 0;
  let queued = 0;
  let passed = 0;
  let cancelled = 0;
  let unseenFailed = 0;
  let unseenTotal = 0;

  for (const item of items) {
    if (item.unseen) {
      unseenTotal += 1;
      if (item.state === 'failed') unseenFailed += 1;
    }
    switch (item.state) {
      case 'failed':
        failed += 1;
        break;
      case 'running':
        running += 1;
        break;
      case 'queued':
      case 'waiting':
        queued += 1;
        break;
      case 'passed':
        passed += 1;
        break;
      case 'cancelled':
      case 'no-build':
        cancelled += 1;
        break;
    }
  }

  return { failed, running, queued, passed, cancelled, unseenFailed, unseenTotal };
}

/**
 * Find the latest push watch for a coding chat row (matching by `sessionId` or
 * `conversationId` so finished/resumed chats keep their marker).
 */
export function latestBuildForSession(
  items: readonly AgentBuildWatch[] | undefined,
  sessionId: string | null | undefined,
  conversationId?: string | null,
): AgentBuildWatch | null {
  if (!items || items.length === 0) return null;
  if (!sessionId && !conversationId) return null;
  let latest: AgentBuildWatch | null = null;
  for (const watch of items) {
    if (watch.chatKind !== 'session') continue;
    const match =
      (sessionId && watch.sessionId === sessionId) ||
      (conversationId && watch.conversationId === conversationId);
    if (!match) continue;
    if (!latest || watch.pushedAt > latest.pushedAt) {
      latest = watch;
    }
  }
  return latest;
}

/** Find the latest push watch for a Pocket Agent chat row. */
export function latestBuildForPlannerChat(
  items: readonly AgentBuildWatch[] | undefined,
  chatId: string | null | undefined,
): AgentBuildWatch | null {
  if (!items || items.length === 0 || !chatId) return null;
  let latest: AgentBuildWatch | null = null;
  for (const watch of items) {
    if (watch.chatKind !== 'planner' || watch.chatId !== chatId) continue;
    if (!latest || watch.pushedAt > latest.pushedAt) {
      latest = watch;
    }
  }
  return latest;
}

/**
 * Format compact elapsed/finished time for a Live Panel build row (matching
 * the PA-257 mock: `1:12` while running, `queued` / `waiting`, `4m` / `2h`
 * once finished, `no build` / `cancelled`).
 */
export function formatCiBuildTime(watch: AgentBuildWatch, now = Date.now()): string {
  if (watch.state === 'waiting') return 'waiting';
  if (watch.state === 'queued') return 'queued';
  if (watch.state === 'no-build') return 'no build';

  if (watch.state === 'running') {
    const start = watch.startedAt ?? watch.pushedAt;
    const elapsedSec = Math.max(0, Math.floor((now - start) / 1000));
    const mins = Math.floor(elapsedSec / 60);
    const secs = elapsedSec % 60;
    if (mins >= 60) {
      const hrs = Math.floor(mins / 60);
      return `${hrs}h ${mins % 60}m`;
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  const doneAt = watch.finishedAt ?? watch.pushedAt;
  const ageSec = Math.max(0, Math.floor((now - doneAt) / 1000));
  if (ageSec < 60) return 'now';
  const mins = Math.floor(ageSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

/** Validate that a CI URL is `http:` or `https:` before rendering an `<a href>`. */
export function safeExternalCiUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

/** Build an accessible tooltip/label for a chat row's CI build marker. */
export function formatChatCiBuildLabel(watch: AgentBuildWatch): string {
  const key = watch.primaryBuildKey ?? watch.repoName;
  const stateWord =
    watch.state === 'no-build'
      ? 'no build found'
      : watch.state === 'waiting'
        ? 'waiting for CI'
        : watch.state;
  const suffix = watch.unseen ? ' (unseen)' : '';
  return `${key} (${watch.branch}): ${stateWord}${suffix}`;
}

export interface CiBuildsSnapshot {
  readonly items: AgentBuildWatch[];
  readonly unseenFailedCount: number;
  readonly unseenCount: number;
  readonly loading: boolean;
  readonly lastUpdatedAt: number | null;
}

interface EndpointChannel {
  endpoint: HostEndpoint;
  snapshot: CiBuildsSnapshot;
  subscribers: Set<{ enabled: boolean; pollMs: number; onApiError?: (err: unknown) => void; listener: () => void }>;
  timer: ReturnType<typeof setInterval> | null;
  intervalMs: number | null;
  removeVisibility: (() => void) | null;
  abortController: AbortController | null;
  seq: number;
}

function emptySnapshot(): CiBuildsSnapshot {
  return {
    items: [],
    unseenFailedCount: 0,
    unseenCount: 0,
    loading: true,
    lastUpdatedAt: null,
  };
}

function createCiBuildsStore() {
  const channels = new Map<string, EndpointChannel>();

  function getChannel(endpoint: HostEndpoint): EndpointChannel {
    let ch = channels.get(endpoint.id);
    if (!ch) {
      ch = {
        endpoint,
        snapshot: emptySnapshot(),
        subscribers: new Set(),
        timer: null,
        intervalMs: null,
        removeVisibility: null,
        abortController: null,
        seq: 0,
      };
      channels.set(endpoint.id, ch);
    } else {
      ch.endpoint = endpoint;
    }
    return ch;
  }

  function emit(ch: EndpointChannel): void {
    for (const sub of ch.subscribers) sub.listener();
  }

  function stopTimer(ch: EndpointChannel): void {
    if (ch.timer !== null) {
      clearInterval(ch.timer);
      ch.timer = null;
      ch.intervalMs = null;
    }
    if (ch.abortController !== null) {
      ch.abortController.abort();
      ch.abortController = null;
    }
  }

  function stopVisibility(ch: EndpointChannel): void {
    if (ch.removeVisibility !== null) {
      ch.removeVisibility();
      ch.removeVisibility = null;
    }
  }

  async function refreshChannel(ch: EndpointChannel): Promise<void> {
    ch.abortController?.abort();
    const controller = new AbortController();
    ch.abortController = controller;
    const seq = ++ch.seq;
    const client = createApiClient(ch.endpoint);

    try {
      const res: AgentBuildsListResponse = await client.listCiAgentBuilds(controller.signal);
      if (seq !== ch.seq || controller.signal.aborted) return;
      ch.abortController = null;
      ch.snapshot = {
        items: res.items,
        unseenFailedCount: res.unseenFailedCount,
        unseenCount: res.unseenCount,
        loading: false,
        lastUpdatedAt: Date.now(),
      };
      emit(ch);
    } catch (err) {
      if (controller.signal.aborted || seq !== ch.seq) return;
      ch.abortController = null;
      // Older backend builds that predate PA-259 answer 404; degrade silently
      // so the Live Panel simply hides the Builds section without error noise.
      if (err instanceof ApiError && err.status === 404) {
        ch.snapshot = {
          items: [],
          unseenFailedCount: 0,
          unseenCount: 0,
          loading: false,
          lastUpdatedAt: Date.now(),
        };
        emit(ch);
        return;
      }
      if (err instanceof ApiError && err.status === 401) {
        for (const sub of ch.subscribers) {
          if (sub.enabled) sub.onApiError?.(err);
        }
      }
      ch.snapshot = { ...ch.snapshot, loading: false };
      emit(ch);
    }
  }

  function reconcile(ch: EndpointChannel): void {
    const active = [...ch.subscribers].filter((s) => s.enabled);
    if (active.length === 0) {
      stopTimer(ch);
      stopVisibility(ch);
      return;
    }

    if (ch.removeVisibility === null && typeof document !== 'undefined') {
      const onVis = (): void => {
        reconcile(ch);
      };
      document.addEventListener('visibilitychange', onVis);
      ch.removeVisibility = () => document.removeEventListener('visibilitychange', onVis);
    }

    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    if (!visible) {
      stopTimer(ch);
      return;
    }

    const minPollMs = active.reduce((acc, s) => Math.min(acc, s.pollMs), CI_BUILDS_POLL_MS);
    if (ch.timer !== null && ch.intervalMs === minPollMs) return;

    stopTimer(ch);
    void refreshChannel(ch);
    ch.intervalMs = minPollMs;
    ch.timer = setInterval(() => {
      void refreshChannel(ch);
    }, minPollMs);
  }

  async function markSeen(endpoint: HostEndpoint, ids?: string[]): Promise<void> {
    const ch = getChannel(endpoint);
    const idSet = ids ? new Set(ids) : null;
    const now = Date.now();
    // Optimistically clear unseen flags immediately for responsive UX.
    const nextItems = ch.snapshot.items.map((item) => {
      if (!item.unseen) return item;
      if (idSet && !idSet.has(item.id)) return item;
      return { ...item, unseen: false, seenAt: now };
    });
    const counts = summarizeCiBuilds(nextItems);
    ch.snapshot = {
      ...ch.snapshot,
      items: nextItems,
      unseenFailedCount: counts.unseenFailed,
      unseenCount: counts.unseenTotal,
    };
    emit(ch);

    try {
      await createApiClient(endpoint).markCiAgentBuildsSeen(ids);
    } catch {
      // Next poll tick will reconcile server state.
    }
  }

  return {
    getSnapshot(endpoint: HostEndpoint): CiBuildsSnapshot {
      return getChannel(endpoint).snapshot;
    },
    subscribe(
      endpoint: HostEndpoint,
      sub: { enabled: boolean; pollMs?: number; onApiError?: (err: unknown) => void; listener: () => void },
    ) {
      const ch = getChannel(endpoint);
      const entry = {
        enabled: sub.enabled,
        pollMs: sub.pollMs ?? CI_BUILDS_POLL_MS,
        ...(sub.onApiError ? { onApiError: sub.onApiError } : {}),
        listener: sub.listener,
      };
      ch.subscribers.add(entry);
      reconcile(ch);
      return {
        update(next: { enabled: boolean; pollMs?: number; onApiError?: (err: unknown) => void }) {
          entry.enabled = next.enabled;
          entry.pollMs = next.pollMs ?? CI_BUILDS_POLL_MS;
          if (next.onApiError) entry.onApiError = next.onApiError;
          else delete entry.onApiError;
          reconcile(ch);
        },
        unsubscribe() {
          ch.subscribers.delete(entry);
          reconcile(ch);
        },
      };
    },
    refresh(endpoint: HostEndpoint): Promise<void> {
      return refreshChannel(getChannel(endpoint));
    },
    markSeen,
  };
}

const sharedCiBuildsStore = createCiBuildsStore();

export interface UseCiBuildsResult extends CiBuildsSnapshot {
  refresh: () => Promise<void>;
  markSeen: (ids?: string[]) => Promise<void>;
}

/**
 * Shared per-endpoint poller for `GET /api/ci/agent-builds` (PA-259).
 *
 * Multiple consumers (standalone Live Panel, LIVE pill, ProjectList,
 * PocketAgentsSection) share one 10 s timer per host endpoint and pause when
 * the tab is hidden.
 */
export function useCiBuilds(opts: {
  endpoint?: HostEndpoint;
  enabled?: boolean;
  pollMs?: number;
  onApiError?: (error: unknown) => void;
} = {}): UseCiBuildsResult {
  const endpoint = opts.endpoint ?? DEFAULT_HOST;
  const enabled = opts.enabled ?? true;
  const pollMs = opts.pollMs ?? CI_BUILDS_POLL_MS;
  const onApiError = opts.onApiError;

  const [, setTick] = useState(0);
  const subRef = useRef<ReturnType<typeof sharedCiBuildsStore.subscribe> | null>(null);

  useEffect(() => {
    const handle = sharedCiBuildsStore.subscribe(endpoint, {
      enabled,
      pollMs,
      ...(onApiError ? { onApiError } : {}),
      listener: () => setTick((n) => n + 1),
    });
    subRef.current = handle;
    return () => {
      handle.unsubscribe();
      subRef.current = null;
    };
  }, [endpoint]);

  useEffect(() => {
    subRef.current?.update({
      enabled,
      pollMs,
      ...(onApiError ? { onApiError } : {}),
    });
  }, [enabled, pollMs, onApiError]);

  const refresh = useCallback(() => sharedCiBuildsStore.refresh(endpoint), [endpoint]);
  const markSeen = useCallback(
    (ids?: string[]) => sharedCiBuildsStore.markSeen(endpoint, ids),
    [endpoint],
  );

  const snapshot = sharedCiBuildsStore.getSnapshot(endpoint);
  return {
    ...snapshot,
    refresh,
    markSeen,
  };
}
