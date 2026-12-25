import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { nativeBridge } from '../native-bridge.js';
import {
  isInkNotebookPath,
  stripInkNotebookExtension,
  type DocFileEntry,
} from '@pocketagent/protocol';
import { Icon } from './Icon.js';

export interface InkLibraryDrawerProps {
  open: boolean;
  vaultName: string;
  vaultPath?: string;
  entries: readonly DocFileEntry[];
  selectedPath: string | null;
  onClose: () => void;
  onSelectNotebook: (path: string) => void;
  onNewNotebook: () => void;
  onImportPdf: () => void;
  renderAllVaultFiles: () => ReactNode;
}

/**
 * PA-303: Slide-over Notebook & Vault Library Drawer for GoodNotes-style Ink
 * Breakout mode. Defaults to `.ink.md` notebooks with quick search and
 * `+ New Notebook` / `Import PDF` actions, plus an "All vault files" toggle
 * for accessing any Markdown note or folder without a permanent competing left
 * sidebar.
 */
export function InkLibraryDrawer({
  open,
  vaultName,
  vaultPath,
  entries,
  selectedPath,
  onClose,
  onSelectNotebook,
  onNewNotebook,
  onImportPdf,
  renderAllVaultFiles,
}: InkLibraryDrawerProps): JSX.Element | null {
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || showAllFiles) return;
    // Defer focus slightly so slide-in layout settles without scroll jump.
    const id = window.setTimeout(() => searchRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, showAllFiles]);

  const notebooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries
      .filter((entry) => !entry.isDir && isInkNotebookPath(entry.path))
      .filter((entry) => {
        if (!q) return true;
        const name = stripInkNotebookExtension(entry.name).toLowerCase();
        return name.includes(q) || entry.path.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
        return a.path.localeCompare(b.path);
      });
  }, [entries, query]);

  if (!open) return null;

  return (
    <div
      className="ink-library-drawer-backdrop"
      data-testid="ink-library-drawer-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <aside
        className="ink-library-drawer"
        data-testid="ink-library-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${vaultName} notebook library`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ink-library-drawer-head">
          <div className="ink-library-drawer-title" title={vaultPath}>
            <Icon name="book" size={16} />
            <strong>{vaultName}</strong>
          </div>
          <button
            type="button"
            className="round-btn plain"
            data-testid="ink-library-drawer-close"
            onClick={onClose}
            aria-label="Close library"
          >
            <Icon name="close" size={17} />
          </button>
        </div>

        <div className="ink-library-drawer-actions">
          <button
            type="button"
            className="notes-btn small primary"
            data-testid="ink-library-new-notebook-btn"
            onClick={() => {
              onClose();
              onNewNotebook();
            }}
          >
            <Icon name="plus" size={14} />
            <span>New Notebook</span>
          </button>
          <button
            type="button"
            className="notes-btn small"
            data-testid="ink-library-import-pdf-btn"
            onClick={() => {
              onClose();
              onImportPdf();
            }}
          >
            <Icon name="upload" size={14} />
            <span>Import PDF</span>
          </button>
        </div>

        <div className="ink-library-drawer-scope" role="tablist" aria-label="Library view">
          <button
            type="button"
            role="tab"
            aria-selected={!showAllFiles}
            className={`ink-library-scope-tab${!showAllFiles ? ' active' : ''}`}
            data-testid="ink-library-notebooks-toggle"
            onClick={() => {
              if (showAllFiles) nativeBridge.haptic('selection');
              setShowAllFiles(false);
            }}
          >
            Notebooks
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={showAllFiles}
            className={`ink-library-scope-tab${showAllFiles ? ' active' : ''}`}
            data-testid="ink-library-all-files-toggle"
            onClick={() => {
              if (!showAllFiles) nativeBridge.haptic('selection');
              setShowAllFiles(true);
            }}
          >
            All vault files
          </button>
        </div>

        {!showAllFiles ? (
          <div className="ink-library-notebooks-pane">
            <div className="ink-library-search-wrap">
              <Icon name="search" size={14} className="ink-library-search-icon" />
              <input
                ref={searchRef}
                type="search"
                className="ink-library-search-input"
                data-testid="ink-library-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter notebooks…"
                aria-label="Filter notebooks"
              />
            </div>

            {notebooks.length === 0 ? (
              <div className="ink-library-empty" data-testid="ink-library-empty">
                <Icon name="notebook" size={24} />
                <p>
                  {query.trim()
                    ? 'No notebooks match your filter.'
                    : 'No ink notebooks in this vault yet.'}
                </p>
                {!query.trim() && (
                  <button
                    type="button"
                    className="notes-btn small primary"
                    onClick={() => {
                      onClose();
                      onNewNotebook();
                    }}
                  >
                    Create your first notebook
                  </button>
                )}
              </div>
            ) : (
              <ul className="ink-library-list" data-testid="ink-library-notebook-list">
                {notebooks.map((entry) => {
                  const isActive = entry.path === selectedPath;
                  const title = stripInkNotebookExtension(entry.name);
                  const folder = entry.path.includes('/')
                    ? entry.path.slice(0, entry.path.lastIndexOf('/'))
                    : '';
                  return (
                    <li key={entry.path}>
                      <button
                        type="button"
                        className={`ink-library-item${isActive ? ' active' : ''}`}
                        data-testid="ink-library-notebook-item"
                        data-note-path={entry.path}
                        aria-current={isActive ? 'page' : undefined}
                        onClick={() => {
                          onSelectNotebook(entry.path);
                          onClose();
                        }}
                      >
                        <Icon name="notebook" size={16} className="ink-library-item-icon" />
                        <span className="ink-library-item-meta">
                          <span className="ink-library-item-title">{title}</span>
                          {folder && <span className="ink-library-item-folder">{folder}</span>}
                        </span>
                        <span className="ink-library-item-badges">
                          {entry.pinned && (
                            <Icon name="pin" size={12} className="ink-library-item-badge" />
                          )}
                          {entry.starred && (
                            <Icon name="star" size={12} className="ink-library-item-badge" />
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : (
          <div className="ink-library-all-files" data-testid="ink-library-all-files">
            {renderAllVaultFiles()}
          </div>
        )}
      </aside>
    </div>
  );
}
