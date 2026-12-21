import { useEffect, useState } from 'react';
import {
  buildNewCanvasPath,
  buildNewDashboardPath,
  buildNewExcalidrawPath,
  createNewCanvasContent,
  createNewDashboardMarkdown,
  createNewExcalidrawContent,
  isInkNotebookPath,
  normalizeVaultDashboardsConfig,
  VAULT_SETTINGS_VIRTUAL_PATH,
  type ClipUrlResponse,
  type DocFileEntry,
  type DocWorkspaceIndexMode,
  type NoteCaptureResponse,
  type NoteVaultInfo,
  type PlannerWorkspace,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi, useHostEndpoint, useHubHostId } from '../hosts/HostContext.js';
import type { HostRecord } from '../hosts/host-status.js';
import {
  loadCollapsedVaults,
  loadNotesCollapsed,
  saveCollapsedVaults,
  saveNotesCollapsed,
} from '../hosts/tree-pref.js';
import {
  buildClipIngestPrompt,
  describeCaptureSyncOutcome,
} from '../notes/capture-pref.js';
import {
  breakoutHostSegment,
  openBreakoutWindow,
  openInkBreakoutWindow,
} from '../notes/breakout.js';
import { describeVaultSyncBadge } from '../notes/sync-format.js';
import { getLastOpenedNotePath } from '../notes/vault-last-note-pref.js';
import { resolveVaultTitleNotePath } from '../notes/vault-title-target.js';
import {
  emitVaultNoteOpenIntent,
  emitVaultTreeChanged,
  subscribeVaultRevealFile,
  subscribeVaultTagFilter,
} from '../notes/vault-sidebar-bus.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { CreateVaultDialog } from './CreateVaultDialog.js';
import { HubNotesSearch } from './HubNotesSearch.js';
import { Icon } from './Icon.js';
import { MenuItem, MenuSeparator } from './MenuItem.js';
import {
  NewNotebookDialog,
  submitCreateNotebookPayload,
  type CreateNotebookRequestPayload,
} from './NewNotebookDialog.js';
import { NotesQuickCaptureSheet } from './NotesQuickCaptureSheet.js';
import { codeServerLink, GIT_STATUS_LABEL, isShortGitBranch } from './ProjectList.js';
import {
  PortalContextMenu,
  positionFromContextMenuEvent,
  positionFromTriggerElement,
  type ContextMenuPosition,
} from './PortalContextMenu.js';
import { VaultSidebarExplorer } from './VaultSidebarExplorer.js';

interface Props {
  vaults: NoteVaultInfo[];
  plannerWorkspaces?: PlannerWorkspace[] | null;
  activeVaultId?: string | null;
  /** PA-201: Currently open note path inside `activeVaultId`, highlighted in the inline explorer. */
  activeNotePath?: string | null;
  /** PA-201: Render collapsible Files/Tags explorer directly under each vault in the main left sidebar (desktop). */
  inlineVaultExplorer?: boolean;
  search?: string;
  liveOnly?: boolean;
  pinnedOnly?: boolean;
  codeServerBaseUrl?: string | null;
  /** PA-196: true when served behind a PocketAgent Hub. */
  hubMode?: boolean;
  /** PA-196: render the inline compact cross-host Notes search box directly in this section (single-host view). */
  showHubSearchBox?: boolean;
  hubHosts?: readonly HostRecord[];
  onOpenHubNote?: (routingHostId: string, vaultId: string, notePath: string) => void;
  onOpenHubNotesSearch?: (query?: string) => void;
  onOpenVault: (vaultId: string, notePath?: string) => void;
  /** PA-219: Clicking the vault title itself opens the vault according to landing/recent note rules. */
  onOpenVaultTitle?: (vaultId: string) => void;
  /** PA-255: Phone in-place breakout navigation (when omitted, desktop opens a named popup window). */
  onOpenBreakout?: (vaultId: string, notePath?: string) => void;
  /** Mirror a vault pin toggle onto any open tab without opening a new one. */
  onVaultPinChanged?: (vaultId: string, pinned: boolean) => void;
  onComposeInVault: (cwd: string) => void;
  onOpenPlannerChat: (chatId: string) => void;
  onRefresh: () => Promise<void>;
  onApiError: (error: unknown) => void;
}

/**
 * PA-188 (Notes 1): "Notes" — fourth top-level home-screen category, rendered
 * in the exact same position in both `ProjectsPage` (phone) and `DesktopShell`
 * (desktop): Pocket Agents → Shell → Notes → Projects.
 *
 * Vaults are kept out of the Projects list and out of Pocket Agents' Workspaces
 * list so every vault lives in one obvious home.
 */
export function NotesSection({
  vaults,
  plannerWorkspaces,
  activeVaultId = null,
  activeNotePath = null,
  inlineVaultExplorer = false,
  search = '',
  liveOnly = false,
  pinnedOnly = false,
  codeServerBaseUrl = null,
  hubMode = false,
  showHubSearchBox = false,
  hubHosts = [],
  onOpenHubNote,
  onOpenHubNotesSearch,
  onOpenVault,
  onOpenVaultTitle,
  onOpenBreakout,
  onVaultPinChanged,
  onComposeInVault,
  onOpenPlannerChat,
  onRefresh,
  onApiError,
}: Props): JSX.Element | null {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hubHostId = useHubHostId();
  const hostId = endpoint.id;

  const [collapsed, setCollapsed] = useState(() => loadNotesCollapsed(hostId));
  const [collapsedVaults, setCollapsedVaults] = useState<Set<string>>(() => loadCollapsedVaults(hostId));
  const [showCreate, setShowCreate] = useState(false);
  const [captureModal, setCaptureModal] = useState<{ open: boolean; vaultId: string | null }>({
    open: false,
    vaultId: null,
  });
  const [lastCapture, setLastCapture] = useState<NoteCaptureResponse | null>(null);
  const [lastClip, setLastClip] = useState<{ vaultId: string; clip: ClipUrlResponse } | null>(null);
  const [openMenu, setOpenMenu] = useState<{ vaultId: string; pos: ContextMenuPosition } | null>(
    null,
  );
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<NoteVaultInfo | null>(null);
  const [confirmEmbeddingsVault, setConfirmEmbeddingsVault] = useState<NoteVaultInfo | null>(null);
  const [newNotebookVault, setNewNotebookVault] = useState<{
    vault: NoteVaultInfo;
    entries: DocFileEntry[];
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCollapsed(loadNotesCollapsed(hostId));
    setCollapsedVaults(loadCollapsedVaults(hostId));
  }, [hostId]);

  // PA-201 / PA-248: Clicking a `#tag` inside an open note or choosing
  // "Reveal in file tree" on a note tab auto-expands the vault in the main
  // left sidebar so the file row is immediately visible.
  useEffect(() => {
    if (!inlineVaultExplorer) return;
    const expandFor = (vaultId: string): void => {
      setCollapsed(false);
      saveNotesCollapsed(hostId, false);
      setCollapsedVaults((prev) => {
        if (!prev.has(vaultId)) return prev;
        const next = new Set(prev);
        next.delete(vaultId);
        saveCollapsedVaults(hostId, next);
        return next;
      });
    };
    const unsubTag = subscribeVaultTagFilter((req) => {
      if (req.hostId !== hostId) return;
      expandFor(req.vaultId);
    });
    const unsubReveal = subscribeVaultRevealFile((req) => {
      if (req.hostId !== hostId) return;
      expandFor(req.vaultId);
    });
    return () => {
      unsubTag();
      unsubReveal();
    };
  }, [hostId, inlineVaultExplorer]);

  const toggleVaultCollapsed = (vaultId: string): void => {
    setCollapsedVaults((prev) => {
      const next = new Set(prev);
      if (next.has(vaultId)) next.delete(vaultId);
      else next.add(vaultId);
      saveCollapsedVaults(hostId, next);
      return next;
    });
  };

  const expandVault = (vaultId: string): void => {
    setCollapsedVaults((prev) => {
      if (!prev.has(vaultId)) return prev;
      const next = new Set(prev);
      next.delete(vaultId);
      saveCollapsedVaults(hostId, next);
      return next;
    });
  };

  const handleOpenVaultTitle = (vaultId: string): void => {
    if (onOpenVaultTitle) {
      onOpenVaultTitle(vaultId);
      return;
    }
    const lastOpenedNotePath = getLastOpenedNotePath(hostId, vaultId);
    void (async () => {
      let rawDashboards: unknown;
      try {
        const cfg = await api.getVaultConfig(vaultId);
        rawDashboards = cfg.config.dashboards;
      } catch {
        // Non-fatal: fall back to last opened note or vault root if config fails.
      }
      const targetPath = resolveVaultTitleNotePath({ rawDashboards, lastOpenedNotePath });
      onOpenVault(vaultId, targetPath);
    })();
  };

  const needle = search.trim().toLowerCase();
  const searching = needle.length > 0;

  // Under "Running", hide Notes unless actively searching.
  if (liveOnly && !searching) return null;

  const visible = vaults.filter(
    (v) =>
      (!pinnedOnly || Boolean(v.pinned) || (v.pinnedNoteCount ?? 0) > 0) &&
      (!searching ||
        v.name.toLowerCase().includes(needle) ||
        v.workspaceLabel.toLowerCase().includes(needle)),
  );

  // When searching or filtering to pinned and no vaults match, omit the empty section.
  if ((searching || pinnedOnly) && visible.length === 0) return null;

  const isCollapsed = !searching && !pinnedOnly && collapsed;

  const handleToggleVaultPin = async (vault: NoteVaultInfo): Promise<void> => {
    const nextPinned = !vault.pinned;
    onVaultPinChanged?.(vault.id, nextPinned);
    setBusyId(vault.id);
    setError(null);
    try {
      await api.setChatPin({ kind: 'vault', id: vault.id, pinned: nextPinned });
      await onRefresh();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update vault pin.');
    } finally {
      setBusyId(null);
    }
  };

  const toggleCollapsed = (): void => {
    setCollapsed((prev) => {
      const next = !prev;
      saveNotesCollapsed(hostId, next);
      return next;
    });
  };

  const handleRenameSubmit = async (id: string, nextName: string): Promise<void> => {
    const trimmed = nextName.trim();
    if (!trimmed) return;
    setBusyId(id);
    setError(null);
    try {
      await api.updateVault(id, { name: trimmed });
      setRenaming(null);
      await onRefresh();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not rename vault.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (vault: NoteVaultInfo): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      await api.removeVault(vault.id);
      setConfirmRemove(null);
      await onRefresh();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not remove vault.');
    } finally {
      setBusyId(null);
    }
  };

  const handleNewPocketChat = async (vault: NoteVaultInfo): Promise<void> => {
    const defaultAgent = plannerWorkspaces?.find((w) => w.isDefault) ?? plannerWorkspaces?.[0];
    setBusyId(vault.id);
    setError(null);
    try {
      const chat = await api.createPlannerChat({
        ...(defaultAgent ? { workspaceId: defaultAgent.id } : {}),
        docWorkspaceId: vault.id,
      });
      await onRefresh();
      onOpenPlannerChat(chat.id);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not start Pocket Agent chat.');
    } finally {
      setBusyId(null);
    }
  };

  const handleIngestClipInChat = async (
    targetVaultId: string,
    clip: ClipUrlResponse,
  ): Promise<void> => {
    const defaultAgent = plannerWorkspaces?.find((w) => w.isDefault) ?? plannerWorkspaces?.[0];
    setBusyId(targetVaultId);
    setError(null);
    try {
      const chat = await api.createPlannerChat({
        ...(defaultAgent ? { workspaceId: defaultAgent.id } : {}),
        docWorkspaceId: targetVaultId,
      });
      await api.queuePlannerPrompt(chat.id, {
        content: buildClipIngestPrompt(clip),
      });
      setLastClip(null);
      await onRefresh();
      onOpenPlannerChat(chat.id);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not start Pocket Agent chat.');
      throw err;
    } finally {
      setBusyId(null);
    }
  };

  const handleSyncVaultNow = async (vault: NoteVaultInfo): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      await api.syncVaultNow(vault.id);
      await onRefresh();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not sync vault.');
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePauseSync = async (vault: NoteVaultInfo): Promise<void> => {
    const currentlyPaused = vault.syncStatus?.paused ?? false;
    setBusyId(vault.id);
    setError(null);
    try {
      await api.updateVault(vault.id, { syncPaused: !currentlyPaused });
      await onRefresh();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update sync pause state.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSetVaultIndexMode = async (
    vault: NoteVaultInfo,
    nextMode: DocWorkspaceIndexMode,
  ): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      await api.updateVault(vault.id, { indexMode: nextMode });
      setConfirmEmbeddingsVault(null);
      await onRefresh();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update search index mode.');
    } finally {
      setBusyId(null);
    }
  };

  /** PA-296: Opens the New Notebook modal for a vault from the vault context menu. */
  const handleOpenNewNotebook = async (vault: NoteVaultInfo): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      let vaultEntries: DocFileEntry[] = [];
      try {
        const tree = await api.getVaultTree(vault.id);
        vaultEntries = tree.entries;
      } catch {
        // Proceed even if tree preview could not be loaded.
      }
      setNewNotebookVault({ vault, entries: vaultEntries });
    } finally {
      setBusyId(null);
    }
  };

  const handleSubmitNewNotebook = async (
    vault: NoteVaultInfo,
    payload: CreateNotebookRequestPayload,
  ): Promise<void> => {
    const created = await submitCreateNotebookPayload(api, vault.id, payload);
    emitVaultTreeChanged({ hostId, vaultId: vault.id });
    if (inlineVaultExplorer) expandVault(vault.id);
    emitVaultNoteOpenIntent({ hostId, vaultId: vault.id, path: created.notebook.path, mode: 'permanent' });
    onOpenVault(vault.id, created.notebook.path);
  };

  /** PA-209: Creates a new Excalidraw drawing in the plugin's configured folder and naming pattern. */
  const handleNewDrawing = async (vault: NoteVaultInfo): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      let existingPaths: string[] = [];
      try {
        const tree = await api.getVaultTree(vault.id);
        existingPaths = tree.entries.map((e) => e.path);
      } catch {
        // Proceed with timestamped filename if tree listing is unavailable.
      }
      const relPath = buildNewExcalidrawPath(vault.excalidrawConfig, { existingPaths });
      const created = await api.createNote(vault.id, {
        path: relPath,
        content: createNewExcalidrawContent(vault.excalidrawConfig),
      });
      emitVaultTreeChanged({ hostId, vaultId: vault.id });
      if (inlineVaultExplorer) expandVault(vault.id);
      emitVaultNoteOpenIntent({ hostId, vaultId: vault.id, path: created.path, mode: 'permanent' });
      onOpenVault(vault.id, created.path);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create Excalidraw drawing.');
    } finally {
      setBusyId(null);
    }
  };

  /** PA-210: Creates a new JSON Canvas (`.canvas`) file in the vault root. */
  const handleNewCanvas = async (vault: NoteVaultInfo): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      let existingPaths: string[] = [];
      try {
        const tree = await api.getVaultTree(vault.id);
        existingPaths = tree.entries.map((e) => e.path);
      } catch {
        // Proceed with default filename if tree listing is unavailable.
      }
      const relPath = buildNewCanvasPath({ existingPaths });
      const created = await api.createNote(vault.id, {
        path: relPath,
        content: createNewCanvasContent(),
      });
      emitVaultTreeChanged({ hostId, vaultId: vault.id });
      if (inlineVaultExplorer) expandVault(vault.id);
      emitVaultNoteOpenIntent({ hostId, vaultId: vault.id, path: created.path, mode: 'permanent' });
      onOpenVault(vault.id, created.path);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create canvas.');
    } finally {
      setBusyId(null);
    }
  };

  /** PA-211: Creates a new dashboard note from starter template and pins it in `vault.json`. */
  const handleNewDashboard = async (vault: NoteVaultInfo): Promise<void> => {
    setBusyId(vault.id);
    setError(null);
    try {
      let existingPaths = new Set<string>();
      try {
        const tree = await api.getVaultTree(vault.id);
        existingPaths = new Set(tree.entries.map((e) => e.path.toLowerCase()));
      } catch {
        // Proceed with default filename if tree listing is unavailable.
      }
      let baseName = 'Dashboard';
      let suffix = 1;
      while (existingPaths.has(buildNewDashboardPath('', baseName).toLowerCase())) {
        suffix++;
        baseName = `Dashboard ${suffix}`;
      }
      const relPath = buildNewDashboardPath('', baseName);
      const created = await api.createNote(vault.id, {
        path: relPath,
        content: createNewDashboardMarkdown(baseName),
      });
      try {
        const cfg = await api.getVaultConfig(vault.id);
        if (!cfg.readOnly && !cfg.readOnlySections.includes('dashboards')) {
          const current = normalizeVaultDashboardsConfig(cfg.config.dashboards);
          if (!current.pinned.some((p) => p.path === created.path)) {
            await api.patchVaultConfig(vault.id, {
              baseVersion: cfg.version,
              patch: {
                dashboards: {
                  pinned: [...current.pinned, { path: created.path }],
                  ...(current.landingPage ? { landingPage: true } : {}),
                },
              },
            });
          }
        }
      } catch {
        // Non-fatal: dashboard note was created even if pinning failed transiently.
      }
      emitVaultTreeChanged({ hostId, vaultId: vault.id });
      if (inlineVaultExplorer) expandVault(vault.id);
      emitVaultNoteOpenIntent({ hostId, vaultId: vault.id, path: created.path, mode: 'permanent' });
      onOpenVault(vault.id, created.path);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create dashboard.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="agents-section notes-section sidebar-segment">
      <div className="shell-head segment-head">
        <h2 className="section-heading">
          <button
            type="button"
            className="shell-head-toggle segment-toggle"
            onClick={toggleCollapsed}
            aria-expanded={!isCollapsed}
          >
            <span className="segment-icon-badge" aria-hidden="true">
              <Icon name="book" size={14} className="segment-icon" />
            </span>
            <span className="segment-label">Notes</span>
            <Icon name="chevron-down" className={`project-caret${isCollapsed ? ' closed' : ''}`} />
            {isCollapsed && vaults.length > 0 && <span className="project-count">{visible.length}</span>}
          </button>
        </h2>
        <span className="spacer" />
        {vaults.length > 0 && (
          <button
            type="button"
            className="notes-capture-btn"
            onClick={() => {
              setLastCapture(null);
              setLastClip(null);
              setCaptureModal({ open: true, vaultId: null });
            }}
            aria-label="Quick capture to Notes"
            title="Quick capture to today's daily note or inbox"
          >
            <Icon name="compose" size={15} />
            <span>Capture</span>
          </button>
        )}
        {hubMode && onOpenHubNotesSearch && (
          <button
            type="button"
            className="round-btn plain"
            onClick={() => onOpenHubNotesSearch()}
            aria-label="Search notes across hosts"
            title="Search notes across all hosts"
          >
            <Icon name="search" size={17} />
          </button>
        )}
        <button
          type="button"
          className="round-btn plain"
          onClick={() => setShowCreate(true)}
          aria-label="Add Notes vault"
          title="Create or clone a Notes vault"
        >
          <Icon name="plus" size={18} />
        </button>
      </div>

      {lastCapture && (
        <div className="notes-capture-banner" role="status" aria-live="polite">
          <div className="notes-capture-banner-main">
            <span className="notes-capture-banner-path">
              {lastCapture.target === 'task' ? (
                <>
                  Task added to <strong>{lastCapture.path}</strong>
                  {lastCapture.boardLane
                    ? ` › ${lastCapture.boardLane}`
                    : lastCapture.dailyHeading
                      ? ` › ${lastCapture.dailyHeading}`
                      : ''}
                </>
              ) : (
                <>
                  Captured to <strong>{lastCapture.path}</strong>
                </>
              )}
              {lastCapture.attachments.length > 0 && (
                <span>
                  {' '}
                  ({lastCapture.attachments.length}{' '}
                  {lastCapture.attachments.length === 1 ? 'file' : 'files'})
                </span>
              )}
            </span>
            {(() => {
              const syncInfo = describeCaptureSyncOutcome(lastCapture.syncStatus);
              return (
                <span className={`notes-capture-banner-sync tone-${syncInfo.tone}`}>
                  {syncInfo.label}
                </span>
              );
            })()}
          </div>
          <div className="notes-capture-banner-actions">
            <button
              type="button"
              className="notes-link-btn"
              onClick={() => {
                const targetVaultId = lastCapture.vaultId;
                const targetPath = lastCapture.path;
                setLastCapture(null);
                emitVaultNoteOpenIntent({
                  hostId,
                  vaultId: targetVaultId,
                  path: targetPath,
                  mode: 'permanent',
                });
                onOpenVault(targetVaultId, targetPath);
              }}
            >
              Open
            </button>
            <button
              type="button"
              className="notes-capture-banner-dismiss"
              onClick={() => setLastCapture(null)}
              aria-label="Dismiss capture confirmation"
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
      )}

      {lastClip && (
        <div className="notes-capture-banner" role="status" aria-live="polite">
          <div className="notes-capture-banner-main">
            <span className="notes-capture-banner-path">
              {lastClip.clip.deduplicated ? (
                <>
                  Already clipped — <strong>{lastClip.clip.path}</strong>
                </>
              ) : (
                <>
                  Clipped to <strong>{lastClip.clip.path}</strong>
                </>
              )}
            </span>
            {lastClip.clip.syncStatus && (() => {
              const syncInfo = describeCaptureSyncOutcome(lastClip.clip.syncStatus);
              return (
                <span className={`notes-capture-banner-sync tone-${syncInfo.tone}`}>
                  {syncInfo.label}
                </span>
              );
            })()}
          </div>
          <div className="notes-capture-banner-actions">
            <button
              type="button"
              className="notes-link-btn"
              onClick={() => {
                const targetVaultId = lastClip.vaultId;
                const targetPath = lastClip.clip.path;
                setLastClip(null);
                emitVaultNoteOpenIntent({
                  hostId,
                  vaultId: targetVaultId,
                  path: targetPath,
                  mode: 'permanent',
                });
                onOpenVault(targetVaultId, targetPath);
              }}
            >
              Open note
            </button>
            <button
              type="button"
              className="notes-link-btn"
              onClick={() => void handleIngestClipInChat(lastClip.vaultId, lastClip.clip).catch(() => undefined)}
            >
              Ingest in AI Chat
            </button>
            <button
              type="button"
              className="notes-capture-banner-dismiss"
              onClick={() => setLastClip(null)}
              aria-label="Dismiss clip confirmation"
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
      )}

      {hubMode && showHubSearchBox && !isCollapsed && onOpenHubNote && (
        <div className="notes-hub-search-inline">
          <HubNotesSearch
            compact
            hosts={hubHosts}
            onOpenNote={onOpenHubNote}
            {...(onOpenHubNotesSearch ? { onExpand: (q) => onOpenHubNotesSearch(q) } : {})}
            onApiError={onApiError}
          />
        </div>
      )}

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {!isCollapsed && visible.length === 0 && (
        <div className="project-empty notes-empty-row">
          <span>No vaults yet.</span>
          <button type="button" className="notes-link-btn" onClick={() => setShowCreate(true)}>
            Create or clone one
          </button>
        </div>
      )}

      {!isCollapsed &&
        visible.map((vault) => {
          const isActive = activeVaultId === vault.id;
          const hasPinnedNotes = (vault.pinnedNoteCount ?? 0) > 0;
          const vaultCollapsed = !(pinnedOnly && hasPinnedNotes) && collapsedVaults.has(vault.id);
          const codeServerHref =
            codeServerBaseUrl && vault.path
              ? codeServerLink(codeServerBaseUrl, vault.path, endpoint, hubHostId)
              : null;

          const syncBadge = describeVaultSyncBadge(vault.syncStatus);
          const showSyncBadge = syncBadge !== null && vault.syncStatus?.state !== 'no_remote';
          const showWatcherBadge = vault.watcherStatus?.state === 'degraded';
          const hasMeta = vault.isGitRepo || showSyncBadge || showWatcherBadge;
          const menuOpen = openMenu?.vaultId === vault.id;

          return (
            <div key={vault.id} className="project-block notes-vault-row">
              <div
                className={`project-head${hasMeta ? ' project-head--has-meta' : ''}${inlineVaultExplorer ? ' project-head--has-caret' : ''}${menuOpen ? ' menu-open' : ''}`}
                onContextMenu={(e) => {
                  if (renaming?.id === vault.id || busyId === vault.id) return;
                  const pos = positionFromContextMenuEvent(e, 320, 214);
                  setOpenMenu({ vaultId: vault.id, pos });
                }}
              >
                {renaming?.id === vault.id ? (
                  <form
                    className="doc-ws-rename-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleRenameSubmit(vault.id, renaming.name);
                    }}
                  >
                    <input
                      type="text"
                      value={renaming.name}
                      onChange={(e) => setRenaming({ id: vault.id, name: e.target.value })}
                      aria-label="Vault label"
                      autoFocus
                      disabled={busyId === vault.id}
                    />
                    <button type="submit" className="planner-btn" disabled={busyId === vault.id}>
                      Save
                    </button>
                    <button
                      type="button"
                      className="planner-btn"
                      onClick={() => setRenaming(null)}
                      disabled={busyId === vault.id}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`project-name notes-vault-btn${isActive ? ' active' : ''}`}
                      onClick={() => handleOpenVaultTitle(vault.id)}
                      title={vault.path}
                    >
                      <span className="project-name-stack">
                        <span className="project-name-row">
                          <span className="project-icon">
                            <Icon name="book" className="folder" />
                            {vault.pinned && (
                              <span className="project-icon-pin-overlay" aria-hidden="true">
                                <Icon name="pin" size={9} />
                              </span>
                            )}
                          </span>
                          <span className="project-label">{vault.name}</span>
                        </span>
                        {hasMeta && (
                          <span className="project-meta-row">
                            {vault.isGitRepo &&
                              (() => {
                                const branchText = vault.gitBranch ?? 'HEAD';
                                const shortMod = isShortGitBranch(branchText) ? ' project-git-badge--short' : '';
                                const statusMod = vault.gitStatus ? ` project-git-badge--${vault.gitStatus}` : '';
                                const statusLabel = vault.gitStatus ? GIT_STATUS_LABEL[vault.gitStatus] : null;
                                return (
                                  <span
                                    className={`project-git-badge${shortMod}${statusMod}`}
                                    title={[branchText, statusLabel].filter(Boolean).join(' · ')}
                                  >
                                    <Icon name="branch" size={12} className="project-git-icon" />
                                    <span className="project-git-branch">{branchText}</span>
                                    {vault.gitStatus && (
                                      <span
                                        className={`project-git-status project-git-status--${vault.gitStatus}`}
                                        role="img"
                                        aria-label={statusLabel ?? vault.gitStatus}
                                      />
                                    )}
                                  </span>
                                );
                              })()}
                            {showSyncBadge && syncBadge && (
                              <span
                                className={`notes-sync-badge tone-${syncBadge.tone}`}
                                title={syncBadge.title}
                              >
                                <span>{syncBadge.label}</span>
                                {syncBadge.aheadBehind && (
                                  <span className="notes-sync-ab">{syncBadge.aheadBehind}</span>
                                )}
                              </span>
                            )}
                            {showWatcherBadge && (
                              <span
                                className="notes-watcher-badge degraded"
                                title={vault.watcherStatus?.message ?? 'File watcher degraded; using periodic rescans.'}
                              >
                                Polling
                              </span>
                            )}
                          </span>
                        )}
                      </span>
                    </button>
                    {inlineVaultExplorer && (
                      <button
                        type="button"
                        className="notes-vault-caret-btn"
                        onClick={() => toggleVaultCollapsed(vault.id)}
                        aria-label={vaultCollapsed ? `Expand ${vault.name} files` : `Collapse ${vault.name} files`}
                        aria-expanded={!vaultCollapsed}
                        title={vaultCollapsed ? 'Expand vault files' : 'Collapse vault files'}
                      >
                        <Icon
                          name="chevron-down"
                          className={`project-caret${vaultCollapsed ? ' closed' : ''}`}
                        />
                      </button>
                    )}
                  </>
                )}

                <span className="project-head-actions">
                  <button
                    type="button"
                    className="round-btn plain"
                    onClick={(e) => {
                      if (openMenu?.vaultId === vault.id) {
                        setOpenMenu(null);
                        return;
                      }
                      const pos = positionFromTriggerElement(e.currentTarget, 320, 214);
                      setOpenMenu({ vaultId: vault.id, pos });
                    }}
                    aria-label={`Options for ${vault.name}`}
                    aria-expanded={openMenu?.vaultId === vault.id}
                    disabled={busyId === vault.id}
                  >
                    <Icon name="ellipsis" size={18} />
                  </button>
                </span>

                {openMenu?.vaultId === vault.id && (
                  <PortalContextMenu
                    pos={openMenu.pos}
                    onClose={() => setOpenMenu(null)}
                    ariaLabel={`Options for ${vault.name}`}
                  >
                    <MenuItem
                      label="Open vault"
                      onClick={() => {
                        setOpenMenu(null);
                        if (inlineVaultExplorer) expandVault(vault.id);
                        onOpenVault(vault.id);
                      }}
                    />
                    <MenuItem
                      label="Breakout window"
                      title={
                        onOpenBreakout
                          ? 'Open in distraction-free breakout view'
                          : 'Breakout (open in focused window)'
                      }
                      onClick={(e) => {
                        setOpenMenu(null);
                        const targetNotePath = isActive && activeNotePath ? activeNotePath : undefined;
                        if (onOpenBreakout) {
                          onOpenBreakout(vault.id, targetNotePath);
                          return;
                        }
                        if (targetNotePath && isInkNotebookPath(targetNotePath)) {
                          openInkBreakoutWindow({
                            vaultId: vault.id,
                            notePath: targetNotePath,
                            hostId: breakoutHostSegment(endpoint, hubHostId),
                            newTab: e.shiftKey || e.metaKey || e.ctrlKey,
                          });
                          return;
                        }
                        openBreakoutWindow({
                          vaultId: vault.id,
                          ...(targetNotePath ? { notePath: targetNotePath } : {}),
                          hostId: breakoutHostSegment(endpoint, hubHostId),
                          newTab: e.shiftKey || e.metaKey || e.ctrlKey,
                        });
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) e.preventDefault();
                      }}
                      onAuxClick={(e) => {
                        if (e.button !== 1) return;
                        e.preventDefault();
                        setOpenMenu(null);
                        const targetNotePath = isActive && activeNotePath ? activeNotePath : undefined;
                        if (onOpenBreakout) {
                          onOpenBreakout(vault.id, targetNotePath);
                          return;
                        }
                        if (targetNotePath && isInkNotebookPath(targetNotePath)) {
                          openInkBreakoutWindow({
                            vaultId: vault.id,
                            notePath: targetNotePath,
                            hostId: breakoutHostSegment(endpoint, hubHostId),
                            newTab: true,
                          });
                          return;
                        }
                        openBreakoutWindow({
                          vaultId: vault.id,
                          ...(targetNotePath ? { notePath: targetNotePath } : {}),
                          hostId: breakoutHostSegment(endpoint, hubHostId),
                          newTab: true,
                        });
                      }}
                    />
                    <MenuItem
                      label={vault.pinned ? 'Unpin vault' : 'Pin vault'}
                      onClick={() => {
                        setOpenMenu(null);
                        void handleToggleVaultPin(vault);
                      }}
                    />
                    <MenuItem
                      label="Quick capture here"
                      onClick={() => {
                        setOpenMenu(null);
                        setLastCapture(null);
                        setCaptureModal({ open: true, vaultId: vault.id });
                      }}
                    />
                    <MenuItem
                      label="New notebook"
                      onClick={() => {
                        setOpenMenu(null);
                        void handleOpenNewNotebook(vault);
                      }}
                    />
                    <MenuItem
                      label="New drawing"
                      onClick={() => {
                        setOpenMenu(null);
                        void handleNewDrawing(vault);
                      }}
                    />
                    <MenuItem
                      label="New canvas"
                      onClick={() => {
                        setOpenMenu(null);
                        void handleNewCanvas(vault);
                      }}
                    />
                    <MenuItem
                      label="New dashboard"
                      onClick={() => {
                        setOpenMenu(null);
                        void handleNewDashboard(vault);
                      }}
                    />
                    {vault.isGitRepo && (
                      <>
                        <MenuSeparator />
                        <MenuItem
                          label="Sync now"
                          onClick={() => {
                            setOpenMenu(null);
                            void handleSyncVaultNow(vault);
                          }}
                        />
                        <MenuItem
                          label={vault.syncStatus?.paused ? 'Resume sync' : 'Pause sync'}
                          onClick={() => {
                            setOpenMenu(null);
                            void handleTogglePauseSync(vault);
                          }}
                        />
                      </>
                    )}
                    <MenuSeparator />
                    <MenuItem
                      label="New coding chat"
                      onClick={() => {
                        setOpenMenu(null);
                        onComposeInVault(vault.path);
                      }}
                    />
                    <MenuItem
                      label="New Pocket Agent chat"
                      onClick={() => {
                        setOpenMenu(null);
                        void handleNewPocketChat(vault);
                      }}
                    />
                    {codeServerHref && (
                      <MenuItem
                        label="Open in code-server"
                        href={codeServerHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => setOpenMenu(null)}
                      />
                    )}
                    <MenuSeparator />
                    <MenuItem
                      label="Enable embeddings"
                      value={vault.indexMode === 'embeddings' ? 'On' : 'Off'}
                      title={
                        vault.indexMode === 'embeddings'
                          ? 'Semantic search embeddings are enabled — click to switch back to keyword only'
                          : 'Enable semantic search embeddings for this vault'
                      }
                      onClick={() => {
                        setOpenMenu(null);
                        if (vault.indexMode === 'embeddings') {
                          void handleSetVaultIndexMode(vault, 'keyword');
                        } else {
                          setConfirmEmbeddingsVault(vault);
                        }
                      }}
                    />
                    <MenuItem
                      label="Vault settings…"
                      onClick={() => {
                        setOpenMenu(null);
                        if (inlineVaultExplorer) expandVault(vault.id);
                        emitVaultNoteOpenIntent({
                          hostId,
                          vaultId: vault.id,
                          path: VAULT_SETTINGS_VIRTUAL_PATH,
                          mode: 'permanent',
                        });
                        onOpenVault(vault.id, VAULT_SETTINGS_VIRTUAL_PATH);
                      }}
                    />
                    <MenuItem
                      label="Rename label…"
                      onClick={() => {
                        setOpenMenu(null);
                        setRenaming({ id: vault.id, name: vault.name });
                      }}
                    />
                    <MenuItem
                      label="Remove vault…"
                      danger
                      disabled={Boolean(vault.pinned) || hasPinnedNotes}
                      title={
                        vault.pinned
                          ? 'Unpin this vault before removing it'
                          : hasPinnedNotes
                            ? 'Unpin notes in this vault before removing it'
                            : undefined
                      }
                      onClick={() => {
                        setOpenMenu(null);
                        setConfirmRemove(vault);
                      }}
                    />
                  </PortalContextMenu>
                )}
              </div>
              {inlineVaultExplorer && !vaultCollapsed && (
                <VaultSidebarExplorer
                  vault={vault}
                  selectedPath={isActive ? activeNotePath : null}
                  pinnedOnly={pinnedOnly}
                  onSelectNote={(notePath) => onOpenVault(vault.id, notePath)}
                  onNotePinChanged={onRefresh}
                  onApiError={onApiError}
                />
              )}
            </div>
          );
        })}

      {captureModal.open && vaults.length > 0 && (
        <NotesQuickCaptureSheet
          vaults={vaults}
          initialVaultId={captureModal.vaultId}
          onClose={() => setCaptureModal({ open: false, vaultId: null })}
          onCaptured={(result) => {
            setLastClip(null);
            setLastCapture(result);
            void onRefresh();
          }}
          onClipped={(result) => {
            setLastCapture(null);
            setLastClip(result);
            void onRefresh();
          }}
          onOpenNote={(targetVaultId, targetPath) => {
            setLastClip(null);
            onOpenVault(targetVaultId, targetPath);
          }}
          onIngestInChat={handleIngestClipInChat}
          onApiError={onApiError}
        />
      )}

      {showCreate && (
        <CreateVaultDialog
          onClose={() => setShowCreate(false)}
          onCreated={(vault) => {
            void onRefresh();
            onOpenVault(vault.id);
          }}
          onApiError={onApiError}
        />
      )}

      {confirmEmbeddingsVault && (
        <ConfirmDialog
          title={`Turn on embeddings for ${confirmEmbeddingsVault.name}?`}
          body={
            `Turning on embeddings sends extracted note text from this vault to the configured embedding endpoint ` +
            `(${confirmEmbeddingsVault.indexStatus?.embeddingBaseUrl || 'configured in Settings → Providers & Models'}, ` +
            `model: ${confirmEmbeddingsVault.indexStatus?.embeddingModelId || 'not configured'}) ` +
            `to build semantic search vectors. Keep "Keyword only" if note text should stay strictly local to SQLite FTS5.`
          }
          confirmLabel={busyId === confirmEmbeddingsVault.id ? 'Enabling…' : 'Enable embeddings'}
          danger={false}
          busy={busyId === confirmEmbeddingsVault.id}
          onCancel={() => setConfirmEmbeddingsVault(null)}
          onConfirm={() => void handleSetVaultIndexMode(confirmEmbeddingsVault, 'embeddings')}
        />
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={`Remove "${confirmRemove.name}"?`}
          body={`This unregisters the vault from PocketAgent. Files on disk at ${confirmRemove.path} will not be deleted.`}
          confirmLabel="Remove"
          danger
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => void handleRemove(confirmRemove)}
        />
      )}

      {newNotebookVault && (
        <NewNotebookDialog
          initialFolder=""
          entries={newNotebookVault.entries}
          onClose={() => setNewNotebookVault(null)}
          onSubmit={(payload) => handleSubmitNewNotebook(newNotebookVault.vault, payload)}
        />
      )}
    </div>
  );
}
