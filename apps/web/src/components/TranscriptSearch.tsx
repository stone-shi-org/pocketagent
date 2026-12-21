import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  usesClaudeTranscripts,
  type TranscriptSearchHit,
  type TranscriptSearchKindFilter,
  type TranscriptSearchMatchType,
  type TranscriptSearchResponse,
  type TranscriptSearchSort,
  type TranscriptSearchStatus,
} from '@pocketagent/protocol';
import { ApiError, type TranscriptSearchInput } from '../api/client.js';
import { agentAccentClass, agentIconName } from '../agent/agent-icon.js';
import { locationToHash, parseLocation, type Route } from '../hooks/useHashRoute.js';
import { useHostApi } from '../hosts/HostContext.js';
import { isEditableKeyboardTarget } from '../notes/note-tab-shortcuts.js';
import { Icon, type IconName } from './Icon.js';
import { formatRelative } from './StatusBadge.js';

export const CODING_AGENT_FILTER_OPTIONS = [
  { id: 'claude', label: 'Claude' },
  { id: 'agy', label: 'Agy' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'Opencode' },
  { id: 'pi', label: 'Pi' },
] as const;

export type TranscriptSearchDateRange = 'any' | '7d' | '30d' | '90d';

export interface TranscriptSearchFilters {
  kind: TranscriptSearchKindFilter;
  agents: string[];
  cwd: string;
  plannerWorkspaceId: string;
  dateRange: TranscriptSearchDateRange;
  sort: TranscriptSearchSort;
  includeHidden: boolean;
}

export const DEFAULT_TRANSCRIPT_SEARCH_FILTERS: TranscriptSearchFilters = {
  kind: 'all',
  agents: [],
  cwd: '',
  plannerWorkspaceId: '',
  dateRange: 'any',
  sort: 'relevance',
  includeHidden: false,
};

export interface TranscriptSearchProjectOption {
  cwd: string;
  label: string;
}

export interface TranscriptSearchWorkspaceOption {
  id: string;
  name: string;
}

export interface SnippetPart {
  text: string;
  highlight: boolean;
}

export interface TranscriptSearchStatusBanner {
  kind: 'disabled' | 'degraded' | 'indexing';
  text: string;
  showSettingsLink: boolean;
}

export interface TranscriptSearchShortcutEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  target?: EventTarget | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SEARCH_DEBOUNCE_MS = 240;

const STOCK_AGENT_SHORT_LABELS: Record<string, string> = {
  claude: 'Claude',
  agy: 'Agy',
  codex: 'Codex',
  opencode: 'Opencode',
  pi: 'Pi',
};

/**
 * Pure check for the desktop `Cmd/Ctrl+Shift+F` shortcut opening Chat
 * Transcript Search. Ignores events already handled or originating inside
 * inputs, textareas, contentEditable regions, CodeMirror editors, or xterm
 * terminals so typing and editor find shortcuts are never hijacked.
 */
export function shouldTriggerTranscriptSearchShortcut(
  e: TranscriptSearchShortcutEventLike,
): boolean {
  if (e.defaultPrevented || e.isComposing || e.altKey) return false;
  if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return false;
  const isF = e.key.toLowerCase() === 'f' || e.code === 'KeyF';
  if (!isF) return false;
  if (isEditableKeyboardTarget(e.target)) return false;
  const target = e.target as { closest?: (selector: string) => unknown } | null | undefined;
  if (target && typeof target.closest === 'function') {
    if (target.closest('.cm-editor, .xterm')) return false;
  }
  return true;
}

export function dateFromForRange(
  range: TranscriptSearchDateRange,
  nowMs = Date.now(),
): number | undefined {
  switch (range) {
    case '7d':
      return Math.max(0, Math.floor(nowMs - 7 * DAY_MS));
    case '30d':
      return Math.max(0, Math.floor(nowMs - 30 * DAY_MS));
    case '90d':
      return Math.max(0, Math.floor(nowMs - 90 * DAY_MS));
    case 'any':
    default:
      return undefined;
  }
}

export function hasActiveTranscriptFilters(filters: TranscriptSearchFilters): boolean {
  return (
    filters.kind !== 'all' ||
    filters.agents.length > 0 ||
    filters.cwd.trim().length > 0 ||
    filters.plannerWorkspaceId.trim().length > 0 ||
    filters.dateRange !== 'any' ||
    filters.sort !== 'relevance' ||
    filters.includeHidden
  );
}

/**
 * Builds the `POST /api/transcripts/search` body from the UI filter state.
 * Contextual filters that do not apply to the selected scope are omitted so
 * switching between Coding Agents and Pocket Agents never sends conflicting
 * constraints.
 */
export function buildTranscriptSearchRequest(
  query: string,
  filters: TranscriptSearchFilters,
  opts?: { nowMs?: number; limit?: number },
): TranscriptSearchInput {
  const dateFrom = dateFromForRange(filters.dateRange, opts?.nowMs);
  const body: TranscriptSearchInput = {
    query: query.trim(),
    includeHidden: filters.includeHidden,
    sort: filters.sort,
    groupByChat: true,
    limit: opts?.limit ?? 30,
  };

  if (filters.kind !== 'all') {
    body.kind = filters.kind;
  }
  if (filters.kind !== 'planner' && filters.agents.length > 0) {
    body.agents = [...filters.agents];
  }
  if (filters.kind !== 'planner' && filters.cwd.trim().length > 0) {
    body.cwd = filters.cwd.trim();
  }
  if (filters.kind !== 'coding' && filters.plannerWorkspaceId.trim().length > 0) {
    body.plannerWorkspaceId = filters.plannerWorkspaceId.trim();
  }
  if (dateFrom !== undefined) {
    body.dateFrom = dateFrom;
  }
  return body;
}

/**
 * Resolves the SPA route for clicking a transcript search hit, preserving
 * `turn` and `event` jump targets:
 * - Pocket Agent chat -> `planner-chat` (`#/planner/<chatId>?turn=...&event=...`)
 * - Live coding session, non-Claude coding session, or session-only Claude hit
 *   -> `terminal` / `AgentPane` (`#/s/<sessionId>?turn=...&event=...`)
 * - Disk-only or finished Claude conversation -> `chat` / `ChatPreviewPane`
 *   (`#/c/<conversationId>?turn=...&event=...`)
 */
export function resolveSearchHitRoute(hit: TranscriptSearchHit): Route | null {
  const jump: { turn?: number; event?: string } = {
    ...(Number.isInteger(hit.turnIndex) && hit.turnIndex >= 0 ? { turn: hit.turnIndex } : {}),
    ...(hit.eventId && hit.eventId.trim().length > 0 ? { event: hit.eventId.trim() } : {}),
  };

  if (hit.kind === 'planner') {
    if (!hit.plannerChatId) return null;
    return { name: 'planner-chat', chatId: hit.plannerChatId, ...jump };
  }

  const claudeFamily = usesClaudeTranscripts(hit.agent);
  if (hit.sessionId && (hit.live || !claudeFamily || !hit.conversationId)) {
    return { name: 'terminal', sessionId: hit.sessionId, ...jump };
  }
  if (hit.conversationId && claudeFamily) {
    return { name: 'chat', conversationId: hit.conversationId, ...jump };
  }
  if (hit.sessionId) {
    return { name: 'terminal', sessionId: hit.sessionId, ...jump };
  }
  return null;
}

/** Genuine hash href for a search hit so middle-click and Cmd/Ctrl+click work natively. */
export function searchHitHref(hit: TranscriptSearchHit, hostId: string | null): string | null {
  const route = resolveSearchHitRoute(hit);
  if (!route) return null;
  return locationToHash(route, hostId);
}

/**
 * Splits a backend snippet containing `<mark>…</mark>` delimiters into plain
 * text segments. Never parses or injects HTML — React renders every segment as
 * escaped text nodes.
 */
export function parseHighlightedSnippet(snippet: string): SnippetPart[] {
  if (!snippet) return [];
  const parts: SnippetPart[] = [];
  const pattern = /<mark>([\s\S]*?)<\/mark>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(snippet)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: snippet.slice(lastIndex, match.index), highlight: false });
    }
    if (match[1]) {
      parts.push({ text: match[1], highlight: true });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < snippet.length) {
    parts.push({ text: snippet.slice(lastIndex), highlight: false });
  }
  return parts;
}

export function formatHitTypeTag(hit: TranscriptSearchHit): {
  label: string;
  icon: IconName;
  accentClass: string;
  isPlanner: boolean;
} {
  if (hit.kind === 'planner') {
    const workspace = hit.plannerWorkspaceName?.trim();
    return {
      label: workspace ? `Pocket Agent · ${workspace}` : 'Pocket Agent',
      icon: 'agent-generic',
      accentClass: 'agent-mascot--pocket',
      isPlanner: true,
    };
  }
  const shortLabel =
    STOCK_AGENT_SHORT_LABELS[hit.agent] ?? (hit.agentDisplayName?.trim() || hit.agent);
  return {
    label: shortLabel,
    icon: agentIconName(hit.agent),
    accentClass: agentAccentClass(hit.agent),
    isPlanner: false,
  };
}

export function formatMatchTypeBadge(matchType: TranscriptSearchMatchType): string {
  switch (matchType) {
    case 'semantic':
      return 'Semantic';
    case 'hybrid':
      return 'Hybrid';
    case 'keyword':
    default:
      return 'Keyword';
  }
}

export function describeTranscriptSearchBanner(
  status: TranscriptSearchStatus | null,
  response: TranscriptSearchResponse | null,
): TranscriptSearchStatusBanner | null {
  if (status?.mode === 'off' || response?.mode === 'disabled') {
    return {
      kind: 'disabled',
      text: 'Chat transcript search is turned off in Settings.',
      showSettingsLink: true,
    };
  }

  if (response?.mode === 'degraded' || status?.state === 'degraded') {
    const reason =
      response?.degradedReason?.trim() ||
      status?.degradedError?.trim() ||
      'Semantic search is temporarily unavailable; showing keyword results.';
    return {
      kind: 'degraded',
      text: reason,
      showSettingsLink: true,
    };
  }

  if (
    status &&
    (status.state === 'indexing' ||
      status.state === 'backfilling' ||
      status.backfill.running ||
      status.backfill.pending > 0 ||
      status.pendingEmbeddings > 0)
  ) {
    if (status.backfill.running || status.backfill.pending > 0) {
      return {
        kind: 'indexing',
        text: `Backfilling Codex/Opencode transcripts (${status.backfill.pending} pending)… Results will update as chats finish indexing.`,
        showSettingsLink: false,
      };
    }
    if (status.pendingEmbeddings > 0) {
      return {
        kind: 'indexing',
        text: `Building semantic embeddings (${status.pendingEmbeddings} remaining)… Keyword search is ready now.`,
        showSettingsLink: false,
      };
    }
    return {
      kind: 'indexing',
      text: 'Indexing chat transcripts in the background…',
      showSettingsLink: false,
    };
  }

  return null;
}

export interface TranscriptSearchProps {
  initialQuery?: string;
  /** Current host segment for generating genuine `#/...` / `#/h/<id>/...` result links. */
  hostId?: string | null;
  /** Optional pre-loaded coding project options; fetched from `/api/workspaces` when omitted. */
  projects?: readonly TranscriptSearchProjectOption[];
  /** Optional pre-loaded Pocket Agent workspaces; fetched from `/api/planner/workspaces` when omitted. */
  plannerWorkspaces?: readonly TranscriptSearchWorkspaceOption[];
  onOpenHit: (route: Route, hit: TranscriptSearchHit) => void;
  onQuerySubmitted?: (query: string) => void;
  onOpenSettings?: () => void;
  onApiError: (error: unknown) => void;
  /** Incremented by desktop shortcut (`Cmd/Ctrl+Shift+F`) to focus the search input. */
  focusSignal?: number;
  /** @internal Seed props for deterministic unit/SSR testing. */
  initialFilters?: Partial<TranscriptSearchFilters>;
  initialResponse?: TranscriptSearchResponse | null;
  initialStatus?: TranscriptSearchStatus | null;
  initialError?: string | null;
  initialLoading?: boolean;
}

function defaultHostIdFromWindow(): string | null {
  if (typeof window === 'undefined') return null;
  return parseLocation(window.location.hash).hostId;
}

export function TranscriptSearch({
  initialQuery = '',
  hostId,
  projects: providedProjects,
  plannerWorkspaces: providedWorkspaces,
  onOpenHit,
  onQuerySubmitted,
  onOpenSettings,
  onApiError,
  focusSignal = 0,
  initialFilters,
  initialResponse = null,
  initialStatus = null,
  initialError = null,
  initialLoading = false,
}: TranscriptSearchProps): JSX.Element {
  const api = useHostApi();
  const effectiveHostId = hostId !== undefined ? hostId : defaultHostIdFromWindow();

  const [query, setQuery] = useState(initialQuery);
  const [filters, setFilters] = useState<TranscriptSearchFilters>(() => ({
    ...DEFAULT_TRANSCRIPT_SEARCH_FILTERS,
    ...initialFilters,
  }));
  const [loading, setLoading] = useState(initialLoading);
  const [response, setResponse] = useState<TranscriptSearchResponse | null>(initialResponse);
  const [status, setStatus] = useState<TranscriptSearchStatus | null>(
    initialStatus ?? initialResponse?.status ?? null,
  );
  const [error, setError] = useState<string | null>(initialError);
  const [reindexing, setReindexing] = useState(false);

  const [fetchedProjects, setFetchedProjects] = useState<TranscriptSearchProjectOption[]>([]);
  const [fetchedWorkspaces, setFetchedWorkspaces] = useState<TranscriptSearchWorkspaceOption[]>([]);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  // Tracks the last query this component itself pushed into the URL so our own
  // `onQuerySubmitted` sync does not trigger a duplicate search via `initialQuery`.
  const lastSyncedQueryRef = useRef<string | null>(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  const projectOptions = useMemo(() => {
    const source = providedProjects ?? fetchedProjects;
    const seen = new Set<string>();
    const out: TranscriptSearchProjectOption[] = [];
    for (const item of source) {
      if (!item.cwd || seen.has(item.cwd)) continue;
      seen.add(item.cwd);
      out.push(item);
    }
    return out;
  }, [providedProjects, fetchedProjects]);

  const workspaceOptions = useMemo(() => {
    const source = providedWorkspaces ?? fetchedWorkspaces;
    const seen = new Set<string>();
    const out: TranscriptSearchWorkspaceOption[] = [];
    for (const item of source) {
      if (!item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }, [providedWorkspaces, fetchedWorkspaces]);

  const executeSearch = useCallback(
    async (
      rawQuery: string,
      activeFilters: TranscriptSearchFilters,
      opts?: { syncUrl?: boolean },
    ) => {
      const trimmed = rawQuery.trim();
      const seq = ++requestSeqRef.current;
      abortRef.current?.abort();
      abortRef.current = null;

      if (!trimmed) {
        setResponse(null);
        setError(null);
        setLoading(false);
        if (opts?.syncUrl) {
          lastSyncedQueryRef.current = '';
          onQuerySubmitted?.('');
        }
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError(null);

      if (opts?.syncUrl) {
        lastSyncedQueryRef.current = trimmed;
        onQuerySubmitted?.(trimmed);
      }

      try {
        const res = await api.searchTranscripts(
          buildTranscriptSearchRequest(trimmed, activeFilters),
          controller.signal,
        );
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setResponse(res);
        setStatus(res.status);
      } catch (err) {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not search chat transcripts.');
      } finally {
        if (!controller.signal.aborted && requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [api, onApiError, onQuerySubmitted],
  );

  // Load initial index status and optional project/workspace filter metadata.
  useEffect(() => {
    const ac = new AbortController();
    void api
      .getTranscriptSearchStatus(ac.signal)
      .then((nextStatus) => {
        if (!ac.signal.aborted) setStatus(nextStatus);
      })
      .catch(() => {
        /* Non-fatal: search response itself also returns status. */
      });

    if (providedProjects === undefined) {
      void api
        .listWorkspaces()
        .then((res) => {
          if (!ac.signal.aborted) {
            setFetchedProjects(res.workspaces.map((w) => ({ cwd: w.path, label: w.name || w.path })));
          }
        })
        .catch(() => {
          /* optional filter metadata */
        });
    }

    if (providedWorkspaces === undefined) {
      void api
        .listPlannerWorkspaces()
        .then((res) => {
          if (!ac.signal.aborted) {
            setFetchedWorkspaces(res.workspaces.map((w) => ({ id: w.id, name: w.name })));
          }
        })
        .catch(() => {
          /* optional filter metadata */
        });
    }

    return () => ac.abort();
  }, [api, providedProjects, providedWorkspaces]);

  // Sync external URL / route query changes (`#/search/chats/<query>`, SearchField jump, Back/Forward).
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
      setError(null);
      setLoading(false);
    }
  }, [initialQuery, executeSearch]);

  // Focus input on mount and whenever `focusSignal` increments (Cmd/Ctrl+Shift+F).
  useEffect(() => {
    inputRef.current?.focus();
    if (focusSignal > 0) {
      inputRef.current?.select();
    }
  }, [focusSignal]);

  // Cleanup timers and in-flight requests on unmount.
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

  const applyFilters = (nextFilters: TranscriptSearchFilters): void => {
    setFilters(nextFilters);
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (query.trim().length > 0) {
      void executeSearch(query, nextFilters, { syncUrl: false });
    }
  };

  const handleScopeChange = (kind: TranscriptSearchKindFilter): void => {
    applyFilters({
      ...filters,
      kind,
      ...(kind === 'planner' ? { agents: [], cwd: '' } : {}),
      ...(kind === 'coding' ? { plannerWorkspaceId: '' } : {}),
    });
  };

  const handleToggleAgent = (agentId: string): void => {
    const exists = filters.agents.includes(agentId);
    const nextAgents = exists
      ? filters.agents.filter((a) => a !== agentId)
      : [...filters.agents, agentId];
    applyFilters({
      ...filters,
      agents: nextAgents,
      ...(nextAgents.length > 0 ? { plannerWorkspaceId: '' } : {}),
    });
  };

  const handleProjectChange = (cwd: string): void => {
    applyFilters({
      ...filters,
      cwd,
      ...(cwd ? { plannerWorkspaceId: '' } : {}),
    });
  };

  const handleWorkspaceChange = (plannerWorkspaceId: string): void => {
    applyFilters({
      ...filters,
      plannerWorkspaceId,
      ...(plannerWorkspaceId ? { cwd: '', agents: [] } : {}),
    });
  };

  const handleResetFilters = (): void => {
    applyFilters(DEFAULT_TRANSCRIPT_SEARCH_FILTERS);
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

  const handleReindex = async (): Promise<void> => {
    if (reindexing) return;
    setReindexing(true);
    try {
      const res = await api.reindexTranscripts('incremental');
      setStatus(res.status);
      if (query.trim().length > 0) {
        void executeSearch(query, filtersRef.current, { syncUrl: false });
      }
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not refresh search index.');
    } finally {
      setReindexing(false);
    }
  };

  const handleHitClick = (
    e: React.MouseEvent<HTMLAnchorElement>,
    hit: TranscriptSearchHit,
  ): void => {
    // Preserve native middle-click / Cmd+click / Ctrl+click / Shift+click on genuine `#/...` hrefs.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    const route = resolveSearchHitRoute(hit);
    if (!route) return;
    e.preventDefault();
    onOpenHit(route, hit);
  };

  const banner = describeTranscriptSearchBanner(status, response);
  const filtersActive = hasActiveTranscriptFilters(filters);
  const showCodingFilters = filters.kind !== 'planner';
  const showPlannerFilter = filters.kind !== 'coding' && workspaceOptions.length > 0;
  const showProjectFilter = showCodingFilters && projectOptions.length > 0;
  const trimmedQuery = query.trim();

  return (
    <div className="transcript-search" data-testid="transcript-search">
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
            data-testid="transcript-search-input"
            value={query}
            onChange={(e) => handleQueryInputChange(e.target.value)}
            placeholder="Search coding agent & Pocket Agent transcripts…"
            aria-label="Search chat transcripts"
            autoComplete="off"
          />
          {query.length > 0 && (
            <button
              type="button"
              className="ts-clear-btn"
              data-testid="transcript-search-clear"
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

      <div className="ts-filters" data-testid="transcript-search-filters">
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
                  data-testid={`ts-scope-${scope.id}`}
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
              data-testid="ts-date-select"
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
              data-testid="ts-sort-select"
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
          </div>
        </div>

        <div className="ts-filter-row ts-filter-row--secondary">
          {showCodingFilters && (
            <div className="ts-agent-pills" role="group" aria-label="Filter by coding agent">
              {CODING_AGENT_FILTER_OPTIONS.map((agent) => {
                const active = filters.agents.includes(agent.id);
                const accent = agentAccentClass(agent.id);
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`ts-pill ts-agent-pill${active ? ` active ${accent}` : ''}`}
                    data-testid={`ts-agent-${agent.id}`}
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
            {showProjectFilter && (
              <select
                className="ts-select ts-context-select"
                data-testid="ts-project-select"
                aria-label="Filter by project"
                value={filters.cwd}
                onChange={(e) => handleProjectChange(e.target.value)}
              >
                <option value="">All projects</option>
                {projectOptions.map((project) => (
                  <option key={project.cwd} value={project.cwd}>
                    {project.label}
                  </option>
                ))}
              </select>
            )}

            {showPlannerFilter && (
              <select
                className="ts-select ts-context-select"
                data-testid="ts-workspace-select"
                aria-label="Filter by Pocket Agent workspace"
                value={filters.plannerWorkspaceId}
                onChange={(e) => handleWorkspaceChange(e.target.value)}
              >
                <option value="">All Pocket Agents</option>
                {workspaceOptions.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
              </select>
            )}

            <label className="ts-toggle">
              <input
                type="checkbox"
                data-testid="ts-include-hidden"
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
                data-testid="ts-reset-filters"
                onClick={handleResetFilters}
              >
                Reset
              </button>
            )}
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`ts-status-banner ts-status-banner--${banner.kind}`}
          data-testid="transcript-search-status-banner"
          role="status"
        >
          <Icon
            name={banner.kind === 'indexing' ? 'rotate' : 'info'}
            size={15}
            className="ts-status-banner-icon"
          />
          <span className="ts-status-banner-text">{banner.text}</span>
          {banner.showSettingsLink && onOpenSettings && (
            <button
              type="button"
              className="link-btn ts-status-settings-link"
              data-testid="ts-status-settings-link"
              onClick={onOpenSettings}
            >
              Settings
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="error-box ts-error" role="alert" data-testid="transcript-search-error">
          <span>{error}</span>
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
          <div className="ts-loading" role="status" data-testid="transcript-search-loading">
            Searching transcripts…
          </div>
        )}

        {!loading && response === null && error === null && (
          <div className="ts-empty-state" data-testid="transcript-search-empty-initial">
            <Icon name="search" size={28} className="ts-empty-icon" />
            <p className="ts-empty-title">Search past conversations</p>
            <p className="ts-empty-hint">
              Search prompts, replies, and tool activity across Coding Agents (Claude, Agy, Codex,
              Opencode, Pi) and Pocket Agents.
            </p>
            {status && status.mode !== 'off' && (
              <div className="ts-index-meta">
                <span>
                  {status.sourceCount} {status.sourceCount === 1 ? 'chat' : 'chats'} indexed (
                  {status.chunkCount} {status.chunkCount === 1 ? 'turn' : 'turns'})
                </span>
                <button
                  type="button"
                  className="link-btn"
                  disabled={reindexing}
                  onClick={() => void handleReindex()}
                >
                  {reindexing ? 'Refreshing…' : 'Refresh index'}
                </button>
              </div>
            )}
          </div>
        )}

        {response && (
          <>
            <div className="ts-results-summary">
              <span>
                {response.hits.length === 0
                  ? `No matching chats for “${response.query}”`
                  : `${response.hits.length} matching ${response.hits.length === 1 ? 'chat' : 'chats'} for “${response.query}”`}
              </span>
              {loading && <span className="ts-refreshing">Updating…</span>}
            </div>

            {response.hits.length === 0 ? (
              <div className="ts-empty-state ts-empty-state--no-hits" data-testid="transcript-search-no-hits">
                <p className="ts-empty-hint">
                  Try fewer words, check spelling, or widen the type, agent, or date filters.
                </p>
                {filtersActive && (
                  <button type="button" onClick={handleResetFilters}>
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <div
                className={`ts-hit-list${loading ? ' loading' : ''}`}
                data-testid="transcript-search-results"
              >
                {response.hits.map((hit) => {
                  const href = searchHitHref(hit, effectiveHostId);
                  const typeTag = formatHitTypeTag(hit);
                  const snippetParts = parseHighlightedSnippet(hit.snippet);
                  const timestamp = hit.turnAt ?? hit.updatedAt;
                  const pathLabel =
                    hit.kind === 'coding' ? (hit.workspaceLabel ?? hit.cwd) : null;
                  const cardKey = `${hit.sourceKey}:${hit.turnIndex}:${hit.eventId ?? ''}`;

                  const cardBody = (
                    <>
                      <div className="ts-hit-header">
                        <div className="ts-hit-title-row">
                          {hit.live && (
                            <span
                              className="dot live ts-live-dot"
                              title="Live session"
                              aria-label="Live"
                            />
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
                          className={`ts-type-tag${typeTag.accentClass ? ` ${typeTag.accentClass}` : ''}`}
                          data-testid="ts-hit-type-tag"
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
                          data-testid="ts-hit-match-badge"
                        >
                          {formatMatchTypeBadge(hit.matchType)}
                        </span>

                        {hit.additionalMatches > 0 && (
                          <span
                            className="ts-more-matches"
                            data-testid="ts-hit-more-matches"
                          >
                            +{hit.additionalMatches} more{' '}
                            {hit.additionalMatches === 1 ? 'match' : 'matches'}
                          </span>
                        )}
                      </div>

                      {snippetParts.length > 0 && (
                        <p className="ts-hit-snippet" data-testid="ts-hit-snippet">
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
                        <div className="ts-hit-tool" data-testid="ts-hit-tool">
                          <Icon name="terminal" size={12} />
                          <span>{hit.toolSummary}</span>
                        </div>
                      )}
                    </>
                  );

                  if (href) {
                    return (
                      <a
                        key={cardKey}
                        className="ts-hit-card"
                        data-testid="ts-hit-card"
                        data-source-key={hit.sourceKey}
                        href={href}
                        onClick={(e) => handleHitClick(e, hit)}
                      >
                        {cardBody}
                      </a>
                    );
                  }

                  return (
                    <div
                      key={cardKey}
                      className="ts-hit-card ts-hit-card--disabled"
                      data-testid="ts-hit-card"
                      data-source-key={hit.sourceKey}
                    >
                      {cardBody}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
