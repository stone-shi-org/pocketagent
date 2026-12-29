import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RestoreTrashedChatResponse, TrashedChatItem } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { Icon } from '../components/Icon.js';
import { formatRelative } from '../components/StatusBadge.js';
import { useHostApi } from '../hosts/HostContext.js';

export type RecycleBinFilter = 'all' | 'planner' | 'coding';

export interface RecycleBinPageProps {
  /** Whether this tab/page is visible; refreshes when switching back so newly deleted chats show up. */
  active?: boolean;
  /** Incremented by the host shell when the sidebar trash icon is clicked while already viewing this tab. */
  refreshSignal?: number;
  /** Optional host label shown in the subtitle when multiple hosts are registered. */
  hostLabel?: string | null;
  /** Called after an item is restored so the sidebar refreshes immediately. */
  onRestored?: () => void;
  /** Optional handler to jump straight to a restored chat from the confirmation banner. */
  onOpenRestored?: (restored: RestoreTrashedChatResponse) => void;
  /** Back action on phone (omitted in desktop tab pane). */
  onBack?: () => void;
  onApiError: (error: unknown) => void;
  /** Optional initial items for deterministic SSR tests (skips the initial spinner when provided). */
  initialItems?: readonly TrashedChatItem[];
}

function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function filterItems(items: readonly TrashedChatItem[], filter: RecycleBinFilter): TrashedChatItem[] {
  if (filter === 'all') return [...items];
  if (filter === 'planner') return items.filter((item) => item.kind === 'planner');
  return items.filter((item) => item.kind !== 'planner');
}

/**
 * Per-host recycle bin showing deleted Pocket Agent chats and removed
 * coding-agent chats with title, source/location, dates, and a Restore action.
 * Rendered in a dedicated desktop tab or full-screen on phone.
 */
export function RecycleBinPage({
  active = true,
  refreshSignal = 0,
  hostLabel = null,
  onRestored,
  onOpenRestored,
  onBack,
  onApiError,
  initialItems,
}: RecycleBinPageProps): JSX.Element {
  const api = useHostApi();
  const [items, setItems] = useState<TrashedChatItem[]>(() =>
    initialItems ? [...initialItems] : [],
  );
  const [loading, setLoading] = useState(initialItems === undefined);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<RecycleBinFilter>('all');
  const [restoringKey, setRestoringKey] = useState<string | null>(null);
  const [lastRestored, setLastRestored] = useState<{
    title: string;
    result: RestoreTrashedChatResponse;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listTrashedChats();
      setItems(res.items);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load deleted chats.');
    } finally {
      setLoading(false);
    }
  }, [api, onApiError]);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, refreshSignal, load]);

  const counts = useMemo(() => {
    let planner = 0;
    let coding = 0;
    for (const item of items) {
      if (item.kind === 'planner') planner += 1;
      else coding += 1;
    }
    return { all: items.length, planner, coding };
  }, [items]);

  const visibleItems = useMemo(() => filterItems(items, filter), [items, filter]);

  const handleRestore = async (item: TrashedChatItem): Promise<void> => {
    setRestoringKey(item.key);
    setError(null);
    try {
      const result = await api.restoreTrashedChat({ kind: item.kind, id: item.id });
      setItems((prev) => prev.filter((candidate) => candidate.key !== item.key));
      setLastRestored({ title: item.title, result });
      onRestored?.();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not restore that chat.');
    } finally {
      setRestoringKey(null);
    }
  };

  return (
    <div className="recycle-bin-page" data-testid="recycle-bin-page">
      <header className="ts-page-header">
        <div className="ts-page-title-row">
          {onBack && (
            <button
              type="button"
              className="round-btn plain"
              onClick={onBack}
              aria-label="Back"
              title="Back"
            >
              <Icon name="chevron-left" size={20} />
            </button>
          )}
          <div className="ts-page-heading">
            <h1>Recycle bin</h1>
            <p className="ts-page-subtitle">
              {hostLabel
                ? `Deleted chats on ${hostLabel}. Restoring puts a chat back in the sidebar; transcripts stay on disk.`
                : 'Deleted Pocket Agent and coding agent chats on this host. Transcripts stay on disk.'}
            </p>
          </div>
          <span className="spacer" />
          <button
            type="button"
            className="round-btn plain"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Refresh recycle bin"
            title="Refresh"
          >
            <Icon name="rotate" size={16} />
          </button>
        </div>
      </header>

      <div className="ts-page-body">
        <div className="recycle-bin-content">
          {items.length > 0 && (
            <div className="recycle-bin-filters" role="tablist" aria-label="Filter deleted chats">
              {(
                [
                  { id: 'all', label: `All (${counts.all})` },
                  { id: 'planner', label: `Pocket Agents (${counts.planner})` },
                  { id: 'coding', label: `Coding Agents (${counts.coding})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.id}
                  className={`recycle-bin-filter-btn${filter === tab.id ? ' active' : ''}`}
                  onClick={() => setFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          {lastRestored && (
            <div className="recycle-bin-notice" role="status">
              <span className="recycle-bin-notice-text">
                Restored “{lastRestored.title}”.
              </span>
              {onOpenRestored && (
                <button
                  type="button"
                  className="recycle-bin-notice-open"
                  onClick={() => onOpenRestored(lastRestored.result)}
                >
                  Open
                </button>
              )}
              <button
                type="button"
                className="round-btn plain recycle-bin-notice-dismiss"
                onClick={() => setLastRestored(null)}
                aria-label="Dismiss notice"
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          )}

          {error && (
            <div className="error-box" role="alert">
              {error}
            </div>
          )}

          {loading ? (
            <div className="spinner">Loading…</div>
          ) : visibleItems.length === 0 ? (
            <div className="recycle-bin-empty">
              <Icon name="trash" size={28} />
              <p className="recycle-bin-empty-title">
                {items.length === 0 ? 'Recycle bin is empty' : 'No matching deleted chats'}
              </p>
              <p className="recycle-bin-empty-hint">
                {items.length === 0
                  ? 'Removed Pocket Agent chats and resumable coding agent chats appear here so you can restore them.'
                  : 'Try switching the filter above to view all deleted chats.'}
              </p>
            </div>
          ) : (
            <ul className="recycle-bin-list" data-testid="recycle-bin-list">
              {visibleItems.map((item) => {
                const isRestoring = restoringKey === item.key;
                const showLastActive = Math.abs(item.deletedAt - item.updatedAt) > 60_000;
                return (
                  <li key={item.key} className="recycle-bin-item">
                    <div className="recycle-bin-item-main">
                      <div className="recycle-bin-item-title" title={item.title}>
                        {item.title}
                      </div>
                      <div className="recycle-bin-item-meta">
                        <span
                          className={`recycle-bin-badge${item.kind === 'planner' ? ' recycle-bin-badge--planner' : ' recycle-bin-badge--coding'}`}
                        >
                          {item.agentDisplayName}
                        </span>
                        {item.locationLabel && (
                          <span
                            className="recycle-bin-location"
                            title={item.cwd ?? item.locationLabel}
                          >
                            {item.locationLabel}
                          </span>
                        )}
                        {item.cronJobId && (
                          <span className="recycle-bin-tag">Scheduled</span>
                        )}
                        {item.workspaceMissing && (
                          <span className="recycle-bin-tag">Agent removed</span>
                        )}
                        {item.messageCount !== null && (
                          <span className="recycle-bin-meta-text">
                            {item.messageCount} {item.messageCount === 1 ? 'message' : 'messages'}
                          </span>
                        )}
                      </div>
                      <div className="recycle-bin-item-dates">
                        <span title={new Date(item.deletedAt).toLocaleString()}>
                          Deleted {formatRelative(item.deletedAt)} ({formatDateTime(item.deletedAt)})
                        </span>
                        {showLastActive && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span title={new Date(item.updatedAt).toLocaleString()}>
                              Last active {formatDateTime(item.updatedAt)}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="recycle-bin-item-actions">
                      <button
                        type="button"
                        className="recycle-bin-restore-btn"
                        disabled={restoringKey !== null}
                        onClick={() => void handleRestore(item)}
                      >
                        <Icon name="undo" size={14} />
                        {isRestoring ? 'Restoring…' : 'Restore'}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
