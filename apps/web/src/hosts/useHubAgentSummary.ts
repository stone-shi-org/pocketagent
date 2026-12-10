import { useCallback, useEffect, useRef, useState } from 'react';
import type { HubAgentSummaryResponse } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { getHubAgentSummary } from '../api/hub.js';

/** Default polling interval for the Hub Agents dashboard and PA-252 mini panel / LIVE tile. */
export const HUB_AGENT_SUMMARY_POLL_MS = 5_000;

/**
 * Pure gate deciding whether polling should run right now.
 * Paused whenever the caller disables polling (e.g. inactive tab / standalone)
 * or the browser tab itself is hidden.
 */
export function shouldPollHubAgentSummary(
  enabled: boolean,
  visibilityState: string | undefined,
): boolean {
  if (!enabled) return false;
  return visibilityState !== 'hidden';
}

export interface UseHubAgentSummaryOptions {
  /** False when hidden / inactive or not in Hub mode; pauses polling cleanly. */
  enabled?: boolean;
  /** Poll interval in milliseconds (defaults to 5 000 ms). */
  pollMs?: number;
  /** Shared API error handler (e.g. drops 401 back to the login screen). */
  onApiError?: (error: unknown) => void;
}

export interface HubAgentSummaryState {
  readonly data: HubAgentSummaryResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  /** Epoch ms when the last successful summary was received by this browser. */
  readonly lastUpdatedAt: number | null;
  /** Current clock epoch ms (ticks every 1 s while active so "updated Ns ago" stays fresh). */
  readonly now: number;
  readonly refresh: () => Promise<void>;
}

/**
 * PA-251 / PA-252 reusable Hub summary polling hook.
 *
 * Fetches only `GET /api/hub/agents/summary` on the Hub origin every ~5 s
 * while `enabled` is true and the browser tab is visible (`document.visibilityState`),
 * pausing automatically when hidden and refreshing immediately upon return.
 */
export function useHubAgentSummary({
  enabled = true,
  pollMs = HUB_AGENT_SUMMARY_POLL_MS,
  onApiError,
}: UseHubAgentSummaryOptions = {}): HubAgentSummaryState {
  const [data, setData] = useState<HubAgentSummaryResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [now, setNow] = useState<number>(() => Date.now());
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = (): void => {
      setVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const refresh = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;

    try {
      const next = await getHubAgentSummary(controller.signal);
      if (seq !== seqRef.current || controller.signal.aborted) return;
      const receivedAt = Date.now();
      setData(next);
      setError(null);
      setLastUpdatedAt(receivedAt);
      setNow(receivedAt);
      setLoading(false);
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      onApiError?.(err);
      setError(err instanceof ApiError ? err.message : 'Could not load agent status summary.');
      setLoading(false);
    }
  }, [onApiError]);

  const pollingActive = shouldPollHubAgentSummary(enabled, visible ? 'visible' : 'hidden');

  useEffect(() => {
    if (!pollingActive) {
      abortRef.current?.abort();
      return;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), pollMs);
    return () => {
      clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [pollingActive, pollMs, refresh]);

  useEffect(() => {
    if (!pollingActive || lastUpdatedAt === null) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [pollingActive, lastUpdatedAt]);

  return { data, loading, error, lastUpdatedAt, now, refresh };
}
