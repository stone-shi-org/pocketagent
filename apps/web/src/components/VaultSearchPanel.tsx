import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isInkNotebookPath,
  stripInkNotebookExtension,
  type NoteSearchHit,
  type NotesSearchResponse,
  type VaultIconsResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';
import { VaultIcon } from './VaultIcon.js';

interface Props {
  vaultId: string;
  vaultName: string;
  iconsData?: VaultIconsResponse | null;
  onSelectHit: (hit: NoteSearchHit) => void;
  onApiError?: (err: unknown) => void;
}

/**
 * PA-298 (Epic PA-295, Ink Notebooks 3): Per-vault full-text search panel for
 * both Markdown notes and recognized ink notebooks. Displays date and layout
 * context (`Wed Apr 1 2026 · ~12:00 · Promo`) for ink hits and opens the target
 * page with the matching ink group highlighted.
 */
export function VaultSearchPanel({
  vaultId,
  vaultName,
  iconsData = null,
  onSelectHit,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<NotesSearchResponse | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const runSearch = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      abortRef.current?.abort();
      if (!trimmed) {
        setResponse(null);
        setError(null);
        setLoading(false);
        return;
      }
      const ac = new AbortController();
      abortRef.current = ac;
      setLoading(true);
      setError(null);
      try {
        const res = await api.searchNotes({
          query: trimmed,
          vaults: [vaultId],
          limit: 25,
        });
        if (ac.signal.aborted) return;
        setResponse(res);
      } catch (err) {
        if (ac.signal.aborted) return;
        onApiError?.(err);
        setError(err instanceof ApiError ? err.message : 'Search failed.');
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    },
    [api, vaultId, onApiError],
  );

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const trimmed = query.trim();
    if (!trimmed) {
      setResponse(null);
      setError(null);
      setLoading(false);
      return;
    }
    timerRef.current = setTimeout(() => {
      void runSearch(trimmed);
    }, 220);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [query, runSearch]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    inputRef.current?.focus();
  }, [vaultId]);

  return (
    <div className="vault-search-panel" data-testid="vault-search-panel">
      <form
        className="vault-search-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          if (timerRef.current) clearTimeout(timerRef.current);
          void runSearch(query);
        }}
      >
        <div className="vault-search-input-wrap">
          <Icon name="search" size={13} className="vault-search-icon" />
          <input
            ref={inputRef}
            type="search"
            className="vault-search-input"
            data-testid="vault-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search ${vaultName} & ink…`}
            aria-label={`Search notes and handwriting in ${vaultName}`}
            autoComplete="off"
          />
          {query && (
            <button
              type="button"
              className="vault-search-clear-btn"
              onClick={() => {
                setQuery('');
                setResponse(null);
                setError(null);
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      </form>

      {error && (
        <div className="error-box vault-search-error" role="alert">
          {error}
        </div>
      )}

      {loading && !response && <div className="vault-search-status">Searching…</div>}

      {response && (
        <div className="vault-search-results" data-testid="vault-search-results">
          {response.results.length === 0 ? (
            <div className="vault-search-empty">No matches for “{response.query}”.</div>
          ) : (
            <>
              <div className="vault-search-count">
                {response.results.length} {response.results.length === 1 ? 'hit' : 'hits'}
              </div>
              <ul className="vault-search-list">
                {response.results.map((hit) => {
                  const isNotebook = isInkNotebookPath(hit.path);
                  const displayName = isNotebook
                    ? stripInkNotebookExtension(hit.path.split('/').pop() ?? hit.path)
                    : hit.path.replace(/\.(md|markdown)$/i, '');
                  const resolvedIcon = hit.icon ?? iconsData?.icons[hit.path] ?? null;
                  return (
                    <li key={`${hit.path}:${hit.ordinal}:${hit.inkMatch?.groupId ?? ''}`}>
                      <button
                        type="button"
                        className="vault-search-hit"
                        data-testid="vault-search-hit"
                        data-hit-path={hit.path}
                        data-hit-page={hit.inkMatch?.page ? String(hit.inkMatch.page) : undefined}
                        data-hit-group={hit.inkMatch?.groupId ?? undefined}
                        onClick={() => onSelectHit(hit)}
                      >
                        <div className="vault-search-hit-head">
                          <VaultIcon
                            icon={resolvedIcon}
                            svgs={iconsData?.svgs}
                            fallback={isNotebook ? 'notebook' : 'file'}
                            size={13}
                            className="vault-search-hit-icon"
                          />
                          <span className="vault-search-hit-title">{displayName}</span>
                          {hit.inkMatch?.page ? (
                            <span className="vault-search-hit-page">p.{hit.inkMatch.page}</span>
                          ) : hit.location ? (
                            <span className="vault-search-hit-loc">{hit.location}</span>
                          ) : null}
                        </div>
                        {hit.inkMatch?.summary ? (
                          <div
                            className="vault-search-hit-ink-context"
                            data-testid="vault-search-hit-ink-context"
                          >
                            {hit.inkMatch.summary}
                          </div>
                        ) : (
                          hit.snippet && <p className="vault-search-hit-snippet">{hit.snippet}</p>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
