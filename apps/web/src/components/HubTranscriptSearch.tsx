import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  HubTranscriptSearchHit,
  HubTranscriptSearchRequestInput,
  HubTranscriptSearchResponse,
  TranscriptSearchKindFilter,
  TranscriptSearchSort,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { searchHubTranscripts } from '../api/hub.js';
import { agentAccentClass, agentIconName } from '../agent/agent-icon.js';
import type { Route } from '../hooks/useHashRoute.js';
import { findHostByManageId, hostDotClass, type HostRecord } from '../hosts/host-status.js';
import { Icon } from './Icon.js';
import { formatRelative } from './StatusBadge.js';
import {
  CODING_AGENT_FILTER_OPTIONS,
  dateFromForRange,
  formatHitTypeTag,
  formatMatchTypeBadge,
  parseHighlightedSnippet,
  resolveSearchHitRoute,
  type TranscriptSearchDateRange,
} from './TranscriptSearch.js';

export type HubTranscriptGroupingMode = 'host' | 'ranked';

export interface HubTranscriptSearchFilters {
  hosts: string[];
  kind: TranscriptSearchKindFilter;
  agents: string[];
  dateRange: TranscriptSearchDateRange;
  sort: TranscriptSearchSort;
  includeHidden: boolean;
}

export const DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS: HubTranscriptSearchFilters = {
  hosts: [],
  kind: 'all',
  agents: [],
  dateRange: 'any',
  sort: 'relevance',
  includeHidden: false,
};

export interface HostTranscriptResultGroup {
  readonly host: string;
  readonly hostLabel: string;
  readonly hits: readonly HubTranscriptSearchHit[];
  readonly topScore: number;
  readonly latestAt: number;
}

const SEARCH_DEBOUNCE_MS = 240;

export function hasActiveHubTranscriptFilters(filters: HubTranscriptSearchFilters): boolean {
  return (
    filters.hosts.length > 0 ||
    filters.kind !== 'all' ||
    filters.agents.length > 0 ||
    filters.dateRange !== 'any' ||
    filters.sort !== 'relevance' ||
    filters.includeHidden
  );
}

/**
 * Builds the `POST /api/hub/transcripts/search` request body from Hub UI filter state.
 * Contextual coding-agent filters are omitted when scoped strictly to Pocket Agents.
 */
export function buildHubTranscriptSearchRequest(
  query: string,
  filters: HubTranscriptSearchFilters,
  opts?: { nowMs?: number; limit?: number },
): HubTranscriptSearchRequestInput {
  const dateFrom = dateFromForRange(filters.dateRange, opts?.nowMs);
  const body: HubTranscriptSearchRequestInput = {
    query: query.trim(),
    includeHidden: filters.includeHidden,
    sort: filters.sort,
    groupByChat: true,
    limit: opts?.limit ?? 30,
  };

  if (filters.hosts.length > 0) {
    body.hosts = [...filters.hosts];
  }
  if (filters.kind !== 'all') {
    body.kind = filters.kind;
  }
  if (filters.kind !== 'planner' && filters.agents.length > 0) {
    body.agents = [...filters.agents];
  }
  if (dateFrom !== undefined) {
    body.dateFrom = dateFrom;
  }
  return body;
}

/**
 * Groups merged fleet transcript hits by host, preserving each host's hit order
 * while ordering host groups by strongest hit score (`relevance`) or newest hit
 * timestamp (`recent`) descending with deterministic tie-breaking.
 */
export function groupHubTranscriptResultsByHost(
  hits: readonly HubTranscriptSearchHit[],
  sort: TranscriptSearchSort = 'relevance',
): HostTranscriptResultGroup[] {
  const byHost = new Map<
    string,
    {
      host: string;
      hostLabel: string;
      hits: HubTranscriptSearchHit[];
      topScore: number;
      latestAt: number;
    }
  >();

  for (const hit of hits) {
    const ts = hit.turnAt ?? hit.updatedAt;
    const existing = byHost.get(hit.host);
    if (existing) {
      existing.hits.push(hit);
      if (hit.score > existing.topScore) existing.topScore = hit.score;
      if (ts > existing.latestAt) existing.latestAt = ts;
    } else {
      byHost.set(hit.host, {
        host: hit.host,
        hostLabel: hit.hostLabel,
        hits: [hit],
        topScore: hit.score,
        latestAt: ts,
      });
    }
  }

  return [...byHost.values()].sort((a, b) =>
    sort === 'recent'
      ? b.latestAt - a.latestAt ||
        b.topScore - a.topScore ||
        a.hostLabel.localeCompare(b.hostLabel) ||
        a.host.localeCompare(b.host)
      : b.topScore - a.topScore ||
        b.latestAt - a.latestAt ||
        a.hostLabel.localeCompare(b.hostLabel) ||
        a.host.localeCompare(b.host),
  );
}

/**
 * Resolves the Hub-local routing host id (`endpoint.id`, handling the default
 * host's `hubHostId` alias) and SPA route with `?turn`/`&event` jump params.
 */
export function resolveHubHitRoutingTarget(
  hosts: readonly HostRecord[],
  hit: HubTranscriptSearchHit,
): { routingHostId: string; route: Route } | null {
  const route = resolveSearchHitRoute(hit);
  if (!route) return null;
  const record = findHostByManageId(hosts, hit.host);
  return {
    routingHostId: record?.endpoint.id ?? hit.host,
    route,
  };
}

export interface HubTranscriptSearchProps {
  hosts: readonly HostRecord[];
  initialQuery?: string;
  onOpenHit: (routingHostId: string, route: Route, hit: HubTranscriptSearchHit) => void;
  onQuerySubmitted?: (query: string) => void;
  onApiError: (error: unknown) => void;
  focusSignal?: number;
  /** @internal Seed props for deterministic unit/SSR testing. */
  initialFilters?: Partial<HubTranscriptSearchFilters>;
  initialGrouping?: HubTranscriptGroupingMode;
  initialResponse?: HubTranscriptSearchResponse | null;
  initialError?: string | null;
  initialLoading?: boolean;
}

/**
 * PA-324 (Epic PA-320): Cross-machine chat transcript search rendered behind a
 * Hub (`#/hub/chats`). Talks exclusively to the Hub's `POST /api/hub/transcripts/search`
 * route; every result card links through the Hub proxy with turn/event anchors
 * and displays calm inline notices for offline (`errors`) and older
 * (`unsupported`) hosts while still showing hits from healthy machines.
 */
export function HubTranscriptSearch({
  hosts,
  initialQuery = '',
  onOpenHit,
  onQuerySubmitted,
  onApiError,
  focusSignal = 0,
  initialFilters,
  initialGrouping = 'host',
  initialResponse = null,
  initialError = null,
  initialLoading = false,
}: HubTranscriptSearchProps): JSX.Element {
  const [query, setQuery] = useState(initialQuery);
  const [filters, setFilters] = useState<HubTranscriptSearchFilters>(() => ({
    ...DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS,
    ...initialFilters,
  }));
  const [grouping, setGrouping] = useState<HubTranscriptGroupingMode>(initialGrouping);
  const [loading, setLoading] = useState(initialLoading);
  const [response, setResponse] = useState<HubTranscriptSearchResponse | null>(initialResponse);
  const [requestError, setRequestError] = useState<string | null>(initialError);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  const lastSyncedQueryRef = useRef<string | null>(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const onApiErrorRef = useRef(onApiError);
  onApiErrorRef.current = onApiError;
  const onQuerySubmittedRef = useRef(onQuerySubmitted);
  onQuerySubmittedRef.current = onQuerySubmitted;

  const hubHosts = useMemo(
    () =>
      hosts
        .map((record) => ({ id: record.hubHostId ?? record.endpoint.id, record }))
        .filter((item) => item.id.length > 0),
    [hosts],
  );

  const executeSearch = useCallback(
    async (
      rawQuery: string,
      activeFilters: HubTranscriptSearchFilters,
      opts?: { syncUrl?: boolean },
    ) => {
      const trimmed = rawQuery.trim();
      const seq = ++requestSeqRef.current;
      abortRef.current?.abort();
      abortRef.current = null;

      if (!trimmed) {
        setResponse(null);
        setRequestError(null);
        setLoading(false);
        if (opts?.syncUrl) {
          lastSyncedQueryRef.current = '';
          onQuerySubmittedRef.current?.('');
        }
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setRequestError(null);

      if (opts?.syncUrl) {
        lastSyncedQueryRef.current = trimmed;
        onQuerySubmittedRef.current?.(trimmed);
      }

      try {
        const res = await searchHubTranscripts(
          buildHubTranscriptSearchRequest(trimmed, activeFilters),
          controller.signal,
        );
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setResponse(res);
      } catch (err) {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        onApiErrorRef.current(err);
        setRequestError(
          err instanceof ApiError
            ? err.message
            : 'Could not search chat transcripts across hosts.',
        );
      } finally {
        if (!controller.signal.aborted && requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [],
  );

  // Sync external URL query changes (`#/hub/chats/<query>`, Back/Forward).
  useEffect(() => {
    if (lastSyncedQueryRef.current !== null && initialQuery === lastSyncedQueryRef.current) {
      lastSyncedQueryRef.current = null;
      return;
    }
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setQuery(initialQuery);
    if (initialQuery.trim()) {
      void executeSearch(initialQuery, filtersRef.current, { syncUrl: false });
    } else {
      abortRef.current?.abort();
      setResponse(null);
      setRequestError(null);
      setLoading(false);
    }
  }, [initialQuery, executeSearch]);

  useEffect(() => {
    inputRef.current?.focus();
    if (focusSignal > 0) {
      inputRef.current?.select();
    }
  }, [focusSignal]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      abortRef.current?.abort();
    };
  }, []);

  const handleQueryInputChange = (nextValue: string): void => {
    setQuery(nextValue);
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (!nextValue.trim()) {
      void executeSearch('', filters, { syncUrl: true });
      return;
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      void executeSearch(nextValue, filtersRef.current, { syncUrl: true });
    }, SEARCH_DEBOUNCE_MS);
  };

  const applyFilters = (nextFilters: HubTranscriptSearchFilters): void => {
    setFilters(nextFilters);
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (query.trim().length > 0) {
      void executeSearch(query, nextFilters, { syncUrl: false });
    }
  };

  const handleToggleHost = (hubHostId: string): void => {
    const exists = filters.hosts.includes(hubHostId);
    const nextHosts = exists
      ? filters.hosts.filter((id) => id !== hubHostId)
      : [...filters.hosts, hubHostId];
    applyFilters({ ...filters, hosts: nextHosts });
  };

  const handleSelectAllHosts = (): void => {
    if (filters.hosts.length === 0) return;
    applyFilters({ ...filters, hosts: [] });
  };

  const handleScopeChange = (kind: TranscriptSearchKindFilter): void => {
    applyFilters({
      ...filters,
      kind,
      ...(kind === 'planner' ? { agents: [] } : {}),
    });
  };

  const handleToggleAgent = (agentId: string): void => {
    const exists = filters.agents.includes(agentId);
    const nextAgents = exists
      ? filters.agents.filter((a) => a !== agentId)
      : [...filters.agents, agentId];
    applyFilters({ ...filters, agents: nextAgents });
  };

  const handleResetFilters = (): void => {
    applyFilters(DEFAULT_HUB_TRANSCRIPT_SEARCH_FILTERS);
  };

  const handleClearQuery = (): void => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setQuery('');
    void executeSearch('', filters, { syncUrl: true });
    inputRef.current?.focus();
  };

  const handleHitClick = (
    e: React.MouseEvent<HTMLAnchorElement>,
    hit: HubTranscriptSearchHit,
  ): void => {
    // Preserve native middle-click / Cmd+click / Ctrl+click / Shift+click on genuine Hub deep-link hrefs.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    const target = resolveHubHitRoutingTarget(hosts, hit);
    if (!target) return;
    e.preventDefault();
    onOpenHit(target.routingHostId, target.route, hit);
  };

  const groups = useMemo(
    () => (response ? groupHubTranscriptResultsByHost(response.hits, filters.sort) : []),
    [response, filters.sort],
  );

  const hostModeNotices = useMemo(() => {
    if (!response) return [];
    return response.hostsSearched.filter(
      (h) =>
        h.status === 'ok' &&
        (h.searchMode === 'disabled' || h.searchMode === 'degraded') &&
        Boolean(h.reason),
    );
  }, [response]);

  const filtersActive = hasActiveHubTranscriptFilters(filters);
  const showCodingAgents = filters.kind !== 'planner';
  const trimmedQuery = query.trim();

  const renderHitCard = (hit: HubTranscriptSearchHit): JSX.Element => {
    const hostRecord = findHostByManageId(hosts, hit.host);
    const typeTag = formatHitTypeTag(hit);
    const snippetParts = parseHighlightedSnippet(hit.snippet);
    const timestamp = hit.turnAt ?? hit.updatedAt;
    const pathLabel = hit.kind === 'coding' ? (hit.workspaceLabel ?? hit.cwd) : null;
    const cardKey = `${hit.host}:${hit.sourceKey}:${hit.turnIndex}:${hit.eventId ?? ''}`;

    return (
      <a
        key={cardKey}
        className="ts-hit-card hub-ts-hit-card"
        data-testid="hub-ts-hit-card"
        data-hub-hit-host={hit.host}
        data-source-key={hit.sourceKey}
        href={hit.deepLink}
        onClick={(e) => handleHitClick(e, hit)}
      >
        <div className="ts-hit-header">
          <div className="ts-hit-title-row">
            {hit.live && (
              <span className="dot live ts-live-dot" title="Live session" aria-label="Live" />
            )}
            <span className="ts-hit-title">{hit.title}</span>
          </div>
          <time
            className="ts-hit-time"
            dateTime={new Date(timestamp).toISOString()}
            title={new Date(timestamp).toLocaleString()}
          >
            {formatRelative(timestamp)}
          </time>
        </div>

        <div className="ts-hit-meta">
          <span
            className="hub-ts-host-pill"
            data-testid="hub-ts-hit-host-pill"
            title={hit.host !== hit.hostLabel ? `${hit.hostLabel} (${hit.host})` : hit.hostLabel}
          >
            {hostRecord && (
              <span className={hostDotClass(hostRecord.status)} aria-hidden="true" />
            )}
            <span>{hit.hostLabel}</span>
          </span>

          <span
            className={`ts-type-tag${typeTag.accentClass ? ` ${typeTag.accentClass}` : ''}`}
            data-testid="hub-ts-hit-type-tag"
            data-hit-kind={hit.kind}
            data-hit-agent={hit.agent}
          >
            <Icon name={typeTag.icon} size={12} />
            <span>{typeTag.label}</span>
          </span>

          {pathLabel && (
            <span className="ts-hit-path" title={hit.cwd ?? pathLabel}>
              {pathLabel}
            </span>
          )}

          {hit.gitBranch && (
            <span className="ts-hit-branch" title={`Branch: ${hit.gitBranch}`}>
              <Icon name="branch" size={11} />
              <span>{hit.gitBranch}</span>
            </span>
          )}

          <span
            className={`ts-match-badge ts-match-badge--${hit.matchType}`}
            data-testid="hub-ts-hit-match-badge"
          >
            {formatMatchTypeBadge(hit.matchType)}
          </span>

          {hit.additionalMatches > 0 && (
            <span className="ts-more-matches" data-testid="hub-ts-hit-more-matches">
              +{hit.additionalMatches} more {hit.additionalMatches === 1 ? 'match' : 'matches'}
            </span>
          )}
        </div>

        {snippetParts.length > 0 && (
          <p className="ts-hit-snippet" data-testid="hub-ts-hit-snippet">
            {snippetParts.map((part, idx) =>
              part.highlight ? (
                <mark key={idx} className="ts-snippet-mark">
                  {part.text}
                </mark>
              ) : (
                <span key={idx}>{part.text}</span>
              ),
            )}
          </p>
        )}

        {hit.toolSummary && (
          <div className="ts-hit-tool" data-testid="hub-ts-hit-tool">
            <Icon name="terminal" size={12} />
            <span>{hit.toolSummary}</span>
          </div>
        )}
      </a>
    );
  };

  return (
    <div className="transcript-search hub-transcript-search" data-testid="hub-transcript-search">
      <form
        className="ts-search-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          if (debounceRef.current) {
            clearTimeout(debounceRef.current);
            debounceRef.current = null;
          }
          void executeSearch(query, filters, { syncUrl: true });
        }}
      >
        <div className="ts-search-input-wrap">
          <Icon name="search" size={17} className="ts-search-icon" />
          <input
            ref={inputRef}
            type="search"
            className="ts-search-input"
            data-testid="hub-transcript-search-input"
            value={query}
            onChange={(e) => handleQueryInputChange(e.target.value)}
            placeholder="Search coding agent & Pocket Agent chats across all hosts…"
            aria-label="Search chat transcripts across hosts"
            autoComplete="off"
          />
          {query.length > 0 && (
            <button
              type="button"
              className="ts-clear-btn"
              data-testid="hub-transcript-search-clear"
              onClick={handleClearQuery}
              aria-label="Clear search"
              title="Clear"
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
        <button
          type="submit"
          className="primary ts-submit-btn"
          disabled={loading || trimmedQuery.length === 0}
        >
          {loading ? 'Searching…' : 'Search'}
        </button>
      </form>

      <div className="ts-filters" data-testid="hub-transcript-search-filters">
        {hubHosts.length > 0 && (
          <div className="ts-filter-row hub-ts-host-filter-row">
            <div
              className="hub-notes-host-pills"
              role="group"
              aria-label="Filter by host"
              data-testid="hub-ts-host-filters"
            >
              <button
                type="button"
                className={`hub-notes-filter-pill${filters.hosts.length === 0 ? ' active' : ''}`}
                data-testid="hub-ts-host-all"
                aria-pressed={filters.hosts.length === 0}
                onClick={handleSelectAllHosts}
              >
                All hosts ({hubHosts.length})
              </button>
              {hubHosts.map(({ id, record }) => {
                const active = filters.hosts.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    className={`hub-notes-filter-pill${active ? ' active' : ''}`}
                    data-testid={`hub-ts-host-${id}`}
                    aria-pressed={active}
                    onClick={() => handleToggleHost(id)}
                  >
                    <span className={hostDotClass(record.status)} aria-hidden="true" />
                    <span>{record.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="ts-filter-row">
          <div className="ts-scope-pills" role="group" aria-label="Chat type">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'coding', label: 'Coding Agents' },
                { id: 'planner', label: 'Pocket Agents' },
              ] as const
            ).map((scope) => {
              const active = filters.kind === scope.id;
              return (
                <button
                  key={scope.id}
                  type="button"
                  className={`ts-pill ts-scope-pill${active ? ' active' : ''}`}
                  data-testid={`hub-ts-scope-${scope.id}`}
                  aria-pressed={active}
                  onClick={() => handleScopeChange(scope.id)}
                >
                  {scope.label}
                </button>
              );
            })}
          </div>

          <div className="ts-select-controls">
            <select
              className="ts-select"
              data-testid="hub-ts-date-select"
              aria-label="Date range"
              value={filters.dateRange}
              onChange={(e) =>
                applyFilters({
                  ...filters,
                  dateRange: e.target.value as TranscriptSearchDateRange,
                })
              }
            >
              <option value="any">Any time</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
              <option value="90d">Last 90 days</option>
            </select>

            <select
              className="ts-select"
              data-testid="hub-ts-sort-select"
              aria-label="Sort results"
              value={filters.sort}
              onChange={(e) =>
                applyFilters({
                  ...filters,
                  sort: e.target.value as TranscriptSearchSort,
                })
              }
            >
              <option value="relevance">Relevance</option>
              <option value="recent">Newest</option>
            </select>

            <div
              className="hub-ts-grouping-toggle"
              role="group"
              aria-label="Result grouping"
              data-testid="hub-ts-grouping-toggle"
            >
              <button
                type="button"
                className={`hub-ts-grouping-btn${grouping === 'host' ? ' active' : ''}`}
                data-testid="hub-ts-group-host"
                aria-pressed={grouping === 'host'}
                onClick={() => setGrouping('host')}
              >
                Grouped by host
              </button>
              <button
                type="button"
                className={`hub-ts-grouping-btn${grouping === 'ranked' ? ' active' : ''}`}
                data-testid="hub-ts-group-ranked"
                aria-pressed={grouping === 'ranked'}
                onClick={() => setGrouping('ranked')}
              >
                Ranked
              </button>
            </div>
          </div>
        </div>

        <div className="ts-filter-row ts-filter-row--secondary">
          {showCodingAgents && (
            <div className="ts-agent-pills" role="group" aria-label="Filter by coding agent">
              {CODING_AGENT_FILTER_OPTIONS.map((agent) => {
                const active = filters.agents.includes(agent.id);
                const accent = agentAccentClass(agent.id);
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`ts-pill ts-agent-pill${active ? ` active ${accent}` : ''}`}
                    data-testid={`hub-ts-agent-${agent.id}`}
                    aria-pressed={active}
                    onClick={() => handleToggleAgent(agent.id)}
                  >
                    <Icon name={agentIconName(agent.id)} size={13} />
                    <span>{agent.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="ts-context-controls">
            <label className="ts-toggle">
              <input
                type="checkbox"
                data-testid="hub-ts-include-hidden"
                checked={filters.includeHidden}
                onChange={(e) =>
                  applyFilters({
                    ...filters,
                    includeHidden: e.target.checked,
                  })
                }
              />
              <span>Include hidden chats</span>
            </label>

            {filtersActive && (
              <button
                type="button"
                className="link-btn ts-reset-btn"
                data-testid="hub-ts-reset-filters"
                onClick={handleResetFilters}
              >
                Reset
              </button>
            )}
          </div>
        </div>
      </div>

      {requestError && (
        <div className="error-box ts-error" role="alert" data-testid="hub-transcript-search-error">
          <span>{requestError}</span>
          {trimmedQuery.length > 0 && (
            <button
              type="button"
              className="link-btn"
              onClick={() => void executeSearch(query, filters, { syncUrl: false })}
            >
              Retry
            </button>
          )}
        </div>
      )}

      <div className="ts-results-region">
        {loading && response === null && (
          <div className="ts-loading" role="status" data-testid="hub-transcript-search-loading">
            Searching chat transcripts across hosts…
          </div>
        )}

        {!loading && response === null && requestError === null && (
          <div className="ts-empty-state" data-testid="hub-transcript-search-empty-initial">
            <Icon name="search" size={28} className="ts-empty-icon" />
            <p className="ts-empty-title">Search chats across your machines</p>
            <p className="ts-empty-hint">
              Search Coding Agent (Claude, Agy, Codex, Opencode, Pi) and Pocket Agent conversations
              across every bound host. Transcripts stay on each machine and open directly through
              the Hub proxy.
            </p>
          </div>
        )}

        {response && (
          <>
            <div className="ts-results-summary" data-testid="hub-ts-summary">
              <span>
                {response.hits.length === 0
                  ? `No matching chats for “${response.query}”`
                  : `${response.hits.length} matching ${response.hits.length === 1 ? 'chat' : 'chats'} across ${groups.length} ${groups.length === 1 ? 'host' : 'hosts'} for “${response.query}”`}
              </span>
              {loading && <span className="ts-refreshing">Updating…</span>}
            </div>

            {response.errors.length > 0 && (
              <div className="hub-notes-notices" role="alert" data-testid="hub-ts-errors">
                {response.errors.map((err) => (
                  <div key={err.host} className="hub-notes-notice error hub-ts-notice">
                    <strong>{err.label}</strong>: {err.error}
                  </div>
                ))}
              </div>
            )}

            {response.unsupported.length > 0 && (
              <div className="hub-notes-notices" role="status" data-testid="hub-ts-unsupported">
                {response.unsupported.map((u) => (
                  <div key={u.host} className="hub-notes-notice unsupported hub-ts-notice">
                    <strong>{u.label}</strong>: {u.reason}
                  </div>
                ))}
              </div>
            )}

            {hostModeNotices.length > 0 && (
              <div className="hub-notes-notices" role="status" data-testid="hub-ts-host-notices">
                {hostModeNotices.map((h) => (
                  <div key={h.host} className="hub-notes-notice unsupported hub-ts-notice">
                    <strong>{h.label}</strong>: {h.reason}
                  </div>
                ))}
              </div>
            )}

            {response.hits.length === 0 ? (
              <div
                className="ts-empty-state ts-empty-state--no-hits"
                data-testid="hub-transcript-search-no-hits"
              >
                <p className="ts-empty-hint">
                  Try fewer words, check spelling, or widen the host, type, agent, or date filters.
                </p>
                {filtersActive && (
                  <button type="button" onClick={handleResetFilters}>
                    Clear filters
                  </button>
                )}
              </div>
            ) : grouping === 'host' ? (
              <div
                className={`hub-ts-host-groups${loading ? ' loading' : ''}`}
                data-testid="hub-ts-grouped-results"
              >
                {groups.map((group) => {
                  const hostRecord = findHostByManageId(hosts, group.host);
                  return (
                    <section
                      key={group.host}
                      className="hub-ts-host-group"
                      aria-label={`Chat results on ${group.hostLabel}`}
                      data-hub-ts-host={group.host}
                    >
                      <header className="hub-ts-host-head">
                        {hostRecord && (
                          <span className={hostDotClass(hostRecord.status)} aria-hidden="true" />
                        )}
                        <span className="hub-ts-host-name">{group.hostLabel}</span>
                        {group.hostLabel !== group.host && (
                          <span className="hub-ts-host-id">{group.host}</span>
                        )}
                        <span className="hub-ts-host-count">
                          {group.hits.length} {group.hits.length === 1 ? 'hit' : 'hits'}
                        </span>
                      </header>
                      <div className="hub-ts-host-hit-list">
                        {group.hits.map((hit) => renderHitCard(hit))}
                      </div>
                    </section>
                  );
                })}
              </div>
            ) : (
              <div
                className={`ts-hit-list${loading ? ' loading' : ''}`}
                data-testid="hub-ts-ranked-results"
              >
                {response.hits.map((hit) => renderHitCard(hit))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
