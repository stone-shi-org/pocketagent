import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  DEFAULT_HOLIDAY_REGIONS,
  resolveVaultPeriodicNoteRules,
  type CalendarTaskDragDateField,
  type DocWorkspaceIndexMode,
  type NoteVaultInfo,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  DEFAULT_MERMAID_STYLE_PREF,
  isDefaultMermaidStylePref,
  loadMermaidStylePref,
  MERMAID_LAYOUT_OPTIONS,
  MERMAID_LOOK_OPTIONS,
  MERMAID_THEME_OPTIONS,
  saveMermaidStylePref,
  subscribeMermaidStylePref,
  type MermaidLayoutPref,
  type MermaidLookPref,
  type MermaidStylePref,
  type MermaidThemePref,
} from '../notes/mermaid-style-pref.js';
import {
  describeVaultSyncBadge,
  formatAheadBehind,
  formatRelativeSyncTime,
  SYNC_INTERVAL_OPTIONS,
} from '../notes/sync-format.js';
import type { VirtualViewComponentProps } from '../notes/view-registry.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon, type IconName } from './Icon.js';

const INDEX_POLL_INTERVAL_MS = 2_000;

function VaultSettingsSection({
  title,
  icon,
  desc,
  children,
}: {
  title: string;
  icon: IconName;
  desc?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <Icon name={icon} size={18} className="settings-section-icon" />
        <div>
          <h2>{title}</h2>
          {desc && <p className="settings-section-desc">{desc}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

function shouldPollVaultEmbeddings(vault: NoteVaultInfo | null): boolean {
  if (!vault || vault.indexMode !== 'embeddings') return false;
  const st = vault.indexStatus;
  if (!st || !st.embeddingConfigured) return false;
  if (st.state === 'degraded') return false;
  return st.state === 'indexing' || st.pendingEmbeddings > 0;
}

/**
 * Dedicated per-vault settings page (`#/notes/<vaultId>/settings`) rendered as
 * a full-pane virtual view inside `NotesVaultPage`. Hosts General, Search &
 * Semantic Embeddings, AI & Agent Edits, Git Sync, and Calendar preferences in
 * one consistent settings layout extensible for future vault options.
 */
export function VaultSettingsView({
  vaultId,
  vault: initialVault,
  vaultConfig,
  refreshNonce,
  onVaultConfigUpdated,
  onVaultUpdated,
  onOpenConflictDialog,
  onApiError,
}: VirtualViewComponentProps): JSX.Element {
  const api = useHostApi();
  const [liveVault, setLiveVault] = useState<NoteVaultInfo | null>(initialVault);
  const [nameDraft, setNameDraft] = useState(initialVault?.name ?? '');
  const [inboxDraft, setInboxDraft] = useState(initialVault?.inboxDir ?? 'Inbox');
  const [pendingEmbeddingsConfirm, setPendingEmbeddingsConfirm] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mermaidStyle, setMermaidStyle] = useState<MermaidStylePref>(() => loadMermaidStylePref());

  useEffect(() => {
    return subscribeMermaidStylePref((next) => setMermaidStyle(next));
  }, []);

  const handleMermaidStylePatch = useCallback((patch: Partial<MermaidStylePref>) => {
    const next = saveMermaidStylePref({ ...loadMermaidStylePref(), ...patch });
    setMermaidStyle(next);
  }, []);

  // Sync local mirror when parent supplies a new vault object (e.g. vault switched).
  useEffect(() => {
    setLiveVault(initialVault);
    if (initialVault) {
      setNameDraft(initialVault.name);
      setInboxDraft(initialVault.inboxDir);
    }
  }, [initialVault?.id]);

  const applyFreshVault = useCallback(
    (fresh: NoteVaultInfo) => {
      setLiveVault(fresh);
      onVaultUpdated?.(fresh);
    },
    [onVaultUpdated],
  );

  const refreshVault = useCallback(
    async (opts?: { silent?: boolean }) => {
      try {
        const fresh = await api.getVault(vaultId);
        applyFreshVault(fresh);
        setNameDraft((prev) => (prev === (liveVault?.name ?? '') ? fresh.name : prev));
        setInboxDraft((prev) => (prev === (liveVault?.inboxDir ?? '') ? fresh.inboxDir : prev));
      } catch (err) {
        if (!opts?.silent) {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not refresh vault status.');
        }
      }
    },
    [api, vaultId, applyFreshVault, onApiError, liveVault?.name, liveVault?.inboxDir],
  );

  // Refresh live vault status on mount and when vault SSE triggers a refresh.
  useEffect(() => {
    void refreshVault({ silent: true });
  }, [vaultId, refreshNonce]);

  const pollingEmbeddings = shouldPollVaultEmbeddings(liveVault);

  // Poll live embedding progress every 2s while background indexing is active so
  // users watch embeddedCount advance (or immediately see any degraded error).
  useEffect(() => {
    if (!pollingEmbeddings) return;
    const timer = window.setInterval(() => {
      void api
        .getVault(vaultId)
        .then((fresh) => applyFreshVault(fresh))
        .catch(() => undefined);
    }, INDEX_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [pollingEmbeddings, api, vaultId, applyFreshVault]);

  const activeVault = liveVault ?? initialVault;

  const runVaultPatch = useCallback(
    async (
      key: string,
      patch: Parameters<typeof api.updateVault>[1],
      successMessage?: string,
    ): Promise<void> => {
      if (!activeVault) return;
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        const updated = await api.updateVault(activeVault.id, patch);
        applyFreshVault(updated);
        if (patch.name !== undefined) setNameDraft(updated.name);
        if (patch.inboxDir !== undefined) setInboxDraft(updated.inboxDir);
        if (successMessage) setNotice(successMessage);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not update vault settings.');
      } finally {
        setBusyKey(null);
      }
    },
    [activeVault, api, applyFreshVault, onApiError],
  );

  const handleIndexModeSelect = (nextMode: DocWorkspaceIndexMode): void => {
    if (!activeVault || nextMode === activeVault.indexMode) return;
    if (nextMode === 'embeddings') {
      setPendingEmbeddingsConfirm(true);
      return;
    }
    void runVaultPatch('indexMode', { indexMode: nextMode });
  };

  const handleConfirmEnableEmbeddings = async (): Promise<void> => {
    setPendingEmbeddingsConfirm(false);
    await runVaultPatch('indexMode', { indexMode: 'embeddings' });
  };

  const handleRetryIndexing = async (): Promise<void> => {
    if (!activeVault) return;
    setBusyKey('retryIndex');
    setError(null);
    setNotice(null);
    try {
      const updated = await api.retryVaultIndexing(activeVault.id);
      applyFreshVault(updated);
      setNotice('Resumed background embedding indexing.');
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not resume embedding indexing.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRescanVault = async (): Promise<void> => {
    if (!activeVault) return;
    setBusyKey('rescan');
    setError(null);
    setNotice(null);
    try {
      await api.rescanVault(activeVault.id);
      const fresh = await api.getVault(activeVault.id);
      applyFreshVault(fresh);
      setNotice('Vault rescan complete.');
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not rescan vault.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSyncNow = async (): Promise<void> => {
    if (!activeVault) return;
    setBusyKey('syncNow');
    setError(null);
    setNotice(null);
    try {
      const res = await api.syncVaultNow(activeVault.id);
      applyFreshVault({ ...activeVault, syncStatus: res.syncStatus });
      if (res.syncStatus.lastError) {
        setError(res.syncStatus.lastError);
      } else {
        setNotice('Git sync finished.');
      }
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not sync vault.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveName = (): void => {
    if (!activeVault) return;
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === activeVault.name) return;
    void runVaultPatch('name', { name: trimmed }, 'Vault label updated.');
  };

  const handleSaveInbox = (): void => {
    if (!activeVault) return;
    const trimmed = inboxDraft.trim();
    if (!trimmed || trimmed === activeVault.inboxDir) return;
    void runVaultPatch('inboxDir', { inboxDir: trimmed }, 'Inbox folder updated.');
  };

  const periodicRules = resolveVaultPeriodicNoteRules(vaultConfig?.config.calendar);
  const taskDragField: CalendarTaskDragDateField = periodicRules.taskDragDateField;

  const holidayRegions = vaultConfig?.config.holidays?.regions ?? [...DEFAULT_HOLIDAY_REGIONS];
  const includeObservances = vaultConfig?.config.holidays?.includeObservances ?? true;
  const [holidaysDraft, setHolidaysDraft] = useState(holidayRegions.join(', '));
  useEffect(() => {
    setHolidaysDraft((vaultConfig?.config.holidays?.regions ?? [...DEFAULT_HOLIDAY_REGIONS]).join(', '));
  }, [vaultConfig?.config.holidays?.regions]);

  const handleSaveHolidaySettings = async (
    nextRegions: string[],
    nextObservances: boolean,
  ): Promise<void> => {
    if (!activeVault || vaultConfig?.readOnly || nextRegions.length === 0) return;
    setBusyKey('holidays');
    setError(null);
    setNotice(null);
    try {
      const updated = await api.patchVaultConfig(activeVault.id, {
        baseVersion: vaultConfig?.version ?? null,
        patch: {
          holidays: {
            regions: nextRegions,
            includeObservances: nextObservances,
          },
        },
      });
      onVaultConfigUpdated?.(updated);
      setNotice('Holiday regions updated.');
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update holiday settings.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleTaskDragFieldChange = async (next: CalendarTaskDragDateField): Promise<void> => {
    if (!activeVault || vaultConfig?.readOnly) return;
    setBusyKey('calendarDrag');
    setError(null);
    setNotice(null);
    try {
      const updated = await api.patchVaultConfig(activeVault.id, {
        baseVersion: vaultConfig?.version ?? null,
        patch: { calendar: { taskDragDateField: next } },
      });
      onVaultConfigUpdated?.(updated);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update calendar settings.');
    } finally {
      setBusyKey(null);
    }
  };

  if (!activeVault) {
    return (
      <div className="settings-page vault-settings-page" data-testid="vault-settings-page">
        <div className="spinner">Loading vault settings…</div>
      </div>
    );
  }

  const indexStatus = activeVault.indexStatus;
  const syncStatus: VaultSyncStatus | undefined = activeVault.syncStatus;
  const syncBadge = syncStatus ? describeVaultSyncBadge(syncStatus) : null;
  const totalChunks = indexStatus?.chunkCount ?? 0;
  const embeddedChunks = indexStatus?.embeddedCount ?? 0;
  const progressPct =
    totalChunks > 0 ? Math.min(100, Math.round((embeddedChunks / totalChunks) * 100)) : 0;
  const nameDirty = nameDraft.trim().length > 0 && nameDraft.trim() !== activeVault.name;
  const inboxDirty = inboxDraft.trim().length > 0 && inboxDraft.trim() !== activeVault.inboxDir;
  const showRetryButton =
    activeVault.indexMode === 'embeddings' &&
    Boolean(indexStatus?.embeddingConfigured) &&
    (indexStatus?.state === 'degraded' || (indexStatus?.pendingEmbeddings ?? 0) > 0);

  return (
    <div className="settings-page vault-settings-page" data-testid="vault-settings-page">
      <div className="vault-settings-container">
        <div className="settings-header">
          <div className="settings-header-icon">
            <Icon name="settings" size={22} />
          </div>
          <div className="settings-header-title">
            <h1>Vault Settings</h1>
            <p className="settings-header-sub">
              {activeVault.name} · <code>{activeVault.workspaceLabel}</code>
            </p>
          </div>
          <div className="settings-header-actions">
            <button
              type="button"
              className="settings-close-btn"
              disabled={busyKey !== null}
              onClick={() => void refreshVault()}
              title="Refresh vault status"
            >
              Refresh
            </button>
          </div>
        </div>

        {error && (
          <div className="error-box" role="alert" style={{ marginBottom: 16 }}>
            {error}
          </div>
        )}
        {notice && !error && (
          <div className="vault-settings-notice" role="status">
            {notice}
          </div>
        )}

        <VaultSettingsSection
          title="Search & Semantic Embeddings"
          icon="search"
          desc="Controls how this vault is indexed for Notes search, Pocket Agents, /mcp search_notes, and vault coding sessions. Keyword search (SQLite FTS5) stays strictly local; semantic embeddings are opt-in per vault."
        >
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-index-mode">
                  Index mode
                </label>
                <p className="transport-hint">
                  Choose local keyword indexing or hybrid keyword + vector semantic search.
                </p>
              </div>
              <div className="settings-row-control settings-select-control">
                <select
                  id="vault-settings-index-mode"
                  className="settings-select"
                  data-testid="vault-settings-index-mode"
                  value={activeVault.indexMode}
                  disabled={busyKey === 'indexMode'}
                  onChange={(e) => handleIndexModeSelect(e.target.value as DocWorkspaceIndexMode)}
                >
                  <option value="off">Off</option>
                  <option value="keyword">Keyword only (local SQLite FTS5)</option>
                  <option value="embeddings">Keyword + Embeddings (semantic search)</option>
                </select>
              </div>
            </div>
          </div>

          {indexStatus && (
            <div className="settings-row">
              <div className="vault-settings-status-card" data-testid="vault-settings-index-status">
                <div className="vault-settings-status-head">
                  <span
                    className={`vault-settings-pill tone-${
                      activeVault.indexMode === 'off'
                        ? 'muted'
                        : activeVault.indexMode === 'keyword'
                          ? 'info'
                          : indexStatus.state === 'degraded'
                            ? 'warn'
                            : indexStatus.state === 'indexing' || indexStatus.pendingEmbeddings > 0
                              ? 'info'
                              : 'ok'
                    }`}
                  >
                    {activeVault.indexMode === 'off'
                      ? 'Disabled'
                      : activeVault.indexMode === 'keyword'
                        ? 'Keyword only'
                        : indexStatus.state === 'degraded'
                          ? 'Degraded'
                          : indexStatus.state === 'indexing' || indexStatus.pendingEmbeddings > 0
                            ? 'Indexing…'
                            : 'Hybrid ready'}
                  </span>
                  <span className="vault-settings-status-counts">
                    {activeVault.indexMode === 'off'
                      ? '0 chunks indexed'
                      : activeVault.indexMode === 'keyword'
                        ? `${totalChunks} chunks (FTS5)`
                        : `${embeddedChunks} / ${totalChunks} chunks embedded (${progressPct}%)`}
                  </span>
                </div>

                {activeVault.indexMode === 'embeddings' && totalChunks > 0 && (
                  <div
                    className="vault-settings-progress-track"
                    role="progressbar"
                    aria-valuenow={progressPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Embedding progress"
                  >
                    <div
                      className={`vault-settings-progress-fill${indexStatus.state === 'degraded' ? ' warn' : ''}`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                )}

                {activeVault.indexMode === 'embeddings' && indexStatus.embeddingConfigured && (
                  <p className="transport-hint" style={{ margin: '8px 0 0' }}>
                    Endpoint: <code>{indexStatus.embeddingBaseUrl}</code> · Model:{' '}
                    <code>{indexStatus.embeddingModelId}</code>
                  </p>
                )}

                {activeVault.indexMode === 'embeddings' && indexStatus.state === 'degraded' && (
                  <div className="vault-settings-degraded-box" role="status">
                    {indexStatus.degradedError ??
                      'Embedding endpoint unavailable. Falling back to keyword search.'}
                  </div>
                )}

                {activeVault.indexMode !== 'off' && (
                  <div className="vault-settings-status-actions">
                    {showRetryButton && (
                      <button
                        type="button"
                        className="notes-btn small primary"
                        data-testid="vault-settings-retry-index"
                        disabled={busyKey !== null}
                        onClick={() => void handleRetryIndexing()}
                      >
                        <Icon
                          name="rotate"
                          size={13}
                          className={busyKey === 'retryIndex' ? 'spin' : undefined}
                        />
                        <span>
                          {indexStatus.state === 'degraded' ? 'Retry indexing' : 'Resume indexing'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="notes-btn small"
                      data-testid="vault-settings-rescan"
                      disabled={busyKey !== null}
                      onClick={() => void handleRescanVault()}
                    >
                      <Icon
                        name="rotate"
                        size={13}
                        className={busyKey === 'rescan' ? 'spin' : undefined}
                      />
                      <span>Rescan vault</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </VaultSettingsSection>

        <VaultSettingsSection
          title="General"
          icon="book"
          desc="Display label, capture destination, and read-only Obsidian vault metadata."
        >
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-name">
                  Vault label
                </label>
                <p className="transport-hint">
                  Display name shown in the sidebar and tabs. Does not rename the directory on disk.
                </p>
              </div>
              <div className="settings-row-control vault-settings-inline-input">
                <input
                  id="vault-settings-name"
                  type="text"
                  className="settings-input"
                  value={nameDraft}
                  disabled={busyKey === 'name'}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveName();
                  }}
                />
                <button
                  type="button"
                  className="notes-btn small primary"
                  disabled={!nameDirty || busyKey !== null}
                  onClick={handleSaveName}
                >
                  Save
                </button>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-inbox">
                  Quick Capture inbox folder
                </label>
                <p className="transport-hint">
                  Relative folder inside the vault where Quick Capture notes are created.
                </p>
              </div>
              <div className="settings-row-control vault-settings-inline-input">
                <input
                  id="vault-settings-inbox"
                  type="text"
                  className="settings-input mono"
                  value={inboxDraft}
                  placeholder="Inbox"
                  disabled={busyKey === 'inboxDir'}
                  onChange={(e) => setInboxDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveInbox();
                  }}
                />
                <button
                  type="button"
                  className="notes-btn small primary"
                  disabled={!inboxDirty || busyKey !== null}
                  onClick={handleSaveInbox}
                >
                  Save
                </button>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <dl className="settings-fixed" style={{ marginBottom: 0 }}>
              <div className="settings-fixed-card">
                <dt>Directory</dt>
                <dd className="settings-fixed-path">{activeVault.path}</dd>
              </div>
              <div className="settings-fixed-card">
                <dt>Link style</dt>
                <dd>{activeVault.obsidianConfig.linkStyle}</dd>
              </div>
              <div className="settings-fixed-card">
                <dt>Daily notes</dt>
                <dd>
                  {activeVault.obsidianConfig.dailyNotes?.folder
                    ? `${activeVault.obsidianConfig.dailyNotes.folder}/`
                    : '(vault root)'}
                  {activeVault.obsidianConfig.dailyNotes?.format
                    ? ` · ${activeVault.obsidianConfig.dailyNotes.format}`
                    : ''}
                </dd>
              </div>
              {activeVault.obsidianConfig.attachmentFolderPath && (
                <div className="settings-fixed-card">
                  <dt>Attachments folder</dt>
                  <dd className="settings-fixed-path">
                    {activeVault.obsidianConfig.attachmentFolderPath}
                  </dd>
                </div>
              )}
            </dl>
          </div>
        </VaultSettingsSection>

        <VaultSettingsSection
          title="AI & Agent Edits"
          icon="sparkles"
          desc="Controls whether Pocket Agents can apply edits directly to notes in this vault without per-edit approval."
        >
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-auto-approve">
                  Auto-approve Pocket Agent edits
                </label>
                <p className="transport-hint">
                  {activeVault.versionStoreAvailable
                    ? 'When enabled, Pocket Agent note edits apply immediately with automatic version snapshots for undo.'
                    : 'Unavailable because the vault version store is currently disabled.'}
                </p>
              </div>
              <div className="settings-row-control">
                <label className="switch">
                  <input
                    id="vault-settings-auto-approve"
                    type="checkbox"
                    checked={Boolean(activeVault.autoApproveEdits && activeVault.versionStoreAvailable)}
                    disabled={!activeVault.versionStoreAvailable || busyKey === 'autoApprove'}
                    onChange={(e) =>
                      void runVaultPatch('autoApprove', { autoApproveEdits: e.target.checked })
                    }
                  />
                  <span className="switch-track" />
                </label>
              </div>
            </div>
          </div>
        </VaultSettingsSection>

        {activeVault.isGitRepo && (
          <VaultSettingsSection
            title="Git Sync"
            icon="branch"
            desc="Automatic background fetch/pull/push synchronization for this Git-backed vault."
          >
            {syncStatus && (
              <div className="settings-row">
                <dl className="settings-fixed" style={{ marginBottom: 12 }}>
                  <div className="settings-fixed-card">
                    <dt>Status</dt>
                    <dd>{syncBadge?.label ?? syncStatus.state}</dd>
                  </div>
                  <div className="settings-fixed-card">
                    <dt>Last sync</dt>
                    <dd>{formatRelativeSyncTime(syncStatus.lastSyncAt)}</dd>
                  </div>
                  <div className="settings-fixed-card">
                    <dt>Ahead / behind</dt>
                    <dd>{formatAheadBehind(syncStatus.ahead, syncStatus.behind) ?? 'In sync'}</dd>
                  </div>
                  {syncStatus.upstreamRef && (
                    <div className="settings-fixed-card">
                      <dt>Upstream</dt>
                      <dd className="settings-fixed-path">{syncStatus.upstreamRef}</dd>
                    </div>
                  )}
                </dl>

                {syncStatus.lastError && (
                  <div className="vault-settings-degraded-box" role="alert" style={{ marginBottom: 12 }}>
                    {syncStatus.lastError}
                  </div>
                )}

                <div className="vault-settings-status-actions">
                  <button
                    type="button"
                    className="notes-btn small primary"
                    disabled={busyKey !== null || syncStatus.state === 'syncing'}
                    onClick={() => void handleSyncNow()}
                  >
                    <Icon
                      name="rotate"
                      size={13}
                      className={busyKey === 'syncNow' || syncStatus.state === 'syncing' ? 'spin' : undefined}
                    />
                    <span>
                      {busyKey === 'syncNow' || syncStatus.state === 'syncing' ? 'Syncing…' : 'Sync now'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    disabled={busyKey !== null}
                    onClick={() => void runVaultPatch('syncPaused', { syncPaused: !syncStatus.paused })}
                  >
                    <Icon name={syncStatus.paused ? 'play' : 'stop'} size={13} />
                    <span>{syncStatus.paused ? 'Resume auto-sync' : 'Pause auto-sync'}</span>
                  </button>
                  {syncStatus.state === 'conflict' && onOpenConflictDialog && (
                    <button
                      type="button"
                      className="notes-btn small danger"
                      onClick={onOpenConflictDialog}
                    >
                      Resolve conflicts…
                    </button>
                  )}
                </div>
              </div>
            )}

            {syncStatus && (
              <div className="settings-row">
                <div className="settings-row-main">
                  <div className="settings-row-info">
                    <label className="settings-row-label" htmlFor="vault-settings-sync-interval">
                      Auto-sync interval
                    </label>
                    <p className="transport-hint">
                      How often PocketAgent runs automatic Git sync for this vault.
                    </p>
                  </div>
                  <div className="settings-row-control settings-select-control">
                    <select
                      id="vault-settings-sync-interval"
                      className="settings-select"
                      value={syncStatus.intervalSeconds}
                      disabled={busyKey === 'syncInterval'}
                      onChange={(e) =>
                        void runVaultPatch('syncInterval', {
                          syncIntervalSeconds: Number(e.target.value),
                        })
                      }
                    >
                      {SYNC_INTERVAL_OPTIONS.map((opt) => (
                        <option key={opt.seconds} value={opt.seconds}>
                          {opt.label}
                        </option>
                      ))}
                      {!SYNC_INTERVAL_OPTIONS.some((o) => o.seconds === syncStatus.intervalSeconds) && (
                        <option value={syncStatus.intervalSeconds}>
                          Every {syncStatus.intervalSeconds}s
                        </option>
                      )}
                    </select>
                  </div>
                </div>
              </div>
            )}
          </VaultSettingsSection>
        )}

        <VaultSettingsSection
          title="Calendar"
          icon="calendar"
          desc="Stored in .pocketagent-notes/vault.json alongside this vault so preferences stay portable across devices."
        >
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-task-drag">
                  Task drag date field
                </label>
                <p className="transport-hint">
                  Which task date field is updated when dragging tasks onto another day in Calendar view.
                </p>
              </div>
              <div className="settings-row-control settings-select-control">
                <select
                  id="vault-settings-task-drag"
                  className="settings-select"
                  value={taskDragField}
                  disabled={busyKey === 'calendarDrag' || Boolean(vaultConfig?.readOnly)}
                  onChange={(e) =>
                    void handleTaskDragFieldChange(e.target.value as CalendarTaskDragDateField)
                  }
                >
                  <option value="due">Due date (📅)</option>
                  <option value="scheduled">Scheduled date (⏳)</option>
                </select>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-holiday-regions">
                  Holiday regions (list_holidays)
                </label>
                <p className="transport-hint">
                  Comma-separated ISO country codes plus CN-TRAD for traditional Chinese holidays (default: US, CN-TRAD).
                </p>
              </div>
              <div className="settings-row-control">
                <input
                  id="vault-settings-holiday-regions"
                  className="settings-input"
                  value={holidaysDraft}
                  disabled={busyKey === 'holidays' || Boolean(vaultConfig?.readOnly)}
                  onChange={(e) => setHolidaysDraft(e.target.value)}
                  placeholder="US, CN-TRAD"
                />
                <button
                  type="button"
                  className="notes-btn small primary"
                  disabled={busyKey === 'holidays' || Boolean(vaultConfig?.readOnly)}
                  onClick={() => {
                    const parsed = holidaysDraft
                      .split(',')
                      .map((r) => r.trim())
                      .filter(Boolean);
                    if (parsed.length > 0) void handleSaveHolidaySettings(parsed, includeObservances);
                  }}
                >
                  Save
                </button>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-holiday-observances">
                  Include observances (Mother’s Day, Halloween, Qixi, etc.)
                </label>
              </div>
              <div className="settings-row-control">
                <input
                  id="vault-settings-holiday-observances"
                  type="checkbox"
                  checked={includeObservances}
                  disabled={busyKey === 'holidays' || Boolean(vaultConfig?.readOnly)}
                  onChange={(e) => void handleSaveHolidaySettings(holidayRegions, e.target.checked)}
                />
              </div>
            </div>
          </div>
        </VaultSettingsSection>

        <VaultSettingsSection
          title="Diagrams (Mermaid)"
          icon="sparkles"
          desc="Default look, theme, and layout for Mermaid v12 diagrams in this browser. Individual diagrams with frontmatter config still take precedence."
        >
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-mermaid-look">
                  Default look
                </label>
                <p className="transport-hint">
                  Auto uses Mermaid v12 defaults (Neo for flowcharts and core diagrams).
                </p>
              </div>
              <div className="settings-row-control settings-select-control">
                <select
                  id="vault-settings-mermaid-look"
                  className="settings-select"
                  value={mermaidStyle.look}
                  data-testid="vault-settings-mermaid-look"
                  onChange={(e) => handleMermaidStylePatch({ look: e.target.value as MermaidLookPref })}
                >
                  {MERMAID_LOOK_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-mermaid-theme">
                  Default theme
                </label>
                <p className="transport-hint">
                  Auto uses Mermaid v12 defaults (Redux Color for flowcharts and core diagrams).
                </p>
              </div>
              <div className="settings-row-control settings-select-control">
                <select
                  id="vault-settings-mermaid-theme"
                  className="settings-select"
                  value={mermaidStyle.theme}
                  data-testid="vault-settings-mermaid-theme"
                  onChange={(e) => handleMermaidStylePatch({ theme: e.target.value as MermaidThemePref })}
                >
                  {MERMAID_THEME_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="vault-settings-mermaid-layout">
                  Default layout engine
                </label>
                <p className="transport-hint">
                  ELK is bundled with Mermaid v12 for cleaner edge routing; Dagre restores legacy layout.
                </p>
              </div>
              <div className="settings-row-control settings-select-control">
                <select
                  id="vault-settings-mermaid-layout"
                  className="settings-select"
                  value={mermaidStyle.layout}
                  data-testid="vault-settings-mermaid-layout"
                  onChange={(e) =>
                    handleMermaidStylePatch({ layout: e.target.value as MermaidLayoutPref })
                  }
                >
                  {MERMAID_LAYOUT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {!isDefaultMermaidStylePref(mermaidStyle) && (
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <span className="settings-row-label">Reset to Mermaid v12 defaults</span>
                  <p className="transport-hint">
                    Restore Auto (v12) for look, theme, and layout.
                  </p>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    className="notes-btn small"
                    data-testid="vault-settings-mermaid-reset"
                    onClick={() => handleMermaidStylePatch(DEFAULT_MERMAID_STYLE_PREF)}
                  >
                    Reset defaults
                  </button>
                </div>
              </div>
            </div>
          )}
        </VaultSettingsSection>
      </div>

      {pendingEmbeddingsConfirm && (
        <ConfirmDialog
          title={`Turn on embeddings for ${activeVault.name}?`}
          body={
            `Turning on embeddings sends extracted note text from this vault to the configured embedding endpoint ` +
            `(${activeVault.indexStatus?.embeddingBaseUrl || 'configured in Settings → Providers & Models'}, ` +
            `model: ${activeVault.indexStatus?.embeddingModelId || 'not configured'}) ` +
            `to build semantic search vectors. Keep "Keyword only" if note text should stay strictly local to SQLite FTS5.`
          }
          confirmLabel={busyKey === 'indexMode' ? 'Enabling…' : 'Enable embeddings'}
          danger={false}
          busy={busyKey === 'indexMode'}
          onConfirm={() => void handleConfirmEnableEmbeddings()}
          onCancel={() => setPendingEmbeddingsConfirm(false)}
        />
      )}
    </div>
  );
}

export default VaultSettingsView;
