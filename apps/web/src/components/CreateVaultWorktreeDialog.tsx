import { useEffect, useRef, useState } from 'react';
import type { VaultWorktreeInfo } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

interface Props {
  vaultId: string;
  vaultName: string;
  onCreated: (worktree: VaultWorktreeInfo, openCodingChat: boolean) => void;
  onClose: () => void;
  onApiError: (error: unknown) => void;
}

function defaultBranchSuggestion(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `reorg/${y}-${m}-${d}`;
}

/**
 * PA-190 (Notes 3): Opt-in dialog to spin up a linked `.worktrees/<branch>`
 * checkout for large vault reorganizations ("reorganize my vault").
 */
export function CreateVaultWorktreeDialog({
  vaultId,
  vaultName,
  onCreated,
  onClose,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const [branchName, setBranchName] = useState(defaultBranchSuggestion);
  const [openChat, setOpenChat] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !creating) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, creating]);

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const trimmed = branchName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setError(null);
    try {
      const wt = await api.createVaultWorktree(vaultId, { branchName: trimmed });
      onCreated(wt, openChat);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create worktree.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="sheet-backdrop" onClick={() => !creating && onClose()} role="presentation">
      <div
        className="sheet worktree-dialog"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Create reorganization worktree"
      >
        <div className="notes-dialog-header">
          <div className="sheet-title">Reorganize {vaultName} in a worktree</div>
          <button
            type="button"
            className="round-btn plain"
            onClick={onClose}
            disabled={creating}
            aria-label="Close"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <p className="transport-hint">
          Creates an isolated checkout under <code>.worktrees/</code> for big changes (like
          reorganizing folders or rewriting links). The git sync loop{' '}
          <strong>never pushes this branch</strong> until you review its diff and merge it back into
          the main branch.
        </p>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="field">
            <label htmlFor="vault-wt-branch">Worktree branch name</label>
            <input
              id="vault-wt-branch"
              ref={inputRef}
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="reorg/2026-11-29"
              disabled={creating}
            />
          </div>

          <label className="notes-checkbox" style={{ marginTop: 10 }}>
            <input
              type="checkbox"
              checked={openChat}
              onChange={(e) => setOpenChat(e.target.checked)}
              disabled={creating}
            />
            <span>Open a new coding agent chat in this worktree</span>
          </label>

          <div className="dialog-actions">
            <button type="button" onClick={onClose} disabled={creating}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!branchName.trim() || creating}
            >
              {creating ? 'Creating…' : 'Create worktree'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
