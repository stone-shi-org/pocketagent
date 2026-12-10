import type { HubAgentSummaryResponse } from '@pocketagent/protocol';
import {
  AGENT_SUMMARY_BUCKETS,
  formatUpdatedAgo,
  maxHostTotal,
} from '../agent/agent-summary-buckets.js';
import {
  AgentBucketDot,
  AgentFleetTotalsRow,
  AgentHostSummaryRow,
} from '../components/AgentSummaryParts.js';
import { Icon } from '../components/Icon.js';
import { useHubAgentSummary } from '../hosts/useHubAgentSummary.js';

export interface HubAgentsDashboardContentProps {
  data: HubAgentSummaryResponse | null;
  loading: boolean;
  error: string | null;
  lastUpdatedAt: number | null;
  now: number;
  onOpenHostAgents: (hostId: string) => void;
  onRefresh: () => void;
  /** Present only on the phone route, which renders its own `.home-bar` header. */
  onBack?: () => void;
}

/**
 * Pure presentational body of the Hub Agents dashboard (`#/hub/agents`),
 * exported separately so unit tests can render every state via
 * `renderToStaticMarkup` without spinning up polling timers.
 */
export function HubAgentsDashboardContent({
  data,
  loading,
  error,
  lastUpdatedAt,
  now,
  onOpenHostAgents,
  onRefresh,
  onBack,
}: HubAgentsDashboardContentProps): JSX.Element {
  const hostCount = data?.hosts.length ?? 0;
  const updatedSource = lastUpdatedAt ?? data?.computedAt ?? null;
  const updatedLine = updatedSource !== null ? formatUpdatedAgo(updatedSource, now) : null;
  const scaleMax = data ? maxHostTotal(data.hosts) : 1;

  const subtitleParts: string[] = [];
  if (data !== null) {
    subtitleParts.push(
      `Live counts from ${hostCount} ${hostCount === 1 ? 'host' : 'hosts'}`,
    );
  }
  if (updatedLine !== null) {
    subtitleParts.push(updatedLine);
  }
  if (hostCount > 0) {
    subtitleParts.push('tap a host to open its Agents view');
  }

  const content = (
    <div className="hub-page hub-agents-page">
      <header className="hub-agents-head">
        <div className="hub-agents-title">
          <h1>Agents across the fleet</h1>
          <p className="hub-agents-subtitle">
            {subtitleParts.length > 0
              ? subtitleParts.join(' · ')
              : 'Live agent counts across every connected host.'}
          </p>
        </div>
        {!onBack && (
          <button
            type="button"
            className="round-btn plain hub-agents-refresh"
            onClick={onRefresh}
            aria-label="Refresh agent counts"
            title="Refresh agent counts"
          >
            <Icon name="rotate" size={17} />
          </button>
        )}
      </header>

      {error && (
        <div className="hub-notice error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="secondary" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}

      {loading && data === null ? (
        <div className="spinner">Loading…</div>
      ) : data === null ? (
        <div className="hub-empty">
          <p>Could not load fleet agent counts from the Hub.</p>
          <button type="button" className="primary" onClick={onRefresh}>
            Retry
          </button>
        </div>
      ) : (
        <>
          <AgentFleetTotalsRow totals={data.totals} />

          {data.hosts.length === 0 ? (
            <div className="hub-empty hub-agents-empty">
              <p>No enabled hosts are registered on this Hub yet.</p>
            </div>
          ) : (
            <section className="hub-agents-table" aria-label="Agents by host">
              <div className="hub-agents-table-head" aria-hidden="true">
                <span className="hub-agents-col-host">Host</span>
                <span className="hub-agents-col-mix">Mix</span>
                <div className="hub-agents-col-counts">
                  {AGENT_SUMMARY_BUCKETS.map((bucket) => (
                    <span
                      key={bucket.key}
                      className={`hub-agents-col-count${bucket.hollow ? ' is-hollow' : ''}`}
                    >
                      {bucket.hollow && <AgentBucketDot bucket={bucket.key} size="sm" />}
                      {bucket.shortLabel}
                    </span>
                  ))}
                </div>
                <span className="hub-agents-col-split">Split</span>
              </div>

              <div className="hub-agents-rows">
                {data.hosts.map((entry) => (
                  <AgentHostSummaryRow
                    key={entry.hostId}
                    entry={entry}
                    scaleMax={scaleMax}
                    onOpenHostAgents={onOpenHostAgents}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );

  if (!onBack) return content;

  return (
    <div className="app hub-agents-phone">
      <header className="home-bar">
        <button type="button" className="round-btn" onClick={onBack} aria-label="Back">
          <Icon name="chevron-left" size={20} />
        </button>
        <div className="home-title">
          <strong>Agents dashboard</strong>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="round-btn"
          onClick={onRefresh}
          aria-label="Refresh agent counts"
          title="Refresh agent counts"
        >
          <Icon name="rotate" size={18} />
        </button>
      </header>
      <div className="home-scroll">{content}</div>
    </div>
  );
}

export interface HubAgentsDashboardPageProps {
  /** Navigates to `#/h/<hostId>/agents` for the clicked host. */
  onOpenHostAgents: (hostId: string) => void;
  onApiError: (error: unknown) => void;
  /** Pauses polling when false (defaults to true). */
  active?: boolean;
  /** Present only on the phone route, which has no sidebar chrome of its own. */
  onBack?: () => void;
}

/**
 * PA-251: Hub "Agents dashboard" page (`#/hub/agents`).
 *
 * Reads only `GET /api/hub/agents/summary` from the Hub origin via
 * `useHubAgentSummary` (never a host-scoped client), polling every ~5 s while
 * visible and active.
 */
export function HubAgentsDashboardPage({
  onOpenHostAgents,
  onApiError,
  active = true,
  onBack,
}: HubAgentsDashboardPageProps): JSX.Element {
  const { data, loading, error, lastUpdatedAt, now, refresh } = useHubAgentSummary({
    enabled: active,
    onApiError,
  });

  return (
    <HubAgentsDashboardContent
      data={data}
      loading={loading}
      error={error}
      lastUpdatedAt={lastUpdatedAt}
      now={now}
      onOpenHostAgents={onOpenHostAgents}
      onRefresh={() => void refresh()}
      {...(onBack ? { onBack } : {})}
    />
  );
}
