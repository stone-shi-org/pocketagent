import type { MouseEvent } from 'react';
import type {
  AgentStatusCounts,
  HubAgentSummaryHostEntry,
  HubAgentSummaryTotals,
} from '@pocketagent/protocol';
import {
  AGENT_SUMMARY_BUCKETS,
  bucketCount,
  formatKindSplit,
  hostAgentsHash,
  hostEntryStatusLabel,
  mixBarSegments,
  type AgentSummaryBucketKey,
} from '../agent/agent-summary-buckets.js';

/**
 * PA-251 / PA-252 reusable status indicator dot for the five summary buckets.
 *
 * `needYou`, `running`, `unread`, and `idle` reuse the PA-165 dot palette
 * (`--warn`, `--accent`, `--ok`, `--idle`). `queued` renders as a hollow grey
 * ring (`--text-dim` border, transparent fill) so queued work never reads as
 * needing human attention.
 */
export function AgentBucketDot({
  bucket,
  size = 'md',
}: {
  bucket: AgentSummaryBucketKey;
  size?: 'sm' | 'md';
}): JSX.Element {
  const hollow = bucket === 'queued';
  return (
    <span
      className={`agent-bucket-dot agent-bucket-dot--${bucket}${hollow ? ' is-hollow' : ''}${size === 'sm' ? ' is-sm' : ''}`}
      aria-hidden="true"
    />
  );
}

/**
 * Stacked horizontal mix bar in canonical five-bucket colour order
 * (`needYou`, `running`, `unread`, `idle`, `queued`), scaled against the
 * fleet's busiest host (`scaleMax`) so rows remain visually comparable.
 */
export function AgentMixBar({
  counts,
  scaleMax,
}: {
  counts: AgentStatusCounts | null;
  scaleMax: number;
}): JSX.Element {
  const segments = counts ? mixBarSegments(counts, scaleMax) : [];
  const ariaLabel =
    counts === null
      ? 'No agent status available'
      : segments.length === 0
        ? 'No active or queued agents'
        : segments.map((seg) => `${seg.count} ${seg.label.toLowerCase()}`).join(', ');

  return (
    <div className="agent-mix-bar" role="img" aria-label={ariaLabel}>
      {segments.map((seg) => (
        <span
          key={seg.key}
          className={`agent-mix-seg agent-mix-seg--${seg.key}${seg.hollow ? ' is-hollow' : ''}`}
          style={{ width: `${seg.pct}%` }}
          title={`${seg.label}: ${seg.count}`}
        />
      ))}
    </div>
  );
}

/**
 * Top row of five fleet-wide big-number tiles: Need you, Running, Unread,
 * Idle, and Queued. Colour is always paired with an explicit text label.
 */
export function AgentFleetTotalsRow({
  totals,
}: {
  totals: HubAgentSummaryTotals;
}): JSX.Element {
  return (
    <div className="hub-agents-totals" role="list" aria-label="Fleet agent totals">
      {AGENT_SUMMARY_BUCKETS.map((bucket) => {
        const count = bucketCount(totals, bucket.key);
        return (
          <div
            key={bucket.key}
            role="listitem"
            className={`hub-agents-kpi hub-agents-kpi--${bucket.key}${count === 0 ? ' is-zero' : ''}${bucket.hollow ? ' is-hollow' : ''}`}
            data-bucket={bucket.key}
          >
            <div className="hub-agents-kpi-value">{count}</div>
            <div className="hub-agents-kpi-label">
              <AgentBucketDot bucket={bucket.key} />
              <span>{bucket.label}</span>
            </div>
            <div className="hub-agents-kpi-detail">{bucket.detail}</div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * One host entry in the Hub Agents dashboard: table row on desktop, stacked
 * card on phone. Clicking opens that host's own Agents view (`#/h/<hostId>/agents`).
 *
 * Offline (`unreachable`) and older/unbound (`unavailable`) hosts show a dash
 * (`—`) for every count and `"unreachable"` / `"upgrade host"` in the status
 * column — never `0`.
 */
export function AgentHostSummaryRow({
  entry,
  scaleMax,
  onOpenHostAgents,
}: {
  entry: HubAgentSummaryHostEntry;
  scaleMax: number;
  onOpenHostAgents: (hostId: string) => void;
}): JSX.Element {
  const statusLabel = hostEntryStatusLabel(entry);
  const unavailable = entry.status !== 'ok';
  const href = hostAgentsHash(entry.hostId);

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    // Allow Cmd/Ctrl/Shift/Alt/middle-click to open the real Hub deep link natively.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    onOpenHostAgents(entry.hostId);
  };

  return (
    <a
      className={`hub-agents-row${unavailable ? ' is-unavailable' : ''}`}
      href={href}
      onClick={handleClick}
      data-host-id={entry.hostId}
      data-host-status={entry.status}
      aria-label={`Open ${entry.label} Agents view`}
    >
      <div className="hub-agents-host-cell">
        <span
          className={entry.online && entry.status !== 'unreachable' ? 'host-dot' : 'host-dot offline'}
          aria-hidden="true"
        />
        <span className="hub-agents-host-name">{entry.label}</span>
        {entry.platform && <span className="hub-agents-host-platform">{entry.platform}</span>}
      </div>

      <div className="hub-agents-mix-cell">
        <AgentMixBar counts={entry.status === 'ok' ? entry.summary : null} scaleMax={scaleMax} />
      </div>

      <div className="hub-agents-counts">
        {AGENT_SUMMARY_BUCKETS.map((bucket) => {
          const count = entry.status === 'ok' ? bucketCount(entry.summary, bucket.key) : null;
          const zero = count === 0;
          return (
            <div
              key={bucket.key}
              className={`hub-agents-count hub-agents-count--${bucket.key}${zero ? ' is-zero' : ''}${count === null ? ' is-dash' : ''}${bucket.hollow ? ' is-hollow' : ''}`}
              data-bucket={bucket.key}
            >
              <span className="hub-agents-count-label">
                <AgentBucketDot bucket={bucket.key} size="sm" />
                <span>{bucket.shortLabel}</span>
              </span>
              <span className="hub-agents-count-num">{count === null ? '—' : count}</span>
            </div>
          );
        })}
      </div>

      <div className="hub-agents-split-cell">
        {entry.status === 'ok' ? (
          <span className="hub-agents-split-text">{formatKindSplit(entry.summary)}</span>
        ) : (
          <span className={`hub-agents-status-text is-${entry.status}`}>{statusLabel}</span>
        )}
      </div>
    </a>
  );
}
