import type { AgentStatusCounts } from '@pocketagent/protocol';
import {
  buildSummaryDots,
  formatAgentSummaryCountsLabel,
  type AgentSummaryBucketKey,
} from '../agent/agent-summary-buckets.js';
import { CiBuildMark } from './CiBuildMark.js';

/**
 * PA-252: individual status dot inside the LIVE dock tile, LIVE pills, and
 * mini-panel host/kind rows.
 *
 * Colour order and palette match PA-165 (`--warn`, `--accent`, `--ok`, `--idle`)
 * plus a hollow `--text-dim` ring for `queued`. Only amber (`needYou`) pulses,
 * respecting `prefers-reduced-motion` in CSS.
 */
export function AgentLiveDot({ bucket }: { bucket: AgentSummaryBucketKey }): JSX.Element {
  const hollow = bucket === 'queued';
  const pulsing = bucket === 'needYou';
  return (
    <span
      className={`agent-live-dot agent-live-dot--${bucket}${hollow ? ' is-hollow' : ''}${pulsing ? ' is-pulsing' : ''}`}
      data-dot-bucket={bucket}
      aria-hidden="true"
    />
  );
}

/**
 * PA-252 Hub desktop `HostRail` LIVE dock tile (rendered directly under the Hub
 * tile while the floating mini status panel is minimised/docked).
 *
 * Shows a red `LIVE` label + 4-column dot grid (up to 12 dots, then `+N`) in
 * canonical order (amber, blue, green, yellow, queued rings). When nothing is
 * active, shows a grey `LIVE` label with no dots.
 */
export function AgentLiveDockTile({
  totals,
  unseenFailedBuilds = 0,
  onRestore,
}: {
  totals: AgentStatusCounts | null;
  unseenFailedBuilds?: number;
  onRestore: () => void;
}): JSX.Element {
  const { dots, overflow, total } = buildSummaryDots(totals, 12);
  const hasFailedBuilds = unseenFailedBuilds > 0;
  const hasActivity = total > 0 || hasFailedBuilds;
  const countsLabel = hasFailedBuilds
    ? `${formatAgentSummaryCountsLabel(totals)}; ${unseenFailedBuilds} failed CI ${unseenFailedBuilds === 1 ? 'build' : 'builds'}`
    : formatAgentSummaryCountsLabel(totals);

  return (
    <button
      type="button"
      className={`host-tile agent-live-tile${hasActivity ? ' is-active' : ' is-empty'}`}
      onClick={onRestore}
      aria-label={countsLabel}
      title={countsLabel}
      data-live-state={hasActivity ? 'active' : 'empty'}
      data-ci-unseen-failed={hasFailedBuilds ? unseenFailedBuilds : undefined}
    >
      <span className="agent-live-badge">
        <span className="agent-live-beacon" aria-hidden="true" />
        <span className="agent-live-word">LIVE</span>
      </span>
      {hasFailedBuilds && (
        <span className="agent-live-ci-fail" aria-hidden="true">
          <CiBuildMark state="failed" size="sm" decorative />
          <span>{unseenFailedBuilds}</span>
        </span>
      )}
      {total > 0 && (
        <span className="agent-live-grid" aria-hidden="true">
          {dots.map((bucket, idx) => (
            <AgentLiveDot key={`${bucket}-${idx}`} bucket={bucket} />
          ))}
        </span>
      )}
      {overflow > 0 && (
        <span className="agent-live-overflow" aria-hidden="true">
          +{overflow}
        </span>
      )}
    </button>
  );
}

/**
 * PA-252 compact `LIVE` pill for:
 * - Desktop standalone sidebar header (`variant="sidebar"`, up to 12 dots in a
 *   compact 2-row grid, then `+N`).
 * - Phone header in both Hub and standalone modes (`variant="phone"`, up to 6
 *   dots in a single row, then `+N`).
 *
 * When nothing is active, renders grey `LIVE` with no dots.
 */
export function AgentLivePill({
  totals,
  unseenFailedBuilds = 0,
  variant,
  onClick,
}: {
  totals: AgentStatusCounts | null;
  unseenFailedBuilds?: number;
  variant: 'sidebar' | 'phone';
  onClick: () => void;
}): JSX.Element {
  const maxDots = variant === 'phone' ? 6 : 12;
  const { dots, overflow, total } = buildSummaryDots(totals, maxDots);
  const hasFailedBuilds = unseenFailedBuilds > 0;
  const hasActivity = total > 0 || hasFailedBuilds;
  const countsLabel = hasFailedBuilds
    ? `${formatAgentSummaryCountsLabel(totals)}; ${unseenFailedBuilds} failed CI ${unseenFailedBuilds === 1 ? 'build' : 'builds'}`
    : formatAgentSummaryCountsLabel(totals);

  return (
    <button
      type="button"
      className={`agent-live-pill agent-live-pill--${variant}${hasActivity ? ' is-active' : ' is-empty'}`}
      onClick={onClick}
      aria-label={countsLabel}
      title={countsLabel}
      data-live-variant={variant}
      data-live-state={hasActivity ? 'active' : 'empty'}
      data-ci-unseen-failed={hasFailedBuilds ? unseenFailedBuilds : undefined}
    >
      <span className="agent-live-badge">
        <span className="agent-live-beacon" aria-hidden="true" />
        <span className="agent-live-word">LIVE</span>
      </span>
      {hasFailedBuilds && (
        <span className="agent-live-ci-fail" aria-hidden="true">
          <CiBuildMark state="failed" size="sm" decorative />
          <span>{unseenFailedBuilds}</span>
        </span>
      )}
      {total > 0 && (
        <span
          className={variant === 'sidebar' ? 'agent-live-pill-grid' : 'agent-live-pill-dots'}
          aria-hidden="true"
        >
          {dots.map((bucket, idx) => (
            <AgentLiveDot key={`${bucket}-${idx}`} bucket={bucket} />
          ))}
        </span>
      )}
      {overflow > 0 && (
        <span className="agent-live-overflow" aria-hidden="true">
          +{overflow}
        </span>
      )}
    </button>
  );
}
