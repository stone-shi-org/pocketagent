import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { PromptHistoryScopeSummary } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { notifyPromptHistoryCleared } from '../agent/prompt-history.js';
import {
  readWordCompletionEnabled,
  subscribeWordCompletionEnabled,
  writeWordCompletionEnabled,
} from '../agent/word-completion-pref.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { ConfirmDialog } from './ConfirmDialog.js';

interface Props {
  onApiError: (error: unknown) => void;
}

function formatScopeLabel(scope: string): string {
  if (scope === 'planner') return 'Pocket Agent';
  if (scope.startsWith('code:')) return scope.slice('code:'.length);
  return scope;
}

/**
 * PA-242: Settings control for viewing saved prompt-history scope counts and
 * clearing either one scope or all server-side prompt history on this host.
 */
export function PromptHistorySection({ onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [scopes, setScopes] = useState<PromptHistoryScopeSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmScope, setConfirmScope] = useState<string | null>(null);
  const wordCompletion = useSyncExternalStore(
    subscribeWordCompletionEnabled,
    readWordCompletionEnabled,
    () => true,
  );

  const load = useCallback(async () => {
    try {
      const res = await api.getPromptHistoryScopes();
      setTotalCount(res.totalCount);
      setScopes(res.scopes);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load prompt history counts.');
    }
  }, [api, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleConfirmClear(): Promise<void> {
    if (!confirmScope) return;
    const target = confirmScope;
    setConfirmScope(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.clearPromptHistory({ scope: target });
      notifyPromptHistoryCleared(endpoint.id, target);
      setNotice(
        res.deleted === 0
          ? 'Prompt history was already empty.'
          : `Cleared ${res.deleted} saved ${res.deleted === 1 ? 'prompt' : 'prompts'}.`,
      );
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not clear prompt history.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prompt-history-settings" data-testid="prompt-history-settings">
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-info">
            <span className="settings-row-label">Saved prompt history</span>
            <p className="transport-hint">
              {totalCount === null
                ? 'Loading…'
                : totalCount === 0
                  ? 'No prompts saved on this host yet.'
                  : `${totalCount} ${totalCount === 1 ? 'prompt' : 'prompts'} saved across ${scopes.length} ${scopes.length === 1 ? 'scope' : 'scopes'} for cross-device recall and inline completion.`}
            </p>
          </div>
          <div className="settings-row-control">
            <button
              type="button"
              className="planner-btn danger"
              disabled={busy || totalCount === null || totalCount === 0}
              onClick={() => setConfirmScope('all')}
              data-testid="clear-all-prompt-history"
            >
              Clear prompt history
            </button>
          </div>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-info">
            <span className="settings-row-label">Word completion</span>
            <p className="transport-hint">
              Finish the English word you are typing as ghost text. Uses a bundled word list in
              this browser; nothing is sent anywhere. Applies to this browser only.
            </p>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              checked={wordCompletion}
              onChange={(e) => writeWordCompletionEnabled(e.target.checked)}
              aria-label="Word completion"
              data-testid="word-completion-toggle"
            />
          </div>
        </div>
      </div>

      {scopes.length > 0 && (
        <div className="prompt-history-scope-list">
          {scopes.map((item) => (
            <div key={item.scope} className="settings-row prompt-history-scope-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <span className="settings-row-label mono-if-path">
                    {formatScopeLabel(item.scope)}
                  </span>
                  <p className="transport-hint">
                    {item.count} {item.count === 1 ? 'prompt' : 'prompts'}
                  </p>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    className="planner-btn"
                    disabled={busy}
                    onClick={() => setConfirmScope(item.scope)}
                  >
                    Clear
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {notice && (
        <p className="transport-hint" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="transport-hint" style={{ color: 'var(--danger)' }} role="alert">
          {error}
        </p>
      )}

      {confirmScope !== null && (
        <ConfirmDialog
          title={confirmScope === 'all' ? 'Clear all prompt history?' : 'Clear scope prompt history?'}
          body={
            confirmScope === 'all'
              ? 'This permanently removes all saved prompt history entries on this host for Up-arrow recall, the recent-prompts picker, and inline autocomplete.'
              : `This permanently removes saved prompt history for ${formatScopeLabel(confirmScope)}.`
          }
          confirmLabel="Clear"
          danger
          busy={busy}
          onConfirm={() => void handleConfirmClear()}
          onCancel={() => setConfirmScope(null)}
        />
      )}
    </div>
  );
}
