import { useEffect, useState } from 'react';
import type { BrowseEntry, NoteVaultInfo, WorkspaceEntry } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

type Mode = 'new' | 'clone';

interface Props {
  onClose: () => void;
  onCreated: (vault: NoteVaultInfo) => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-188 (Notes 1): Create a Notes vault either by creating a new git-backed
 * folder (`mkdir` + `git init`) under a chosen workspace root / host directory,
 * or by cloning an existing git remote (using the server user's existing SSH
 * key or credential helper — no new secrets are stored).
 */
export function CreateVaultDialog({ onClose, onCreated, onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const [mode, setMode] = useState<Mode>('new');
  const [name, setName] = useState('');
  const [folderName, setFolderName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [browsing, setBrowsing] = useState(false);
  const [browsePath, setBrowsePath] = useState<string>('');
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseEntries, setBrowseEntries] = useState<BrowseEntry[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listWorkspaces()
      .then((res) => {
        if (cancelled) return;
        setWorkspaces(res.workspaces);
        if (res.workspaces.length > 0 && !parentDir) {
          setParentDir(res.workspaces[0]!.path);
        }
      })
      .catch((err) => {
        if (!cancelled) onApiError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [api, onApiError]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loadBrowse = async (dir?: string): Promise<void> => {
    setBrowseLoading(true);
    try {
      const res = await api.browse(dir);
      setBrowsePath(res.path);
      setBrowseParent(res.parent);
      setBrowseEntries(res.entries);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not browse host directories.');
    } finally {
      setBrowseLoading(false);
    }
  };

  const openBrowser = (): void => {
    setBrowsing(true);
    void loadBrowse(parentDir || undefined);
  };

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    const trimmedParent = parentDir.trim();
    if (!trimmedParent) {
      setError('Choose a parent directory for the vault.');
      return;
    }

    setSubmitting(true);
    try {
      const vault =
        mode === 'new'
          ? await api.createVault({
              mode: 'new',
              name: name.trim(),
              parentDir: trimmedParent,
              ...(folderName.trim() ? { folderName: folderName.trim() } : {}),
            })
          : await api.createVault({
              mode: 'clone',
              remoteUrl: remoteUrl.trim(),
              parentDir: trimmedParent,
              ...(folderName.trim() ? { folderName: folderName.trim() } : {}),
              ...(name.trim() ? { name: name.trim() } : {}),
            });
      onCreated(vault);
      onClose();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create vault.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="dialog-backdrop" onClick={onClose} role="presentation">
      <div
        className="dialog notes-create-dialog"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Add Notes vault"
      >
        <h2>Add Notes vault</h2>

        <div className="mode-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'new'}
            className={mode === 'new' ? 'active' : ''}
            onClick={() => {
              setMode('new');
              setError(null);
            }}
          >
            New vault
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'clone'}
            className={mode === 'clone' ? 'active' : ''}
            onClick={() => {
              setMode('clone');
              setError(null);
            }}
          >
            Clone from git
          </button>
        </div>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="notes-create-form">
          {mode === 'new' ? (
            <>
              <label className="notes-field">
                <span>Vault name</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Personal Notes"
                  required
                  autoFocus
                  disabled={submitting}
                />
              </label>
              <label className="notes-field">
                <span>Folder name (optional)</span>
                <input
                  type="text"
                  value={folderName}
                  onChange={(e) => setFolderName(e.target.value)}
                  placeholder="Derived from vault name"
                  disabled={submitting}
                />
              </label>
            </>
          ) : (
            <>
              <label className="notes-field">
                <span>Git remote URL</span>
                <input
                  type="text"
                  value={remoteUrl}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                  placeholder="git@github.com:user/my-vault.git"
                  required
                  autoFocus
                  disabled={submitting}
                />
              </label>
              <p className="transport-hint">
                Clones using the server user&apos;s existing SSH key or git credential helper. No credentials are stored.
              </p>
              <label className="notes-field">
                <span>Vault label (optional)</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Inferred from repository name"
                  disabled={submitting}
                />
              </label>
              <label className="notes-field">
                <span>Folder name (optional)</span>
                <input
                  type="text"
                  value={folderName}
                  onChange={(e) => setFolderName(e.target.value)}
                  placeholder="Inferred from repository name"
                  disabled={submitting}
                />
              </label>
            </>
          )}

          <div className="notes-field">
            <span>Parent folder</span>
            {workspaces.length > 0 && (
              <select
                value={workspaces.some((w) => w.path === parentDir) ? parentDir : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') {
                    setParentDir(e.target.value);
                    setBrowsing(false);
                  } else {
                    openBrowser();
                  }
                }}
                aria-label="Choose workspace root"
                disabled={submitting}
              >
                {workspaces.map((w) => (
                  <option key={w.path} value={w.path}>
                    {w.path}
                  </option>
                ))}
                <option value="__custom__">Browse another directory…</option>
              </select>
            )}
            <div className="notes-parent-row">
              <input
                type="text"
                value={parentDir}
                onChange={(e) => setParentDir(e.target.value)}
                placeholder="/path/to/parent-folder"
                required
                disabled={submitting}
              />
              <button
                type="button"
                className="notes-btn"
                onClick={() => (browsing ? setBrowsing(false) : openBrowser())}
                disabled={submitting}
              >
                {browsing ? 'Hide' : 'Browse'}
              </button>
            </div>
          </div>

          {browsing && (
            <div className="notes-browse-box">
              <div className="notes-browse-head">
                <span className="notes-browse-path" title={browsePath}>
                  {browsePath || 'Loading…'}
                </span>
                {browseParent && (
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => void loadBrowse(browseParent)}
                    disabled={browseLoading}
                  >
                    Up
                  </button>
                )}
                {browsePath && (
                  <button
                    type="button"
                    className="notes-btn small primary"
                    onClick={() => {
                      setParentDir(browsePath);
                      setBrowsing(false);
                    }}
                  >
                    Use here
                  </button>
                )}
              </div>
              <div className="notes-browse-list">
                {browseLoading ? (
                  <div className="spinner">Loading…</div>
                ) : browseEntries.length === 0 ? (
                  <div className="project-empty">No subdirectories</div>
                ) : (
                  browseEntries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      className="notes-browse-item"
                      onClick={() => void loadBrowse(entry.path)}
                    >
                      <Icon name="folder" size={15} />
                      <span>{entry.name}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          <div className="dialog-actions">
            <button type="button" onClick={onClose} disabled={submitting}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary"
              disabled={submitting || !parentDir.trim() || (mode === 'new' ? !name.trim() : !remoteUrl.trim())}
            >
              {submitting ? (mode === 'clone' ? 'Cloning…' : 'Creating…') : mode === 'clone' ? 'Clone vault' : 'Create vault'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
