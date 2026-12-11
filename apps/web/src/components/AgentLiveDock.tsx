import type { AgentStatusCounts } from '@pocketagent/protocol';
import {
  buildSummaryDots,
  formatAgentSummaryCountsLabel,
  type AgentSummaryBucketKey,
} from '../agent/agent-summary-buckets.js';
import { CiBuildMark } from './CiBuildMark.js';
import { ciDockTotal, formatCiDockLabel, type CiDockSummary } from '../agent/ci-dock.js';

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
 * CI build marks for the docked LIVE tile and the LIVE pills: one shape per
 * group with a count when there is more than one, so the dock never grows past
 * four marks. Order is urgency: unseen failures (▼, sticky until seen), running
 * (▶), queued or waiting (△), then recent passes (▲, which expire after
 * `CI_DOCK_PASSED_TTL_MS` or as soon as they are seen).
 */
function CiDockMarks({ summary }: { summary: CiDockSummary }): JSX.Element | null {
  const groups: { key: string; state: 'failed' | 'running' | 'queued' | 'passed'; count: number }[] = [
    { key: 'failed', state: 'failed', count: summary.unseenFailed },
    { key: 'running', state: 'running', count: summary.running },
    { key: 'pending', state: 'queued', count: summary.pending },
    { key: 'passed', state: 'passed', count: summary.recentPassed },
  ];
  const visible = groups.filter((g) => g.count > 0);
  if (visible.length === 0) return null;
  return (
    <span className="agent-live-ci" aria-hidden="true">
      {visible.map((g) => (
        <span key={g.key} className={`agent-live-ci-chip agent-live-ci-chip--${g.key}`} data-ci-group={g.key}>
          <CiBuildMark state={g.state} size="sm" decorative />
          {g.count > 1 && <span className="agent-live-ci-count">{g.count}</span>}
        </span>
      ))}
    </span>
  );
}

function ciDockGroupCount(summary: CiDockSummary | null | undefined): number {
  if (!summary) return 0;
  return [summary.unseenFailed, summary.running, summary.pending, summary.recentPassed].filter((n) => n > 0).length;
}

function liveLabel(totals: AgentStatusCounts | null, ciDock: CiDockSummary | null | undefined): string {
  const ci = formatCiDockLabel(ciDock);
  return ci ? `${formatAgentSummaryCountsLabel(totals)}; ${ci}` : formatAgentSummaryCountsLabel(totals);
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
  ciDock = null,
  onRestore,
}: {
  totals: AgentStatusCounts | null;
  ciDock?: CiDockSummary | null;
  onRestore: () => void;
}): JSX.Element {
  const { dots, overflow, total } = buildSummaryDots(totals, 12);
  const unseenFailedBuilds = ciDock?.unseenFailed ?? 0;
  const hasActivity = total > 0 || ciDockTotal(ciDock) > 0;
  const countsLabel = liveLabel(totals, ciDock);

  return (
    <button
      type="button"
      className={`host-tile agent-live-tile${hasActivity ? ' is-active' : ' is-empty'}`}
      onClick={onRestore}
      aria-label={countsLabel}
      title={countsLabel}
      data-live-state={hasActivity ? 'active' : 'empty'}
      data-ci-unseen-failed={unseenFailedBuilds > 0 ? unseenFailedBuilds : undefined}
    >
      <span className="agent-live-badge">
        <span className="agent-live-beacon" aria-hidden="true" />
        <span className="agent-live-word">LIVE</span>
      </span>
      {ciDock && <CiDockMarks summary={ciDock} />}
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
  ciDock = null,
  variant,
  onClick,
}: {
  totals: AgentStatusCounts | null;
  ciDock?: CiDockSummary | null;
  variant: 'sidebar' | 'phone';
  onClick: () => void;
}): JSX.Element {
  // The phone pill is capped at 170px in a crowded header, so each CI chip
  // takes room from the agent dots (the rest still shows as `+N`).
  const maxDots = variant === 'phone' ? Math.max(1, Math.floor(6 - 1.5 * ciDockGroupCount(ciDock))) : 12;
  const { dots, overflow, total } = buildSummaryDots(totals, maxDots);
  const unseenFailedBuilds = ciDock?.unseenFailed ?? 0;
  const hasActivity = total > 0 || ciDockTotal(ciDock) > 0;
  const countsLabel = liveLabel(totals, ciDock);

  return (
    <button
      type="button"
      className={`agent-live-pill agent-live-pill--${variant}${hasActivity ? ' is-active' : ' is-empty'}`}
      onClick={onClick}
      aria-label={countsLabel}
      title={countsLabel}
      data-live-variant={variant}
      data-live-state={hasActivity ? 'active' : 'empty'}
      data-ci-unseen-failed={unseenFailedBuilds > 0 ? unseenFailedBuilds : undefined}
    >
      <span className="agent-live-badge">
        <span className="agent-live-beacon" aria-hidden="true" />
        <span className="agent-live-word">LIVE</span>
      </span>
      {ciDock && <CiDockMarks summary={ciDock} />}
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
