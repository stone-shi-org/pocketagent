import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CALENDAR_VIRTUAL_PATH,
  createNewCanvasContent,
  createNewDashboardMarkdown,
  createNewExcalidrawContent,
  createNewKanbanBoardMarkdown,
  normalizeVaultDashboardsConfig,
  type DocFileEntry,
  type DocTrashEntry,
  type DocWorkspaceTruncationReason,
  type NoteRenamePreviewResponse,
  type NoteVaultInfo,
  type VaultConfigResponse,
  type VaultTagItem,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useVaultEvents } from '../notes/useVaultEvents.js';
import { useVaultIcons } from '../notes/vault-icons-store.js';
import {
  emitVaultTreeChanged,
  subscribeVaultTagFilter,
  subscribeVaultTreeChanged,
} from '../notes/vault-sidebar-bus.js';
import { stripMarkdownExtension } from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';
import { VaultFileTree, type VaultFileTreeHandle } from './VaultFileTree.js';
import {
  VaultIconPickerDialog,
  type VaultIconPickerTarget,
} from './VaultIconPickerDialog.js';
import { VaultPinnedDashboards } from './VaultPinnedDashboards.js';
import { VaultTagsView } from './VaultTagsView.js';

const TREE_REFRESH_DEBOUNCE_MS = 180;

interface Props {
  vault: NoteVaultInfo;
  selectedPath: string | null;
  onSelectNote: (notePath: string | undefined) => void;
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
  onSelectNote,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hostId = endpoint.id;
  const vaultId = vault.id;

  const [tab, setTab] = useState<'files' | 'tags'>('files');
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
    linkCount: number;
    affectedCount: number;
  } | null>(null);
  const [undoingRename, setUndoingRename] = useState(false);

  const activeTagRef = useRef<string | null>(null);
  activeTagRef.current = activeTag;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treeRef = useRef<VaultFileTreeHandle | null>(null);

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
    return () => {
      unsubTree();
      unsubTag();
    };
  }, [hostId, vaultId, scheduleRefresh, loadTags]);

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
    onSelectNote(created.path);
  };

  const handleCreateBoard = async (relPath: string): Promise<void> => {
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewKanbanBoardMarkdown(),
    });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    onSelectNote(created.path);
  };

  const handleCreateDrawing = async (relPath: string): Promise<void> => {
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewExcalidrawContent(vault.excalidrawConfig),
    });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    onSelectNote(created.path);
  };

  const handleCreateCanvas = async (relPath: string): Promise<void> => {
    const created = await api.createNote(vaultId, {
      path: relPath,
      content: createNewCanvasContent(),
    });
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    onSelectNote(created.path);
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
    onSelectNote(created.path);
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
      linkCount: res.totalLinkUpdates,
      affectedCount: res.updatedNotePaths.length,
    });
    await Promise.all([loadTree(), loadTags()]);
    emitVaultTreeChanged({ hostId, vaultId });
    if (selectedPath === res.fromPath) {
      onSelectNote(res.toPath);
    } else if (selectedPath && selectedPath.startsWith(`${res.fromPath}/`)) {
      onSelectNote(`${res.toPath}/${selectedPath.slice(res.fromPath.length + 1)}`);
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
      if (selectedPath === target.toPath) {
        onSelectNote(target.fromPath);
      } else if (selectedPath && selectedPath.startsWith(`${target.toPath}/`)) {
        onSelectNote(`${target.fromPath}/${selectedPath.slice(target.toPath.length + 1)}`);
      }
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not undo rename.');
    } finally {
      setUndoingRename(false);
    }
  };

  const handleDeleteEntry = async (targetPath: string): Promise<void> => {
    await api.deleteDocWorkspaceFile(vaultId, targetPath);
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    if (selectedPath === targetPath || (selectedPath && selectedPath.startsWith(`${targetPath}/`))) {
      onSelectNote(undefined);
    }
  };

  const handleRestoreTrash = async (versionId: string): Promise<void> => {
    const res = await api.restoreDocWorkspaceTrash(vaultId, versionId);
    await loadTree();
    emitVaultTreeChanged({ hostId, vaultId });
    setTrashOpen(false);
    if (res.relPath) {
      onSelectNote(res.relPath);
    }
  };

  const handleUploadAttachment = async (file: File, dir: string): Promise<void> => {
    try {
      const uploaded = await api.uploadDocWorkspaceFile(vaultId, file, { dir });
      await loadTree();
      emitVaultTreeChanged({ hostId, vaultId });
      onSelectNote(uploaded.path);
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not upload file.');
    }
  };

  return (
    <div className="vault-sidebar-explorer" data-vault-id={vaultId}>
      <div className="vault-sidebar-explorer-bar">
        <div className="vault-sidebar-segmented" role="tablist" aria-label={`${vault.name} views`}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'}
            className={`vault-sidebar-seg-btn${tab === 'files' ? ' active' : ''}`}
            onClick={() => setTab('files')}
          >
            <Icon name="folder" size={12} />
            <span>Files</span>
            {activeTag && (
              <span className="vault-sidebar-tag-dot" title={`Filtered by #${activeTag}`} />
            )}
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
            <span>Tags</span>
            {vaultTags.length > 0 && <span className="vault-sidebar-seg-count">{vaultTags.length}</span>}
          </button>
        </div>

        <div className="vault-sidebar-actions">
          {tab === 'files' ? (
            <>
              <button
                type="button"
                className="vault-sidebar-icon-btn"
                onClick={() => treeRef.current?.openNewNote()}
                title="New note"
                aria-label={`New note in ${vault.name}`}
              >
                <Icon name="plus" size={13} />
              </button>
              <button
                type="button"
                className="vault-sidebar-icon-btn"
                onClick={() => treeRef.current?.openNewDashboard()}
                title="New dashboard"
                aria-label={`New dashboard in ${vault.name}`}
              >
                <Icon name="dashboard" size={13} />
              </button>
              <button
                type="button"
                className="vault-sidebar-icon-btn"
                onClick={() => treeRef.current?.openNewFolder()}
                title="New folder"
                aria-label={`New folder in ${vault.name}`}
              >
                <Icon name="folder" size={13} />
              </button>
              <button
                type="button"
                className="vault-sidebar-icon-btn"
                onClick={() => treeRef.current?.triggerUpload()}
                title="Upload attachment"
                aria-label={`Upload attachment to ${vault.name}`}
              >
                <Icon name="upload" size={13} />
              </button>
              <button
                type="button"
                className={`vault-sidebar-icon-btn${filterOpen ? ' active' : ''}`}
                onClick={() => setFilterOpen((v) => !v)}
                title="Filter files"
                aria-label={`Filter files in ${vault.name}`}
                aria-pressed={filterOpen}
              >
                <Icon name="search" size={13} />
              </button>
              <button
                type="button"
                className={`vault-sidebar-icon-btn${trashOpen ? ' active' : ''}`}
                onClick={() => setTrashOpen((v) => !v)}
                title="Trash (restorable deleted files)"
                aria-label={`Trash in ${vault.name}`}
                aria-pressed={trashOpen}
              >
                <Icon name="trash" size={13} />
                {trashEntries.length > 0 && (
                  <span className="vault-sidebar-badge">{trashEntries.length}</span>
                )}
              </button>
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
            onSelectDashboard={(p) => onSelectNote(p)}
            onVaultConfigUpdated={setVaultConfig}
            onRefreshIcons={refreshIcons}
            onApiError={onApiError}
          />
          <button
            type="button"
            className={`vault-virtual-entry${selectedPath === CALENDAR_VIRTUAL_PATH ? ' active' : ''}`}
            data-virtual-entry="calendar"
            aria-current={selectedPath === CALENDAR_VIRTUAL_PATH ? 'page' : undefined}
            onClick={() => onSelectNote(CALENDAR_VIRTUAL_PATH)}
          >
            <Icon name="calendar" size={14} className="vault-virtual-entry-icon" />
            <span>Calendar</span>
          </button>
        </div>
        {loadingTree ? (
          <div className="vault-sidebar-loading">Loading files…</div>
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
            onSelectFile={(p) => onSelectNote(p)}
            onCreateNote={handleCreateNote}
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
            onUploadAttachment={handleUploadAttachment}
            iconsData={iconsData}
            onChangeIcon={handleOpenIconPicker}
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
