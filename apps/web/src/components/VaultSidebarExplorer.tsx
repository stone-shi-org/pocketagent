import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CALENDAR_VIRTUAL_PATH,
  KNOWLEDGE_HUB_VIRTUAL_PATH,
  createNewCanvasContent,
  createNewDashboardMarkdown,
  createNewExcalidrawContent,
  createNewKanbanBoardMarkdown,
  normalizeVaultDashboardsConfig,
  type DocFileEntry,
  type DocTrashEntry,
  type DocWorkspaceTruncationReason,
  type NoteRenamePreviewResponse,
  type NoteSearchHit,
  type NoteVaultInfo,
  type VaultConfigResponse,
  type VaultTagItem,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useVaultEvents } from '../notes/useVaultEvents.js';
import { useVaultIcons } from '../notes/vault-icons-store.js';
import {
  emitVaultNoteOpenIntent,
  emitVaultPathMutation,
  emitVaultTreeChanged,
  subscribeVaultConfigChanged,
  subscribeVaultRevealFile,
  subscribeVaultTagFilter,
  subscribeVaultTreeChanged,
} from '../notes/vault-sidebar-bus.js';
import { stripMarkdownExtension } from '../notes/wikilink-resolver.js';
import { Icon, type IconName } from './Icon.js';
import { MenuItem } from './MenuItem.js';
import {
  submitCreateNotebookPayload,
  type CreateNotebookRequestPayload,
} from './NewNotebookDialog.js';
import {
  PortalContextMenu,
  positionFromTriggerElement,
  type ContextMenuPosition,
} from './PortalContextMenu.js';
import { VaultFileTree, type VaultFileTreeHandle } from './VaultFileTree.js';
import {
  VaultIconPickerDialog,
  type VaultIconPickerTarget,
} from './VaultIconPickerDialog.js';
import { VaultPinnedDashboards } from './VaultPinnedDashboards.js';
import { VaultSearchPanel } from './VaultSearchPanel.js';
import { VaultTagsView } from './VaultTagsView.js';

const TREE_REFRESH_DEBOUNCE_MS = 180;
const ACTION_SLOT_PX = 25; // 24px button + 1px gap
const BAR_GAP_PX = 6;
const COMPACT_BAR_WIDTH_PX = 215;

interface ExplorerAction {
  id: string;
  icon: IconName;
  title: string;
  ariaLabel: string;
  menuLabel: string;
  active?: boolean;
  badge?: number;
  menuValue?: string;
  onClick: () => void;
}

interface Props {
  vault: NoteVaultInfo;
  selectedPath: string | null;
  pinnedOnly?: boolean;
  onSelectNote: (notePath: string | undefined) => void;
  onNotePinChanged?: () => Promise<void> | void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-201: Embedded Files + Tags explorer mounted directly beneath a collapsible
 * vault row inside the main left sidebar (`DesktopShell` -> `NotesSection`).
 *
 * Replaces the redundant nested left pane that previously appeared inside
 * `NotesVaultPage` on desktop, keeping live SSE updates, link-updating renames,
 * tag filtering, and Trash restoration right in the primary sidebar.
 */
export function VaultSidebarExplorer({
  vault,
  selectedPath,
  pinnedOnly = false,
  onSelectNote,
  onNotePinChanged,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hostId = endpoint.id;
  const vaultId = vault.id;

  const [tab, setTab] = useState<'files' | 'search' | 'tags'>('files');
  const [filterOpen, setFilterOpen] = useState(false);
  const [entries, setEntries] = useState<DocFileEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [truncationReason, setTruncationReason] = useState<DocWorkspaceTruncationReason | null>(null);
  const [maxEntries, setMaxEntries] = useState<number | null>(null);
  const [trashEntries, setTrashEntries] = useState<DocTrashEntry[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [loadingTree, setLoadingTree] = useState(true);
  const [treeError, setTreeError] = useState<string | null>(null);

  const [vaultTags, setVaultTags] = useState<VaultTagItem[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [tagMatchingPaths, setTagMatchingPaths] = useState<Set<string> | null>(null);
  const [iconPickerTarget, setIconPickerTarget] = useState<VaultIconPickerTarget | null>(null);
  const [vaultConfig, setVaultConfig] = useState<VaultConfigResponse | null>(null);

  const { iconsData, refresh: refreshIcons } = useVaultIcons(api, hostId, vaultId);

  const [lastRenameUndo, setLastRenameUndo] = useState<{
    changeId: string;
    fromPath: string;
    toPath: string;
    isDir: boolean;
    linkCount: number;
    affectedCount: number;
  } | null>(null);
  const [undoingRename, setUndoingRename] = useState(false);

  const activeTagRef = useRef<string | null>(null);
  activeTagRef.current = activeTag;
  const onNotePinChangedRef = useRef(onNotePinChanged);
  onNotePinChangedRef.current = onNotePinChanged;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treeRef = useRef<VaultFileTreeHandle | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const segmentedRef = useRef<HTMLDivElement | null>(null);
  const [maxInlineActions, setMaxInlineActions] = useState<number>(2);
  const [compactBar, setCompactBar] = useState<boolean>(false);
  const [actionsMenuPos, setActionsMenuPos] = useState<ContextMenuPosition | null>(null);

  const loadTree = useCallback(async (): Promise<void> => {
    try {
      const [treeRes, trashRes] = await Promise.all([
        api.getVaultTree(vaultId),
        api.listDocWorkspaceTrash(vaultId).catch(() => ({ entries: [] })),
      ]);
      setEntries(treeRes.entries);
      setTruncated(Boolean(treeRes.truncated));
      setTruncationReason(treeRes.truncationReason ?? null);
      setMaxEntries(treeRes.maxEntries ?? null);
      setTrashEntries(trashRes.entries);
      setTreeError(null);
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not load vault files.');
    } finally {
      setLoadingTree(false);
    }
  }, [api, vaultId, onApiError]);

  const loadTags = useCallback(
    async (filterTag?: string | null): Promise<void> => {
      setLoadingTags(true);
      try {
        const target = filterTag !== undefined ? filterTag : activeTagRef.current;
        const res = await api.getVaultTags(vaultId, target ?? undefined);
        setVaultTags(res.tags);
        if (target && res.matchingPaths) {
          setTagMatchingPaths(new Set(res.matchingPaths));
        } else if (!target) {
          setTagMatchingPaths(null);
        }
      } catch {
        // Non-fatal tag load failure
      } finally {
        setLoadingTags(false);
      }
    },
    [api, vaultId],
  );

  const loadVaultConfig = useCallback(async (): Promise<void> => {
    try {
      const cfg = await api.getVaultConfig(vaultId);
      setVaultConfig(cfg);
    } catch {
      // Non-fatal config load failure
    }
  }, [api, vaultId]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void loadTree();
      void loadTags();
      void loadVaultConfig();
      void refreshIcons();
    }, TREE_REFRESH_DEBOUNCE_MS);
  }, [loadTree, loadTags, loadVaultConfig, refreshIcons]);

  useEffect(() => {
    setLoadingTree(true);
    void loadTree();
    void loadTags();
    void loadVaultConfig();
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [loadTree, loadTags, loadVaultConfig]);

  useVaultEvents({
    api,
    vaultId,
    onEvent: (event) => {
      if (
        event.type === 'file_changed' ||
        event.type === 'file_deleted' ||
        event.type === 'file_renamed' ||
        event.type === 'tree_changed' ||
        event.type === 'vault_resync' ||
        event.type === 'config_changed'
      ) {
        scheduleRefresh();
      }
    },
    onReconnect: () => {
      void loadTree();
      void loadTags();
    },
    onApiError,
  });

  useEffect(() => {
    const unsubTree = subscribeVaultTreeChanged((notice) => {
      if (notice.hostId === hostId && notice.vaultId === vaultId) {
        scheduleRefresh();
        if (notice.pinChanged) {
          void onNotePinChangedRef.current?.();
        }
      }
    });
    const unsubTag = subscribeVaultTagFilter((req) => {
      if (req.hostId !== hostId || req.vaultId !== vaultId) return;
      if (!req.tag) {
        setActiveTag(null);
        setTagMatchingPaths(null);
        return;
      }
      const cleaned = req.tag.trim().replace(/^#+/, '').toLowerCase();
      if (!cleaned) return;
      setActiveTag(cleaned);
      setTab('files');
      setTrashOpen(false);
      void loadTags(cleaned);
    });
    const unsubReveal = subscribeVaultRevealFile((req) => {
      if (req.hostId !== hostId || req.vaultId !== vaultId) return;
      setTab('files');
      setTrashOpen(false);
      setActiveTag(null);
      setTagMatchingPaths(null);
      requestAnimationFrame(() => {
        treeRef.current?.revealPath(req.path);
      });
    });
    const unsubConfig = subscribeVaultConfigChanged((notice) => {
      if (notice.hostId === hostId && notice.vaultId === vaultId) {
        void loadVaultConfig();
      }
    });
    return () => {
      unsubTree();
      unsubTag();
      unsubReveal();
      unsubConfig();
    };
  }, [hostId, vaultId, scheduleRefresh, loadTags, loadVaultConfig]);

  const openNotePreview = useCallback(
    (path: string) => {
      emitVaultNoteOpenIntent({ hostId, vaultId, path, mode: 'preview' });
      onSelectNote(path);
    },
    [hostId, vaultId, onSelectNote],
  );

  const openNotePermanent = useCallback(
    (path: string) => {
      emitVaultNoteOpenIntent({ hostId, vaultId, path, mode: 'permanent' });
      onSelectNote(path);
    },
    [hostId, vaultId, onSelectNote],
  );

  const openSearchHit = useCallback(
    (hit: NoteSearchHit) => {
      emitVaultNoteOpenIntent({
        hostId,
        vaultId,
        path: hit.path,
        mode: 'permanent',
        ...(hit.inkMatch?.page ? { page: hit.inkMatch.page } : {}),
        ...(hit.inkMatch?.date ? { date: hit.inkMatch.date } : {}),
        ...(hit.inkMatch?.groupId ? { highlightGroupId: hit.inkMatch.groupId } : {}),
      });
      onSelectNote(hit.path);
    },
    [hostId, vaultId, onSelectNote],
  );

  const handleSelectTag = async (rawTag: string): Promise<void> => {
    const cleaned = rawTag.trim().replace(/^#+/, '').toLowerCase();
    if (!cleaned) return;
    try {
      const res = await api.getVaultTags(vaultId, cleaned);
      setVaultTags(res.tags);
      setActiveTag(res.filteredTag ?? cleaned);
      setTagMatchingPaths(new Set(res.matchingPaths ?? []));
      setTab('files');
      setTrashOpen(false);
    } catch (err) {
      onApiError(err);
    }
  };

  const handleClearTag = (): void => {
    setActiveTag(null);
    setTagMatchingPaths(null);
  };

  const handleCreateNote = async (relPath: string): Promise<void> => {
    const title = stripMarkdownExtension(relPath.split('/').pop() ?? 'Untitled');
    const created = await api.createNote(vaultId, { path: relPath, content: `# ${title}\n\n` });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    openNotePermanent(created.path);
  };

  const handleCreateNotebook = async (payload: CreateNotebookRequestPayload): Promise<void> => {
    const created = await submitCreateNotebookPayload(api, vaultId, payload);
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    openNotePermanent(created.notebook.path);
  };

  const handleCreateBoard = async (relPath: string): Promise<void> => {
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewKanbanBoardMarkdown(),
    });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    openNotePermanent(created.path);
  };

  const handleCreateDrawing = async (relPath: string): Promise<void> => {
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewExcalidrawContent(vault.excalidrawConfig),
    });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    openNotePermanent(created.path);
  };

  const handleCreateCanvas = async (relPath: string): Promise<void> => {
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewCanvasContent(),
    });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    openNotePermanent(created.path);
  };

  /** PA-211: Creates a new dashboard note from starter template and pins it in `vault.json`. */
  const handleCreateDashboard = async (relPath: string): Promise<void> => {
    const title = stripMarkdownExtension(relPath.split('/').pop() ?? 'Dashboard');
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewDashboardMarkdown(title),
    });
    try {
      const cfg = await api.getVaultConfig(vaultId);
      if (!cfg.readOnly && !cfg.readOnlySections.includes('dashboards')) {
        const current = normalizeVaultDashboardsConfig(cfg.config.dashboards);
        if (!current.pinned.some((p) => p.path === created.path)) {
          const updated = await api.patchVaultConfig(vaultId, {
            baseVersion: cfg.version,
            patch: {
              dashboards: {
                pinned: [...current.pinned, { path: created.path }],
                ...(current.landingPage ? { landingPage: true } : {}),
              },
            },
          });
          setVaultConfig(updated);
        }
      }
    } catch {
      // Non-fatal: dashboard note was created even if pinning failed transiently.
    }
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    openNotePermanent(created.path);
  };

  const handleCreateFolder = async (relPath: string): Promise<void> => {
    await api.mkdirDocWorkspaceFile(vaultId, { path: relPath });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
  };

  const handleOpenIconPicker = (entry: DocFileEntry): void => {
    setIconPickerTarget({
      path: entry.path,
      label: entry.isDir ? entry.name : stripMarkdownExtension(entry.name),
      isDir: entry.isDir,
      currentIcon: iconsData?.icons[entry.path] ?? null,
    });
  };

  const handleApplyIcon = async (icon: string | null, color: string | null): Promise<void> => {
    if (!iconPickerTarget) return;
    if (iconPickerTarget.isDir) {
      const cfg = await api.getVaultConfig(vaultId);
      const nextVal = icon ? (color ? { icon, color } : { icon }) : null;
      await api.patchVaultConfig(vaultId, {
        baseVersion: cfg.version,
        patch: { folderIcons: { [iconPickerTarget.path]: nextVal } },
      });
    } else {
      await api.setVaultFileIcon(vaultId, {
        path: iconPickerTarget.path,
        icon,
        color,
      });
    }
    await refreshIcons();
    emitVaultTreeChanged({ hostId, vaultId });
  };

  const handlePreviewRename = async (
    fromPath: string,
    toPath: string,
  ): Promise<NoteRenamePreviewResponse> => {
    return api.previewVaultRename(vaultId, { fromPath, toPath });
  };

  const handleRenameEntry = async (
    fromPath: string,
    toPath: string,
    updateLinks = true,
  ): Promise<void> => {
    const res = await api.renameVaultEntry(vaultId, { fromPath, toPath, updateLinks });
    setLastRenameUndo({
      changeId: res.changeId,
      fromPath: res.fromPath,
      toPath: res.toPath,
      isDir: res.isDir,
      linkCount: res.totalLinkUpdates,
      affectedCount: res.updatedNotePaths.length,
    });
    await Promise.all([loadTree(), loadTags()]);
    emitVaultTreeChanged({ hostId, vaultId });
    const handled = emitVaultPathMutation({
      kind: 'renamed',
      hostId,
      vaultId,
      fromPath: res.fromPath,
      toPath: res.toPath,
      isDir: res.isDir,
    });
    if (!handled) {
      if (selectedPath === res.fromPath) {
        onSelectNote(res.toPath);
      } else if (selectedPath && selectedPath.startsWith(`${res.fromPath}/`)) {
        onSelectNote(`${res.toPath}/${selectedPath.slice(res.fromPath.length + 1)}`);
      }
    }
  };

  const handleUndoRename = async (): Promise<void> => {
    if (!lastRenameUndo || undoingRename) return;
    setUndoingRename(true);
    const target = lastRenameUndo;
    try {
      await api.undoVaultChange(vaultId, target.changeId, { confirmConflicts: false });
      setLastRenameUndo(null);
      await Promise.all([loadTree(), loadTags()]);
      emitVaultTreeChanged({ hostId, vaultId });
      const handled = emitVaultPathMutation({
        kind: 'renamed',
        hostId,
        vaultId,
        fromPath: target.toPath,
        toPath: target.fromPath,
        isDir: target.isDir,
      });
      if (!handled) {
        if (selectedPath === target.toPath) {
          onSelectNote(target.fromPath);
        } else if (selectedPath && selectedPath.startsWith(`${target.toPath}/`)) {
          onSelectNote(`${target.fromPath}/${selectedPath.slice(target.toPath.length + 1)}`);
        }
      }
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not undo rename.');
    } finally {
      setUndoingRename(false);
    }
  };

  const handleDeleteEntry = async (targetPath: string): Promise<void> => {
    const isDir =
      entries.some((e) => e.path === targetPath && e.isDir) ||
      entries.some((e) => e.path.startsWith(`${targetPath}/`));
    try {
      await api.deleteDocWorkspaceFile(vaultId, targetPath);
      await loadTree();
      emitVaultTreeChanged({ hostId, vaultId });
      await onNotePinChanged?.();
      const handled = emitVaultPathMutation({
        kind: 'deleted',
        hostId,
        vaultId,
        path: targetPath,
        isDir,
      });
      if (!handled) {
        if (selectedPath === targetPath || (selectedPath && selectedPath.startsWith(`${targetPath}/`))) {
          onSelectNote(undefined);
        }
      }
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not delete item.');
      throw err;
    }
  };

  const handleToggleNotePin = async (relPath: string, nextPinned: boolean): Promise<void> => {
    setEntries((prev) =>
      prev.map((entry) =>
        entry.path === relPath ? { ...entry, ...(nextPinned ? { pinned: true } : { pinned: undefined }) } : entry,
      ),
    );
    try {
      await api.setNotePin(vaultId, { path: relPath, pinned: nextPinned });
      emitVaultTreeChanged({ hostId, vaultId });
      await onNotePinChanged?.();
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not update note pin.');
      await loadTree();
    }
  };

  const handleToggleNoteStar = async (relPath: string, nextStarred: boolean): Promise<void> => {
    setEntries((prev) =>
      prev.map((entry) =>
        entry.path === relPath
          ? { ...entry, ...(nextStarred ? { starred: true } : { starred: undefined }) }
          : entry,
      ),
    );
    try {
      await api.setNoteStar(vaultId, { path: relPath, starred: nextStarred });
      emitVaultTreeChanged({ hostId, vaultId });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not update note star.');
      await loadTree();
    }
  };

  const handleRestoreTrash = async (versionId: string): Promise<void> => {
    const res = await api.restoreDocWorkspaceTrash(vaultId, versionId);
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    setTrashOpen(false);
    if (res.relPath) {
      openNotePermanent(res.relPath);
    }
  };

  const handleDeleteTrashItem = async (versionId: string): Promise<void> => {
    try {
      await api.deleteDocWorkspaceTrashItem(vaultId, versionId);
      await loadTree();
      emitVaultTreeChanged({ hostId, vaultId });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not delete item from trash.');
      throw err;
    }
  };

  const handleEmptyTrash = async (): Promise<void> => {
    try {
      await api.emptyDocWorkspaceTrash(vaultId);
      await loadTree();
      emitVaultTreeChanged({ hostId, vaultId });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not empty trash.');
      throw err;
    }
  };

  const handleUploadAttachment = async (file: File, dir: string): Promise<void> => {
    try {
      const uploaded = await api.uploadDocWorkspaceFile(vaultId, file, { dir });
      await loadTree();
      emitVaultTreeChanged({ hostId, vaultId });
      openNotePermanent(uploaded.path);
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not upload file.');
    }
  };

  const fileActions: ExplorerAction[] = [
    {
      id: 'new-note',
      icon: 'plus',
      title: 'New note',
      ariaLabel: `New note in ${vault.name}`,
      menuLabel: 'New note',
      onClick: () => treeRef.current?.openNewNote(),
    },
    {
      id: 'new-notebook',
      icon: 'notebook',
      title: 'New notebook',
      ariaLabel: `New notebook in ${vault.name}`,
      menuLabel: 'New notebook',
      onClick: () => treeRef.current?.openNewNotebook(),
    },
    {
      id: 'filter',
      icon: 'search',
      title: 'Filter files',
      ariaLabel: `Filter files in ${vault.name}`,
      menuLabel: 'Filter files',
      active: filterOpen,
      ...(filterOpen ? { menuValue: 'On' } : {}),
      onClick: () => setFilterOpen((v) => !v),
    },
    {
      id: 'new-folder',
      icon: 'folder',
      title: 'New folder',
      ariaLabel: `New folder in ${vault.name}`,
      menuLabel: 'New folder',
      onClick: () => treeRef.current?.openNewFolder(),
    },
    {
      id: 'upload',
      icon: 'upload',
      title: 'Upload attachment',
      ariaLabel: `Upload attachment to ${vault.name}`,
      menuLabel: 'Upload attachment',
      onClick: () => treeRef.current?.triggerUpload(),
    },
    {
      id: 'new-dashboard',
      icon: 'dashboard',
      title: 'New dashboard',
      ariaLabel: `New dashboard in ${vault.name}`,
      menuLabel: 'New dashboard',
      onClick: () => treeRef.current?.openNewDashboard(),
    },
    {
      id: 'trash',
      icon: 'trash',
      title: 'Trash (restorable deleted files)',
      ariaLabel: `Trash in ${vault.name}`,
      menuLabel: 'Trash',
      active: trashOpen,
      ...(trashEntries.length > 0 ? { badge: trashEntries.length } : {}),
      ...(trashEntries.length > 0
        ? { menuValue: String(trashEntries.length) }
        : trashOpen
          ? { menuValue: 'Open' }
          : {}),
      onClick: () => setTrashOpen((v) => !v),
    },
  ];

  const visibleFileActions = fileActions.slice(0, maxInlineActions);
  const overflowFileActions = fileActions.slice(maxInlineActions);
  const overflowHasActive = overflowFileActions.some((a) => a.active);
  const overflowBadgeTotal = overflowFileActions.reduce((sum, a) => sum + (a.badge ?? 0), 0);

  useLayoutEffect(() => {
    const measureBar = (): void => {
      const barEl = barRef.current;
      const segEl = segmentedRef.current;
      if (!barEl || !segEl) return;
      const barWidth = barEl.clientWidth;
      if (barWidth <= 0) return;
      const nextCompact = barWidth < COMPACT_BAR_WIDTH_PX;
      setCompactBar(nextCompact);
      const total = fileActions.length;
      const available = Math.max(0, barWidth - segEl.offsetWidth - BAR_GAP_PX);
      if (available >= total * ACTION_SLOT_PX - 1) {
        setMaxInlineActions(total);
      } else {
        const slotsBeforeOverflow = Math.floor((available - ACTION_SLOT_PX) / ACTION_SLOT_PX);
        setMaxInlineActions(Math.max(0, Math.min(total - 1, slotsBeforeOverflow)));
      }
    };

    measureBar();
    const barEl = barRef.current;
    if (!barEl || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(measureBar);
    ro.observe(barEl);
    return () => ro.disconnect();
  }, [tab, vaultTags.length, activeTag, compactBar, fileActions.length]);

  useEffect(() => {
    if (tab !== 'files' || overflowFileActions.length === 0) {
      setActionsMenuPos(null);
    }
  }, [tab, overflowFileActions.length]);

  return (
    <div className="vault-sidebar-explorer" data-vault-id={vaultId}>
      <div
        ref={barRef}
        className={`vault-sidebar-explorer-bar${compactBar ? ' compact' : ''}`}
      >
        <div
          ref={segmentedRef}
          className="vault-sidebar-segmented"
          role="tablist"
          aria-label={`${vault.name} views`}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'}
            className={`vault-sidebar-seg-btn${tab === 'files' ? ' active' : ''}`}
            onClick={() => setTab('files')}
          >
            <Icon name="folder" size={12} className="vault-sidebar-seg-icon" />
            <span className="vault-sidebar-seg-label">Files</span>
            {activeTag && (
              <span className="vault-sidebar-tag-dot" title={`Filtered by #${activeTag}`} />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'search'}
            data-testid="vault-sidebar-tab-search"
            className={`vault-sidebar-seg-btn${tab === 'search' ? ' active' : ''}`}
            onClick={() => setTab('search')}
          >
            <Icon name="search" size={12} className="vault-sidebar-seg-icon" />
            <span className="vault-sidebar-seg-label">Search</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tags'}
            className={`vault-sidebar-seg-btn${tab === 'tags' ? ' active' : ''}`}
            onClick={() => {
              setTab('tags');
              void loadTags();
            }}
          >
            <span className="vault-sidebar-hash" aria-hidden="true">#</span>
            <span className="vault-sidebar-seg-label">Tags</span>
            {vaultTags.length > 0 && <span className="vault-sidebar-seg-count">{vaultTags.length}</span>}
          </button>
        </div>

        <div className="vault-sidebar-actions">
          {tab === 'files' ? (
            <>
              {visibleFileActions.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  className={`vault-sidebar-icon-btn${action.active ? ' active' : ''}`}
                  onClick={action.onClick}
                  title={action.title}
                  aria-label={action.ariaLabel}
                  aria-pressed={action.active !== undefined ? action.active : undefined}
                >
                  <Icon name={action.icon} size={13} />
                  {action.badge !== undefined && action.badge > 0 && (
                    <span className="vault-sidebar-badge">{action.badge}</span>
                  )}
                </button>
              ))}
              {overflowFileActions.length > 0 && (
                <button
                  type="button"
                  className={`vault-sidebar-icon-btn${overflowHasActive || actionsMenuPos ? ' active' : ''}`}
                  onClick={(e) => {
                    if (actionsMenuPos) {
                      setActionsMenuPos(null);
                      return;
                    }
                    const estimatedHeight = overflowFileActions.length * 36 + 12;
                    setActionsMenuPos(positionFromTriggerElement(e.currentTarget, estimatedHeight, 188));
                  }}
                  title="More actions"
                  aria-label={`More actions in ${vault.name}`}
                  aria-haspopup="menu"
                  aria-expanded={actionsMenuPos !== null}
                >
                  <Icon name="ellipsis" size={14} />
                  {overflowBadgeTotal > 0 && (
                    <span className="vault-sidebar-badge">{overflowBadgeTotal}</span>
                  )}
                </button>
              )}
              {actionsMenuPos && overflowFileActions.length > 0 && (
                <PortalContextMenu
                  pos={actionsMenuPos}
                  onClose={() => setActionsMenuPos(null)}
                  ariaLabel={`Actions for ${vault.name}`}
                >
                  {overflowFileActions.map((action) => (
                    <MenuItem
                      key={action.id}
                      label={action.menuLabel}
                      {...(action.menuValue !== undefined ? { value: action.menuValue } : {})}
                      onClick={() => {
                        setActionsMenuPos(null);
                        action.onClick();
                      }}
                    />
                  ))}
                </PortalContextMenu>
              )}
            </>
          ) : (
            <button
              type="button"
              className="vault-sidebar-icon-btn"
              onClick={() => {
                void loadTree();
                void loadTags();
              }}
              title="Refresh tags"
              aria-label={`Refresh tags in ${vault.name}`}
            >
              <Icon name="rotate" size={13} />
            </button>
          )}
        </div>
      </div>

      {lastRenameUndo && (
        <div className="vault-sidebar-undo-bar" role="status">
          <span className="vault-sidebar-undo-text" title={`${lastRenameUndo.fromPath} → ${lastRenameUndo.toPath}`}>
            Renamed ({lastRenameUndo.linkCount} {lastRenameUndo.linkCount === 1 ? 'link' : 'links'})
          </span>
          <button
            type="button"
            className="notes-link-btn"
            disabled={undoingRename}
            onClick={() => void handleUndoRename()}
          >
            {undoingRename ? 'Undoing…' : 'Undo'}
          </button>
          <button
            type="button"
            className="vault-sidebar-undo-close"
            onClick={() => setLastRenameUndo(null)}
            aria-label="Dismiss rename notice"
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      {treeError && (
        <div className="error-box vault-sidebar-error" role="alert">
          {treeError}
        </div>
      )}

      <div className="vault-sidebar-explorer-body">
        <div className="vault-sidebar-shortcuts">
          <VaultPinnedDashboards
            vaultId={vaultId}
            vaultConfig={vaultConfig}
            iconsData={iconsData}
            selectedPath={selectedPath}
            onSelectDashboard={(p) => openNotePermanent(p)}
            onVaultConfigUpdated={setVaultConfig}
            onRefreshIcons={refreshIcons}
            onApiError={onApiError}
          />
          <button
            type="button"
            className={`vault-virtual-entry${selectedPath === CALENDAR_VIRTUAL_PATH ? ' active' : ''}`}
            data-virtual-entry="calendar"
            aria-current={selectedPath === CALENDAR_VIRTUAL_PATH ? 'page' : undefined}
            onClick={() => openNotePermanent(CALENDAR_VIRTUAL_PATH)}
          >
            <Icon name="calendar" size={14} className="vault-virtual-entry-icon" />
            <span>Calendar</span>
          </button>
          {vaultConfig?.config.knowledge?.enabled === true && (
            <button
              type="button"
              className={`vault-virtual-entry${selectedPath === KNOWLEDGE_HUB_VIRTUAL_PATH ? ' active' : ''}`}
              data-virtual-entry="knowledge"
              aria-current={selectedPath === KNOWLEDGE_HUB_VIRTUAL_PATH ? 'page' : undefined}
              onClick={() => openNotePermanent(KNOWLEDGE_HUB_VIRTUAL_PATH)}
            >
              <Icon name="brain" size={14} className="vault-virtual-entry-icon" />
              <span>Knowledge Hub</span>
            </button>
          )}
        </div>
        {loadingTree ? (
          <div className="vault-sidebar-loading">Loading files…</div>
        ) : tab === 'search' ? (
          <VaultSearchPanel
            vaultId={vaultId}
            vaultName={vault.name}
            iconsData={iconsData}
            onSelectHit={openSearchHit}
            onApiError={onApiError}
          />
        ) : tab === 'tags' ? (
          <VaultTagsView
            tags={vaultTags}
            loading={loadingTags}
            activeTag={activeTag}
            onSelectTag={(t) => void handleSelectTag(t)}
            onClearTag={handleClearTag}
          />
        ) : (
          <VaultFileTree
            ref={treeRef}
            hostId={hostId}
            vaultId={vaultId}
            embedded
            showFilter={filterOpen}
            onCloseFilter={() => setFilterOpen(false)}
            entries={entries}
            obsidianConfig={vault.obsidianConfig}
            selectedPath={selectedPath}
            trashEntries={trashEntries}
            trashOpen={trashOpen}
            activeTag={activeTag}
            tagMatchingPaths={tagMatchingPaths}
            onClearTagFilter={handleClearTag}
            truncated={truncated}
            truncationReason={truncationReason}
            maxEntries={maxEntries}
            onToggleTrash={() => setTrashOpen((v) => !v)}
            onSelectFile={(p) => openNotePreview(p)}
            onOpenFilePermanent={(p) => openNotePermanent(p)}
            onCreateNote={handleCreateNote}
            onCreateNotebook={handleCreateNotebook}
            onCreateBoard={handleCreateBoard}
            onCreateDrawing={handleCreateDrawing}
            excalidrawConfig={vault.excalidrawConfig}
            onCreateCanvas={handleCreateCanvas}
            onCreateDashboard={handleCreateDashboard}
            onCreateFolder={handleCreateFolder}
            onPreviewRename={handlePreviewRename}
            onRenameEntry={handleRenameEntry}
            onDeleteEntry={handleDeleteEntry}
            onRestoreTrash={handleRestoreTrash}
            onDeleteTrashItem={handleDeleteTrashItem}
            onEmptyTrash={handleEmptyTrash}
            onUploadAttachment={handleUploadAttachment}
            iconsData={iconsData}
            onChangeIcon={handleOpenIconPicker}
            pinnedOnly={pinnedOnly}
            onTogglePin={handleToggleNotePin}
            onToggleStar={handleToggleNoteStar}
          />
        )}
      </div>

      {iconPickerTarget && (
        <VaultIconPickerDialog
          vaultId={vaultId}
          target={iconPickerTarget}
          iconsData={iconsData}
          onSelect={handleApplyIcon}
          onCustomIconsChanged={async () => {
            await refreshIcons();
          }}
          onClose={() => setIconPickerTarget(null)}
        />
      )}
    </div>
  );
}
