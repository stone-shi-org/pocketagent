import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_VAULT_KNOWLEDGE_CATEGORIES,
  DEFAULT_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
  IMPORT_CATEGORY_SKIP,
  IMPORT_COLLECTION_ROUTING_AUTO,
  MAX_VAULT_KNOWLEDGE_CATEGORIES,
  MAX_VAULT_KNOWLEDGE_COLLECTION_NAME_CHARS,
  MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
  VAULT_KNOWLEDGE_FOLDER_KEYS,
  VAULT_KNOWLEDGE_MAX_STALE_DAYS,
  VAULT_KNOWLEDGE_MIN_STALE_DAYS,
  VAULT_KNOWLEDGE_SOURCE_ID_RE,
  isUnsafeConfigKey,
  normalizeVaultKnowledgeConfig,
  stripVaultKnowledgeSourceRuntimeFields,
  validateKnowledgeSourceAdminUrl,
  validateKnowledgeSourceUrlOrQuery,
  validateVaultKnowledgeFolderPath,
  type CronJob,
  type KnowledgeScaffoldPreset,
  type NoteVaultInfo,
  type TestVaultFeedResponse,
  type VaultConfigResponse,
  type VaultFeedSourcesResponse,
  type VaultKnowledgeCategoryNoteType,
  type VaultKnowledgeCollectionRouting,
  type VaultKnowledgeFolders,
  type VaultKnowledgeSource,
  type VaultKnowledgeSourceAuthority,
  type VaultKnowledgeSourceKind,
  type VaultKnowledgeSourceTier,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { hashForCurrentHost } from '../hooks/useHashRoute.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import {
  EMPTY_CATEGORY_DRAFT,
  isSafeHttpUrl,
  slugifyCategoryId,
  validateCategoryDraft,
  type CategoryDraft,
} from '../notes/import-triage-helpers.js';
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
  /** Optional initial feed sources + encryption status snapshot (tests / SSR). */
  initialFeedSources?: VaultFeedSourcesResponse | null;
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
  adminUrl: string;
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
  adminUrl: '',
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

const CATEGORY_NOTE_TYPE_LABELS: Record<VaultKnowledgeCategoryNoteType, string> = {
  raw: 'raw',
  resource: 'resource',
  reading: 'reading',
};

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

function slugifySourceId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 60);
  return slug || 'source-1';
}

function supportsBearerAuth(kind: VaultKnowledgeSourceKind): boolean {
  return kind === 'json_feed' || kind === 'rss';
}

/**
 * PA-332 / PA-345 (Notes Knowledge Studio & Knowledge Import): `Wiki & Learning`
 * section hosted inside `VaultSettingsView`. Persists opt-in `knowledge` config
 * to `.pocketagent-notes/vault.json`, manages write-only encrypted feed bearer
 * tokens via SQLite secret endpoints (never writing secrets to `vault.json`),
 * manages import categories and per-collection default category routing, runs
 * idempotent starter scaffolding, live-tests feed sources, and manages
 * vault-attached Cron jobs.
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
  initialFeedSources,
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

  // Feed Sources CRUD + write-only bearer token state
  const [editingSourceIndex, setEditingSourceIndex] = useState<number | 'new' | null>(null);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>(EMPTY_SOURCE_DRAFT);
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);
  const [tokenInput, setTokenInput] = useState<string>('');
  const [replacingToken, setReplacingToken] = useState<boolean>(false);
  const [encryptionAvailable, setEncryptionAvailable] = useState<boolean>(
    initialFeedSources?.encryptionAvailable ?? true,
  );
  const [secretStatusBySourceId, setSecretStatusBySourceId] = useState<Record<string, boolean>>(
    () => {
      const map: Record<string, boolean> = {};
      for (const s of initialFeedSources?.sources ?? normalized.sources) {
        map[s.id] = Boolean(s.hasAuthToken);
      }
      return map;
    },
  );
  const [tokenOriginMismatchBySourceId, setTokenOriginMismatchBySourceId] = useState<
    Record<string, boolean>
  >(() => {
    const map: Record<string, boolean> = {};
    for (const s of initialFeedSources?.sources ?? normalized.sources) {
      if (s.tokenOriginMismatch !== undefined) {
        map[s.id] = Boolean(s.tokenOriginMismatch);
      }
    }
    return map;
  });

  const [testingSourceKey, setTestingSourceKey] = useState<string | null>(null);
  const [feedTestResult, setFeedTestResult] = useState<TestVaultFeedResponse | null>(
    initialFeedTestResult,
  );

  // Import Categories CRUD & reorder state
  const [editingCategoryIndex, setEditingCategoryIndex] = useState<number | 'new' | null>(null);
  const [categoryDraft, setCategoryDraft] = useState<CategoryDraft>(EMPTY_CATEGORY_DRAFT);
  const [categoryIdEdited, setCategoryIdEdited] = useState<boolean>(false);
  const [categoryFolderEdited, setCategoryFolderEdited] = useState<boolean>(false);

  // Collection -> Category routing editor state
  const [routeSourceId, setRouteSourceId] = useState<string>('*');
  const [routeCollectionName, setRouteCollectionName] = useState<string>('');
  const [routeTargetCategory, setRouteTargetCategory] = useState<string>(
    () => normalized.categories[0]?.id ?? IMPORT_CATEGORY_SKIP,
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

  useEffect(() => {
    setSecretStatusBySourceId((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const src of normalized.sources) {
        if (src.hasAuthToken !== undefined && next[src.id] !== src.hasAuthToken) {
          next[src.id] = src.hasAuthToken;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setTokenOriginMismatchBySourceId((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const src of normalized.sources) {
        if (
          src.tokenOriginMismatch !== undefined &&
          next[src.id] !== src.tokenOriginMismatch
        ) {
          next[src.id] = src.tokenOriginMismatch;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [normalized.sources]);

  useEffect(() => {
    if (
      routeTargetCategory !== IMPORT_CATEGORY_SKIP &&
      routeTargetCategory !== IMPORT_COLLECTION_ROUTING_AUTO &&
      !normalized.categories.some((c) => c.id === routeTargetCategory) &&
      normalized.categories.length > 0
    ) {
      setRouteTargetCategory(normalized.categories[0]!.id);
    }
  }, [routeTargetCategory, normalized.categories]);

  const loadFeedSourcesMeta = useCallback(async (): Promise<void> => {
    if (typeof api.listVaultFeedSources !== 'function') return;
    try {
      const res = await api.listVaultFeedSources(vaultId);
      setEncryptionAvailable(res.encryptionAvailable);
      const nextMap: Record<string, boolean> = {};
      const nextMismatchMap: Record<string, boolean> = {};
      for (const src of res.sources) {
        nextMap[src.id] = src.hasAuthToken;
        nextMismatchMap[src.id] = Boolean(src.tokenOriginMismatch);
      }
      setSecretStatusBySourceId(nextMap);
      setTokenOriginMismatchBySourceId(nextMismatchMap);
    } catch {
      // Non-fatal: vaultConfig already populates basic hasAuthToken summaries.
    }
  }, [api, vaultId]);

  useEffect(() => {
    if (initialFeedSources !== undefined) return;
    void loadFeedSourcesMeta();
  }, [loadFeedSourcesMeta, refreshNonce, initialFeedSources]);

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
    setTokenInput('');
    setReplacingToken(false);
    setFeedTestResult(null);
    setError(null);
  };

  const openEditSourceEditor = (index: number): void => {
    const existing = normalized.sources[index];
    if (!existing) return;
    setEditingSourceIndex(index);
    setSourceDraft({
      id: existing.id,
      name: existing.name,
      kind: existing.kind,
      urlOrQuery: existing.urlOrQuery,
      tier: existing.tier,
      authority: existing.authority,
      maxItemsPerFetch: existing.maxItemsPerFetch,
      enabled: existing.enabled,
      adminUrl: existing.adminUrl ?? '',
    });
    setIdManuallyEdited(true);
    setTokenInput('');
    setReplacingToken(false);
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

    let validatedAdminUrl: string | undefined;
    if (draft.adminUrl.trim()) {
      const adminCheck = validateKnowledgeSourceAdminUrl(draft.adminUrl);
      if (!adminCheck.ok) return { ok: false, error: adminCheck.error };
      validatedAdminUrl = adminCheck.value;
    }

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
        ...(validatedAdminUrl ? { adminUrl: validatedAdminUrl } : {}),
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
    const nextSources = normalized.sources.map((s) => stripVaultKnowledgeSourceRuntimeFields(s));
    if (excludeIdx !== null) {
      nextSources[excludeIdx] = validated.source;
    } else {
      nextSources.push(validated.source);
    }

    const trimmedToken = supportsBearerAuth(validated.source.kind) ? tokenInput.trim() : '';
    const updated = await patchKnowledge(
      'saveSource',
      { sources: nextSources },
      trimmedToken ? undefined : `Saved feed source "${validated.source.name}".`,
    );
    if (!updated) return;

    if (trimmedToken) {
      setBusyKey('saveSourceSecret');
      setError(null);
      try {
        await api.setVaultFeedSourceSecret(vaultId, validated.source.id, { token: trimmedToken });
        setSecretStatusBySourceId((prev) => ({ ...prev, [validated.source.id]: true }));
        setTokenOriginMismatchBySourceId((prev) => ({ ...prev, [validated.source.id]: false }));
        setTokenInput('');
        setReplacingToken(false);
        setNotice(`Saved feed source "${validated.source.name}" and encrypted bearer token.`);
        if (typeof api.getVaultConfig === 'function') {
          const fresh = await api.getVaultConfig(vaultId).catch(() => null);
          if (fresh) onVaultConfigUpdated?.(fresh);
        }
      } catch (err) {
        onApiError(err);
        setError(
          err instanceof ApiError
            ? `Source saved, but bearer token failed: ${err.message}`
            : 'Source saved, but bearer token could not be stored.',
        );
        setBusyKey(null);
        return;
      } finally {
        setBusyKey(null);
      }
    } else if (initialFeedSources === undefined) {
      // URL/origin may have changed on a source with an existing secret; refresh mismatch flags.
      void loadFeedSourcesMeta();
    }

    setEditingSourceIndex(null);
    setSourceDraft(EMPTY_SOURCE_DRAFT);
    setTokenInput('');
    setReplacingToken(false);
  };

  const handleSaveSecretOnly = async (sourceId: string): Promise<void> => {
    const trimmed = tokenInput.trim();
    if (!trimmed || busyKey !== null) return;
    setBusyKey(`secret:set:${sourceId}`);
    setError(null);
    setNotice(null);
    try {
      await api.setVaultFeedSourceSecret(vaultId, sourceId, { token: trimmed });
      setSecretStatusBySourceId((prev) => ({ ...prev, [sourceId]: true }));
      setTokenOriginMismatchBySourceId((prev) => ({ ...prev, [sourceId]: false }));
      setTokenInput('');
      setReplacingToken(false);
      setNotice(`Saved encrypted bearer token for "${sourceId}".`);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not save bearer token.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleClearSecret = async (sourceId: string): Promise<void> => {
    if (busyKey !== null) return;
    setBusyKey(`secret:clear:${sourceId}`);
    setError(null);
    setNotice(null);
    try {
      await api.deleteVaultFeedSourceSecret(vaultId, sourceId);
      setSecretStatusBySourceId((prev) => ({ ...prev, [sourceId]: false }));
      setTokenOriginMismatchBySourceId((prev) => ({ ...prev, [sourceId]: false }));
      setTokenInput('');
      setReplacingToken(false);
      setNotice(`Cleared bearer token for "${sourceId}".`);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not clear bearer token.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleSourceEnabled = async (index: number): Promise<void> => {
    const nextSources = normalized.sources.map((src, idx) =>
      stripVaultKnowledgeSourceRuntimeFields(idx === index ? { ...src, enabled: !src.enabled } : src),
    );
    await patchKnowledge(`toggleSource:${index}`, { sources: nextSources });
  };

  const handleDeleteSource = async (index: number): Promise<void> => {
    const removed = normalized.sources[index];
    if (!removed) return;
    const nextSources = normalized.sources
      .filter((_, idx) => idx !== index)
      .map((s) => stripVaultKnowledgeSourceRuntimeFields(s));
    if (editingSourceIndex === index) {
      setEditingSourceIndex(null);
      setTokenInput('');
      setReplacingToken(false);
    }
    const updated = await patchKnowledge(
      `deleteSource:${index}`,
      { sources: nextSources },
      `Removed feed source "${removed.name}".`,
    );
    if (updated && secretStatusBySourceId[removed.id] && typeof api.deleteVaultFeedSourceSecret === 'function') {
      void api.deleteVaultFeedSourceSecret(vaultId, removed.id).catch(() => {});
      setSecretStatusBySourceId((prev) => ({ ...prev, [removed.id]: false }));
      setTokenOriginMismatchBySourceId((prev) => ({ ...prev, [removed.id]: false }));
    }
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
      adminUrl?: string;
    },
  ): Promise<void> => {
    if (testingSourceKey !== null) return;
    const urlCheck = validateKnowledgeSourceUrlOrQuery(candidate.kind, candidate.urlOrQuery);
    if (!urlCheck.ok) {
      setError(urlCheck.error);
      return;
    }
    let validatedAdminUrl: string | undefined;
    if (candidate.adminUrl?.trim()) {
      const adminCheck = validateKnowledgeSourceAdminUrl(candidate.adminUrl);
      if (!adminCheck.ok) {
        setError(adminCheck.error);
        return;
      }
      validatedAdminUrl = adminCheck.value;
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
          ...(validatedAdminUrl ? { adminUrl: validatedAdminUrl } : {}),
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

  // ---- Import Categories CRUD & Reorder ----
  const openNewCategoryEditor = (): void => {
    setEditingCategoryIndex('new');
    setCategoryDraft({ ...EMPTY_CATEGORY_DRAFT, folder: 'resources/custom' });
    setCategoryIdEdited(false);
    setCategoryFolderEdited(false);
    setError(null);
  };

  const openEditCategoryEditor = (index: number): void => {
    const existing = normalized.categories[index];
    if (!existing) return;
    setEditingCategoryIndex(index);
    setCategoryDraft({ ...existing });
    setCategoryIdEdited(true);
    setCategoryFolderEdited(true);
    setError(null);
  };

  const handleSaveCategoryDraft = async (): Promise<void> => {
    const excludeIdx = typeof editingCategoryIndex === 'number' ? editingCategoryIndex : null;
    if (excludeIdx === null && normalized.categories.length >= MAX_VAULT_KNOWLEDGE_CATEGORIES) {
      setError(`Maximum of ${MAX_VAULT_KNOWLEDGE_CATEGORIES} import categories allowed.`);
      return;
    }
    const validated = validateCategoryDraft(categoryDraft, normalized.categories, excludeIdx);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const nextCategories = [...normalized.categories];
    if (excludeIdx !== null) {
      nextCategories[excludeIdx] = validated.category;
    } else {
      nextCategories.push(validated.category);
    }
    const updated = await patchKnowledge(
      'saveCategory',
      { categories: nextCategories },
      `Saved import category "${validated.category.label}".`,
    );
    if (updated) {
      setEditingCategoryIndex(null);
      setCategoryDraft(EMPTY_CATEGORY_DRAFT);
    }
  };

  const handleMoveCategory = async (index: number, delta: -1 | 1): Promise<void> => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= normalized.categories.length) return;
    const nextCategories = [...normalized.categories];
    const [moved] = nextCategories.splice(index, 1);
    if (!moved) return;
    nextCategories.splice(targetIdx, 0, moved);
    await patchKnowledge(`reorderCategory:${index}`, { categories: nextCategories });
  };

  const handleDeleteCategory = async (index: number): Promise<void> => {
    const removed = normalized.categories[index];
    if (!removed) return;
    const nextCategories = normalized.categories.filter((_, idx) => idx !== index);
    if (editingCategoryIndex === index) {
      setEditingCategoryIndex(null);
    }
    await patchKnowledge(
      `deleteCategory:${index}`,
      { categories: nextCategories },
      `Removed import category "${removed.label}".`,
    );
  };

  const handleRestoreDefaultCategories = async (): Promise<void> => {
    await patchKnowledge(
      'restoreCategories',
      { categories: DEFAULT_VAULT_KNOWLEDGE_CATEGORIES.map((c) => ({ ...c })) },
      'Restored default import categories.',
    );
  };

  // ---- Per-Collection Default Category Routing ----
  const collectionRouteEntries = useMemo(() => {
    const rows: Array<{ sourceId: string; collectionName: string; target: string }> = [];
    for (const [srcId, routes] of Object.entries(normalized.collectionRouting)) {
      for (const [colName, target] of Object.entries(routes)) {
        rows.push({ sourceId: srcId, collectionName: colName, target });
      }
    }
    return rows;
  }, [normalized.collectionRouting]);

  const handleAddCollectionRoute = async (): Promise<void> => {
    const colName = routeCollectionName.trim();
    if (!colName) {
      setError('Collection or tag name is required.');
      return;
    }
    if (
      colName.length > MAX_VAULT_KNOWLEDGE_COLLECTION_NAME_CHARS ||
      CONTROL_CHARS_RE.test(colName) ||
      isUnsafeConfigKey(colName)
    ) {
      setError('Invalid collection or tag name.');
      return;
    }
    const nextRouting: VaultKnowledgeCollectionRouting = {};
    for (const [srcId, map] of Object.entries(normalized.collectionRouting)) {
      nextRouting[srcId] = { ...map };
    }
    nextRouting[routeSourceId] = {
      ...(nextRouting[routeSourceId] ?? {}),
      [colName]: routeTargetCategory,
    };
    const updated = await patchKnowledge(
      'addCollectionRoute',
      { collectionRouting: nextRouting },
      `Added collection route "${colName}" → "${routeTargetCategory}".`,
    );
    if (updated) {
      setRouteCollectionName('');
    }
  };

  const handleDeleteCollectionRoute = async (
    srcId: string,
    colName: string,
  ): Promise<void> => {
    const nextRouting: VaultKnowledgeCollectionRouting = {};
    for (const [s, map] of Object.entries(normalized.collectionRouting)) {
      const copy = { ...map };
      if (s === srcId) delete copy[colName];
      if (Object.keys(copy).length > 0) {
        nextRouting[s] = copy;
      }
    }
    await patchKnowledge(
      `deleteRoute:${srcId}:${colName}`,
      { collectionRouting: nextRouting },
      `Removed collection route "${colName}".`,
    );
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

  const editingExistingSource =
    typeof editingSourceIndex === 'number' ? normalized.sources[editingSourceIndex] ?? null : null;
  const editingHasSavedToken = Boolean(
    editingExistingSource && secretStatusBySourceId[editingExistingSource.id],
  );
  const editingTokenOriginMismatch = Boolean(
    editingExistingSource &&
      (tokenOriginMismatchBySourceId[editingExistingSource.id] ??
        editingExistingSource.tokenOriginMismatch),
  );
  const categoryLabelById = useMemo(
    () => new Map(normalized.categories.map((c) => [c.id, c.label])),
    [normalized.categories],
  );
  const sourceNameById = useMemo(
    () => new Map(normalized.sources.map((s) => [s.id, s.name])),
    [normalized.sources],
  );

  return (
    <section className="settings-section" data-testid="vault-settings-knowledge-section">
      <div className="settings-section-head">
        <Icon name="brain" size={18} className="settings-section-icon" />
        <div>
          <h2>Wiki &amp; Learning</h2>
          <p className="settings-section-desc">
            Opt-in Knowledge Studio saved to <code>.pocketagent-notes/vault.json</code>: enables the
            Knowledge Hub page, lesson Study panel, feed &amp; private bridge sources, custom import
            categories, and vault automation.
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
              Shows Knowledge Hub below Calendar, Imports &amp; Triage queue, lesson prerequisite
              bridges, Study dock tab, and Knowledge quick actions in Vault AI Chat.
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
              RSS/Atom, JSON Feed 1.1 (private bridges), Hugging Face Daily Papers, arXiv, and
              Hacker News sources. Bearer tokens are stored encrypted in SQLite and never written to{' '}
              <code>vault.json</code>.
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
            {normalized.sources.map((src, idx) => {
              const hasToken = Boolean(secretStatusBySourceId[src.id] ?? src.hasAuthToken);
              const tokenMismatch = Boolean(
                tokenOriginMismatchBySourceId[src.id] ?? src.tokenOriginMismatch,
              );
              return (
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
                      {hasToken && (
                        <span
                          className="knowledge-pill tone-ok"
                          data-testid={`vault-feed-token-saved-${src.id}`}
                        >
                          <Icon name="key" size={11} />
                          <span>Saved</span>
                        </span>
                      )}
                      {hasToken && tokenMismatch && (
                        <span
                          className="knowledge-pill tone-warn"
                          data-testid={`vault-feed-token-mismatch-${src.id}`}
                          role="alert"
                        >
                          <Icon name="alert-triangle" size={11} />
                          <span>Bearer token was saved for a different origin — re-enter it</span>
                        </span>
                      )}
                      {src.adminUrl && (
                        <span className="knowledge-pill tone-muted" title={src.adminUrl}>
                          Admin URL
                        </span>
                      )}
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
                      data-testid={`vault-feed-edit-${src.id}`}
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
              );
            })}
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
                  placeholder="Zhihu Favorites Bridge"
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
                  placeholder="zhihu-favorites"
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
                        nextKind === 'hn' || nextKind === 'json_feed'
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

              {supportsBearerAuth(sourceDraft.kind) && (
                <div className="knowledge-folder-field">
                  <label className="settings-row-label" htmlFor="feed-src-admin-url">
                    Admin / Login URL (optional)
                  </label>
                  <input
                    id="feed-src-admin-url"
                    type="url"
                    className="settings-input mono"
                    data-testid="feed-src-admin-url"
                    placeholder="https://zhihu-bridge.example.com/auth"
                    value={sourceDraft.adminUrl}
                    onChange={(e) =>
                      setSourceDraft((prev) => ({ ...prev, adminUrl: e.target.value }))
                    }
                  />
                  <span className="transport-hint">
                    Opened by &ldquo;Re-authenticate →&rdquo; when upstream reports expired cookies.
                  </span>
                </div>
              )}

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
                  <span>Enabled for Feed Scout &amp; Imports</span>
                </label>
              </div>
            </div>

            {/* Write-only encrypted Bearer Token management */}
            {supportsBearerAuth(sourceDraft.kind) && (
              <div className="knowledge-secret-box" data-testid="feed-src-secret-box">
                <div className="knowledge-secret-head">
                  <span className="settings-row-label">
                    Bearer Token (optional, write-only)
                  </span>
                  {editingHasSavedToken && !replacingToken && (
                    <span
                      className="knowledge-pill tone-ok"
                      data-testid="feed-src-token-saved-badge"
                    >
                      <Icon name="key" size={11} />
                      <span>Saved</span>
                    </span>
                  )}
                  {editingHasSavedToken && editingTokenOriginMismatch && !replacingToken && (
                    <span
                      className="knowledge-pill tone-warn"
                      data-testid="feed-src-token-mismatch-warning"
                      role="alert"
                    >
                      <Icon name="alert-triangle" size={11} />
                      <span>Bearer token was saved for a different origin — re-enter it</span>
                    </span>
                  )}
                </div>

                {editingHasSavedToken && editingTokenOriginMismatch && !replacingToken && (
                  <div
                    className="knowledge-secret-mismatch-note"
                    data-testid="feed-src-token-mismatch-note"
                    role="status"
                  >
                    The saved token is bound to a previous source origin and will not be sent until
                    re-entered via <strong>Replace</strong>.
                  </div>
                )}

                {!encryptionAvailable && (
                  <p className="transport-hint" data-testid="feed-src-encryption-unavailable">
                    Server encryption key (<code>POCKETAGENT_SETTINGS_ENC_KEY</code>) is unset;
                    saving new tokens is disabled until configured.
                  </p>
                )}

                {editingHasSavedToken && !replacingToken && editingExistingSource ? (
                  <div className="knowledge-secret-actions">
                    <span className="transport-hint">
                      Stored encrypted in SQLite; secret bytes are never revealed.
                    </span>
                    <button
                      type="button"
                      className="notes-btn small"
                      data-testid="feed-src-token-replace-btn"
                      disabled={!encryptionAvailable || busyKey !== null}
                      onClick={() => {
                        setReplacingToken(true);
                        setTokenInput('');
                      }}
                    >
                      Replace
                    </button>
                    <button
                      type="button"
                      className="notes-btn small danger"
                      data-testid="feed-src-token-clear-btn"
                      disabled={busyKey !== null}
                      onClick={() => void handleClearSecret(editingExistingSource.id)}
                    >
                      {busyKey === `secret:clear:${editingExistingSource.id}` ? 'Clearing…' : 'Clear'}
                    </button>
                  </div>
                ) : (
                  <div className="knowledge-secret-input-row">
                    <input
                      id="feed-src-token-input"
                      type="password"
                      autoComplete="new-password"
                      className="settings-input mono"
                      data-testid="feed-src-token-input"
                      placeholder="Paste bearer token (stored encrypted, never shown again)"
                      aria-label="Bearer Token"
                      disabled={!encryptionAvailable || busyKey !== null}
                      value={tokenInput}
                      onChange={(e) => setTokenInput(e.target.value)}
                    />
                    {editingExistingSource && (
                      <button
                        type="button"
                        className="notes-btn small"
                        data-testid="feed-src-token-save-btn"
                        disabled={!encryptionAvailable || !tokenInput.trim() || busyKey !== null}
                        onClick={() => void handleSaveSecretOnly(editingExistingSource.id)}
                      >
                        {busyKey === `secret:set:${editingExistingSource.id}`
                          ? 'Saving…'
                          : 'Save Token'}
                      </button>
                    )}
                    {replacingToken && (
                      <button
                        type="button"
                        className="notes-btn small"
                        onClick={() => {
                          setReplacingToken(false);
                          setTokenInput('');
                        }}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="vault-settings-status-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="notes-btn small primary"
                data-testid="feed-src-save-btn"
                disabled={busyKey !== null}
                onClick={() => void handleSaveSourceDraft()}
              >
                {busyKey === 'saveSource' || busyKey === 'saveSourceSecret'
                  ? 'Saving…'
                  : 'Save Source'}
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
                onClick={() => {
                  setEditingSourceIndex(null);
                  setTokenInput('');
                  setReplacingToken(false);
                }}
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
                {feedTestResult.ok
                  ? 'Preview OK'
                  : feedTestResult.authRequired
                    ? 'Auth required'
                    : 'Test failed'}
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
                <span>{feedTestResult.error}</span>
                {feedTestResult.authRequired && isSafeHttpUrl(feedTestResult.adminUrl) && (
                  <div style={{ marginTop: 8 }}>
                    <a
                      href={feedTestResult.adminUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="notes-btn small primary"
                    >
                      Re-authenticate →
                    </a>
                  </div>
                )}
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

      {/* ======================== IMPORT CATEGORIES MANAGEMENT ======================== */}
      <div className="settings-row" data-testid="vault-settings-import-categories">
        <div className="knowledge-subsection-head">
          <div>
            <span className="settings-row-label">Import Categories</span>
            <p className="transport-hint">
              Custom destinations for the Knowledge Hub Imports &amp; Triage queue. Categories set
              target folder, <code>raw</code> vs <code>resource</code>/<code>reading</code> type,
              local image downloads, GitHub repo catalog extraction, and LLM classification rubric.
            </p>
          </div>
          <div className="knowledge-cron-create-actions">
            <button
              type="button"
              className="notes-btn small"
              data-testid="vault-settings-add-category-btn"
              disabled={busyKey !== null || knowledgeReadOnly}
              onClick={openNewCategoryEditor}
            >
              <Icon name="plus" size={13} />
              <span>Add Category</span>
            </button>
          </div>
        </div>

        {normalized.categories.length === 0 ? (
          <div className="knowledge-empty-state" style={{ marginTop: 8 }}>
            <p>No import categories configured.</p>
            <button
              type="button"
              className="notes-btn small"
              data-testid="vault-settings-restore-categories-btn"
              disabled={busyKey !== null || knowledgeReadOnly}
              onClick={() => void handleRestoreDefaultCategories()}
            >
              Restore Default Categories
            </button>
          </div>
        ) : (
          <ul className="knowledge-settings-source-list" data-testid="vault-import-categories-list">
            {normalized.categories.map((cat, idx) => (
              <li
                key={cat.id}
                className="knowledge-settings-source-row"
                data-testid={`vault-import-category-${cat.id}`}
              >
                <div className="knowledge-settings-source-main">
                  <div className="knowledge-source-title-line">
                    <strong>{cat.label}</strong>
                    <code>{cat.id}</code>
                    <code>{cat.folder}/</code>
                    <span
                      className={`knowledge-pill ${
                        cat.noteType === 'raw' ? 'tone-info' : 'tone-muted'
                      }`}
                    >
                      {CATEGORY_NOTE_TYPE_LABELS[cat.noteType]}
                    </span>
                    {cat.downloadImages && (
                      <span className="knowledge-pill tone-ok">Images</span>
                    )}
                    {cat.extractGithubRepos && (
                      <span className="knowledge-pill tone-ok">GitHub Catalog</span>
                    )}
                  </div>
                  <span className="transport-hint">{cat.description}</span>
                </div>
                <div className="knowledge-settings-source-actions">
                  <button
                    type="button"
                    className="notes-btn small"
                    aria-label={`Move ${cat.label} up`}
                    data-testid={`vault-category-up-${cat.id}`}
                    disabled={idx === 0 || busyKey !== null || knowledgeReadOnly}
                    onClick={() => void handleMoveCategory(idx, -1)}
                  >
                    <Icon name="chevron-up" size={12} />
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    aria-label={`Move ${cat.label} down`}
                    data-testid={`vault-category-down-${cat.id}`}
                    disabled={
                      idx === normalized.categories.length - 1 ||
                      busyKey !== null ||
                      knowledgeReadOnly
                    }
                    onClick={() => void handleMoveCategory(idx, 1)}
                  >
                    <Icon name="chevron-down" size={12} />
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    data-testid={`vault-category-edit-${cat.id}`}
                    disabled={busyKey !== null || knowledgeReadOnly}
                    onClick={() => openEditCategoryEditor(idx)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="notes-btn small danger"
                    aria-label={`Delete ${cat.label}`}
                    data-testid={`vault-category-delete-${cat.id}`}
                    disabled={busyKey !== null || knowledgeReadOnly}
                    onClick={() => void handleDeleteCategory(idx)}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {editingCategoryIndex !== null && (
          <div className="knowledge-source-editor" data-testid="vault-settings-category-editor">
            <h4>
              {editingCategoryIndex === 'new' ? 'Add Import Category' : 'Edit Import Category'}
            </h4>
            <div className="knowledge-source-form-grid">
              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="cat-edit-label">
                  Label
                </label>
                <input
                  id="cat-edit-label"
                  type="text"
                  className="settings-input"
                  data-testid="cat-edit-label"
                  placeholder="AI Engineering Tools"
                  value={categoryDraft.label}
                  onChange={(e) => {
                    const nextLabel = e.target.value;
                    const derivedId = slugifyCategoryId(nextLabel);
                    setCategoryDraft((prev) => ({
                      ...prev,
                      label: nextLabel,
                      ...(!categoryIdEdited ? { id: derivedId } : {}),
                      ...(!categoryFolderEdited
                        ? {
                            folder:
                              prev.noteType === 'raw'
                                ? normalized.folders.raw
                                : prev.noteType === 'reading'
                                  ? `archive/${derivedId}`
                                  : `resources/${derivedId}`,
                          }
                        : {}),
                    }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="cat-edit-id">
                  Category ID
                </label>
                <input
                  id="cat-edit-id"
                  type="text"
                  className="settings-input mono"
                  data-testid="cat-edit-id"
                  placeholder="ai-tools"
                  value={categoryDraft.id}
                  onChange={(e) => {
                    setCategoryIdEdited(true);
                    setCategoryDraft((prev) => ({ ...prev, id: e.target.value }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="cat-edit-folder">
                  Target Folder
                </label>
                <input
                  id="cat-edit-folder"
                  type="text"
                  className="settings-input mono"
                  data-testid="cat-edit-folder"
                  placeholder="resources/ai-tools"
                  value={categoryDraft.folder}
                  onChange={(e) => {
                    setCategoryFolderEdited(true);
                    setCategoryDraft((prev) => ({ ...prev, folder: e.target.value }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="cat-edit-note-type">
                  Note Type
                </label>
                <select
                  id="cat-edit-note-type"
                  className="settings-select"
                  data-testid="cat-edit-note-type"
                  value={categoryDraft.noteType}
                  onChange={(e) => {
                    const nextType = e.target.value as VaultKnowledgeCategoryNoteType;
                    setCategoryDraft((prev) => ({ ...prev, noteType: nextType }));
                  }}
                >
                  <option value="resource">Resource (catalog / reference)</option>
                  <option value="raw">Raw (sets type: raw for Wiki Ingest)</option>
                  <option value="reading">Reading Archive</option>
                </select>
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="cat-edit-source-tier">
                  Source Tier
                </label>
                <select
                  id="cat-edit-source-tier"
                  className="settings-select"
                  data-testid="cat-edit-source-tier"
                  value={categoryDraft.sourceTier}
                  onChange={(e) =>
                    setCategoryDraft((prev) => ({
                      ...prev,
                      sourceTier: e.target.value as VaultKnowledgeSourceAuthority,
                    }))
                  }
                >
                  <option value="commentary">Commentary / curated</option>
                  <option value="primary">Primary source</option>
                </select>
              </div>

              <div className="knowledge-folder-field import-new-cat-full-span">
                <label className="settings-row-label" htmlFor="cat-edit-description">
                  1-line Classifier Rubric
                </label>
                <input
                  id="cat-edit-description"
                  type="text"
                  className="settings-input"
                  data-testid="cat-edit-description"
                  placeholder="Concise rubric guiding LLM pre-classification."
                  value={categoryDraft.description}
                  onChange={(e) =>
                    setCategoryDraft((prev) => ({ ...prev, description: e.target.value }))
                  }
                />
              </div>

              <div className="knowledge-folder-field import-new-cat-toggles import-new-cat-full-span">
                <label className="knowledge-source-toggle">
                  <input
                    type="checkbox"
                    data-testid="cat-edit-download-images"
                    checked={categoryDraft.downloadImages}
                    onChange={(e) =>
                      setCategoryDraft((prev) => ({ ...prev, downloadImages: e.target.checked }))
                    }
                  />
                  <span>Download images locally</span>
                </label>
                <label className="knowledge-source-toggle">
                  <input
                    type="checkbox"
                    data-testid="cat-edit-extract-github"
                    checked={categoryDraft.extractGithubRepos}
                    onChange={(e) =>
                      setCategoryDraft((prev) => ({
                        ...prev,
                        extractGithubRepos: e.target.checked,
                      }))
                    }
                  />
                  <span>Extract GitHub repos &amp; maintain index.md</span>
                </label>
              </div>
            </div>

            <div className="vault-settings-status-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="notes-btn small primary"
                data-testid="cat-edit-save-btn"
                disabled={busyKey !== null}
                onClick={() => void handleSaveCategoryDraft()}
              >
                {busyKey === 'saveCategory' ? 'Saving…' : 'Save Category'}
              </button>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => setEditingCategoryIndex(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ======================== PER-COLLECTION CATEGORY ROUTING ======================== */}
      <div className="settings-row" data-testid="vault-settings-collection-routing">
        <div className="knowledge-subsection-head">
          <div>
            <span className="settings-row-label">Collection → Default Category Routing</span>
            <p className="transport-hint">
              Pre-assign a default category (or auto-skip) when items arrive from a specific
              collection or tag during sync or JSON Feed import.
            </p>
          </div>
        </div>

        <div className="knowledge-routing-add-row">
          <select
            className="settings-select"
            aria-label="Routing source"
            data-testid="collection-route-source"
            disabled={busyKey !== null || knowledgeReadOnly}
            value={routeSourceId}
            onChange={(e) => setRouteSourceId(e.target.value)}
          >
            <option value="*">All sources (*)</option>
            {normalized.sources.map((src) => (
              <option key={src.id} value={src.id}>
                {src.name} ({src.id})
              </option>
            ))}
          </select>

          <input
            type="text"
            className="settings-input"
            data-testid="collection-route-name"
            placeholder="Collection or tag name"
            aria-label="Collection or tag name"
            disabled={busyKey !== null || knowledgeReadOnly}
            value={routeCollectionName}
            onChange={(e) => setRouteCollectionName(e.target.value)}
          />

          <select
            className="settings-select"
            aria-label="Target category"
            data-testid="collection-route-target"
            disabled={busyKey !== null || knowledgeReadOnly}
            value={routeTargetCategory}
            onChange={(e) => setRouteTargetCategory(e.target.value)}
          >
            {normalized.categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.label}
              </option>
            ))}
            <option value={IMPORT_CATEGORY_SKIP}>Skip (auto-skip on sync)</option>
            <option value={IMPORT_COLLECTION_ROUTING_AUTO}>Auto (LLM classify)</option>
          </select>

          <button
            type="button"
            className="notes-btn small primary"
            data-testid="collection-route-add-btn"
            disabled={busyKey !== null || knowledgeReadOnly || !routeCollectionName.trim()}
            onClick={() => void handleAddCollectionRoute()}
          >
            <Icon name="plus" size={12} />
            <span>Add Rule</span>
          </button>
        </div>

        {collectionRouteEntries.length === 0 ? (
          <p className="transport-hint" style={{ marginTop: 8 }}>
            No per-collection routing rules configured yet.
          </p>
        ) : (
          <ul className="knowledge-settings-source-list" data-testid="vault-collection-routes-list">
            {collectionRouteEntries.map((entry) => {
              const targetLabel =
                entry.target === IMPORT_CATEGORY_SKIP
                  ? 'Skip (auto-skip)'
                  : entry.target === IMPORT_COLLECTION_ROUTING_AUTO
                    ? 'Auto (LLM)'
                    : (categoryLabelById.get(entry.target) ?? entry.target);
              const sourceLabel =
                entry.sourceId === '*'
                  ? 'All sources'
                  : (sourceNameById.get(entry.sourceId) ?? entry.sourceId);
              return (
                <li
                  key={`${entry.sourceId}:${entry.collectionName}`}
                  className="knowledge-settings-source-row"
                  data-testid={`vault-route-${entry.sourceId}-${entry.collectionName}`}
                >
                  <div className="knowledge-settings-source-main">
                    <div className="knowledge-source-title-line">
                      <span className="knowledge-pill tone-muted">{sourceLabel}</span>
                      <strong>{entry.collectionName}</strong>
                      <span aria-hidden="true">→</span>
                      <span
                        className={`knowledge-pill ${
                          entry.target === IMPORT_CATEGORY_SKIP ? 'tone-warn' : 'tone-info'
                        }`}
                      >
                        {targetLabel}
                      </span>
                    </div>
                  </div>
                  <div className="knowledge-settings-source-actions">
                    <button
                      type="button"
                      className="notes-btn small danger"
                      aria-label={`Delete route for ${entry.collectionName}`}
                      data-testid={`vault-route-delete-${entry.sourceId}-${entry.collectionName}`}
                      disabled={busyKey !== null || knowledgeReadOnly}
                      onClick={() =>
                        void handleDeleteCollectionRoute(entry.sourceId, entry.collectionName)
                      }
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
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
