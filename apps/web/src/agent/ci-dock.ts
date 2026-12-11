import { useEffect, useMemo, useState } from 'react';
import type { AgentBuildWatch } from '@pocketagent/protocol';

/**
 * How long a passed build keeps its ▲ in the docked LIVE tile / pill.
 *
 * A pass is good news you only need to glimpse: long enough to catch it after
 * looking away from a push (and the pass push notification covers the rest),
 * short enough that a busy afternoon does not leave the dock full of green.
 * Opening the Live Panel marks builds seen, which evicts the ▲ immediately.
 * A failure has no such window: its ▼ stays until it is seen.
 */
export const CI_DOCK_PASSED_TTL_MS = 10 * 60_000;

/** What the minimised status surfaces show for CI, one group per shape. */
export interface CiDockSummary {
  /** Finished `failed` builds not yet seen (sticky until seen). */
  unseenFailed: number;
  running: number;
  /** `queued` plus `waiting` (pushed, no build found yet). */
  pending: number;
  /** `passed`, not yet seen, finished within {@link CI_DOCK_PASSED_TTL_MS}. */
  recentPassed: number;
  /** When the next ▲ expires (ms epoch), so the caller can re-render then. */
  nextExpiryAt: number | null;
}

export const EMPTY_CI_DOCK: CiDockSummary = {
  unseenFailed: 0,
  running: 0,
  pending: 0,
  recentPassed: 0,
  nextExpiryAt: null,
};

export function ciDockTotal(summary: CiDockSummary | null | undefined): number {
  if (!summary) return 0;
  return summary.unseenFailed + summary.running + summary.pending + summary.recentPassed;
}

/**
 * Groups builds by shape instead of one mark per build, so the dock never shows
 * more than four marks however many pushes are in flight; a count beside a mark
 * carries the rest. `cancelled` / `no-build` are left out: neither needs a
 * glance, and the Live Panel still lists them.
 */
export function summarizeCiDock(
  items: readonly AgentBuildWatch[],
  now: number,
  passedTtlMs: number = CI_DOCK_PASSED_TTL_MS,
): CiDockSummary {
  let unseenFailed = 0;
  let running = 0;
  let pending = 0;
  let recentPassed = 0;
  let nextExpiryAt: number | null = null;

  for (const item of items) {
    switch (item.state) {
      case 'failed':
        if (item.unseen) unseenFailed += 1;
        break;
      case 'running':
        running += 1;
        break;
      case 'queued':
      case 'waiting':
        pending += 1;
        break;
      case 'passed': {
        if (!item.unseen) break;
        const finished = item.finishedAt ?? item.startedAt ?? item.pushedAt;
        const expiresAt = finished + passedTtlMs;
        if (expiresAt <= now) break;
        recentPassed += 1;
        if (nextExpiryAt === null || expiresAt < nextExpiryAt) nextExpiryAt = expiresAt;
        break;
      }
      case 'cancelled':
      case 'no-build':
        break;
    }
  }

  return { unseenFailed, running, pending, recentPassed, nextExpiryAt };
}

/** Accessible description, e.g. "1 failed CI build, 2 CI builds running". */
export function formatCiDockLabel(summary: CiDockSummary | null | undefined): string {
  if (!summary) return '';
  const parts: string[] = [];
  const plural = (n: number) => (n === 1 ? 'build' : 'builds');
  if (summary.unseenFailed > 0) parts.push(`${summary.unseenFailed} failed CI ${plural(summary.unseenFailed)}`);
  if (summary.running > 0) parts.push(`${summary.running} CI ${plural(summary.running)} running`);
  if (summary.pending > 0) parts.push(`${summary.pending} CI ${plural(summary.pending)} queued`);
  if (summary.recentPassed > 0) parts.push(`${summary.recentPassed} CI ${plural(summary.recentPassed)} passed`);
  return parts.join(', ');
}

/**
 * {@link summarizeCiDock} kept current: re-summarises when the polled items
 * change, and once more when the oldest ▲ expires, which no poll would trigger
 * on its own if nothing else changed.
 */
export function useCiDockSummary(items: readonly AgentBuildWatch[]): CiDockSummary {
  const [tick, setTick] = useState(0);
  // `tick` is a dependency only to recompute against a fresh clock.
  const summary = useMemo(() => summarizeCiDock(items, Date.now()), [items, tick]);
  const { nextExpiryAt } = summary;
  useEffect(() => {
    if (nextExpiryAt === null) return;
    const delay = Math.max(0, nextExpiryAt - Date.now()) + 50;
    const timer = window.setTimeout(() => setTick((t) => t + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextExpiryAt]);
  return summary;
}
