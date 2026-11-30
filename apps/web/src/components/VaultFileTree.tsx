import { useMemo, useRef, useState } from 'react';
import type { DocFileEntry, DocTrashEntry, ObsidianVaultConfig } from '@pocketagent/protocol';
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

interface Props {
  entries: readonly DocFileEntry[];
  obsidianConfig: ObsidianVaultConfig;
  selectedPath: string | null;
  trashEntries: readonly DocTrashEntry[];
  trashOpen: boolean;
  onToggleTrash: () => void;
  onSelectFile: (path: string) => void;
  onCreateNote: (relPath: string) => Promise<void>;
  onCreateFolder: (relPath: string) => Promise<void>;
  onRenameEntry: (fromPath: string, toPath: string) => Promise<void>;
  onDeleteEntry: (path: string) => Promise<void>;
  onRestoreTrash: (versionId: string) => Promise<void>;
  onUploadAttachment: (file: File, dir: string) => Promise<void>;
}

export function VaultFileTree({
  entries,
  obsidianConfig,
  selectedPath,
  trashEntries,
  trashOpen,
  onToggleTrash,
  onSelectFile,
  onCreateNote,
  onCreateFolder,
  onRenameEntry,
  onDeleteEntry,
  onRestoreTrash,
  onUploadAttachment,
}: Props): JSX.Element {
  const [filter, setFilter] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [menuPath, setMenuPath] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalAction | null>(null);
  const [inputVal, setInputVal] = useState('');
  const [moveDestDir, setMoveDestDir] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<DocFileEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const tree = useMemo(() => buildTree(entries), [entries]);
  const allFolders = useMemo(
    () => entries.filter((e) => e.isDir).map((e) => e.path).sort((a, b) => a.localeCompare(b)),
    [entries],
  );

  const needle = filter.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (!needle) return null;
    return entries.filter((e) => !e.isDir && e.path.toLowerCase().includes(needle));
  }, [entries, needle]);

  const toggleDir = (dirPath: string): void => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const openModal = (action: ModalAction): void => {
    setMenuPath(null);
    setModalError(null);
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
      } else if (modal.kind === 'new-folder') {
        const raw = inputVal.trim().replace(/^\/+|\/+$/g, '');
        if (!raw) {
          setModalError('Folder name is required.');
          return;
        }
        const relPath = modal.folder ? `${modal.folder}/${raw}` : raw;
        await onCreateFolder(relPath);
      } else if (modal.kind === 'rename') {
        const nextName = inputVal.trim();
        if (!nextName || nextName.includes('/') || nextName.includes('\\')) {
          setModalError('Enter a valid name without slashes.');
          return;
        }
        const parent = parentDirOf(modal.entry.path);
        const toPath = parent ? `${parent}/${nextName}` : nextName;
        if (toPath !== modal.entry.path) {
          await onRenameEntry(modal.entry.path, toPath);
        }
      } else if (modal.kind === 'move') {
        const name = baseNameOf(modal.entry.path);
        const toPath = moveDestDir ? `${moveDestDir}/${name}` : name;
        if (toPath !== modal.entry.path) {
          await onRenameEntry(modal.entry.path, toPath);
        }
      }
      setModal(null);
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
            className="vault-tree-more"
            onClick={() => setMenuPath(menuPath === node.path ? null : node.path)}
            aria-label={`Actions for ${node.name}`}
            aria-expanded={menuPath === node.path}
          >
            <Icon name="ellipsis" size={14} />
          </button>

          {menuPath === node.path && (
            <>
              <div className="menu-backdrop" onClick={() => setMenuPath(null)} role="presentation" />
              <div className="menu project-menu vault-tree-menu" role="menu">
                {node.isDir && (
                  <>
                    <button type="button" role="menuitem" onClick={() => openModal({ kind: 'new-note', folder: node.path })}>
                      New note here
                    </button>
                    <button type="button" role="menuitem" onClick={() => openModal({ kind: 'new-folder', folder: node.path })}>
                      New subfolder
                    </button>
                  </>
                )}
                <button type="button" role="menuitem" onClick={() => openModal({ kind: 'rename', entry: node.entry })}>
                  Rename…
                </button>
                <button type="button" role="menuitem" onClick={() => openModal({ kind: 'move', entry: node.entry })}>
                  Move…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  onClick={() => {
                    setMenuPath(null);
                    setConfirmDelete(node.entry);
                  }}
                >
                  Delete
                </button>
              </div>
            </>
          )}
        </div>

        {node.isDir && !isCollapsed && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="vault-tree">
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
        <input
          ref={uploadInputRef}
          type="file"
          className="visually-hidden"
          onChange={(e) => void handleUploadChange(e)}
        />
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

      <div className="vault-tree-filter">
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter files…"
          aria-label="Filter vault files"
        />
      </div>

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

      {modal && (
        <div className="dialog-backdrop" onClick={() => !busy && setModal(null)} role="presentation">
          <div
            className="dialog notes-small-dialog"
            onClick={(e) => e.stopPropagation()}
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
              {modal.kind === 'move' ? (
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
                <button type="button" onClick={() => setModal(null)} disabled={busy}>
                  Cancel
                </button>
                <button type="submit" className="primary" disabled={busy}>
                  {busy
                    ? 'Working…'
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
        </div>
      )}

      {confirmDelete && (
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
        />
      )}
    </div>
  );
}
