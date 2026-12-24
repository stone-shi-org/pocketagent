import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
  MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
  normalizeVaultKnowledgeConfig,
  VAULT_KNOWLEDGE_FOLDER_KEYS,
  VAULT_KNOWLEDGE_MAX_STALE_DAYS,
  VAULT_KNOWLEDGE_MIN_STALE_DAYS,
  VAULT_KNOWLEDGE_SOURCE_ID_RE,
  validateKnowledgeSourceUrlOrQuery,
  validateVaultKnowledgeFolderPath,
  type CronJob,
  type KnowledgeScaffoldPreset,
  type NoteVaultInfo,
  type TestVaultFeedResponse,
  type VaultConfigResponse,
  type VaultKnowledgeFolders,
  type VaultKnowledgeSource,
  type VaultKnowledgeSourceAuthority,
  type VaultKnowledgeSourceKind,
  type VaultKnowledgeSourceTier,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { hashForCurrentHost } from '../hooks/useHashRoute.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { emitVaultConfigChanged } from '../notes/vault-sidebar-bus.js';
import { Icon } from './Icon.js';

export interface VaultKnowledgeSettingsSectionProps {
  vault: NoteVaultInfo;
  vaultConfig: VaultConfigResponse | null;
  refreshNonce: number;
  onVaultConfigUpdated?: (next: VaultConfigResponse) => void;
  onRefreshTree?: () => Promise<void>;
  onApiError: (error: unknown) => void;
  /** Optional initial cron jobs snapshot (for deterministic SSR/unit tests). */
  initialCronJobs?: readonly CronJob[];
  /** Optional initial feed test preview result (for deterministic SSR/unit tests). */
  initialFeedTestResult?: TestVaultFeedResponse | null;
}

interface SourceDraft {
  id: string;
  name: string;
  kind: VaultKnowledgeSourceKind;
  urlOrQuery: string;
  tier: VaultKnowledgeSourceTier;
  authority: VaultKnowledgeSourceAuthority;
  maxItemsPerFetch: number;
  enabled: boolean;
  adminUrl?: string;
}

const EMPTY_SOURCE_DRAFT: SourceDraft = {
  id: '',
  name: '',
  kind: 'rss',
  urlOrQuery: '',
  tier: 'triage',
  authority: 'primary',
  maxItemsPerFetch: DEFAULT_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
  enabled: true,
};

const FOLDER_LABELS: Readonly<Record<keyof VaultKnowledgeFolders, { label: string; hint: string }>> = {
  raw: { label: 'Raw sources folder', hint: 'Clipped web articles, arXiv papers, and PDFs' },
  wiki: { label: 'Wiki folder', hint: 'Synthesized concept, paper, entity, and index notes' },
  curriculum: { label: 'Curriculum folder', hint: 'Ordered learning tracks and lesson notes' },
  inbox: { label: 'Inbox / digests folder', hint: 'Feed Scout digest-*.md files for triage' },
  labs: { label: 'Labs folder', hint: 'Hands-on micro-lab scripts linked to lessons' },
};

const SOURCE_KIND_META: Record<
  VaultKnowledgeSourceKind,
  { label: string; placeholder: string }
> = {
  rss: { label: 'RSS / Atom', placeholder: 'https://example.com/feed.xml' },
  json_feed: { label: 'JSON Feed 1.1', placeholder: 'http://zhihu-bridge:8090/feeds/all.json' },
  hf_papers: { label: 'HF Daily Papers', placeholder: 'daily' },
  arxiv: { label: 'arXiv Query', placeholder: 'cat:cs.LG OR cat:cs.CL' },
  hn: { label: 'Hacker News', placeholder: 'LLM OR inference OR transformer' },
};

function slugifySourceId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 60);
  return slug || 'source-1';
}

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): `Wiki & Learning` section hosted
 * inside `VaultSettingsView`. Persists opt-in `knowledge` configuration to
 * `.pocketagent-notes/vault.json`, runs idempotent starter scaffolding, edits
 * and live-tests feed sources, and manages vault-attached Cron jobs.
 */
export function VaultKnowledgeSettingsSection({
  vault,
  vaultConfig,
  refreshNonce,
  onVaultConfigUpdated,
  onRefreshTree,
  onApiError,
  initialCronJobs,
  initialFeedTestResult = null,
}: VaultKnowledgeSettingsSectionProps): JSX.Element {
  const api = useHostApi();
  const hostId = useHostEndpoint().id;
  const vaultId = vault.id;

  const normalized = useMemo(
    () => normalizeVaultKnowledgeConfig(vaultConfig?.config.knowledge),
    [vaultConfig?.config.knowledge],
  );
  const knowledgeReadOnly = Boolean(
    vaultConfig?.readOnly || vaultConfig?.readOnlySections.includes('knowledge'),
  );

  const [preset, setPreset] = useState<KnowledgeScaffoldPreset>('ml-engineering');
  const [foldersDraft, setFoldersDraft] = useState<VaultKnowledgeFolders>(normalized.folders);
  const [staleDaysDraft, setStaleDaysDraft] = useState<string>(String(normalized.staleDays));

  const [editingSourceIndex, setEditingSourceIndex] = useState<number | 'new' | null>(null);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>(EMPTY_SOURCE_DRAFT);
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);

  const [testingSourceKey, setTestingSourceKey] = useState<string | null>(null);
  const [feedTestResult, setFeedTestResult] = useState<TestVaultFeedResponse | null>(
    initialFeedTestResult,
  );

  const [cronJobs, setCronJobs] = useState<CronJob[]>(() =>
    initialCronJobs ? [...initialCronJobs] : [],
  );
  const [loadingCron, setLoadingCron] = useState(initialCronJobs === undefined);
  const [cronError, setCronError] = useState<string | null>(null);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setFoldersDraft(normalized.folders);
    setStaleDaysDraft(String(normalized.staleDays));
  }, [
    normalized.folders.raw,
    normalized.folders.wiki,
    normalized.folders.curriculum,
    normalized.folders.inbox,
    normalized.folders.labs,
    normalized.staleDays,
  ]);

  const loadAttachedCronJobs = useCallback(async (): Promise<void> => {
    setLoadingCron(true);
    setCronError(null);
    try {
      const res = await api.listCronJobs();
      setCronJobs(res.jobs.filter((j) => j.docWorkspaceId === vaultId));
    } catch (err) {
      setCronError(err instanceof ApiError ? err.message : 'Could not load scheduled jobs.');
    } finally {
      setLoadingCron(false);
    }
  }, [api, vaultId]);

  useEffect(() => {
    if (initialCronJobs !== undefined) return;
    void loadAttachedCronJobs();
  }, [loadAttachedCronJobs, refreshNonce, initialCronJobs]);

  const patchKnowledge = useCallback(
    async (
      key: string,
      knowledgePatch: Record<string, unknown>,
      successMsg?: string,
    ): Promise<VaultConfigResponse | null> => {
      if (knowledgeReadOnly) return null;
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        const updated = await api.patchVaultConfig(vaultId, {
          baseVersion: vaultConfig?.version ?? null,
          patch: { knowledge: knowledgePatch },
        });
        onVaultConfigUpdated?.(updated);
        emitVaultConfigChanged({ hostId, vaultId });
        if (successMsg) setNotice(successMsg);
        return updated;
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not update Wiki & Learning settings.');
        return null;
      } finally {
        setBusyKey(null);
      }
    },
    [api, hostId, vaultId, vaultConfig?.version, knowledgeReadOnly, onVaultConfigUpdated, onApiError],
  );

  const handleToggleEnabled = async (nextEnabled: boolean): Promise<void> => {
    await patchKnowledge(
      'knowledgeEnabled',
      { enabled: nextEnabled },
      nextEnabled
        ? 'Knowledge Hub enabled for this vault.'
        : 'Knowledge Hub disabled for this vault.',
    );
  };

  const handleScaffold = async (): Promise<void> => {
    if (busyKey !== null || knowledgeReadOnly) return;
    setBusyKey('scaffold');
    setError(null);
    setNotice(null);
    try {
      const res = await api.scaffoldKnowledgeVault(vaultId, {
        preset,
        enableKnowledgeConfig: true,
      });
      const freshConfig = await api.getVaultConfig(vaultId);
      onVaultConfigUpdated?.(freshConfig);
      emitVaultConfigChanged({ hostId, vaultId });
      await onRefreshTree?.();
      setNotice(
        `Initialized Knowledge Studio (${res.preset}): created ${res.createdPaths.length} ${
          res.createdPaths.length === 1 ? 'path' : 'paths'
        }, skipped ${res.skippedPaths.length} existing.`,
      );
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not initialize starter folders.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveFoldersAndStale = async (): Promise<void> => {
    const validatedFolders: Record<string, string> = {};
    for (const key of VAULT_KNOWLEDGE_FOLDER_KEYS) {
      const check = validateVaultKnowledgeFolderPath(foldersDraft[key], `knowledge.folders.${key}`);
      if (!check.ok) {
        setError(check.error);
        return;
      }
      validatedFolders[key] = check.value;
    }
    const parsedStale = Number(staleDaysDraft.trim());
    if (
      !Number.isInteger(parsedStale) ||
      parsedStale < VAULT_KNOWLEDGE_MIN_STALE_DAYS ||
      parsedStale > VAULT_KNOWLEDGE_MAX_STALE_DAYS
    ) {
      setError(
        `Stale threshold must be a whole number between ${VAULT_KNOWLEDGE_MIN_STALE_DAYS} and ${VAULT_KNOWLEDGE_MAX_STALE_DAYS} days.`,
      );
      return;
    }
    await patchKnowledge(
      'knowledgeFolders',
      {
        folders: validatedFolders,
        staleDays: parsedStale,
      },
      'Knowledge Studio folders and stale threshold saved.',
    );
  };

  const openNewSourceEditor = (): void => {
    setEditingSourceIndex('new');
    setSourceDraft(EMPTY_SOURCE_DRAFT);
    setIdManuallyEdited(false);
    setFeedTestResult(null);
    setError(null);
  };

  const openEditSourceEditor = (index: number): void => {
    const existing = normalized.sources[index];
    if (!existing) return;
    setEditingSourceIndex(index);
    setSourceDraft({ ...existing });
    setIdManuallyEdited(true);
    setFeedTestResult(null);
    setError(null);
  };

  const validateSourceDraft = (
    draft: SourceDraft,
    excludeIndex: number | null,
  ): { ok: true; source: VaultKnowledgeSource } | { ok: false; error: string } => {
    const name = draft.name.trim();
    const id = (draft.id.trim() || slugifySourceId(name)).trim();
    if (!name) return { ok: false, error: 'Source name is required.' };
    if (!VAULT_KNOWLEDGE_SOURCE_ID_RE.test(id)) {
      return {
        ok: false,
        error:
          'Source ID must start with a letter or digit and use only letters, digits, ".", "_", or "-".',
      };
    }
    const duplicate = normalized.sources.some((s, idx) => idx !== excludeIndex && s.id === id);
    if (duplicate) {
      return { ok: false, error: `A source with ID "${id}" already exists.` };
    }
    const urlCheck = validateKnowledgeSourceUrlOrQuery(draft.kind, draft.urlOrQuery);
    if (!urlCheck.ok) return { ok: false, error: urlCheck.error };
    const maxItems = Math.max(
      1,
      Math.min(
        MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
        Math.round(Number(draft.maxItemsPerFetch) || DEFAULT_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH),
      ),
    );
    return {
      ok: true,
      source: {
        id,
        name,
        kind: draft.kind,
        urlOrQuery: urlCheck.value,
        tier: draft.tier,
        authority: draft.authority,
        maxItemsPerFetch: maxItems,
        enabled: draft.enabled,
        ...(draft.adminUrl?.trim() ? { adminUrl: draft.adminUrl.trim() } : {}),
      },
    };
  };

  const handleSaveSourceDraft = async (): Promise<void> => {
    const excludeIdx = typeof editingSourceIndex === 'number' ? editingSourceIndex : null;
    const validated = validateSourceDraft(sourceDraft, excludeIdx);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const nextSources = [...normalized.sources];
    if (excludeIdx !== null) {
      nextSources[excludeIdx] = validated.source;
    } else {
      nextSources.push(validated.source);
    }
    const updated = await patchKnowledge(
      'saveSource',
      { sources: nextSources },
      `Saved feed source "${validated.source.name}".`,
    );
    if (updated) {
      setEditingSourceIndex(null);
      setSourceDraft(EMPTY_SOURCE_DRAFT);
    }
  };

  const handleToggleSourceEnabled = async (index: number): Promise<void> => {
    const nextSources = normalized.sources.map((src, idx) =>
      idx === index ? { ...src, enabled: !src.enabled } : src,
    );
    await patchKnowledge(`toggleSource:${index}`, { sources: nextSources });
  };

  const handleDeleteSource = async (index: number): Promise<void> => {
    const removed = normalized.sources[index];
    if (!removed) return;
    const nextSources = normalized.sources.filter((_, idx) => idx !== index);
    if (editingSourceIndex === index) {
      setEditingSourceIndex(null);
    }
    await patchKnowledge(
      `deleteSource:${index}`,
      { sources: nextSources },
      `Removed feed source "${removed.name}".`,
    );
  };

  const handleTestSource = async (
    key: string,
    candidate: {
      id?: string;
      name?: string;
      kind: VaultKnowledgeSourceKind;
      urlOrQuery: string;
      tier: VaultKnowledgeSourceTier;
      authority: VaultKnowledgeSourceAuthority;
      maxItemsPerFetch: number;
      enabled: boolean;
    },
  ): Promise<void> => {
    if (testingSourceKey !== null) return;
    const urlCheck = validateKnowledgeSourceUrlOrQuery(candidate.kind, candidate.urlOrQuery);
    if (!urlCheck.ok) {
      setError(urlCheck.error);
      return;
    }
    setTestingSourceKey(key);
    setError(null);
    setFeedTestResult(null);
    try {
      const safeId =
        candidate.id && VAULT_KNOWLEDGE_SOURCE_ID_RE.test(candidate.id.trim())
          ? candidate.id.trim()
          : 'preview';
      const res = await api.testVaultFeed(vaultId, {
        source: {
          id: safeId,
          name: candidate.name?.trim() || 'Preview Source',
          kind: candidate.kind,
          urlOrQuery: urlCheck.value,
          tier: candidate.tier,
          authority: candidate.authority,
          maxItemsPerFetch: Math.max(
            1,
            Math.min(MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH, candidate.maxItemsPerFetch || 5),
          ),
          enabled: candidate.enabled,
        },
      });
      setFeedTestResult(res);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Feed source test failed.');
    } finally {
      setTestingSourceKey(null);
    }
  };

  const handleCreateKnowledgeCron = async (kind: 'scout' | 'lint'): Promise<void> => {
    if (busyKey !== null) return;
    setBusyKey(`cron:${kind}`);
    setError(null);
    setNotice(null);
    try {
      let plannerCwd = '';
      try {
        const wsRes = await api.listPlannerWorkspaces();
        const defWs = wsRes.workspaces.find((w) => w.isDefault) ?? wsRes.workspaces[0];
        if (defWs) plannerCwd = defWs.path;
      } catch {
        // Server falls back to default Pocket Agent workspace when cwd is empty.
      }

      const inboxDir = normalized.folders.inbox;
      const wikiDir = normalized.folders.wiki;

      const body =
        kind === 'scout'
          ? {
              name: `${vault.name} — Weekly Feed Scout`,
              enabled: true,
              preset: { every: 'week' as const, weekdays: [0], hour: 9, minute: 0 },
              cwd: plannerCwd,
              agent: 'pocketagent',
              docWorkspaceId: vaultId,
              worktreeMode: 'none' as const,
              skipPermissions: false,
              overlapPolicy: 'skip' as const,
              retentionDays: 10,
              prompt:
                `Use fetch_vault_feeds and the knowledge-wiki-mentor skill to gather new unseen items ` +
                `for this vault and write a checkable Markdown digest under ${inboxDir}/digest-YYYY-MM-DD.md ` +
                `(grouped by VIP/Triage and Primary/Commentary). Never ingest automatically until items are checked.`,
            }
          : {
              name: `${vault.name} — Weekly Wiki Lint`,
              enabled: true,
              preset: { every: 'week' as const, weekdays: [0], hour: 10, minute: 0 },
              cwd: plannerCwd,
              agent: 'pocketagent',
              docWorkspaceId: vaultId,
              worktreeMode: 'none' as const,
              skipPermissions: false,
              overlapPolicy: 'skip' as const,
              retentionDays: 10,
              prompt:
                `Use get_vault_health and the knowledge-wiki-mentor skill to audit broken [[wikilinks]], ` +
                `orphan notes, stale pages in ${wikiDir}/, and uningested raw files. Summarize actionable ` +
                `findings and log the audit in ${wikiDir}/log.md.`,
            };

      const created = await api.createCronJob(body);
      setCronJobs((prev) => [...prev, created]);
      setNotice(`Created scheduled job "${created.name}".`);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create scheduled job.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunCronNow = async (job: CronJob): Promise<void> => {
    if (busyKey !== null) return;
    setBusyKey(`cronRun:${job.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.runCronJobNow(job.id);
      setNotice(`Triggered "${job.name}" to run now.`);
      await loadAttachedCronJobs();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : `Could not run "${job.name}".`);
    } finally {
      setBusyKey(null);
    }
  };

  const foldersDirty =
    VAULT_KNOWLEDGE_FOLDER_KEYS.some((k) => foldersDraft[k].trim() !== normalized.folders[k]) ||
    staleDaysDraft.trim() !== String(normalized.staleDays);

  return (
    <section className="settings-section" data-testid="vault-settings-knowledge-section">
      <div className="settings-section-head">
        <Icon name="brain" size={18} className="settings-section-icon" />
        <div>
          <h2>Wiki &amp; Learning</h2>
          <p className="settings-section-desc">
            Opt-in Knowledge Studio saved to <code>.pocketagent-notes/vault.json</code>: enables the
            Knowledge Hub page, lesson Study panel, deterministic feed scout sources, and vault
            automation.
          </p>
        </div>
      </div>

      {knowledgeReadOnly && (
        <div className="vault-settings-degraded-box" role="status" style={{ marginBottom: 12 }}>
          The <code>knowledge</code> section in <code>.pocketagent-notes/vault.json</code> is
          read-only (newer format version or malformed file).
        </div>
      )}

      {error && (
        <div
          className="error-box"
          role="alert"
          data-testid="vault-settings-knowledge-error"
          style={{ marginBottom: 12 }}
        >
          {error}
        </div>
      )}
      {notice && !error && (
        <div
          className="vault-settings-notice"
          role="status"
          data-testid="vault-settings-knowledge-notice"
          style={{ marginBottom: 12 }}
        >
          {notice}
        </div>
      )}

      {/* Enable Knowledge Hub toggle */}
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-info">
            <label className="settings-row-label" htmlFor="vault-settings-knowledge-enabled">
              Enable Knowledge Hub
            </label>
            <p className="transport-hint">
              Shows Knowledge Hub below Calendar, lesson prerequisite bridges, Study dock tab, and
              Knowledge quick actions in Vault AI Chat.
            </p>
          </div>
          <div className="settings-row-control">
            <label className="switch">
              <input
                id="vault-settings-knowledge-enabled"
                type="checkbox"
                data-testid="vault-settings-knowledge-enabled"
                checked={normalized.enabled}
                disabled={busyKey === 'knowledgeEnabled' || knowledgeReadOnly}
                onChange={(e) => void handleToggleEnabled(e.target.checked)}
              />
              <span className="switch-track" />
            </label>
          </div>
        </div>
      </div>

      {/* One-click starter scaffold */}
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-info">
            <label className="settings-row-label" htmlFor="vault-settings-knowledge-preset">
              Starter scaffold
            </label>
            <p className="transport-hint">
              Idempotently creates missing folders (<code>raw/</code>, <code>wiki/</code>,{' '}
              <code>curriculum/</code>, <code>inbox/</code>, <code>labs/</code>, <code>learner/</code>)
              and starter roadmap stubs without ever overwriting existing notes.
            </p>
          </div>
          <div className="settings-row-control knowledge-scaffold-controls">
            <select
              id="vault-settings-knowledge-preset"
              className="settings-select"
              value={preset}
              disabled={busyKey !== null || knowledgeReadOnly}
              onChange={(e) => setPreset(e.target.value as KnowledgeScaffoldPreset)}
            >
              <option value="ml-engineering">ML Engineering (5-track roadmap)</option>
              <option value="general">General Knowledge Wiki</option>
            </select>
            <button
              type="button"
              className="notes-btn small primary"
              data-testid="vault-settings-knowledge-scaffold"
              disabled={busyKey !== null || knowledgeReadOnly}
              onClick={() => void handleScaffold()}
            >
              <Icon name="sparkles" size={13} />
              <span>
                {busyKey === 'scaffold'
                  ? 'Initializing…'
                  : 'Initialize Starter Folders & ML Roadmap'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Folder path fields + staleDays */}
      <div className="settings-row">
        <div className="knowledge-folders-grid">
          {VAULT_KNOWLEDGE_FOLDER_KEYS.map((key) => (
            <div key={key} className="knowledge-folder-field">
              <label className="settings-row-label" htmlFor={`vault-knowledge-folder-${key}`}>
                {FOLDER_LABELS[key].label}
              </label>
              <input
                id={`vault-knowledge-folder-${key}`}
                type="text"
                className="settings-input mono"
                data-testid={`vault-knowledge-folder-${key}`}
                value={foldersDraft[key]}
                disabled={busyKey === 'knowledgeFolders' || knowledgeReadOnly}
                onChange={(e) =>
                  setFoldersDraft((prev) => ({ ...prev, [key]: e.target.value }))
                }
              />
              <span className="transport-hint">{FOLDER_LABELS[key].hint}</span>
            </div>
          ))}
          <div className="knowledge-folder-field">
            <label className="settings-row-label" htmlFor="vault-knowledge-stale-days">
              Stale page threshold (days)
            </label>
            <input
              id="vault-knowledge-stale-days"
              type="number"
              min={VAULT_KNOWLEDGE_MIN_STALE_DAYS}
              max={VAULT_KNOWLEDGE_MAX_STALE_DAYS}
              className="settings-input"
              data-testid="vault-knowledge-stale-days"
              value={staleDaysDraft}
              disabled={busyKey === 'knowledgeFolders' || knowledgeReadOnly}
              onChange={(e) => setStaleDaysDraft(e.target.value)}
            />
            <span className="transport-hint">
              Pages unverified longer than this appear in Health ({VAULT_KNOWLEDGE_MIN_STALE_DAYS}–
              {VAULT_KNOWLEDGE_MAX_STALE_DAYS}).
            </span>
          </div>
        </div>
        <div className="vault-settings-status-actions" style={{ marginTop: 10 }}>
          <button
            type="button"
            className="notes-btn small primary"
            data-testid="vault-knowledge-save-folders"
            disabled={!foldersDirty || busyKey !== null || knowledgeReadOnly}
            onClick={() => void handleSaveFoldersAndStale()}
          >
            {busyKey === 'knowledgeFolders' ? 'Saving…' : 'Save folders & threshold'}
          </button>
        </div>
      </div>

      {/* Feed Sources Editor */}
      <div className="settings-row" data-testid="vault-settings-feed-sources">
        <div className="knowledge-subsection-head">
          <div>
            <span className="settings-row-label">Feed Sources</span>
            <p className="transport-hint">
              Zero-paid-API RSS/Atom, Hugging Face Daily Papers, arXiv, and Hacker News sources
              checked by Feed Scout.
            </p>
          </div>
          <button
            type="button"
            className="notes-btn small"
            data-testid="vault-settings-add-source-btn"
            disabled={busyKey !== null || knowledgeReadOnly}
            onClick={openNewSourceEditor}
          >
            <Icon name="plus" size={13} />
            <span>Add Source</span>
          </button>
        </div>

        {normalized.sources.length === 0 ? (
          <p className="transport-hint" style={{ marginTop: 8 }}>
            No feed sources configured yet. Click <strong>Add Source</strong> or run the starter
            scaffold to seed disabled starter sources.
          </p>
        ) : (
          <ul className="knowledge-settings-source-list">
            {normalized.sources.map((src, idx) => (
              <li
                key={src.id}
                className={`knowledge-settings-source-row${src.enabled ? '' : ' is-muted'}`}
                data-testid={`vault-feed-source-${src.id}`}
              >
                <div className="knowledge-settings-source-main">
                  <label className="knowledge-source-toggle">
                    <input
                      type="checkbox"
                      checked={src.enabled}
                      disabled={busyKey !== null || knowledgeReadOnly}
                      aria-label={`Enable ${src.name}`}
                      onChange={() => void handleToggleSourceEnabled(idx)}
                    />
                    <strong>{src.name}</strong>
                  </label>
                  <div className="knowledge-list-meta">
                    <span className="knowledge-pill tone-muted">
                      {SOURCE_KIND_META[src.kind].label}
                    </span>
                    <span
                      className={`knowledge-pill ${src.tier === 'vip' ? 'tone-info' : 'tone-muted'}`}
                    >
                      {src.tier === 'vip' ? 'VIP' : 'Triage'}
                    </span>
                    <span
                      className={`knowledge-pill ${src.authority === 'primary' ? 'tone-ok' : 'tone-warn'}`}
                    >
                      {src.authority === 'primary' ? 'Primary' : 'Commentary'}
                    </span>
                    <code>{src.urlOrQuery}</code>
                  </div>
                </div>
                <div className="knowledge-settings-source-actions">
                  <button
                    type="button"
                    className="notes-btn small"
                    data-testid={`vault-feed-test-${src.id}`}
                    disabled={testingSourceKey !== null}
                    onClick={() => void handleTestSource(`row:${src.id}`, src)}
                  >
                    {testingSourceKey === `row:${src.id}` ? 'Testing…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    disabled={busyKey !== null || knowledgeReadOnly}
                    onClick={() => openEditSourceEditor(idx)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="notes-btn small danger"
                    disabled={busyKey !== null || knowledgeReadOnly}
                    aria-label={`Delete ${src.name}`}
                    onClick={() => void handleDeleteSource(idx)}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {editingSourceIndex !== null && (
          <div className="knowledge-source-editor" data-testid="vault-settings-source-editor">
            <h4>{editingSourceIndex === 'new' ? 'Add Feed Source' : 'Edit Feed Source'}</h4>
            <div className="knowledge-source-form-grid">
              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-name">
                  Name
                </label>
                <input
                  id="feed-src-name"
                  type="text"
                  className="settings-input"
                  data-testid="feed-src-name"
                  placeholder="Anthropic Engineering Blog"
                  value={sourceDraft.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setSourceDraft((prev) => ({
                      ...prev,
                      name: nextName,
                      ...(!idManuallyEdited ? { id: slugifySourceId(nextName) } : {}),
                    }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-id">
                  Source ID
                </label>
                <input
                  id="feed-src-id"
                  type="text"
                  className="settings-input mono"
                  data-testid="feed-src-id"
                  placeholder="anthropic-engineering"
                  value={sourceDraft.id}
                  onChange={(e) => {
                    setIdManuallyEdited(true);
                    setSourceDraft((prev) => ({ ...prev, id: e.target.value }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-kind">
                  Kind
                </label>
                <select
                  id="feed-src-kind"
                  className="settings-select"
                  data-testid="feed-src-kind"
                  value={sourceDraft.kind}
                  onChange={(e) => {
                    const nextKind = e.target.value as VaultKnowledgeSourceKind;
                    setSourceDraft((prev) => ({
                      ...prev,
                      kind: nextKind,
                      authority:
                        nextKind === 'hn'
                          ? 'commentary'
                          : nextKind === 'hf_papers' || nextKind === 'arxiv'
                            ? 'primary'
                            : prev.authority,
                      urlOrQuery:
                        nextKind === 'hf_papers' && !prev.urlOrQuery.trim()
                          ? 'daily'
                          : prev.urlOrQuery,
                    }));
                  }}
                >
                  <option value="rss">RSS / Atom Feed</option>
                  <option value="json_feed">JSON Feed 1.1</option>
                  <option value="hf_papers">Hugging Face Daily Papers</option>
                  <option value="arxiv">arXiv Search Query</option>
                  <option value="hn">Hacker News Search</option>
                </select>
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-url">
                  URL or Query
                </label>
                <input
                  id="feed-src-url"
                  type="text"
                  className="settings-input mono"
                  data-testid="feed-src-url"
                  placeholder={SOURCE_KIND_META[sourceDraft.kind].placeholder}
                  value={sourceDraft.urlOrQuery}
                  onChange={(e) =>
                    setSourceDraft((prev) => ({ ...prev, urlOrQuery: e.target.value }))
                  }
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-tier">
                  Tier
                </label>
                <select
                  id="feed-src-tier"
                  className="settings-select"
                  data-testid="feed-src-tier"
                  value={sourceDraft.tier}
                  onChange={(e) =>
                    setSourceDraft((prev) => ({
                      ...prev,
                      tier: e.target.value as VaultKnowledgeSourceTier,
                    }))
                  }
                >
                  <option value="vip">VIP (high priority)</option>
                  <option value="triage">Triage (digest review)</option>
                </select>
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-authority">
                  Authority
                </label>
                <select
                  id="feed-src-authority"
                  className="settings-select"
                  data-testid="feed-src-authority"
                  value={sourceDraft.authority}
                  onChange={(e) =>
                    setSourceDraft((prev) => ({
                      ...prev,
                      authority: e.target.value as VaultKnowledgeSourceAuthority,
                    }))
                  }
                >
                  <option value="primary">Primary source</option>
                  <option value="commentary">Commentary / discussion</option>
                </select>
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="feed-src-max">
                  Max items / fetch
                </label>
                <input
                  id="feed-src-max"
                  type="number"
                  min={1}
                  max={MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH}
                  className="settings-input"
                  value={sourceDraft.maxItemsPerFetch}
                  onChange={(e) =>
                    setSourceDraft((prev) => ({
                      ...prev,
                      maxItemsPerFetch: Number(e.target.value) || 1,
                    }))
                  }
                />
              </div>

              <div className="knowledge-folder-field knowledge-source-enabled-field">
                <label className="knowledge-source-toggle">
                  <input
                    type="checkbox"
                    checked={sourceDraft.enabled}
                    onChange={(e) =>
                      setSourceDraft((prev) => ({ ...prev, enabled: e.target.checked }))
                    }
                  />
                  <span>Enabled for Feed Scout</span>
                </label>
              </div>
            </div>

            <div className="vault-settings-status-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="notes-btn small primary"
                data-testid="feed-src-save-btn"
                disabled={busyKey !== null}
                onClick={() => void handleSaveSourceDraft()}
              >
                {busyKey === 'saveSource' ? 'Saving…' : 'Save Source'}
              </button>
              <button
                type="button"
                className="notes-btn small"
                data-testid="feed-src-test-btn"
                disabled={testingSourceKey !== null}
                onClick={() => void handleTestSource('draft', sourceDraft)}
              >
                {testingSourceKey === 'draft' ? 'Testing…' : 'Test'}
              </button>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => setEditingSourceIndex(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {feedTestResult && (
          <div
            className={`vault-settings-status-card knowledge-feed-test-card${feedTestResult.ok ? '' : ' is-error'}`}
            data-testid="vault-settings-feed-test-result"
            role="status"
          >
            <div className="vault-settings-status-head">
              <span className={`vault-settings-pill tone-${feedTestResult.ok ? 'ok' : 'warn'}`}>
                {feedTestResult.ok ? 'Preview OK' : 'Test failed'}
              </span>
              <span className="vault-settings-status-counts">
                {feedTestResult.source.name} · {feedTestResult.items.length} preview{' '}
                {feedTestResult.items.length === 1 ? 'item' : 'items'}
              </span>
              <button
                type="button"
                className="notes-link-btn"
                onClick={() => setFeedTestResult(null)}
              >
                Dismiss
              </button>
            </div>
            {feedTestResult.error && (
              <div className="vault-settings-degraded-box" style={{ marginTop: 8 }}>
                {feedTestResult.error}
              </div>
            )}
            {feedTestResult.items.length > 0 && (
              <ul className="knowledge-feed-test-items">
                {feedTestResult.items.map((item) => (
                  <li key={item.itemKey}>
                    <a href={item.url} target="_blank" rel="noopener noreferrer">
                      {item.title}
                    </a>
                    {item.summary && <span className="transport-hint">{item.summary}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Automation (Cron) Summary */}
      <div className="settings-row" data-testid="vault-settings-knowledge-cron">
        <div className="knowledge-subsection-head">
          <div>
            <span className="settings-row-label">Automation (Cron)</span>
            <p className="transport-hint">
              Vault-attached Pocket Agent scheduled jobs (<code>docWorkspaceId</code>) for weekly
              feed scouting and wiki health linting. Note: Pocket Agent vault writes wait for
              approval unless <strong>Auto-approve Pocket Agent edits</strong> is enabled for this
              vault.
            </p>
          </div>
          <div className="knowledge-cron-create-actions">
            <button
              type="button"
              className="notes-btn small"
              data-testid="vault-settings-create-scout-cron"
              disabled={busyKey !== null}
              onClick={() => void handleCreateKnowledgeCron('scout')}
            >
              <Icon name="clock" size={13} />
              <span>
                {busyKey === 'cron:scout' ? 'Creating…' : 'Create Weekly Scout Cron'}
              </span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              data-testid="vault-settings-create-lint-cron"
              disabled={busyKey !== null}
              onClick={() => void handleCreateKnowledgeCron('lint')}
            >
              <Icon name="clock" size={13} />
              <span>
                {busyKey === 'cron:lint' ? 'Creating…' : 'Create Weekly Lint Cron'}
              </span>
            </button>
          </div>
        </div>

        {cronError && (
          <div className="vault-settings-degraded-box" role="alert" style={{ marginTop: 8 }}>
            {cronError}
          </div>
        )}

        {loadingCron ? (
          <p className="transport-hint" style={{ marginTop: 8 }}>
            Loading scheduled jobs…
          </p>
        ) : cronJobs.length === 0 ? (
          <p className="transport-hint" style={{ marginTop: 8 }}>
            No vault-attached scheduled jobs yet. Create a Weekly Scout or Weekly Lint cron job
            above, or manage all schedules in{' '}
            <a href={hashForCurrentHost({ name: 'cron' })}>Scheduled Jobs</a>.
          </p>
        ) : (
          <ul className="knowledge-settings-source-list" style={{ marginTop: 8 }}>
            {cronJobs.map((job) => (
              <li
                key={job.id}
                className="knowledge-settings-source-row"
                data-testid={`vault-cron-job-${job.id}`}
              >
                <div className="knowledge-settings-source-main">
                  <a href={hashForCurrentHost({ name: 'cron-job', jobId: job.id })}>
                    <strong>{job.name}</strong>
                  </a>
                  <div className="knowledge-list-meta">
                    <code>{job.cronExpr}</code>
                    <span className={`knowledge-pill ${job.enabled ? 'tone-ok' : 'tone-muted'}`}>
                      {job.enabled ? 'Enabled' : 'Paused'}
                    </span>
                    {job.lastRunStatus && (
                      <span
                        className={`knowledge-pill ${
                          job.lastRunStatus === 'failed'
                            ? 'tone-warn'
                            : job.lastRunStatus === 'succeeded'
                              ? 'tone-ok'
                              : 'tone-info'
                        }`}
                      >
                        Last: {job.lastRunStatus}
                      </span>
                    )}
                  </div>
                </div>
                <div className="knowledge-settings-source-actions">
                  <button
                    type="button"
                    className="notes-btn small primary"
                    data-testid={`vault-cron-run-${job.id}`}
                    disabled={busyKey !== null}
                    onClick={() => void handleRunCronNow(job)}
                  >
                    <Icon name="play" size={12} />
                    <span>{busyKey === `cronRun:${job.id}` ? 'Running…' : 'Run Now'}</span>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
