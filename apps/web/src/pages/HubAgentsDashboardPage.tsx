import { useState, type MouseEvent } from 'react';
import type {
  HubAgentBuildWatch,
  HubAgentBuildsResponse,
  HubAgentSummaryResponse,
  MarkHubAgentBuildsSeenItem,
  SendCiFailureResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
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
import { CiBuildMark } from '../components/CiBuildMark.js';
import { Icon } from '../components/Icon.js';
import {
  formatCiBuildTime,
  safeExternalCiUrl,
  summarizeCiBuilds,
} from '../hosts/useCiBuilds.js';
import { useHubAgentSummary } from '../hosts/useHubAgentSummary.js';
import { useHubCiBuilds } from '../hosts/useHubCiBuilds.js';
import { nativeBridge } from '../native-bridge.js';

export interface HubAgentsDashboardContentProps {
  data: HubAgentSummaryResponse | null;
  loading: boolean;
  error: string | null;
  lastUpdatedAt: number | null;
  now: number;
  onOpenHostAgents: (hostId: string) => void;
  onRefresh: () => void;
  /** PA-261: Aggregated fleet CI builds across bound hosts. */
  ciBuildsData?: HubAgentBuildsResponse | null;
  ciBuildsLoading?: boolean;
  onOpenBuildChat?: (watch: HubAgentBuildWatch) => void;
  onMarkBuildsSeen?: (items?: readonly MarkHubAgentBuildsSeenItem[]) => void;
  /** PA-262: Human-triggered "Send failure to agent" on failed build rows only. */
  onSendBuildFailure?: (watch: HubAgentBuildWatch) => Promise<SendCiFailureResponse | void> | void;
  /** Present only on the phone route, which renders its own `.home-bar` header. */
  onBack?: () => void;
}

function HubAgentsBuildsCard({
  ciBuildsData,
  loading,
  now,
  onOpenBuildChat,
  onMarkBuildsSeen,
  onSendBuildFailure,
}: {
  ciBuildsData: HubAgentBuildsResponse | null;
  loading: boolean;
  now: number;
  onOpenBuildChat?: (watch: HubAgentBuildWatch) => void;
  onMarkBuildsSeen?: (items?: readonly MarkHubAgentBuildsSeenItem[]) => void;
  onSendBuildFailure?: (watch: HubAgentBuildWatch) => Promise<SendCiFailureResponse | void> | void;
}): JSX.Element {
  const [sendingRowKey, setSendingRowKey] = useState<string | null>(null);
  const [feedbackByRowKey, setFeedbackByRowKey] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});

  const items = ciBuildsData?.items ?? [];
  const hosts = ciBuildsData?.hosts ?? [];
  const degradedHosts = hosts.filter((host) => host.status !== 'ok');
  const summary = summarizeCiBuilds(items);
  const summaryParts: string[] = [];
  if (summary.failed > 0) summaryParts.push(`${summary.failed} failed`);
  if (summary.running > 0) summaryParts.push(`${summary.running} running`);
  if (summary.queued > 0) summaryParts.push(`${summary.queued} queued`);

  const handleSendFailure = async (watch: HubAgentBuildWatch, rowKey: string): Promise<void> => {
    if (!onSendBuildFailure || sendingRowKey !== null) return;
    setSendingRowKey(rowKey);
    setFeedbackByRowKey((prev) => {
      if (!(rowKey in prev)) return prev;
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
    try {
      const res = await onSendBuildFailure(watch);
      const text =
        res && res.delivery === 'queued'
          ? `Queued${res.position ? ` (#${res.position})` : ''}`
          : 'Sent to agent';
      setFeedbackByRowKey((prev) => ({ ...prev, [rowKey]: { ok: true, text } }));
    } catch (err) {
      const text =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Could not send CI failure.';
      setFeedbackByRowKey((prev) => ({ ...prev, [rowKey]: { ok: false, text } }));
    } finally {
      setSendingRowKey((cur) => (cur === rowKey ? null : cur));
    }
  };

  return (
    <section className="hub-agents-builds-card" aria-label="Agent CI builds">
      <div className="hub-agents-builds-head">
        <h2>Builds</h2>
        {(summary.failed > 0 || summary.running > 0 || summary.queued > 0) && (
          <span
            className="agent-status-builds-summary"
            aria-label={summaryParts.join(', ')}
          >
            {summary.failed > 0 && (
              <span className="agent-status-builds-stat" data-builds-summary="failed">
                <CiBuildMark state="failed" size="sm" decorative />
                <span>{summary.failed}</span>
              </span>
            )}
            {summary.running > 0 && (
              <span className="agent-status-builds-stat" data-builds-summary="running">
                <CiBuildMark state="running" size="sm" decorative />
                <span>{summary.running}</span>
              </span>
            )}
            {summary.queued > 0 && (
              <span className="agent-status-builds-stat" data-builds-summary="queued">
                <CiBuildMark state="queued" size="sm" decorative />
                <span>{summary.queued}</span>
              </span>
            )}
          </span>
        )}
        {ciBuildsData && ciBuildsData.unseenCount > 0 && onMarkBuildsSeen && (
          <button
            type="button"
            className="secondary hub-agents-builds-seen-btn"
            onClick={() => onMarkBuildsSeen()}
          >
            Mark all seen
          </button>
        )}
      </div>

      {loading && ciBuildsData === null ? (
        <div className="hub-agents-builds-empty">Loading builds…</div>
      ) : ciBuildsData === null ? (
        <div className="hub-agents-builds-empty">Could not load agent builds from the Hub.</div>
      ) : (
        <>
          {items.length > 0 && (
            <div className="hub-agents-builds-rows">
              {items.map((watch) => {
                const buildKey = watch.primaryBuildKey ?? watch.repoName;
                const extraPlans = Math.max(0, watch.builds.length - 1);
                const ciHref = safeExternalCiUrl(watch.primaryCiUrl);
                const timeText = formatCiBuildTime(watch, now);

                const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
                  if (
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey ||
                    event.button !== 0
                  ) {
                    return;
                  }
                  if (!onOpenBuildChat) return;
                  event.preventDefault();
                  if (watch.unseen) {
                    onMarkBuildsSeen?.([{ hostId: watch.hostId, id: watch.id }]);
                  }
                  onOpenBuildChat(watch);
                };

                const rowKey = `${watch.hostId}:${watch.id}`;
                const feedback = feedbackByRowKey[rowKey];

                return (
                  <div
                    key={rowKey}
                    className={`hub-agents-build-row${watch.unseen ? ' is-unseen' : ''}`}
                    data-build-watch-id={watch.id}
                    data-build-host-id={watch.hostId}
                    data-build-state={watch.state}
                  >
                    <div className="hub-agents-build-line">
                      <a
                        className="hub-agents-build-main"
                        href={watch.chatUrl}
                        onClick={handleClick}
                        title={`${buildKey} (${watch.branch}) — ${watch.chatTitle} · ${watch.label}`}
                      >
                        <span className="agent-status-build-mark">
                          <CiBuildMark state={watch.state} unseen={watch.unseen} size="sm" />
                        </span>
                        <span className="hub-agents-build-info">
                          <span className="hub-agents-build-top">
                            <span className="agent-status-build-key">{buildKey}</span>
                            {extraPlans > 0 && (
                              <span className="agent-status-build-extra">+{extraPlans}</span>
                            )}
                            <span className="agent-status-build-branch">{watch.branch}</span>
                          </span>
                          <span className="hub-agents-build-chat">{watch.chatTitle}</span>
                        </span>
                        <span
                          className="agent-status-build-host hub-agents-build-host"
                          data-build-host={watch.hostId}
                        >
                          {watch.label}
                        </span>
                        <span className="agent-status-build-time">{timeText}</span>
                      </a>
                      {watch.state === 'failed' && onSendBuildFailure && (
                        <button
                          type="button"
                          className="ci-send-failure-btn"
                          data-send-failure-watch-id={watch.id}
                          data-send-failure-host-id={watch.hostId}
                          disabled={sendingRowKey !== null}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleSendFailure(watch, rowKey);
                          }}
                        >
                          {sendingRowKey === rowKey ? 'Sending…' : 'Send failure to agent'}
                        </button>
                      )}
                      {ciHref && (
                        <a
                          className="agent-status-build-ext"
                          href={ciHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Open ${buildKey} in CI`}
                          title={`Open ${buildKey} in CI`}
                        >
                          ↗
                        </a>
                      )}
                    </div>
                    {feedback && (
                      <div
                        className={`hub-agents-build-feedback${feedback.ok ? '' : ' is-error'}`}
                        role={feedback.ok ? 'status' : 'alert'}
                      >
                        {feedback.text}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {degradedHosts.length > 0 && (
            <div className="hub-agents-builds-degraded" aria-label="Hosts without CI build data">
              {degradedHosts.map((host) => (
                <div
                  key={host.hostId}
                  className={`hub-agents-builds-degraded-row is-${host.status}`}
                  data-ci-host-id={host.hostId}
                  data-ci-host-status={host.status}
                >
                  <span
                    className={`host-dot${host.online ? '' : ' offline'}`}
                    aria-hidden="true"
                  />
                  <span className="hub-agents-host-name">{host.label}</span>
                  <span className={`hub-agents-status-text is-${host.status}`}>
                    {host.status === 'unavailable' ? 'upgrade host' : 'unreachable'}
                  </span>
                </div>
              ))}
            </div>
          )}

          {items.length === 0 && degradedHosts.length === 0 && (
            <div className="hub-agents-builds-empty">
              No recent agent builds across connected hosts.
            </div>
          )}
        </>
      )}
    </section>
  );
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
  ciBuildsData,
  ciBuildsLoading = false,
  onOpenBuildChat,
  onMarkBuildsSeen,
  onSendBuildFailure,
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
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {nativeBridge.capabilities.pipStatusMonitor && (
              <button
                type="button"
                className="round-btn plain"
                data-testid="hub-agents-pip-monitor-btn"
                onClick={() => {
                  nativeBridge.haptic('light');
                  nativeBridge.setPiPMonitor(true);
                }}
                aria-label="Pop out Picture-in-Picture status monitor"
                title="Pop out Picture-in-Picture status monitor"
              >
                <Icon name="pip" size={17} />
              </button>
            )}
            <button
              type="button"
              className="round-btn plain hub-agents-refresh"
              onClick={onRefresh}
              aria-label="Refresh agent counts"
              title="Refresh agent counts"
            >
              <Icon name="rotate" size={17} />
            </button>
          </div>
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

          {(ciBuildsData !== undefined || ciBuildsLoading) && (
            <HubAgentsBuildsCard
              ciBuildsData={ciBuildsData ?? null}
              loading={ciBuildsLoading}
              now={now}
              {...(onOpenBuildChat ? { onOpenBuildChat } : {})}
              {...(onMarkBuildsSeen ? { onMarkBuildsSeen } : {})}
              {...(onSendBuildFailure ? { onSendBuildFailure } : {})}
            />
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
  /** PA-261: Opens the pushing chat for a build row on its owning host. */
  onOpenBuildChat?: (watch: HubAgentBuildWatch) => void;
  /** PA-262: Human-triggered "Send failure to agent" routed to the watch's owning host. */
  onSendBuildFailure?: (watch: HubAgentBuildWatch) => Promise<SendCiFailureResponse | void> | void;
  onApiError: (error: unknown) => void;
  /** Pauses polling when false (defaults to true). */
  active?: boolean;
  /** Present only on the phone route, which has no sidebar chrome of its own. */
  onBack?: () => void;
}

/**
 * PA-251 / PA-261: Hub "Agents dashboard" page (`#/hub/agents`).
 *
 * Reads only `GET /api/hub/agents/summary` and `GET /api/hub/ci/agent-builds`
 * from the Hub origin via shared pollers (`useHubAgentSummary`,
 * `useHubCiBuilds`), never a host-scoped client, polling every ~5 s while
 * visible and active.
 */
export function HubAgentsDashboardPage({
  onOpenHostAgents,
  onOpenBuildChat,
  onSendBuildFailure,
  onApiError,
  active = true,
  onBack,
}: HubAgentsDashboardPageProps): JSX.Element {
  const { data, loading, error, lastUpdatedAt, now, refresh } = useHubAgentSummary({
    enabled: active,
    onApiError,
  });
  const ciBuilds = useHubCiBuilds({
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
      onRefresh={() => {
        void refresh();
        void ciBuilds.refresh();
      }}
      ciBuildsData={ciBuilds.data}
      ciBuildsLoading={ciBuilds.loading}
      {...(onOpenBuildChat ? { onOpenBuildChat } : {})}
      {...(onSendBuildFailure ? { onSendBuildFailure } : {})}
      onMarkBuildsSeen={(items) => void ciBuilds.markSeen(items)}
      {...(onBack ? { onBack } : {})}
    />
  );
}
