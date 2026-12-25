import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BrowseEntry, NoteVaultInfo } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  computeDerivedVaultFolder,
  joinVaultPath,
  splitVaultPath,
  trimTrailingSlashes,
} from '../notes/vault-path.js';
import { Icon } from './Icon.js';

type Mode = 'new' | 'clone';

interface Props {
  onClose: () => void;
  onCreated: (vault: NoteVaultInfo) => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-188 (Notes 1): Create a Notes vault either by creating a new git-backed
 * folder (`mkdir` + `git init`) or by cloning an existing git remote (using the
 * server user's existing SSH key or credential helper — no new secrets are stored).
 *
 * Vaults default to `<notesVaultsDir>/<slug>` (configured in Settings → Notes),
 * shown as a compact path summary with an optional single `Vault folder`
 * override + host directory browser.
 */
export function CreateVaultDialog({ onClose, onCreated, onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const [mode, setMode] = useState<Mode>('new');
  const [name, setName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [defaultVaultsDir, setDefaultVaultsDir] = useState('');
  const [editingLocation, setEditingLocation] = useState(false);
  /** Non-null when the user chose a different parent folder via Browse. */
  const [parentOverride, setParentOverride] = useState<string | null>(null);
  /** Non-null when the user manually typed/edited the full `Vault folder` path. */
  const [customVaultPath, setCustomVaultPath] = useState<string | null>(null);
  const [saveAsDefault, setSaveAsDefault] = useState(false);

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
      .getSettings()
      .then((res) => {
        if (!cancelled) {
          setDefaultVaultsDir(res.settings.notesVaultsDir);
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

  const derivedFolder = computeDerivedVaultFolder(mode, name, remoteUrl);
  const baseParent = parentOverride ?? defaultVaultsDir;
  const placeholderSlug = mode === 'new' ? 'my-vault' : 'repo-name';
  const computedFullPath = derivedFolder
    ? joinVaultPath(baseParent, derivedFolder)
    : baseParent
      ? `${trimTrailingSlashes(baseParent)}/`
      : '';
  const displayedPath = customVaultPath ?? computedFullPath;

  const parsedCustom = customVaultPath !== null ? splitVaultPath(customVaultPath) : null;
  const effectiveParent =
    customVaultPath !== null
      ? (parsedCustom?.parentDir ?? trimTrailingSlashes(customVaultPath))
      : baseParent;
  const isCustomized = customVaultPath !== null || parentOverride !== null;
  const parentDiffersFromDefault =
    Boolean(effectiveParent) &&
    Boolean(defaultVaultsDir) &&
    trimTrailingSlashes(effectiveParent) !== trimTrailingSlashes(defaultVaultsDir);

  const loadBrowse = async (dir?: string, fallbackToHome = false): Promise<void> => {
    setBrowseLoading(true);
    try {
      const res = await api.browse(dir);
      setBrowsePath(res.path);
      setBrowseParent(res.parent);
      setBrowseEntries(res.entries);
    } catch (err) {
      if (fallbackToHome && dir && err instanceof ApiError && err.status === 404) {
        try {
          const res = await api.browse(undefined);
          setBrowsePath(res.path);
          setBrowseParent(res.parent);
          setBrowseEntries(res.entries);
          return;
        } catch (fallbackErr) {
          onApiError(fallbackErr);
          setError(fallbackErr instanceof ApiError ? fallbackErr.message : 'Could not browse host directories.');
          return;
        }
      }
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not browse host directories.');
    } finally {
      setBrowseLoading(false);
    }
  };

  const openBrowser = (): void => {
    setError(null);
    setBrowsing(true);
    const startDir = effectiveParent.trim() || undefined;
    void loadBrowse(startDir, true);
  };

  const resetToDefaultLocation = (): void => {
    setParentOverride(null);
    setCustomVaultPath(null);
    setSaveAsDefault(false);
    setBrowsing(false);
    setError(null);
  };

  const handleUseBrowsedFolder = (pickedDir: string): void => {
    setParentOverride(pickedDir);
    if (customVaultPath !== null) {
      const existingFolder = splitVaultPath(customVaultPath)?.folderName ?? derivedFolder;
      setCustomVaultPath(existingFolder ? joinVaultPath(pickedDir, existingFolder) : null);
    }
    setBrowsing(false);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);

    let parentDir: string | undefined;
    let folderName: string | undefined;

    if (customVaultPath !== null) {
      const parts = splitVaultPath(customVaultPath);
      if (!parts) {
        setError('Enter a full vault folder path (e.g. /path/to/my-vault).');
        return;
      }
      parentDir = parts.parentDir;
      folderName = parts.folderName;
    } else if (parentOverride !== null) {
      const trimmedOverride = parentOverride.trim();
      if (!trimmedOverride) {
        setError('Choose a vault folder location.');
        return;
      }
      parentDir = trimmedOverride;
    }

    setSubmitting(true);
    try {
      const vault =
        mode === 'new'
          ? await api.createVault({
              mode: 'new',
              name: name.trim(),
              ...(parentDir ? { parentDir } : {}),
              ...(folderName ? { folderName } : {}),
            })
          : await api.createVault({
              mode: 'clone',
              remoteUrl: remoteUrl.trim(),
              ...(parentDir ? { parentDir } : {}),
              ...(folderName ? { folderName } : {}),
              ...(name.trim() ? { name: name.trim() } : {}),
            });
      if (saveAsDefault && parentDir && parentDiffersFromDefault) {
        await api.updateSettings({ notesVaultsDir: parentDir }).catch(() => undefined);
      }
      onCreated(vault);
      onClose();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create vault.');
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit =
    !submitting &&
    (mode === 'new' ? name.trim().length > 0 : remoteUrl.trim().length > 0) &&
    (customVaultPath === null || customVaultPath.trim().length > 0);

  const dialog = (
    <div className="dialog-backdrop" role="presentation">
      <div
        className="dialog notes-create-dialog"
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
            </>
          )}

          {!editingLocation ? (
            <div className="notes-location-summary">
              <div className="notes-location-summary-head">
                <span className="notes-location-summary-label">Vault folder</span>
                <button
                  type="button"
                  className="notes-link-btn"
                  onClick={() => setEditingLocation(true)}
                  disabled={submitting}
                >
                  Change
                </button>
              </div>
              <div
                className="notes-location-summary-path"
                title={
                  customVaultPath ??
                  (baseParent ? joinVaultPath(baseParent, derivedFolder || placeholderSlug) : '')
                }
              >
                {customVaultPath !== null ? (
                  <span>{customVaultPath}</span>
                ) : baseParent ? (
                  <>
                    <span>{trimTrailingSlashes(baseParent)}/</span>
                    <span className={derivedFolder ? 'notes-location-slug' : 'notes-location-placeholder'}>
                      {derivedFolder || placeholderSlug}
                    </span>
                  </>
                ) : (
                  <span className="notes-location-placeholder">Default vaults folder…</span>
                )}
              </div>
              {saveAsDefault && parentDiffersFromDefault && (
                <span className="notes-location-default-note">
                  Will also save {trimTrailingSlashes(effectiveParent)} as default vaults folder
                </span>
              )}
            </div>
          ) : (
            <div className="notes-field">
              <div className="notes-field-head">
                <label htmlFor="notes-vault-folder-input">Vault folder</label>
                <div className="notes-field-head-actions">
                  {isCustomized && (
                    <button
                      type="button"
                      className="notes-link-btn"
                      onClick={resetToDefaultLocation}
                      disabled={submitting}
                    >
                      Use default
                    </button>
                  )}
                  <button
                    type="button"
                    className="notes-link-btn"
                    onClick={() => {
                      setEditingLocation(false);
                      setBrowsing(false);
                    }}
                    disabled={submitting}
                  >
                    Done
                  </button>
                </div>
              </div>
              <div className="notes-parent-row">
                <input
                  id="notes-vault-folder-input"
                  type="text"
                  className="mono"
                  value={displayedPath}
                  onChange={(e) => setCustomVaultPath(e.target.value)}
                  placeholder={
                    defaultVaultsDir
                      ? joinVaultPath(defaultVaultsDir, placeholderSlug)
                      : `~/Notes/${placeholderSlug}`
                  }
                  spellCheck={false}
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
              {parentDiffersFromDefault && (
                <label className="notes-default-toggle">
                  <input
                    type="checkbox"
                    checked={saveAsDefault}
                    onChange={(e) => setSaveAsDefault(e.target.checked)}
                    disabled={submitting}
                  />
                  <span>
                    Save <code className="mono">{trimTrailingSlashes(effectiveParent)}</code> as default vaults folder
                  </span>
                </label>
              )}
            </div>
          )}

          {editingLocation && browsing && (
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
                    onClick={() => handleUseBrowsedFolder(browsePath)}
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
            <button type="submit" className="primary" disabled={!canSubmit}>
              {submitting ? (mode === 'clone' ? 'Cloning…' : 'Creating…') : mode === 'clone' ? 'Clone vault' : 'Create vault'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(dialog, document.body)
    : dialog;
}
