import type { HubAgentSummaryResponse } from '@pocketagent/protocol';
import {
  AGENT_SUMMARY_POLL_MS,
  shouldPollAgentSummary,
  useAgentSummary,
} from './useAgentSummary.js';

/** Default polling interval for the Hub Agents dashboard and PA-252 mini panel / LIVE tile. */
export const HUB_AGENT_SUMMARY_POLL_MS = AGENT_SUMMARY_POLL_MS;

/**
 * Pure gate deciding whether polling should run right now.
 * Paused whenever the caller disables polling (e.g. inactive tab / standalone)
 * or the browser tab itself is hidden.
 */
export function shouldPollHubAgentSummary(
  enabled: boolean,
  visibilityState: string | undefined,
): boolean {
  return shouldPollAgentSummary(enabled, visibilityState);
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
 * PA-251 / PA-252 Hub summary polling hook backed by the shared ref-counted
 * `useAgentSummary` store so mounting the Hub dashboard alongside the floating
 * mini panel and LIVE dock tile costs a single `GET /api/hub/agents/summary`
 * request per ~5 s tick.
 */
export function useHubAgentSummary({
  enabled = true,
  pollMs = HUB_AGENT_SUMMARY_POLL_MS,
  onApiError,
}: UseHubAgentSummaryOptions = {}): HubAgentSummaryState {
  const state = useAgentSummary({
    source: 'hub',
    enabled,
    pollMs,
    trackClock: true,
    ...(onApiError ? { onApiError } : {}),
  });

  return {
    data: state.hubData,
    loading: state.loading,
    error: state.error,
    lastUpdatedAt: state.lastUpdatedAt,
    now: state.now,
    refresh: state.refresh,
  };
}
