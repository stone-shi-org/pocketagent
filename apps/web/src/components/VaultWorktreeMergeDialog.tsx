import { useEffect, useState } from 'react';
import type {
  MergeVaultWorktreeResponse,
  VaultWorktreeDiffResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

interface Props {
  vaultId: string;
  branch: string;
  onMerged: (result: MergeVaultWorktreeResponse) => void;
  onClose: () => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-190 (Notes 3): Diff preview & Merge dialog for an opt-in vault worktree
 * (`.worktrees/<branch>`). Shows commits, file stats, unified diff patch, and
 * merges into the vault's main branch followed by a git sync.
 */
export function VaultWorktreeMergeDialog({
  vaultId,
  branch,
  onMerged,
  onClose,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const [loading, setLoading] = useState(true);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<VaultWorktreeDiffResponse | null>(null);
  const [removeWorktree, setRemoveWorktree] = useState(true);
  const [commitDirty, setCommitDirty] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .getVaultWorktreeDiff(vaultId, branch)
      .then((res) => {
        if (!cancelled) setDiff(res);
      })
      .catch((err) => {
        if (cancelled) return;
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not load worktree diff.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, branch, onApiError]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !merging) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, merging]);

  const hasDirty = (diff?.dirtyFiles.length ?? 0) > 0;
  const canMerge = Boolean(diff) && !merging && (!hasDirty || commitDirty);

  const handleMerge = async (): Promise<void> => {
    if (!canMerge) return;
    setMerging(true);
    setError(null);
    try {
      const result = await api.mergeVaultWorktree(vaultId, {
        branch,
        removeWorktree,
        commitDirty,
      });
      onMerged(result);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not merge worktree branch.');
    } finally {
      setMerging(false);
    }
  };

  return (
    <div className="sheet-backdrop" onClick={() => !merging && onClose()} role="presentation">
      <div
        className="sheet notes-worktree-merge-dialog"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Review and merge ${branch}`}
      >
        <div className="notes-dialog-header">
          <div>
            <div className="sheet-title">
              Merge worktree <code>{branch}</code>
              {diff ? (
                <>
                  {' '}
                  → <code>{diff.mainBranch}</code>
                </>
              ) : null}
            </div>
            <div className="notes-dialog-subtitle">
              Worktree branches are never pushed to remote before merge. Merging updates{' '}
              <code>{diff?.mainBranch ?? 'main'}</code> and syncs.
            </div>
          </div>
          <button
            type="button"
            className="round-btn plain"
            onClick={onClose}
            disabled={merging}
            aria-label="Close"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        {loading ? (
          <div className="notes-dialog-empty">Loading worktree diff…</div>
        ) : !diff ? (
          <div className="notes-dialog-empty">Could not load diff for branch {branch}.</div>
        ) : (
          <div className="notes-worktree-merge-body">
            {hasDirty && (
              <div className="notes-worktree-dirty-warn" role="status">
                <div>
                  <strong>
                    {diff.dirtyFiles.length} uncommitted{' '}
                    {diff.dirtyFiles.length === 1 ? 'change' : 'changes'} in worktree
                  </strong>
                  <div className="notes-worktree-dirty-list">{diff.dirtyFiles.join(', ')}</div>
                </div>
                <label className="notes-checkbox">
                  <input
                    type="checkbox"
                    checked={commitDirty}
                    onChange={(e) => setCommitDirty(e.target.checked)}
                    disabled={merging}
                  />
                  <span>Commit these changes in the worktree before merging</span>
                </label>
              </div>
            )}

            <div className="notes-worktree-summary-grid">
              <div className="notes-worktree-summary-section">
                <h4>Commits ({diff.commits.length})</h4>
                {diff.commits.length === 0 ? (
                  <div className="notes-dialog-muted">No new commits yet on {diff.branch}.</div>
                ) : (
                  <ul className="notes-worktree-commits">
                    {diff.commits.map((c) => (
                      <li key={c.sha}>
                        <code>{c.shortSha}</code> <span>{c.subject}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="notes-worktree-summary-section">
                <h4>Changed files ({diff.files.length})</h4>
                {diff.files.length === 0 ? (
                  <div className="notes-dialog-muted">No committed file changes vs. {diff.mainBranch}.</div>
                ) : (
                  <ul className="notes-worktree-files">
                    {diff.files.map((f) => (
                      <li key={f.path}>
                        <span className={`notes-wt-status status-${f.status}`}>{f.status[0]?.toUpperCase()}</span>
                        <span className="notes-wt-filepath">
                          {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                        </span>
                        {!f.isBinary && (
                          <span className="diff-stat">
                            <span className="add">+{f.additions}</span>{' '}
                            <span className="remove">-{f.deletions}</span>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {diff.patch.trim().length > 0 && (
              <div className="notes-worktree-patch-wrap">
                <div className="notes-worktree-patch-head">
                  <span>Unified diff</span>
                  {diff.truncated && <span className="notes-dialog-muted">(truncated at 512 KB)</span>}
                </div>
                <pre className="notes-worktree-patch diff">
                  {diff.patch.split('\n').map((line, idx) => {
                    const cls = line.startsWith('+') && !line.startsWith('+++')
                      ? 'add'
                      : line.startsWith('-') && !line.startsWith('---')
                        ? 'remove'
                        : line.startsWith('@@')
                          ? 'hunk'
                          : 'ctx';
                    return (
                      <div key={idx} className={`diff-line ${cls}`}>
                        {line || ' '}
                      </div>
                    );
                  })}
                </pre>
              </div>
            )}
          </div>
        )}

        <div className="notes-dialog-footer">
          <label className="notes-checkbox">
            <input
              type="checkbox"
              checked={removeWorktree}
              onChange={(e) => setRemoveWorktree(e.target.checked)}
              disabled={merging}
            />
            <span>Remove worktree &amp; local branch after merge</span>
          </label>
          <span className="spacer" />
          <button type="button" className="notes-btn" onClick={onClose} disabled={merging}>
            Cancel
          </button>
          <button
            type="button"
            className="notes-btn primary"
            disabled={!canMerge}
            onClick={() => void handleMerge()}
          >
            {merging ? 'Merging…' : `Merge into ${diff?.mainBranch ?? 'main'} & sync`}
          </button>
        </div>
      </div>
    </div>
  );
}
