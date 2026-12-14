import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  HubNotesSearchHit,
  HubNotesSearchResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { searchHubNotes } from '../api/hub.js';
import { findHostByManageId, hostDotClass, type HostRecord } from '../hosts/host-status.js';
import { emitVaultNoteOpenIntent } from '../notes/vault-sidebar-bus.js';
import { getCachedVaultIcons } from '../notes/vault-icons-store.js';
import { Icon } from './Icon.js';
import { VaultIcon } from './VaultIcon.js';

export interface HostNoteResultGroup {
  readonly host: string;
  readonly hostLabel: string;
  readonly hits: readonly HubNotesSearchHit[];
  readonly topScore: number;
}

/**
 * Groups merged fleet hits by host, ordering host groups by their strongest
 * hit score descending (tie-break by label) while preserving score order within
 * each host group.
 */
export function groupHubNoteResultsByHost(
  results: readonly HubNotesSearchHit[],
): HostNoteResultGroup[] {
  const byHost = new Map<string, { host: string; hostLabel: string; hits: HubNotesSearchHit[]; topScore: number }>();
  for (const hit of results) {
    const existing = byHost.get(hit.host);
    if (existing) {
      existing.hits.push(hit);
      if (hit.score > existing.topScore) existing.topScore = hit.score;
    } else {
      byHost.set(hit.host, {
        host: hit.host,
        hostLabel: hit.hostLabel,
        hits: [hit],
        topScore: hit.score,
      });
    }
  }
  return [...byHost.values()].sort(
    (a, b) => b.topScore - a.topScore || a.hostLabel.localeCompare(b.hostLabel) || a.host.localeCompare(b.host),
  );
}

export interface HubNotesSearchProps {
  hosts: readonly HostRecord[];
  initialQuery?: string;
  /** Compact inline layout for the Notes home; full layout adds host/vault filters. */
  compact?: boolean;
  onOpenNote: (routingHostId: string, vaultId: string, notePath: string) => void;
  /** Optional "open full Hub search page" action shown in compact mode. */
  onExpand?: (query: string) => void;
  /** Optional callback to sync the submitted query into `#/hub/notes/<query>`. */
  onQuerySubmitted?: (query: string) => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-196 (Notes 9): Cross-machine Notes search box and host-grouped result
 * list, rendered in Hub mode only (`directory.source === 'hub'`).
 *
 * Talks exclusively to the Hub's own `POST /api/hub/notes/search` route; every
 * result link carries the Hub-origin deep link `/#/h/<hostId>/notes/<vaultId>/<path>`
 * so opening a note navigates through the Hub proxy to that host.
 */
export function HubNotesSearch({
  hosts,
  initialQuery = '',
  compact = false,
  onOpenNote,
  onExpand,
  onQuerySubmitted,
  onApiError,
}: HubNotesSearchProps): JSX.Element {
  const [query, setQuery] = useState(initialQuery);
  const [selectedHosts, setSelectedHosts] = useState<string[]>([]);
  const [vaultsInput, setVaultsInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<HubNotesSearchResponse | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const runSearch = useCallback(
    async (
      rawQuery: string,
      opts?: { hostIds?: readonly string[]; rawVaults?: string; notifySubmitted?: boolean },
    ) => {
      const trimmed = rawQuery.trim();
      if (!trimmed) {
        abortRef.current?.abort();
        setResponse(null);
        setRequestError(null);
        setLoading(false);
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setLoading(true);
      setRequestError(null);

      const hostList = opts?.hostIds ?? selectedHosts;
      const vaultText = opts?.rawVaults ?? vaultsInput;
      const vaults = vaultText
        .split(',')
        .map((v) => v.trim())
        .filter((v) => v.length > 0);

      if (opts?.notifySubmitted) {
        onQuerySubmitted?.(trimmed);
      }

      try {
        const res = await searchHubNotes(
          {
            query: trimmed,
            ...(hostList.length > 0 ? { hosts: [...hostList] } : {}),
            ...(vaults.length > 0 ? { vaults } : {}),
            limit: compact ? 15 : 30,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setResponse(res);
      } catch (err) {
        if (controller.signal.aborted) return;
        onApiError(err);
        setRequestError(err instanceof ApiError ? err.message : 'Could not search notes across hosts.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [compact, onApiError, onQuerySubmitted, selectedHosts, vaultsInput],
  );

  // Sync when navigating directly to `#/hub/notes/<query>`.
  useEffect(() => {
    setQuery(initialQuery);
    if (initialQuery.trim()) {
      void runSearch(initialQuery, { notifySubmitted: false });
    }
    return () => {
      abortRef.current?.abort();
    };
    // Intentionally keyed on `initialQuery` so changing filters doesn't reset typed text.
  }, [initialQuery]);

  const groups = useMemo(
    () => (response ? groupHubNoteResultsByHost(response.results) : []),
    [response],
  );

  const hubHosts = useMemo(
    () =>
      hosts
        .map((h) => ({ id: h.hubHostId ?? h.endpoint.id, record: h }))
        .filter((item) => item.id.length > 0),
    [hosts],
  );

  const toggleHostFilter = (hubHostId: string): void => {
    setSelectedHosts((prev) =>
      prev.includes(hubHostId) ? prev.filter((id) => id !== hubHostId) : [...prev, hubHostId],
    );
  };

  const handleOpenHit = (e: React.MouseEvent<HTMLAnchorElement>, hit: HubNotesSearchHit): void => {
    // Allow middle-click / Cmd+click / Shift+click to follow the real Hub deep-link href.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    const record = findHostByManageId(hosts, hit.host);
    const routingHostId = record?.endpoint.id ?? hit.host;
    if (hit.inkMatch?.page) {
      emitVaultNoteOpenIntent({
        hostId: routingHostId,
        vaultId: hit.vaultId,
        path: hit.path,
        mode: 'permanent',
        page: hit.inkMatch.page,
        ...(hit.inkMatch.date ? { date: hit.inkMatch.date } : {}),
        ...(hit.inkMatch.groupId ? { highlightGroupId: hit.inkMatch.groupId } : {}),
      });
    }
    onOpenNote(routingHostId, hit.vaultId, hit.path);
  };

  const clearResults = (): void => {
    abortRef.current?.abort();
    setQuery('');
    setResponse(null);
    setRequestError(null);
    setLoading(false);
    onQuerySubmitted?.('');
  };

  const showResultsArea = loading || requestError !== null || response !== null;

  return (
    <div className={`hub-notes-search${compact ? ' compact' : ''}`} data-testid={compact ? 'hub-notes-home-search' : 'hub-notes-page-search'}>
      <form
        className="hub-notes-search-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch(query, { notifySubmitted: true });
        }}
      >
        <div className="hub-notes-search-input-wrap">
          <Icon name="search" size={compact ? 15 : 17} className="hub-notes-search-icon" />
          <input
            type="search"
            className="hub-notes-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={compact ? 'Search notes across hosts…' : 'Search notes across all connected machines…'}
            aria-label="Search notes across hosts"
            autoComplete="off"
          />
          {(query.length > 0 || response !== null) && (
            <button
              type="button"
              className="hub-notes-clear-btn"
              onClick={clearResults}
              aria-label="Clear notes search"
              title="Clear"
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
        <button
          type="submit"
          className={compact ? 'hub-notes-submit-btn' : 'primary hub-notes-submit-btn'}
          disabled={loading || !query.trim()}
        >
          {loading ? 'Searching…' : 'Search'}
        </button>
        {compact && onExpand && (
          <button
            type="button"
            className="round-btn plain hub-notes-expand-btn"
            onClick={() => onExpand(query.trim())}
            aria-label="Open full Hub notes search page"
            title="Open full search page"
          >
            <Icon name="chevron-right" size={16} />
          </button>
        )}
      </form>

      {!compact && (
        <div className="hub-notes-filters">
          {hubHosts.length > 1 && (
            <div className="hub-notes-host-pills" role="group" aria-label="Filter by host">
              <button
                type="button"
                className={`hub-notes-filter-pill${selectedHosts.length === 0 ? ' active' : ''}`}
                onClick={() => setSelectedHosts([])}
              >
                All hosts ({hubHosts.length})
              </button>
              {hubHosts.map(({ id, record }) => {
                const active = selectedHosts.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    className={`hub-notes-filter-pill${active ? ' active' : ''}`}
                    onClick={() => toggleHostFilter(id)}
                    aria-pressed={active}
                  >
                    <span className={hostDotClass(record.status)} aria-hidden="true" />
                    <span>{record.label}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="hub-notes-vault-filter">
            <label htmlFor="hub-notes-vaults-input">Vaults</label>
            <input
              id="hub-notes-vaults-input"
              type="text"
              value={vaultsInput}
              onChange={(e) => setVaultsInput(e.target.value)}
              placeholder="Optional comma-separated vault names or IDs"
              aria-label="Filter by vault names or IDs"
            />
          </div>
        </div>
      )}

      {showResultsArea && (
        <div className="hub-notes-results-region">
          {requestError && (
            <div className="error-box" role="alert">
              {requestError}
            </div>
          )}

          {loading && response === null && (
            <div className="hub-notes-loading" role="status">
              Searching vaults across hosts…
            </div>
          )}

          {response && (
            <>
              <div className="hub-notes-summary">
                <span>
                  {response.results.length === 0
                    ? `No matching notes for "${response.query}"`
                    : `${response.results.length} match${response.results.length === 1 ? '' : 'es'} across ${groups.length} host${groups.length === 1 ? '' : 's'}`}
                </span>
                {compact && onExpand && response.results.length > 0 && (
                  <button
                    type="button"
                    className="notes-link-btn"
                    onClick={() => onExpand(response.query)}
                  >
                    Full search
                  </button>
                )}
              </div>

              {response.errors.length > 0 && (
                <div className="hub-notes-notices" role="alert">
                  {response.errors.map((err) => (
                    <div key={err.host} className="hub-notes-notice error">
                      <strong>{err.label}</strong>: {err.error}
                    </div>
                  ))}
                </div>
              )}

              {response.unsupported.length > 0 && (
                <div className="hub-notes-notices" role="status">
                  {response.unsupported.map((u) => (
                    <div key={u.host} className="hub-notes-notice unsupported">
                      <strong>{u.label}</strong>: {u.reason}
                    </div>
                  ))}
                </div>
              )}

              {groups.length > 0 && (
                <div className="hub-notes-host-groups">
                  {groups.map((group) => {
                    const hostRecord = findHostByManageId(hosts, group.host);
                    return (
                      <section
                        key={group.host}
                        className="hub-notes-host-group"
                        aria-label={`Results on ${group.hostLabel}`}
                        data-hub-search-host={group.host}
                      >
                        <header className="hub-notes-host-head">
                          {hostRecord && (
                            <span className={hostDotClass(hostRecord.status)} aria-hidden="true" />
                          )}
                          <span className="hub-notes-host-name">{group.hostLabel}</span>
                          {group.hostLabel !== group.host && (
                            <span className="hub-notes-host-id">{group.host}</span>
                          )}
                          <span className="hub-notes-host-count">
                            {group.hits.length} {group.hits.length === 1 ? 'hit' : 'hits'}
                          </span>
                        </header>
                        <div className="hub-notes-hit-list">
                          {group.hits.map((hit) => {
                            const routingHostId = hostRecord?.endpoint.id ?? hit.host;
                            const cachedIcons = getCachedVaultIcons(routingHostId, hit.vaultId);
                            const resolvedIcon = hit.icon ?? cachedIcons?.icons[hit.path] ?? null;
                            return (
                              <a
                                key={`${hit.host}:${hit.vaultId}:${hit.path}:${hit.ordinal}`}
                                className="hub-notes-hit"
                                href={hit.deepLink}
                                onClick={(e) => handleOpenHit(e, hit)}
                              >
                                <div className="hub-notes-hit-top">
                                  <VaultIcon
                                    icon={resolvedIcon}
                                    svgs={cachedIcons?.svgs}
                                    fallback="file"
                                    size={14}
                                    className="hub-notes-hit-icon"
                                  />
                                  <span className="hub-notes-vault-pill">{hit.vault}</span>
                                  <span className="hub-notes-hit-path">{hit.path}</span>
                                  {hit.location && (
                                    <span className="hub-notes-hit-loc">{hit.location}</span>
                                  )}
                                  <span className="hub-notes-hit-score" title={`Match type: ${hit.matchType}`}>
                                    {Math.round(hit.score * 100)}%
                                  </span>
                                </div>
                                {hit.inkMatch?.summary ? (
                                  <p className="hub-notes-hit-snippet hub-notes-hit-ink-context">
                                    {hit.inkMatch.summary}
                                  </p>
                                ) : hit.snippet ? (
                                  <p className="hub-notes-hit-snippet">{hit.snippet}</p>
                                ) : null}
                              </a>
                            );
                          })}
                        </div>
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
