import type {
  AgentStatusCounts,
  AgentStatusSummary,
  HubAgentSummaryHostEntry,
} from '@pocketagent/protocol';

/**
 * PA-251 / PA-252 (Epic PA-249): shared bucket metadata, colour mapping, and
 * formatting helpers for the Hub Agents dashboard, floating mini panel, and
 * LIVE dock tile.
 *
 * All colour tokens map straight to the existing PA-165 status dot variables
 * (`--warn`, `--accent`, `--ok`, `--idle`) plus `--text-dim` for the hollow
 * grey `queued` ring so queued work never visually reads as needing attention.
 */

export type AgentSummaryBucketKey = 'needYou' | 'running' | 'unread' | 'idle' | 'queued';

export interface AgentSummaryBucketMeta {
  readonly key: AgentSummaryBucketKey;
  /** Primary human-readable label (always paired with colour). */
  readonly label: string;
  /** Compact column / card label for tight tables and mini panels. */
  readonly shortLabel: string;
  /** Explanatory subtitle shown under the top-row KPI tile. */
  readonly detail: string;
  /** CSS custom property from `:root` in `styles.css`. */
  readonly tokenVar: '--warn' | '--accent' | '--ok' | '--idle' | '--text-dim';
  /** True for `queued`, rendered as a hollow grey ring rather than a filled dot. */
  readonly hollow: boolean;
}

/** Canonical five-bucket order shared across totals, stacked mix bars, and host rows. */
export const AGENT_SUMMARY_BUCKETS: readonly AgentSummaryBucketMeta[] = [
  {
    key: 'needYou',
    label: 'Need you',
    shortLabel: 'Need',
    detail: 'Approval / question',
    tokenVar: '--warn',
    hollow: false,
  },
  {
    key: 'running',
    label: 'Running',
    shortLabel: 'Run',
    detail: 'Active turn',
    tokenVar: '--accent',
    hollow: false,
  },
  {
    key: 'unread',
    label: 'Unread',
    shortLabel: 'Unread',
    detail: 'Finished · unread',
    tokenVar: '--ok',
    hollow: false,
  },
  {
    key: 'idle',
    label: 'Idle',
    shortLabel: 'Idle',
    detail: 'Live · ready',
    tokenVar: '--idle',
    hollow: false,
  },
  {
    key: 'queued',
    label: 'Queued',
    shortLabel: 'Queued',
    detail: 'Waiting for slot',
    tokenVar: '--text-dim',
    hollow: true,
  },
] as const;

export function bucketCount(counts: AgentStatusCounts, key: AgentSummaryBucketKey): number {
  return counts[key];
}

export function totalBucketCount(counts: AgentStatusCounts): number {
  return counts.needYou + counts.running + counts.unread + counts.idle + counts.queued;
}

export interface MixBarSegment {
  readonly key: AgentSummaryBucketKey;
  readonly label: string;
  readonly count: number;
  /** Width percentage (`0..100`) relative to the fleet's busiest host. */
  readonly pct: number;
  readonly hollow: boolean;
}

/**
 * Computes stacked mix bar segments in canonical bucket order, scaled against
 * `scaleMax` (the maximum host total across the fleet) so busier hosts draw
 * proportionally wider bars and quiet hosts stay visually comparable.
 */
export function mixBarSegments(
  counts: AgentStatusCounts,
  scaleMax: number,
): readonly MixBarSegment[] {
  const denom = Math.max(1, scaleMax, totalBucketCount(counts));
  const out: MixBarSegment[] = [];
  for (const bucket of AGENT_SUMMARY_BUCKETS) {
    const count = counts[bucket.key];
    if (count <= 0) continue;
    out.push({
      key: bucket.key,
      label: bucket.label,
      count,
      pct: (count / denom) * 100,
      hollow: bucket.hollow,
    });
  }
  return out;
}

/** Maximum per-host bucket sum across all `ok` hosts (at least 1 for safe division). */
export function maxHostTotal(hosts: readonly HubAgentSummaryHostEntry[]): number {
  let max = 1;
  for (const host of hosts) {
    if (host.status !== 'ok') continue;
    const sum = totalBucketCount(host.summary);
    if (sum > max) max = sum;
  }
  return max;
}

/**
 * Formats the coding-agent / Pocket Agent split for an `ok` host row
 * (e.g. `4 code · 3 PA`, `1 code`, `2 PA`, or `0 active`).
 */
export function formatKindSplit(summary: AgentStatusSummary): string {
  const { coding, pocket } = summary.byKind;
  const codingTotal = coding.needYou + coding.running + coding.unread + coding.idle;
  const pocketTotal = pocket.needYou + pocket.running + pocket.unread;
  if (codingTotal > 0 && pocketTotal > 0) {
    return `${codingTotal} code · ${pocketTotal} PA`;
  }
  if (codingTotal > 0) return `${codingTotal} code`;
  if (pocketTotal > 0) return `${pocketTotal} PA`;
  return '0 active';
}

/**
 * Status text for non-`ok` host entries:
 * - `unreachable` (offline or timed out) → `"unreachable"`
 * - `unavailable` (older host returning 404 or unbound) → `"upgrade host"`
 * - `ok` → `null`
 */
export function hostEntryStatusLabel(
  entry: HubAgentSummaryHostEntry,
): 'unreachable' | 'upgrade host' | null {
  if (entry.status === 'unreachable') return 'unreachable';
  if (entry.status === 'unavailable') return 'upgrade host';
  return null;
}

/** Formats the `updated Ns ago` freshness text shown in the dashboard subtitle. */
export function formatUpdatedAgo(updatedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 60) return `updated ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `updated ${minutes}m ago`;
  return `updated ${Math.floor(minutes / 60)}h ago`;
}

/** Deep-link hash that opens a specific host's own Agents view through the Hub. */
export function hostAgentsHash(hostId: string): string {
  return `#/h/${encodeURIComponent(hostId)}/agents`;
}
