import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  DocFileEntry,
  DocTrashEntry,
  DocWorkspaceTruncationReason,
  NoteRenamePreviewResponse,
  ObsidianVaultConfig,
} from '@pocketagent/protocol';
import {
  baseNameOf,
  isImagePath,
  isMarkdownPath,
  parentDirOf,
  resolveAttachmentDir,
  resolveNewNotePath,
  stripMarkdownExtension,
} from '../notes/wikilink-resolver.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from './Icon.js';

interface TreeNode {
  path: string;
  name: string;
  isDir: boolean;
  entry: DocFileEntry;
  children: TreeNode[];
}

function buildTree(entries: readonly DocFileEntry[]): TreeNode[] {
  const byPath = new Map<string, TreeNode>();
  const roots: TreeNode[] = [];

  // Ensure every entry has a node (folders first, then files).
  const sorted = [...entries].sort((a, b) => {
    const aDepth = a.path.split('/').length;
    const bDepth = b.path.split('/').length;
    if (aDepth !== bDepth) return aDepth - bDepth;
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of sorted) {
    // Belt-and-suspenders: server never returns `.obsidian`, but never show it here either.
    if (entry.path.split('/').some((seg) => seg.toLowerCase() === '.obsidian')) continue;
    const node: TreeNode = {
      path: entry.path,
      name: entry.name,
      isDir: entry.isDir,
      entry,
      children: [],
    };
    byPath.set(entry.path, node);
    const parent = parentDirOf(entry.path);
    const parentNode = parent ? byPath.get(parent) : undefined;
    if (parentNode) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortChildren = (nodes: TreeNode[]): void => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) sortChildren(n.children);
  };
  sortChildren(roots);
  return roots;
}

type ModalAction =
  | { kind: 'new-note'; folder: string }
  | { kind: 'new-folder'; folder: string }
  | { kind: 'rename'; entry: DocFileEntry }
  | { kind: 'move'; entry: DocFileEntry };

export interface ContextMenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  openUpward: boolean;
}

const CONTEXT_MENU_WIDTH = 188;
const CONTEXT_MENU_MARGIN = 8;

/**
 * PA-201: Computes fixed viewport coordinates for a portaled tree context menu
 * so it is never clipped by a sidebar scroll container or viewport edge.
 * Flips upward when there is not enough room below the trigger button.
 */
export function computeContextMenuPosition(
  triggerRect: { top: number; bottom: number; right: number },
  viewport: { width: number; height: number },
  estimatedHeight: number,
  menuWidth = CONTEXT_MENU_WIDTH,
): ContextMenuPosition {
  const maxLeft = Math.max(CONTEXT_MENU_MARGIN, viewport.width - menuWidth - CONTEXT_MENU_MARGIN);
  const left = Math.round(
    Math.max(CONTEXT_MENU_MARGIN, Math.min(triggerRect.right - menuWidth, maxLeft)),
  );
  const spaceBelow = viewport.height - triggerRect.bottom - CONTEXT_MENU_MARGIN;
  const spaceAbove = triggerRect.top - CONTEXT_MENU_MARGIN;
  const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
  if (openUpward) {
    return {
      left,
      bottom: Math.round(Math.max(CONTEXT_MENU_MARGIN, viewport.height - triggerRect.top + 4)),
      openUpward: true,
    };
  }
  return {
    left,
    top: Math.round(Math.max(CONTEXT_MENU_MARGIN, triggerRect.bottom + 4)),
    openUpward: false,
  };
}

export interface VaultFileTreeHandle {
  openNewNote: (folder?: string) => void;
  openNewFolder: (folder?: string) => void;
  triggerUpload: () => void;
}

interface OpenMenuState {
  node: TreeNode;
  pos: ContextMenuPosition;
}

interface Props {
  entries: readonly DocFileEntry[];
  obsidianConfig: ObsidianVaultConfig;
  selectedPath: string | null;
  trashEntries: readonly DocTrashEntry[];
  trashOpen: boolean;
  /** PA-201: Frameless embedded mode for the desktop left sidebar (hides duplicate outer toolbar). */
  embedded?: boolean;
  /** PA-201: In embedded mode, controls whether the inline filter input is shown. */
  showFilter?: boolean;
  /** PA-201: Optional external filter callback when the user clears or closes the embedded filter. */
  onCloseFilter?: () => void;
  /** PA-193: Active tag filter selected from Tags view or a note's `#tag`. */
  activeTag?: string | null;
  tagMatchingPaths?: ReadonlySet<string> | null;
  onClearTagFilter?: () => void;
  /** True when the vault tree walk was incomplete (entry cap, depth cap, or unreadable subfolder). */
  truncated?: boolean;
  truncationReason?: DocWorkspaceTruncationReason | null;
  maxEntries?: number | null;
  onToggleTrash: () => void;
  onSelectFile: (path: string) => void;
  onCreateNote: (relPath: string) => Promise<void>;
  onCreateFolder: (relPath: string) => Promise<void>;
  onPreviewRename: (fromPath: string, toPath: string) => Promise<NoteRenamePreviewResponse>;
  onRenameEntry: (fromPath: string, toPath: string, updateLinks: boolean) => Promise<void>;
  onDeleteEntry: (path: string) => Promise<void>;
  onRestoreTrash: (versionId: string) => Promise<void>;
  onUploadAttachment: (file: File, dir: string) => Promise<void>;
}

export const VaultFileTree = forwardRef<VaultFileTreeHandle, Props>(function VaultFileTree(
  {
    entries,
    obsidianConfig,
    selectedPath,
    trashEntries,
    trashOpen,
    embedded = false,
    showFilter = false,
    onCloseFilter,
    activeTag = null,
    tagMatchingPaths = null,
    onClearTagFilter,
    truncated = false,
    truncationReason = null,
    maxEntries = null,
    onToggleTrash,
    onSelectFile,
    onCreateNote,
    onCreateFolder,
    onPreviewRename,
    onRenameEntry,
    onDeleteEntry,
    onRestoreTrash,
    onUploadAttachment,
  },
  ref,
): JSX.Element {
  const [filter, setFilter] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [openMenu, setOpenMenu] = useState<OpenMenuState | null>(null);
  const [modal, setModal] = useState<ModalAction | null>(null);
  const [inputVal, setInputVal] = useState('');
  const [moveDestDir, setMoveDestDir] = useState('');
  const [renamePreview, setRenamePreview] = useState<NoteRenamePreviewResponse | null>(null);
  const [updateLinksChecked, setUpdateLinksChecked] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState<DocFileEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (embedded && !showFilter && filter) {
      setFilter('');
    }
    if (embedded && showFilter) {
      filterInputRef.current?.focus();
    }
  }, [embedded, showFilter, filter]);

  useEffect(() => {
    if (!openMenu) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    const onScrollOrResize = (): void => {
      setOpenMenu(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [openMenu]);

  const tree = useMemo(() => buildTree(entries), [entries]);
  const allFolders = useMemo(
    () => entries.filter((e) => e.isDir).map((e) => e.path).sort((a, b) => a.localeCompare(b)),
    [entries],
  );

  const needle = filter.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (!needle && !activeTag) return null;
    return entries.filter((e) => {
      if (e.isDir) return false;
      if (activeTag && tagMatchingPaths && !tagMatchingPaths.has(e.path)) return false;
      if (needle && !e.path.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [entries, needle, activeTag, tagMatchingPaths]);

  const toggleDir = (dirPath: string): void => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const openModal = (action: ModalAction): void => {
    setOpenMenu(null);
    setModalError(null);
    setRenamePreview(null);
    setUpdateLinksChecked(true);
    setModal(action);
    if (action.kind === 'new-note') {
      setInputVal('');
    } else if (action.kind === 'new-folder') {
      setInputVal('');
    } else if (action.kind === 'rename') {
      setInputVal(action.entry.name);
    } else if (action.kind === 'move') {
      setMoveDestDir(parentDirOf(action.entry.path));
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      openNewNote: (folder = '') => openModal({ kind: 'new-note', folder }),
      openNewFolder: (folder = '') => openModal({ kind: 'new-folder', folder }),
      triggerUpload: () => uploadInputRef.current?.click(),
    }),
    [],
  );

  const openNodeMenu = (node: TreeNode, buttonEl: HTMLButtonElement): void => {
    if (openMenu?.node.path === node.path) {
      setOpenMenu(null);
      return;
    }
    const rect = buttonEl.getBoundingClientRect();
    const estimatedHeight = node.isDir ? 216 : 136;
    const pos = computeContextMenuPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      estimatedHeight,
    );
    setOpenMenu({ node, pos });
  };

  const handleModalSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!modal) return;
    setBusy(true);
    setModalError(null);
    try {
      if (modal.kind === 'new-note') {
        const raw = inputVal.trim();
        if (!raw) {
          setModalError('Note name is required.');
          return;
        }
        const relPath = modal.folder
          ? `${modal.folder}/${/\.(md|markdown)$/i.test(raw) ? raw : `${raw}.md`}`
          : resolveNewNotePath(raw, obsidianConfig, selectedPath);
        await onCreateNote(relPath);
        setModal(null);
      } else if (modal.kind === 'new-folder') {
        const raw = inputVal.trim().replace(/^\/+|\/+$/g, '');
        if (!raw) {
          setModalError('Folder name is required.');
          return;
        }
        const relPath = modal.folder ? `${modal.folder}/${raw}` : raw;
        await onCreateFolder(relPath);
        setModal(null);
      } else if (modal.kind === 'rename' || modal.kind === 'move') {
        // Step 2: user confirmed after seeing affected-note count.
        if (renamePreview) {
          await onRenameEntry(renamePreview.fromPath, renamePreview.toPath, updateLinksChecked);
          setRenamePreview(null);
          setModal(null);
          return;
        }

        // Step 1: compute target path and preview affected links.
        let toPath: string;
        if (modal.kind === 'rename') {
          const nextName = inputVal.trim();
          if (!nextName || nextName.includes('/') || nextName.includes('\\')) {
            setModalError('Enter a valid name without slashes.');
            return;
          }
          const parent = parentDirOf(modal.entry.path);
          toPath = parent ? `${parent}/${nextName}` : nextName;
        } else {
          const name = baseNameOf(modal.entry.path);
          toPath = moveDestDir ? `${moveDestDir}/${name}` : name;
        }

        if (toPath === modal.entry.path) {
          setModal(null);
          return;
        }

        const preview = await onPreviewRename(modal.entry.path, toPath);
        if (preview.affectedNoteCount > 0) {
          setRenamePreview(preview);
          setUpdateLinksChecked(true);
          return;
        }
        await onRenameEntry(preview.fromPath, preview.toPath, true);
        setModal(null);
      }
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Operation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const targetDir = resolveAttachmentDir(obsidianConfig, selectedPath);
    await onUploadAttachment(file, targetDir);
  };

  const renderNode = (node: TreeNode, depth: number): JSX.Element => {
    const isCollapsed = collapsedDirs.has(node.path);
    const isSelected = selectedPath === node.path;
    const isMd = !node.isDir && isMarkdownPath(node.path);
    const isImg = !node.isDir && isImagePath(node.path);
    const label = isMd ? stripMarkdownExtension(node.name) : node.name;

    return (
      <div key={node.path} className="vault-tree-branch">
        <div
          className={`vault-tree-row${isSelected ? ' active' : ''}`}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
        >
          <button
            type="button"
            className="vault-tree-item-btn"
            onClick={() => (node.isDir ? toggleDir(node.path) : onSelectFile(node.path))}
            title={node.path}
          >
            {node.isDir ? (
              <>
                <Icon name="chevron-down" size={14} className={`project-caret${isCollapsed ? ' closed' : ''}`} />
                <Icon name="folder" size={15} className="vault-tree-icon" />
              </>
            ) : (
              <Icon name={isMd ? 'file' : isImg ? 'attach' : 'file'} size={15} className="vault-tree-icon" />
            )}
            <span className="vault-tree-label">{label}</span>
            {!node.isDir && !isMd && (
              <span className="vault-tree-ext-badge">{node.name.split('.').pop()?.toLowerCase()}</span>
            )}
          </button>

          <button
            type="button"
            className={`vault-tree-more${openMenu?.node.path === node.path ? ' open' : ''}`}
            onClick={(e) => openNodeMenu(node, e.currentTarget)}
            aria-label={`Actions for ${node.name}`}
            aria-expanded={openMenu?.node.path === node.path}
          >
            <Icon name="ellipsis" size={14} />
          </button>
        </div>

        {node.isDir && !isCollapsed && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  const menuPortal =
    openMenu && portalTarget
      ? createPortal(
          <>
            <div
              className="menu-backdrop vault-portal-backdrop"
              onClick={() => setOpenMenu(null)}
              role="presentation"
            />
            <div
              className="menu project-menu vault-tree-portal-menu"
              role="menu"
              style={{
                left: `${openMenu.pos.left}px`,
                ...(openMenu.pos.openUpward
                  ? { bottom: `${openMenu.pos.bottom}px`, top: 'auto' }
                  : { top: `${openMenu.pos.top}px`, bottom: 'auto' }),
              }}
            >
              {openMenu.node.isDir && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openModal({ kind: 'new-note', folder: openMenu.node.path })}
                  >
                    New note here
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openModal({ kind: 'new-folder', folder: openMenu.node.path })}
                  >
                    New subfolder
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => openModal({ kind: 'rename', entry: openMenu.node.entry })}
              >
                Rename…
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => openModal({ kind: 'move', entry: openMenu.node.entry })}
              >
                Move…
              </button>
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  const target = openMenu.node.entry;
                  setOpenMenu(null);
                  setConfirmDelete(target);
                }}
              >
                Delete
              </button>
            </div>
          </>,
          portalTarget,
        )
      : null;

  return (
    <div className={`vault-tree${embedded ? ' vault-tree--embedded' : ''}`}>
      <input
        ref={uploadInputRef}
        type="file"
        className="visually-hidden"
        onChange={(e) => void handleUploadChange(e)}
      />

      {!embedded && (
        <div className="vault-tree-toolbar">
          <button
            type="button"
            className="notes-btn small"
            onClick={() => openModal({ kind: 'new-note', folder: '' })}
            title="New note"
          >
            <Icon name="plus" size={14} />
            <span>Note</span>
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => openModal({ kind: 'new-folder', folder: '' })}
            title="New folder"
          >
            <Icon name="folder" size={14} />
            <span>Folder</span>
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => uploadInputRef.current?.click()}
            title="Upload attachment"
            aria-label="Upload attachment"
          >
            <Icon name="upload" size={14} />
          </button>
          <span className="spacer" />
          <button
            type="button"
            className={`notes-btn small${trashOpen ? ' active' : ''}`}
            onClick={onToggleTrash}
            title="Trash (restorable deleted files)"
            aria-pressed={trashOpen}
          >
            <Icon name="trash" size={14} />
            {trashEntries.length > 0 && <span>{trashEntries.length}</span>}
          </button>
        </div>
      )}

      {(!embedded || showFilter) && (
        <div className="vault-tree-filter">
          <input
            ref={filterInputRef}
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && embedded) {
                setFilter('');
                onCloseFilter?.();
              }
            }}
            placeholder="Filter files…"
            aria-label="Filter vault files"
          />
        </div>
      )}

      {truncated && (
        <div className="vault-truncated-banner" role="status">
          {truncationReason === 'max_depth'
            ? 'Some deeply nested folders were omitted — vault exceeds maximum folder depth.'
            : truncationReason === 'read_error'
              ? 'Some folders could not be read due to permissions or I/O errors — tree listing is incomplete.'
              : `Showing first ${maxEntries ? maxEntries.toLocaleString() : entries.length.toLocaleString()} items — vault exceeds display limit.`}
        </div>
      )}

      {activeTag && (
        <div className="vault-active-tag-bar">
          <span>
            Tag <strong>#{activeTag}</strong>
            {filteredEntries ? ` (${filteredEntries.length})` : ''}
          </span>
          {onClearTagFilter && (
            <button type="button" className="notes-link-btn" onClick={onClearTagFilter}>
              Clear
            </button>
          )}
        </div>
      )}

      {trashOpen ? (
        <div className="vault-trash-list">
          <div className="vault-trash-head">
            <strong>Trash</strong>
            <button type="button" className="notes-link-btn" onClick={onToggleTrash}>
              Back to files
            </button>
          </div>
          {trashEntries.length === 0 ? (
            <div className="project-empty">Trash is empty.</div>
          ) : (
            trashEntries.map((item) => (
              <div key={item.versionId} className="vault-trash-item">
                <div className="vault-trash-meta">
                  <span className="vault-trash-path" title={item.relPath}>
                    {item.relPath}
                  </span>
                  <span className="vault-trash-detail">
                    Deleted by {item.actor}
                  </span>
                </div>
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => void onRestoreTrash(item.versionId)}
                >
                  Restore
                </button>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="vault-tree-scroll" role="tree" aria-label="Vault files">
          {filteredEntries ? (
            filteredEntries.length === 0 ? (
              <div className="project-empty">No matching files.</div>
            ) : (
              filteredEntries.map((entry) => {
                const isMd = isMarkdownPath(entry.path);
                const syntheticNode: TreeNode = {
                  path: entry.path,
                  name: entry.name,
                  isDir: entry.isDir,
                  entry,
                  children: [],
                };
                return (
                  <div
                    key={entry.path}
                    className={`vault-tree-row${selectedPath === entry.path ? ' active' : ''}`}
                    style={{ paddingLeft: '10px' }}
                  >
                    <button
                      type="button"
                      className="vault-tree-item-btn"
                      onClick={() => onSelectFile(entry.path)}
                      title={entry.path}
                    >
                      <Icon name={isMd ? 'file' : 'attach'} size={15} className="vault-tree-icon" />
                      <span className="vault-tree-label">{entry.path}</span>
                    </button>
                    <button
                      type="button"
                      className={`vault-tree-more${openMenu?.node.path === entry.path ? ' open' : ''}`}
                      onClick={(e) => openNodeMenu(syntheticNode, e.currentTarget)}
                      aria-label={`Actions for ${entry.name}`}
                      aria-expanded={openMenu?.node.path === entry.path}
                    >
                      <Icon name="ellipsis" size={14} />
                    </button>
                  </div>
                );
              })
            )
          ) : tree.length === 0 ? (
            <div className="project-empty">This vault has no notes yet.</div>
          ) : (
            tree.map((node) => renderNode(node, 0))
          )}
        </div>
      )}

      {menuPortal}

      {modal &&
        (portalTarget
          ? createPortal(
              <div className="dialog-backdrop" role="presentation">
                <div
                  className="dialog notes-small-dialog"
                  role="dialog"
                  aria-modal="true"
                  aria-label={
                    modal.kind === 'new-note'
                      ? 'New note'
                      : modal.kind === 'new-folder'
                        ? 'New folder'
                        : modal.kind === 'rename'
                          ? 'Rename'
                          : 'Move'
                  }
                >
            <h2>
              {modal.kind === 'new-note'
                ? 'New note'
                : modal.kind === 'new-folder'
                  ? 'New folder'
                  : modal.kind === 'rename'
                    ? `Rename ${modal.entry.name}`
                    : `Move ${modal.entry.name}`}
            </h2>
            {modalError && (
              <div className="error-box" role="alert">
                {modalError}
              </div>
            )}
            <form onSubmit={(e) => void handleModalSubmit(e)} className="notes-create-form">
              {renamePreview ? (
                <div className="notes-rename-preview">
                  <p className="notes-rename-preview-summary">
                    <strong>
                      Update {renamePreview.totalLinkUpdates}{' '}
                      {renamePreview.totalLinkUpdates === 1 ? 'link' : 'links'} across{' '}
                      {renamePreview.affectedNoteCount}{' '}
                      {renamePreview.affectedNoteCount === 1 ? 'note' : 'notes'}?
                    </strong>
                  </p>
                  <p className="notes-rename-preview-meta">
                    <code>{renamePreview.fromPath}</code> → <code>{renamePreview.toPath}</code> ·
                    preserves each link&apos;s syntax · single undoable change
                  </p>
                  <ul className="notes-rename-affected-list">
                    {renamePreview.affectedNotes.map((n) => (
                      <li key={n.path} className="notes-rename-affected-item">
                        <div className="notes-rename-affected-head">
                          <span>{n.path}</span>
                          <span className="project-count">{n.linkCount}</span>
                        </div>
                        {n.samples.slice(0, 2).map((s, idx) => (
                          <div key={`${s.line}:${idx}`} className="notes-rename-sample">
                            <span className="notes-backlink-line-num">L{s.line}</span>
                            <code className="notes-rename-before">{s.before}</code>
                            <span>→</span>
                            <code className="notes-rename-after">{s.after}</code>
                          </div>
                        ))}
                      </li>
                    ))}
                  </ul>
                  <label className="notes-rename-checkbox">
                    <input
                      type="checkbox"
                      checked={updateLinksChecked}
                      onChange={(e) => setUpdateLinksChecked(e.target.checked)}
                      disabled={busy}
                    />
                    <span>Update links in affected notes (respects vault link style)</span>
                  </label>
                </div>
              ) : modal.kind === 'move' ? (
                <label className="notes-field">
                  <span>Destination folder</span>
                  <select
                    value={moveDestDir}
                    onChange={(e) => setMoveDestDir(e.target.value)}
                    disabled={busy}
                  >
                    <option value="">/ (Vault root)</option>
                    {allFolders
                      .filter(
                        (dir) =>
                          dir !== modal.entry.path && !dir.startsWith(`${modal.entry.path}/`),
                      )
                      .map((dir) => (
                        <option key={dir} value={dir}>
                          {dir}
                        </option>
                      ))}
                  </select>
                </label>
              ) : (
                <label className="notes-field">
                  <span>
                    {modal.kind === 'new-note'
                      ? 'Note title or path'
                      : modal.kind === 'new-folder'
                        ? 'Folder name'
                        : 'New name'}
                  </span>
                  <input
                    type="text"
                    value={inputVal}
                    onChange={(e) => setInputVal(e.target.value)}
                    placeholder={
                      modal.kind === 'new-note'
                        ? 'Meeting notes'
                        : modal.kind === 'new-folder'
                          ? 'Projects'
                          : ''
                    }
                    autoFocus
                    required
                    disabled={busy}
                  />
                </label>
              )}
              <div className="dialog-actions">
                {renamePreview ? (
                  <button
                    type="button"
                    onClick={() => setRenamePreview(null)}
                    disabled={busy}
                  >
                    Back
                  </button>
                ) : (
                  <button type="button" onClick={() => setModal(null)} disabled={busy}>
                    Cancel
                  </button>
                )}
                <button type="submit" className="primary" disabled={busy}>
                  {busy
                    ? 'Working…'
                    : renamePreview
                      ? updateLinksChecked
                        ? `${modal.kind === 'move' ? 'Move' : 'Rename'} & update links`
                        : `${modal.kind === 'move' ? 'Move' : 'Rename'} only`
                      : modal.kind === 'new-note'
                        ? 'Create'
                        : modal.kind === 'new-folder'
                          ? 'Create'
                          : modal.kind === 'rename'
                            ? 'Rename'
                            : 'Move'}
                </button>
              </div>
            </form>
                </div>
              </div>,
              portalTarget,
            )
          : null)}

      {confirmDelete &&
        (portalTarget
          ? createPortal(
              <ConfirmDialog
                title={`Delete "${confirmDelete.name}"?`}
                body="This moves the file(s) to the vault Trash (version store tombstone), where they can be restored."
                confirmLabel="Delete"
                danger
                onCancel={() => setConfirmDelete(null)}
                onConfirm={() => {
                  const target = confirmDelete;
                  setConfirmDelete(null);
                  void onDeleteEntry(target.path);
                }}
              />,
              portalTarget,
            )
          : null)}
    </div>
  );
});
