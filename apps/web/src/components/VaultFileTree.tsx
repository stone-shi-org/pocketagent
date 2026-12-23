import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import {
  buildNewCanvasPath,
  buildNewDashboardPath,
  buildNewExcalidrawFilename,
  buildNewExcalidrawPath,
  DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
  isCompanionInkNotebookDir,
  isInkNotebookPath,
  stripInkNotebookExtension,
  type DocFileEntry,
  type DocTrashEntry,
  type DocWorkspaceTruncationReason,
  type NoteRenamePreviewResponse,
  type ObsidianExcalidrawConfig,
  type ObsidianVaultConfig,
  type VaultIconsResponse,
} from '@pocketagent/protocol';
import {
  loadVaultCollapsedDirs,
  remapCollapsedDirsOnRename,
  removeCollapsedDirsUnder,
  saveVaultCollapsedDirs,
  type VaultTreeStorageScope,
} from '../notes/vault-tree-pref.js';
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
import { MenuItem, MenuSeparator } from './MenuItem.js';
import { NewNotebookDialog, type CreateNotebookRequestPayload } from './NewNotebookDialog.js';
import { VaultIcon } from './VaultIcon.js';
import {
  computeContextMenuPosition,
  MenuSubmenu,
  PortalContextMenu,
  positionFromContextMenuEvent,
  type ContextMenuPosition,
} from './PortalContextMenu.js';

export { computeContextMenuPosition, type ContextMenuPosition };

const VAULT_DND_MIME = 'application/x-pocketagent-vault-entry';
const DRAG_EXPAND_DELAY_MS = 550;
export const VIRTUAL_STARRED_DIR_KEY = '__virtual:starred__';

/**
 * Computes the destination folder and target relative path when dropping a
 * dragged vault file or folder onto a tree node (or onto vault root when
 * `targetPath` is `null`). Returns `null` when the drop is a no-op or would
 * move a folder into itself or one of its descendants.
 */
export function resolveVaultDropTarget(
  sourcePath: string,
  sourceIsDir: boolean,
  targetPath: string | null,
  targetIsDir: boolean,
): { targetDir: string; toPath: string } | null {
  if (!sourcePath) return null;
  const targetDir = targetPath === null ? '' : targetIsDir ? targetPath : parentDirOf(targetPath);
  if (sourceIsDir && (targetDir === sourcePath || targetDir.startsWith(`${sourcePath}/`))) {
    return null;
  }
  const name = baseNameOf(sourcePath);
  if (!name) return null;
  const toPath = targetDir ? `${targetDir}/${name}` : name;
  if (toPath === sourcePath) return null;
  return { targetDir, toPath };
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

interface TreeNode {
  path: string;
  name: string;
  isDir: boolean;
  entry: DocFileEntry;
  children: TreeNode[];
}

function isInsideCompanionInkDir(
  relPath: string,
  filePathsLower: ReadonlySet<string>,
): boolean {
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const prefix = parts.slice(0, i + 1).join('/');
    if (isCompanionInkNotebookDir(prefix, filePathsLower)) {
      return true;
    }
  }
  return false;
}

function displayFileLabel(entry: DocFileEntry): string {
  if (entry.isDir) return entry.name;
  if (isInkNotebookPath(entry.path)) return stripInkNotebookExtension(entry.name);
  if (isMarkdownPath(entry.path)) return stripMarkdownExtension(entry.name);
  return entry.name;
}

function buildTree(entries: readonly DocFileEntry[]): TreeNode[] {
  const byPath = new Map<string, TreeNode>();
  const roots: TreeNode[] = [];
  const filePathsLower = new Set<string>();
  for (const e of entries) {
    if (!e.isDir) filePathsLower.add(e.path.toLowerCase());
  }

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
    // PA-296: Hide companion `<name>.ink/` page folders when `<name>.ink.md` exists.
    if (isInsideCompanionInkDir(entry.path, filePathsLower)) continue;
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

function filterTreeToPinned(nodes: readonly TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  for (const node of nodes) {
    if (!node.isDir) {
      if (node.entry.pinned) out.push(node);
      continue;
    }
    const children = filterTreeToPinned(node.children);
    if (children.length > 0) {
      out.push({ ...node, children });
    }
  }
  return out;
}

function hasPinnedDescendant(node: TreeNode): boolean {
  if (!node.isDir) return Boolean(node.entry.pinned);
  return node.children.some((child) => hasPinnedDescendant(child));
}

type ModalAction =
  | { kind: 'new-note'; folder: string }
  | { kind: 'new-board'; folder: string }
  | { kind: 'new-drawing'; folder: string | null }
  | { kind: 'new-canvas'; folder: string }
  | { kind: 'new-dashboard'; folder: string }
  | { kind: 'new-folder'; folder: string }
  | { kind: 'rename'; entry: DocFileEntry }
  | { kind: 'move'; entry: DocFileEntry };

export interface VaultFileTreeHandle {
  openNewNote: (folder?: string) => void;
  openNewNotebook: (folder?: string) => void;
  openNewBoard: (folder?: string) => void;
  openNewDrawing: (folder?: string | null) => void;
  openNewCanvas: (folder?: string) => void;
  openNewDashboard: (folder?: string) => void;
  openNewFolder: (folder?: string) => void;
  triggerUpload: () => void;
  revealPath: (path: string) => void;
}

interface OpenMenuState {
  node: TreeNode;
  pos: ContextMenuPosition;
}

interface Props {
  /** Host id for persisting per-vault folder expand/collapse state. */
  hostId?: string;
  /** Vault id for persisting per-vault folder expand/collapse state. */
  vaultId?: string;
  /** PA-255: Isolates collapsed-folder persistence in breakout windows from the main app. */
  storageScope?: VaultTreeStorageScope;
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
  /** PA-248: Double-click or Ctrl/Cmd/middle-click on a file row opens/promotes a permanent note tab. */
  onOpenFilePermanent?: (path: string) => void;
  onCreateNote: (relPath: string) => Promise<void>;
  /** PA-296: Creates a new PDF-backed Ink Notebook (`<name>.ink.md` + `<name>.ink/`). */
  onCreateNotebook?: (payload: CreateNotebookRequestPayload) => Promise<void>;
  /** PA-206: Creates a new Obsidian Kanban board in the plugin's template shape. */
  onCreateBoard?: (relPath: string) => Promise<void>;
  /** PA-209: Creates a new Excalidraw drawing in the plugin's folder/naming pattern. */
  onCreateDrawing?: (relPath: string) => Promise<void>;
  /** PA-209: Read-only Excalidraw plugin settings for default folder & filename pattern. */
  excalidrawConfig?: ObsidianExcalidrawConfig;
  /** PA-210: Creates a new JSON Canvas 1.0 (`.canvas`) file. */
  onCreateCanvas?: (relPath: string) => Promise<void>;
  /** PA-211: Creates a new Dashboard note from starter template and pins it in `vault.json`. */
  onCreateDashboard?: (relPath: string) => Promise<void>;
  onCreateFolder: (relPath: string) => Promise<void>;
  onPreviewRename: (fromPath: string, toPath: string) => Promise<NoteRenamePreviewResponse>;
  onRenameEntry: (fromPath: string, toPath: string, updateLinks: boolean) => Promise<void>;
  onDeleteEntry: (path: string) => Promise<void>;
  onRestoreTrash: (versionId: string) => Promise<void>;
  onDeleteTrashItem?: (versionId: string) => Promise<void>;
  onEmptyTrash?: () => Promise<void>;
  onUploadAttachment: (file: File, dir: string) => Promise<void>;
  /** PA-205: Resolved folder/file icons and preloaded sanitized SVG data URLs. */
  iconsData?: VaultIconsResponse | null;
  /** PA-205: Opens the icon picker for a folder or file from the tree context menu. */
  onChangeIcon?: (entry: DocFileEntry) => void;
  /** When true, filter the file tree to pinned notes (if this vault has any). */
  pinnedOnly?: boolean;
  /** Toggle pin state for a note/file. */
  onTogglePin?: (path: string, pinned: boolean) => Promise<void> | void;
  /** Toggle star state for a note/file. */
  onToggleStar?: (path: string, starred: boolean) => Promise<void> | void;
}

export const VaultFileTree = forwardRef<VaultFileTreeHandle, Props>(function VaultFileTree(
  {
    hostId,
    vaultId,
    storageScope = 'main',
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
    onOpenFilePermanent,
    onCreateNote,
    onCreateNotebook,
    onCreateBoard,
    onCreateDrawing,
    excalidrawConfig = DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
    onCreateCanvas,
    onCreateDashboard,
    onCreateFolder,
    onPreviewRename,
    onRenameEntry,
    onDeleteEntry,
    onRestoreTrash,
    onDeleteTrashItem,
    onEmptyTrash,
    onUploadAttachment,
    iconsData = null,
    onChangeIcon,
    pinnedOnly = false,
    onTogglePin,
    onToggleStar,
  },
  ref,
): JSX.Element {
  const persistTargetRef = useRef({
    hostId: hostId ?? '',
    vaultId: vaultId ?? '',
    storageScope,
  });
  persistTargetRef.current = { hostId: hostId ?? '', vaultId: vaultId ?? '', storageScope };
  const persistKey = vaultId ? `${storageScope}\0${hostId ?? ''}\0${vaultId}` : null;
  const loadedKeyRef = useRef<string | null>(persistKey);

  const [filter, setFilter] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() =>
    vaultId ? loadVaultCollapsedDirs(hostId ?? '', vaultId, storageScope) : new Set(),
  );
  const [openMenu, setOpenMenu] = useState<OpenMenuState | null>(null);
  const [modal, setModal] = useState<ModalAction | null>(null);
  const [newNotebookFolder, setNewNotebookFolder] = useState<string | null>(null);
  const [inputVal, setInputVal] = useState('');
  const [moveDestDir, setMoveDestDir] = useState('');
  const [renamePreview, setRenamePreview] = useState<NoteRenamePreviewResponse | null>(null);
  const [updateLinksChecked, setUpdateLinksChecked] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState<DocFileEntry | null>(null);
  const [confirmPurgeTrash, setConfirmPurgeTrash] = useState<
    { kind: 'all' } | { kind: 'item'; item: DocTrashEntry } | null
  >(null);
  const [trashBusy, setTrashBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [dragSource, setDragSource] = useState<{ path: string; isDir: boolean } | null>(null);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const [dndError, setDndError] = useState<string | null>(null);
  const dragSourceRef = useRef<{ path: string; isDir: boolean } | null>(null);
  const expandTimerRef = useRef<{ dir: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const prevShowFilterRef = useRef(showFilter);
  const treeScrollRef = useRef<HTMLDivElement | null>(null);

  const clearExpandTimer = (): void => {
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current.timer);
      expandTimerRef.current = null;
    }
  };

  const clearDragState = (): void => {
    clearExpandTimer();
    dragSourceRef.current = null;
    setDragSource(null);
    setDropTargetDir(null);
  };

  useEffect(() => clearExpandTimer, []);

  useEffect(() => {
    if (loadedKeyRef.current === persistKey) return;
    loadedKeyRef.current = persistKey;
    clearExpandTimer();
    setCollapsedDirs(vaultId ? loadVaultCollapsedDirs(hostId ?? '', vaultId, storageScope) : new Set());
  }, [persistKey, hostId, vaultId, storageScope]);

  const updateCollapsedDirs = (updater: (prev: Set<string>) => Set<string>): void => {
    setCollapsedDirs((prev) => {
      const next = updater(prev);
      if (next !== prev) {
        const target = persistTargetRef.current;
        if (target.vaultId) {
          saveVaultCollapsedDirs(target.hostId, target.vaultId, next, target.storageScope);
        }
      }
      return next;
    });
  };

  const expandDir = (dirPath: string): void => {
    if (!dirPath) return;
    updateCollapsedDirs((prev) => {
      if (!prev.has(dirPath)) return prev;
      const next = new Set(prev);
      next.delete(dirPath);
      return next;
    });
  };

  const remapCollapsedOnRename = (fromPath: string, toPath: string): void => {
    updateCollapsedDirs((prev) => {
      const next = remapCollapsedDirsOnRename(prev, fromPath, toPath);
      return setsEqual(prev, next) ? prev : next;
    });
  };

  useEffect(() => {
    const wasShown = prevShowFilterRef.current;
    prevShowFilterRef.current = showFilter;
    if (embedded && !showFilter && filter) {
      setFilter('');
    }
    if (embedded && showFilter && !wasShown) {
      filterInputRef.current?.focus();
    }
  }, [embedded, showFilter, filter]);

  const filePathsLower = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) {
      if (!e.isDir) set.add(e.path.toLowerCase());
    }
    return set;
  }, [entries]);

  const tree = useMemo(() => buildTree(entries), [entries]);
  const hasAnyPinned = useMemo(
    () => entries.some((e) => !e.isDir && Boolean(e.pinned)),
    [entries],
  );
  const effectiveTree = useMemo(
    () => (pinnedOnly && hasAnyPinned ? filterTreeToPinned(tree) : tree),
    [tree, pinnedOnly, hasAnyPinned],
  );
  const starredEntries = useMemo(() => {
    return entries
      .filter((e) => !e.isDir && Boolean(e.starred) && !isInsideCompanionInkDir(e.path, filePathsLower))
      .sort((a, b) => {
        const aLabel = displayFileLabel(a);
        const bLabel = displayFileLabel(b);
        const cmp = aLabel.localeCompare(bLabel);
        return cmp !== 0 ? cmp : a.path.localeCompare(b.path);
      });
  }, [entries, filePathsLower]);
  const duplicateStarredLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of starredEntries) {
      const label = displayFileLabel(entry).toLowerCase();
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [label, count] of counts) {
      if (count > 1) dups.add(label);
    }
    return dups;
  }, [starredEntries]);
  const allFolders = useMemo(
    () =>
      entries
        .filter((e) => e.isDir && !isInsideCompanionInkDir(e.path, filePathsLower))
        .map((e) => e.path)
        .sort((a, b) => a.localeCompare(b)),
    [entries, filePathsLower],
  );

  const needle = filter.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (!needle && !activeTag) return null;
    return entries.filter((e) => {
      if (e.isDir) return false;
      if (isInsideCompanionInkDir(e.path, filePathsLower)) return false;
      if (activeTag && tagMatchingPaths && !tagMatchingPaths.has(e.path)) return false;
      if (needle && !e.path.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [entries, filePathsLower, needle, activeTag, tagMatchingPaths]);

  const toggleDir = (dirPath: string): void => {
    updateCollapsedDirs((prev) => {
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
    if (
      action.kind === 'new-note' ||
      action.kind === 'new-board' ||
      action.kind === 'new-canvas'
    ) {
      setInputVal('');
    } else if (action.kind === 'new-dashboard') {
      setInputVal('');
      setMoveDestDir(action.folder);
    } else if (action.kind === 'new-drawing') {
      setInputVal(buildNewExcalidrawFilename(excalidrawConfig));
    } else if (action.kind === 'new-folder') {
      setInputVal('');
    } else if (action.kind === 'rename') {
      setInputVal(action.entry.name);
    } else if (action.kind === 'move') {
      setMoveDestDir(parentDirOf(action.entry.path));
    }
  };

  const expandAncestorsOf = (filePath: string): void => {
    const parts = filePath.split('/');
    if (parts.length <= 1) return;
    const ancestors: string[] = [];
    for (let i = 1; i < parts.length; i++) {
      ancestors.push(parts.slice(0, i).join('/'));
    }
    updateCollapsedDirs((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const dir of ancestors) {
        if (next.delete(dir)) changed = true;
      }
      return changed ? next : prev;
    });
  };

  useImperativeHandle(
    ref,
    () => ({
      openNewNote: (folder = '') => openModal({ kind: 'new-note', folder }),
      openNewNotebook: (folder = '') => {
        setOpenMenu(null);
        setNewNotebookFolder(folder);
      },
      openNewBoard: (folder = '') => openModal({ kind: 'new-board', folder }),
      openNewDrawing: (folder = null) => openModal({ kind: 'new-drawing', folder }),
      openNewCanvas: (folder = '') => openModal({ kind: 'new-canvas', folder }),
      openNewDashboard: (folder = '') => openModal({ kind: 'new-dashboard', folder }),
      openNewFolder: (folder = '') => openModal({ kind: 'new-folder', folder }),
      triggerUpload: () => uploadInputRef.current?.click(),
      revealPath: (targetPath: string) => {
        if (!targetPath) return;
        setFilter('');
        expandAncestorsOf(targetPath);
        requestAnimationFrame(() => {
          const container = treeScrollRef.current;
          if (!container) return;
          const row = Array.from(container.querySelectorAll<HTMLElement>('[data-tree-path]')).find(
            (el) => el.dataset.treePath === targetPath,
          );
          row?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        });
      },
    }),
    [excalidrawConfig],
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

  const openNodeContextMenu = (node: TreeNode, e: React.MouseEvent): void => {
    const estimatedHeight = node.isDir ? 216 : 136;
    const pos = positionFromContextMenuEvent(e, estimatedHeight, 188);
    setOpenMenu({ node, pos });
  };

  const executeDirectMove = async (fromPath: string, toPath: string): Promise<void> => {
    const sourceEntry = entries.find((item) => item.path === fromPath);
    setBusy(true);
    setDndError(null);
    try {
      const preview = await onPreviewRename(fromPath, toPath);
      if (preview.affectedNoteCount > 0 && sourceEntry) {
        setModalError(null);
        setMoveDestDir(parentDirOf(toPath));
        setRenamePreview(preview);
        setUpdateLinksChecked(true);
        setModal({ kind: 'move', entry: sourceEntry });
        return;
      }
      await onRenameEntry(preview.fromPath, preview.toPath, true);
      remapCollapsedOnRename(preview.fromPath, preview.toPath);
    } catch (err) {
      setDndError(err instanceof Error ? err.message : 'Could not move item.');
    } finally {
      setBusy(false);
    }
  };

  const readDraggedSource = (
    dataTransfer: DataTransfer | null,
  ): { path: string; isDir: boolean } | null => {
    if (dragSourceRef.current) return dragSourceRef.current;
    if (!dataTransfer) return null;
    try {
      const raw = dataTransfer.getData(VAULT_DND_MIME);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { path?: unknown; isDir?: unknown };
      if (typeof parsed.path === 'string' && typeof parsed.isDir === 'boolean') {
        return { path: parsed.path, isDir: parsed.isDir };
      }
    } catch {
      /* ignore non-vault drag payloads */
    }
    return null;
  };

  const scheduleDirExpand = (dirPath: string): void => {
    if (!collapsedDirs.has(dirPath)) {
      clearExpandTimer();
      return;
    }
    if (expandTimerRef.current?.dir === dirPath) return;
    clearExpandTimer();
    expandTimerRef.current = {
      dir: dirPath,
      timer: setTimeout(() => {
        expandTimerRef.current = null;
        expandDir(dirPath);
      }, DRAG_EXPAND_DELAY_MS),
    };
  };

  const handleDragStart = (e: React.DragEvent, node: TreeNode): void => {
    if (busy) {
      e.preventDefault();
      return;
    }
    setOpenMenu(null);
    setDndError(null);
    const source = { path: node.path, isDir: node.isDir };
    dragSourceRef.current = source;
    setDragSource(source);
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData(VAULT_DND_MIME, JSON.stringify(source));
      e.dataTransfer.setData('text/plain', node.path);
    } catch {
      /* synthetic drag events in tests may lack full DataTransfer */
    }
  };

  const handleRowDragOver = (e: React.DragEvent, node: TreeNode): void => {
    const source = dragSourceRef.current;
    if (!source) return;
    // Always stop propagation on rows so hovering an invalid target (e.g. a
    // nested folder over its own parent or descendant) does not fall through
    // to the container's root-drop handler.
    e.stopPropagation();
    const resolved = resolveVaultDropTarget(source.path, source.isDir, node.path, node.isDir);
    if (!resolved) {
      clearExpandTimer();
      if (dropTargetDir !== null) setDropTargetDir(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropTargetDir !== resolved.targetDir) setDropTargetDir(resolved.targetDir);
    if (node.isDir) scheduleDirExpand(node.path);
    else clearExpandTimer();
  };

  const handleRowDrop = (e: React.DragEvent, node: TreeNode): void => {
    const source = readDraggedSource(e.dataTransfer);
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    const resolved = resolveVaultDropTarget(source.path, source.isDir, node.path, node.isDir);
    clearDragState();
    if (!resolved) return;
    if (resolved.targetDir) {
      expandDir(resolved.targetDir);
    }
    void executeDirectMove(source.path, resolved.toPath);
  };

  const handleRootDragOver = (e: React.DragEvent): void => {
    const source = dragSourceRef.current;
    if (!source) return;
    const resolved = resolveVaultDropTarget(source.path, source.isDir, null, true);
    if (!resolved) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    clearExpandTimer();
    if (dropTargetDir !== '') setDropTargetDir('');
  };

  const handleRootDrop = (e: React.DragEvent): void => {
    const source = readDraggedSource(e.dataTransfer);
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    const resolved = resolveVaultDropTarget(source.path, source.isDir, null, true);
    clearDragState();
    if (!resolved) return;
    void executeDirectMove(source.path, resolved.toPath);
  };

  const handleTreeDragLeave = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!dragSourceRef.current) return;
    const nextTarget = e.relatedTarget as Node | null;
    if (nextTarget && e.currentTarget.contains(nextTarget)) return;
    clearExpandTimer();
    setDropTargetDir(null);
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
        if (modal.folder) expandDir(modal.folder);
        setModal(null);
      } else if (modal.kind === 'new-board') {
        const raw = inputVal.trim();
        if (!raw) {
          setModalError('Board name is required.');
          return;
        }
        const relPath = modal.folder
          ? `${modal.folder}/${/\.(md|markdown)$/i.test(raw) ? raw : `${raw}.md`}`
          : resolveNewNotePath(raw, obsidianConfig, selectedPath);
        if (onCreateBoard) {
          await onCreateBoard(relPath);
        } else {
          await onCreateNote(relPath);
        }
        if (modal.folder) expandDir(modal.folder);
        setModal(null);
      } else if (modal.kind === 'new-drawing') {
        const raw = inputVal.trim();
        const relPath = buildNewExcalidrawPath(excalidrawConfig, {
          folderOverride: modal.folder,
          customName: raw || null,
          existingPaths: entries.map((e) => e.path),
        });
        if (onCreateDrawing) {
          await onCreateDrawing(relPath);
        } else {
          await onCreateNote(relPath);
        }
        if (modal.folder) expandDir(modal.folder);
        setModal(null);
      } else if (modal.kind === 'new-canvas') {
        const raw = inputVal.trim();
        const relPath = buildNewCanvasPath({
          folder: modal.folder,
          customName: raw || null,
          existingPaths: entries.map((e) => e.path),
        });
        if (onCreateCanvas) {
          await onCreateCanvas(relPath);
        } else {
          await onCreateNote(relPath);
        }
        if (modal.folder) expandDir(modal.folder);
        setModal(null);
      } else if (modal.kind === 'new-dashboard') {
        const raw = inputVal.trim();
        const relPath = buildNewDashboardPath(moveDestDir, raw || 'Dashboard');
        if (onCreateDashboard) {
          await onCreateDashboard(relPath);
        } else {
          await onCreateNote(relPath);
        }
        if (moveDestDir) expandDir(moveDestDir);
        setModal(null);
      } else if (modal.kind === 'new-folder') {
        const raw = inputVal.trim().replace(/^\/+|\/+$/g, '');
        if (!raw) {
          setModalError('Folder name is required.');
          return;
        }
        const relPath = modal.folder ? `${modal.folder}/${raw}` : raw;
        await onCreateFolder(relPath);
        if (modal.folder) expandDir(modal.folder);
        setModal(null);
      } else if (modal.kind === 'rename' || modal.kind === 'move') {
        // Step 2: user confirmed after seeing affected-note count.
        if (renamePreview) {
          await onRenameEntry(renamePreview.fromPath, renamePreview.toPath, updateLinksChecked);
          remapCollapsedOnRename(renamePreview.fromPath, renamePreview.toPath);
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
        remapCollapsedOnRename(preview.fromPath, preview.toPath);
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

  const renderFileMarkButtons = (entry: DocFileEntry, displayLabel: string): JSX.Element | null => {
    if (entry.isDir) return null;
    const showStar = Boolean(onToggleStar) || Boolean(entry.starred);
    const showPin = Boolean(onTogglePin) || Boolean(entry.pinned);
    if (!showStar && !showPin) return null;
    return (
      <>
        {showStar && (
          <button
            type="button"
            className={`vault-tree-mark-btn vault-tree-mark-btn--star${entry.starred ? ' starred' : ''}`}
            disabled={!onToggleStar}
            onClick={(e) => {
              e.stopPropagation();
              if (onToggleStar) void onToggleStar(entry.path, !entry.starred);
            }}
            aria-label={entry.starred ? `Unstar ${displayLabel}` : `Star ${displayLabel}`}
            aria-pressed={Boolean(entry.starred)}
            title={entry.starred ? 'Starred — click to unstar' : 'Star note'}
          >
            <Icon name="star" size={12} />
          </button>
        )}
        {showPin && (
          <button
            type="button"
            className={`vault-tree-mark-btn vault-tree-mark-btn--pin${entry.pinned ? ' pinned' : ''}`}
            disabled={!onTogglePin}
            onClick={(e) => {
              e.stopPropagation();
              if (onTogglePin) void onTogglePin(entry.path, !entry.pinned);
            }}
            aria-label={entry.pinned ? `Unpin ${displayLabel}` : `Pin ${displayLabel}`}
            aria-pressed={Boolean(entry.pinned)}
            title={entry.pinned ? 'Pinned — click to unpin' : 'Pin note'}
          >
            <Icon name="pin" size={12} />
          </button>
        )}
      </>
    );
  };

  const renderNode = (node: TreeNode, depth: number): JSX.Element => {
    const isCollapsed = !(pinnedOnly && hasAnyPinned) && collapsedDirs.has(node.path);
    const isSelected = selectedPath === node.path;
    const isInkNb = !node.isDir && isInkNotebookPath(node.path);
    const isMd = !node.isDir && isMarkdownPath(node.path);
    const isImg = !node.isDir && isImagePath(node.path);
    const label = displayFileLabel(node.entry);
    const isDragging = dragSource?.path === node.path;
    const isDropTarget = node.isDir && dropTargetDir === node.path;

    const depthStyle = { '--vault-tree-depth': depth } as CSSProperties;

    return (
      <div key={node.path} className="vault-tree-branch">
        <div
          className={[
            'vault-tree-row',
            isSelected ? 'active' : '',
            isDragging ? 'vault-tree-row--dragging' : '',
            isDropTarget ? 'vault-tree-row--drop-target' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={depthStyle}
          data-tree-path={node.path}
          data-tree-kind={node.isDir ? 'dir' : 'file'}
          data-tree-note-kind={isInkNb ? 'ink-notebook' : undefined}
          draggable={!busy}
          onDragStart={(e) => handleDragStart(e, node)}
          onDragOver={(e) => handleRowDragOver(e, node)}
          onDrop={(e) => handleRowDrop(e, node)}
          onDragEnd={clearDragState}
          onContextMenu={(e) => openNodeContextMenu(node, e)}
        >
          <div
            role="treeitem"
            tabIndex={0}
            aria-selected={isSelected}
            aria-expanded={node.isDir ? !isCollapsed : undefined}
            className="vault-tree-item-btn"
            onClick={(e) => {
              if (node.isDir) {
                toggleDir(node.path);
              } else if ((e.metaKey || e.ctrlKey) && onOpenFilePermanent) {
                onOpenFilePermanent(node.path);
              } else {
                onSelectFile(node.path);
              }
            }}
            onDoubleClick={() => {
              if (!node.isDir && onOpenFilePermanent) {
                onOpenFilePermanent(node.path);
              }
            }}
            onAuxClick={(e) => {
              if (!node.isDir && e.button === 1 && onOpenFilePermanent) {
                e.preventDefault();
                onOpenFilePermanent(node.path);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (node.isDir) toggleDir(node.path);
                else onSelectFile(node.path);
              }
            }}
            title={node.path}
          >
            {/* Every row reserves the same disclosure column so sibling files
                and folders share one icon/label axis and child files always
                indent strictly to the right of their parent folder's icon. */}
            <span className="vault-tree-caret-slot" aria-hidden="true">
              {node.isDir ? (
                <Icon
                  name="chevron-down"
                  size={13}
                  className={`project-caret${isCollapsed ? ' closed' : ''}`}
                />
              ) : null}
            </span>
            <VaultIcon
              icon={iconsData?.icons[node.path]}
              svgs={iconsData?.svgs}
              fallback={node.isDir ? 'folder' : isInkNb ? 'notebook' : isMd ? 'file' : isImg ? 'attach' : 'file'}
              size={15}
              className="vault-tree-icon"
            />
            <span className="vault-tree-label">{label}</span>
            {isInkNb ? (
              <span className="vault-tree-ext-badge">ink</span>
            ) : !node.isDir && !isMd ? (
              <span className="vault-tree-ext-badge">{node.name.split('.').pop()?.toLowerCase()}</span>
            ) : null}
          </div>

          {renderFileMarkButtons(node.entry, label)}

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

        {node.isDir && !isCollapsed && node.children.length > 0 && (
          <div className="vault-tree-children" role="group" style={depthStyle}>
            {node.children.map((child) => renderNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const renderVirtualStarredDir = (): JSX.Element | null => {
    if (filteredEntries || (pinnedOnly && hasAnyPinned) || starredEntries.length === 0) return null;
    const isCollapsed = collapsedDirs.has(VIRTUAL_STARRED_DIR_KEY);
    const rootDepthStyle = { '--vault-tree-depth': 0 } as CSSProperties;
    const childDepthStyle = { '--vault-tree-depth': 1 } as CSSProperties;

    return (
      <div className="vault-tree-branch vault-tree-virtual-branch" data-virtual-dir="starred">
        <div
          className="vault-tree-row vault-tree-row--virtual-dir"
          style={rootDepthStyle}
          data-tree-kind="virtual-dir"
        >
          <div
            role="treeitem"
            tabIndex={0}
            aria-selected={false}
            aria-expanded={!isCollapsed}
            className="vault-tree-item-btn"
            onClick={() => toggleDir(VIRTUAL_STARRED_DIR_KEY)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleDir(VIRTUAL_STARRED_DIR_KEY);
              }
            }}
            title="Starred notes (virtual folder)"
          >
            <span className="vault-tree-caret-slot" aria-hidden="true">
              <Icon
                name="chevron-down"
                size={13}
                className={`project-caret${isCollapsed ? ' closed' : ''}`}
              />
            </span>
            <Icon name="star" size={15} className="vault-tree-icon vault-tree-virtual-star-icon" />
            <span className="vault-tree-label">Starred</span>
            <span className="vault-virtual-dir-count">{starredEntries.length}</span>
          </div>
        </div>

        {!isCollapsed && (
          <div className="vault-tree-children" role="group" style={rootDepthStyle}>
            {starredEntries.map((entry) => {
              const isSelected = selectedPath === entry.path;
              const isInkNb = isInkNotebookPath(entry.path);
              const isMd = isMarkdownPath(entry.path);
              const isImg = isImagePath(entry.path);
              const label = displayFileLabel(entry);
              const parentDir = parentDirOf(entry.path);
              const showParentHint = parentDir && duplicateStarredLabels.has(label.toLowerCase());
              const syntheticNode: TreeNode = {
                path: entry.path,
                name: entry.name,
                isDir: false,
                entry,
                children: [],
              };
              return (
                <div
                  key={`starred:${entry.path}`}
                  className={`vault-tree-row${isSelected ? ' active' : ''}`}
                  style={childDepthStyle}
                  data-starred-virtual-path={entry.path}
                  data-tree-kind="file"
                  onContextMenu={(e) => openNodeContextMenu(syntheticNode, e)}
                >
                  <div
                    role="treeitem"
                    tabIndex={0}
                    aria-selected={isSelected}
                    className="vault-tree-item-btn"
                    onClick={(e) => {
                      if ((e.metaKey || e.ctrlKey) && onOpenFilePermanent) {
                        onOpenFilePermanent(entry.path);
                      } else {
                        onSelectFile(entry.path);
                      }
                    }}
                    onDoubleClick={() => onOpenFilePermanent?.(entry.path)}
                    onAuxClick={(e) => {
                      if (e.button === 1 && onOpenFilePermanent) {
                        e.preventDefault();
                        onOpenFilePermanent(entry.path);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectFile(entry.path);
                      }
                    }}
                    title={entry.path}
                  >
                    <span className="vault-tree-caret-slot" aria-hidden="true" />
                    <VaultIcon
                      icon={iconsData?.icons[entry.path]}
                      svgs={iconsData?.svgs}
                      fallback={isInkNb ? 'notebook' : isMd ? 'file' : isImg ? 'attach' : 'file'}
                      size={15}
                      className="vault-tree-icon"
                    />
                    <span className="vault-tree-label">{label}</span>
                    {showParentHint && (
                      <span className="vault-tree-starred-dir-hint" title={parentDir}>
                        {parentDir}
                      </span>
                    )}
                    {isInkNb ? (
                      <span className="vault-tree-ext-badge">ink</span>
                    ) : !isMd ? (
                      <span className="vault-tree-ext-badge">
                        {entry.name.split('.').pop()?.toLowerCase()}
                      </span>
                    ) : null}
                  </div>

                  {renderFileMarkButtons(entry, label)}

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
            })}
          </div>
        )}
      </div>
    );
  };

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  const menuPortal = openMenu ? (
    <PortalContextMenu
      pos={openMenu.pos}
      onClose={() => setOpenMenu(null)}
      ariaLabel={`Actions for ${openMenu.node.name}`}
    >
      {!openMenu.node.isDir && (onTogglePin || onToggleStar) && (
        <>
          {onTogglePin && (
            <MenuItem
              label={openMenu.node.entry.pinned ? 'Unpin note' : 'Pin note'}
              onClick={() => {
                const target = openMenu.node.entry;
                setOpenMenu(null);
                void onTogglePin(target.path, !target.pinned);
              }}
            />
          )}
          {onToggleStar && (
            <MenuItem
              label={openMenu.node.entry.starred ? 'Unstar note' : 'Star note'}
              onClick={() => {
                const target = openMenu.node.entry;
                setOpenMenu(null);
                void onToggleStar(target.path, !target.starred);
              }}
            />
          )}
          <MenuSeparator />
        </>
      )}
      {openMenu.node.isDir ? (
        <>
          <MenuItem
            label="New note here"
            onClick={() => openModal({ kind: 'new-note', folder: openMenu.node.path })}
          />
          <MenuItem
            label="New subfolder"
            onClick={() => openModal({ kind: 'new-folder', folder: openMenu.node.path })}
          />
          {(onCreateNotebook ||
            onCreateBoard ||
            onCreateDrawing ||
            onCreateCanvas ||
            onCreateDashboard) && (
            <MenuSubmenu label="New">
              {onCreateNotebook && (
                <MenuItem
                  label="New notebook"
                  onClick={() => {
                    const folder = openMenu.node.path;
                    setOpenMenu(null);
                    setNewNotebookFolder(folder);
                  }}
                />
              )}
              {onCreateBoard && (
                <MenuItem
                  label="New board"
                  onClick={() => openModal({ kind: 'new-board', folder: openMenu.node.path })}
                />
              )}
              {onCreateDrawing && (
                <MenuItem
                  label="New drawing"
                  onClick={() => openModal({ kind: 'new-drawing', folder: openMenu.node.path })}
                />
              )}
              {onCreateCanvas && (
                <MenuItem
                  label="New canvas"
                  onClick={() => openModal({ kind: 'new-canvas', folder: openMenu.node.path })}
                />
              )}
              {onCreateDashboard && (
                <MenuItem
                  label="New dashboard"
                  onClick={() => openModal({ kind: 'new-dashboard', folder: openMenu.node.path })}
                />
              )}
            </MenuSubmenu>
          )}
          <MenuSeparator />
        </>
      ) : onCreateNotebook || onCreateBoard || onCreateDrawing || onCreateCanvas || onCreateDashboard ? (
        <>
          <MenuSubmenu label="New">
            {onCreateNotebook && (
              <MenuItem
                label="New notebook"
                onClick={() => {
                  const folder = parentDirOf(openMenu.node.path);
                  setOpenMenu(null);
                  setNewNotebookFolder(folder);
                }}
              />
            )}
            {onCreateBoard && (
              <MenuItem
                label="New board"
                onClick={() =>
                  openModal({ kind: 'new-board', folder: parentDirOf(openMenu.node.path) })
                }
              />
            )}
            {onCreateDrawing && (
              <MenuItem
                label="New drawing"
                onClick={() =>
                  openModal({ kind: 'new-drawing', folder: parentDirOf(openMenu.node.path) })
                }
              />
            )}
            {onCreateCanvas && (
              <MenuItem
                label="New canvas"
                onClick={() =>
                  openModal({ kind: 'new-canvas', folder: parentDirOf(openMenu.node.path) })
                }
              />
            )}
            {onCreateDashboard && (
              <MenuItem
                label="New dashboard"
                onClick={() =>
                  openModal({ kind: 'new-dashboard', folder: parentDirOf(openMenu.node.path) })
                }
              />
            )}
          </MenuSubmenu>
          <MenuSeparator />
        </>
      ) : null}
      <MenuItem
        label="Rename…"
        onClick={() => openModal({ kind: 'rename', entry: openMenu.node.entry })}
      />
      <MenuItem
        label="Move…"
        onClick={() => openModal({ kind: 'move', entry: openMenu.node.entry })}
      />
      {onChangeIcon && (
        <MenuItem
          label="Change icon…"
          onClick={() => {
            const target = openMenu.node.entry;
            setOpenMenu(null);
            onChangeIcon(target);
          }}
        />
      )}
      <MenuSeparator />
      {(() => {
        const folderHasPinned = openMenu.node.isDir && hasPinnedDescendant(openMenu.node);
        return (
          <MenuItem
            label="Delete"
            danger
            disabled={folderHasPinned}
            title={folderHasPinned ? 'Unpin notes in this folder before deleting it' : undefined}
            onClick={() => {
              const target = openMenu.node.entry;
              setOpenMenu(null);
              setConfirmDelete(target);
            }}
          />
        );
      })()}
    </PortalContextMenu>
  ) : null;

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
          {onCreateNotebook && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => setNewNotebookFolder('')}
              title="New PDF ink notebook"
            >
              <Icon name="notebook" size={14} />
              <span>Notebook</span>
            </button>
          )}
          {onCreateBoard && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => openModal({ kind: 'new-board', folder: '' })}
              title="New Kanban board"
            >
              <Icon name="plus" size={14} />
              <span>Board</span>
            </button>
          )}
          {onCreateDrawing && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => openModal({ kind: 'new-drawing', folder: null })}
              title="New Excalidraw drawing"
            >
              <Icon name="plus" size={14} />
              <span>Drawing</span>
            </button>
          )}
          {onCreateCanvas && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => openModal({ kind: 'new-canvas', folder: '' })}
              title="New JSON Canvas"
            >
              <Icon name="plus" size={14} />
              <span>Canvas</span>
            </button>
          )}
          {onCreateDashboard && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => openModal({ kind: 'new-dashboard', folder: '' })}
              title="New dashboard (creates and pins)"
            >
              <Icon name="dashboard" size={14} />
              <span>Dashboard</span>
            </button>
          )}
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
            <div className="vault-trash-head-actions">
              {onEmptyTrash && trashEntries.length > 0 && (
                <button
                  type="button"
                  className="notes-link-btn vault-trash-empty-btn"
                  disabled={trashBusy}
                  onClick={() => setConfirmPurgeTrash({ kind: 'all' })}
                >
                  Empty trash
                </button>
              )}
              <button type="button" className="notes-link-btn" onClick={onToggleTrash}>
                Back to files
              </button>
            </div>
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
                <div className="vault-trash-item-actions">
                  <button
                    type="button"
                    className="notes-btn small"
                    disabled={trashBusy}
                    onClick={() => void onRestoreTrash(item.versionId)}
                  >
                    Restore
                  </button>
                  {onDeleteTrashItem && (
                    <button
                      type="button"
                      className="notes-btn small danger"
                      disabled={trashBusy}
                      aria-label={`Delete ${item.relPath} permanently`}
                      title="Delete permanently"
                      onClick={() => setConfirmPurgeTrash({ kind: 'item', item })}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div
          ref={treeScrollRef}
          className={`vault-tree-scroll${dropTargetDir === '' ? ' vault-tree-scroll--drop-root' : ''}`}
          role="tree"
          aria-label="Vault files"
          onDragOver={handleRootDragOver}
          onDragLeave={handleTreeDragLeave}
          onDrop={handleRootDrop}
        >
          {dndError && (
            <div className="vault-tree-dnd-error" role="alert">
              <span>{dndError}</span>
              <button
                type="button"
                className="vault-tree-dnd-error-close"
                onClick={() => setDndError(null)}
                aria-label="Dismiss move error"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          )}
          {dragSource && parentDirOf(dragSource.path) !== '' && !filteredEntries && (
            <div
              className={`vault-tree-root-dropzone${dropTargetDir === '' ? ' active' : ''}`}
              onDragOver={handleRootDragOver}
              onDrop={handleRootDrop}
            >
              <Icon name="folder" size={13} />
              <span>Drop here to move to vault root</span>
            </div>
          )}
          {filteredEntries ? (
            filteredEntries.length === 0 ? (
              <div className="project-empty">No matching files.</div>
            ) : (
              filteredEntries.map((entry) => {
                const isInkNb = isInkNotebookPath(entry.path);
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
                    data-tree-path={entry.path}
                    data-tree-kind="file"
                    data-tree-note-kind={isInkNb ? 'ink-notebook' : undefined}
                    onContextMenu={(e) => openNodeContextMenu(syntheticNode, e)}
                  >
                    <button
                      type="button"
                      className="vault-tree-item-btn"
                      onClick={(e) => {
                        if ((e.metaKey || e.ctrlKey) && onOpenFilePermanent) {
                          onOpenFilePermanent(entry.path);
                        } else {
                          onSelectFile(entry.path);
                        }
                      }}
                      onDoubleClick={() => onOpenFilePermanent?.(entry.path)}
                      onAuxClick={(e) => {
                        if (e.button === 1 && onOpenFilePermanent) {
                          e.preventDefault();
                          onOpenFilePermanent(entry.path);
                        }
                      }}
                      title={entry.path}
                    >
                      <VaultIcon
                        icon={iconsData?.icons[entry.path]}
                        svgs={iconsData?.svgs}
                        fallback={isInkNb ? 'notebook' : isMd ? 'file' : 'attach'}
                        size={15}
                        className="vault-tree-icon"
                      />
                      <span className="vault-tree-label">
                        {isInkNb ? stripInkNotebookExtension(entry.path) : entry.path}
                      </span>
                    </button>
                    {renderFileMarkButtons(entry, displayFileLabel(entry))}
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
          ) : effectiveTree.length === 0 ? (
            <div className="project-empty">This vault has no notes yet.</div>
          ) : (
            <>
              {renderVirtualStarredDir()}
              {effectiveTree.map((node) => renderNode(node, 0))}
            </>
          )}
        </div>
      )}

      {menuPortal}

      {newNotebookFolder !== null &&
        onCreateNotebook &&
        (portalTarget
          ? createPortal(
              <NewNotebookDialog
                initialFolder={newNotebookFolder}
                entries={entries}
                onClose={() => setNewNotebookFolder(null)}
                onSubmit={async (payload) => {
                  await onCreateNotebook(payload);
                  if (payload.dir) expandDir(payload.dir);
                }}
              />,
              portalTarget,
            )
          : null)}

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
                      : modal.kind === 'new-board'
                        ? 'New board'
                        : modal.kind === 'new-drawing'
                          ? 'New drawing'
                          : modal.kind === 'new-canvas'
                            ? 'New canvas'
                            : modal.kind === 'new-dashboard'
                              ? 'New dashboard'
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
                : modal.kind === 'new-board'
                  ? 'New board'
                  : modal.kind === 'new-drawing'
                    ? 'New drawing'
                    : modal.kind === 'new-canvas'
                      ? 'New canvas'
                      : modal.kind === 'new-dashboard'
                        ? 'New dashboard'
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
              ) : modal.kind === 'new-dashboard' ? (
                <>
                  <label className="notes-field">
                    <span>Dashboard name</span>
                    <input
                      type="text"
                      value={inputVal}
                      onChange={(e) => setInputVal(e.target.value)}
                      placeholder="Home"
                      autoFocus
                      disabled={busy}
                    />
                  </label>
                  <label className="notes-field">
                    <span>Folder</span>
                    <select
                      value={moveDestDir}
                      onChange={(e) => setMoveDestDir(e.target.value)}
                      disabled={busy}
                    >
                      <option value="">/ (Vault root)</option>
                      {allFolders.map((dir) => (
                        <option key={dir} value={dir}>
                          {dir}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              ) : (
                <label className="notes-field">
                  <span>
                    {modal.kind === 'new-note'
                      ? 'Note title or path'
                      : modal.kind === 'new-board'
                        ? 'Board name'
                        : modal.kind === 'new-drawing'
                          ? `Drawing name (in ${modal.folder !== null ? (modal.folder || 'vault root') : (excalidrawConfig.folder || 'vault root')})`
                          : modal.kind === 'new-canvas'
                            ? `Canvas name${modal.folder ? ` (in ${modal.folder})` : ''}`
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
                        : modal.kind === 'new-board'
                          ? 'Project board'
                          : modal.kind === 'new-drawing'
                            ? buildNewExcalidrawFilename(excalidrawConfig)
                            : modal.kind === 'new-canvas'
                              ? 'Architecture'
                              : modal.kind === 'new-folder'
                                ? 'Projects'
                                : ''
                    }
                    autoFocus
                    required={modal.kind !== 'new-canvas'}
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
                ) : modal.kind === 'new-dashboard' ? (
                <>
                  <label className="notes-field">
                    <span>Dashboard name</span>
                    <input
                      type="text"
                      value={inputVal}
                      onChange={(e) => setInputVal(e.target.value)}
                      placeholder="Home"
                      autoFocus
                      disabled={busy}
                    />
                  </label>
                  <label className="notes-field">
                    <span>Folder</span>
                    <select
                      value={moveDestDir}
                      onChange={(e) => setMoveDestDir(e.target.value)}
                      disabled={busy}
                    >
                      <option value="">/ (Vault root)</option>
                      {allFolders.map((dir) => (
                        <option key={dir} value={dir}>
                          {dir}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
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
                      : modal.kind === 'new-note' ||
                          modal.kind === 'new-board' ||
                          modal.kind === 'new-drawing' ||
                          modal.kind === 'new-canvas' ||
                          modal.kind === 'new-dashboard' ||
                          modal.kind === 'new-folder'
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
                title={
                  !confirmDelete.isDir && confirmDelete.pinned
                    ? 'Delete pinned note?'
                    : `Delete "${confirmDelete.name}"?`
                }
                body={
                  !confirmDelete.isDir && confirmDelete.pinned
                    ? `"${confirmDelete.name}" is pinned. Delete it anyway? This moves the file to the vault Trash (version store tombstone), where it can be restored.`
                    : 'This moves the file(s) to the vault Trash (version store tombstone), where they can be restored.'
                }
                confirmLabel="Delete"
                danger
                onCancel={() => setConfirmDelete(null)}
                onConfirm={() => {
                  const target = confirmDelete;
                  setConfirmDelete(null);
                  void (async () => {
                    try {
                      await onDeleteEntry(target.path);
                      if (target.isDir) {
                        updateCollapsedDirs((prev) => {
                          const next = removeCollapsedDirsUnder(prev, target.path);
                          return next.size === prev.size ? prev : next;
                        });
                      }
                    } catch {
                      /* caller handles errors */
                    }
                  })();
                }}
              />,
              portalTarget,
            )
          : null)}
      {confirmPurgeTrash &&
        (portalTarget
          ? createPortal(
              <ConfirmDialog
                title={
                  confirmPurgeTrash.kind === 'all'
                    ? 'Empty Trash?'
                    : `Delete "${confirmPurgeTrash.item.name}" permanently?`
                }
                body={
                  confirmPurgeTrash.kind === 'all'
                    ? `Permanently delete ${trashEntries.length} ${trashEntries.length === 1 ? 'item' : 'items'} and their saved version history from Trash? This cannot be undone.`
                    : `"${confirmPurgeTrash.item.relPath}" and its saved version history will be permanently removed from Trash. This cannot be undone.`
                }
                confirmLabel={
                  confirmPurgeTrash.kind === 'all'
                    ? trashBusy
                      ? 'Emptying…'
                      : 'Empty trash'
                    : trashBusy
                      ? 'Deleting…'
                      : 'Delete permanently'
                }
                danger
                busy={trashBusy}
                onCancel={() => {
                  if (!trashBusy) setConfirmPurgeTrash(null);
                }}
                onConfirm={() => {
                  const target = confirmPurgeTrash;
                  void (async () => {
                    setTrashBusy(true);
                    try {
                      if (target.kind === 'all') {
                        await onEmptyTrash?.();
                      } else {
                        await onDeleteTrashItem?.(target.item.versionId);
                      }
                      setConfirmPurgeTrash(null);
                    } catch {
                      /* caller handles errors */
                    } finally {
                      setTrashBusy(false);
                    }
                  })();
                }}
              />,
              portalTarget,
            )
          : null)}
    </div>
  );
});
