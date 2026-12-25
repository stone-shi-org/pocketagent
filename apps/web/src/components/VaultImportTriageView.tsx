import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  IMPORT_CATEGORY_SKIP,
  MAX_VAULT_KNOWLEDGE_CATEGORIES,
  VAULT_SETTINGS_VIRTUAL_PATH,
  normalizeVaultKnowledgeConfig,
  type BatchUpdateVaultImportRefusal,
  type BatchUpdateVaultImportsResponse,
  type ClassifyVaultImportsResponse,
  type ListVaultImportsQuery,
  type ListVaultImportsResponse,
  type ListVaultImportsStatusFilter,
  type SyncVaultImportsResponse,
  type VaultConfigResponse,
  type VaultImportCursor,
  type VaultImportItem,
  type VaultImportJobProgressResponse,
  type VaultImportSelectionFilter,
  type VaultImportSyncMode,
  type VaultKnowledgeCategory,
  type VaultKnowledgeCategoryNoteType,
  type VaultKnowledgeSourceAuthority,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import {
  EMPTY_CATEGORY_DRAFT,
  IMPORT_TRIAGE_PAGE_SIZE,
  buildIngestImportedRawPrompt,
  canApproveImportItem,
  canRestoreImportItem,
  classifyMaterializeJobOutcome,
  computeNextPageRequest,
  countGithubReposInItem,
  effectiveItemCategory,
  findLandedRawPaths,
  formatCompactCount,
  formatConfidencePct,
  formatMaterializeSkipReason,
  formatRefusalReasonLabel,
  formatSyncTimestamp,
  groupHighConfidenceByCategory,
  isSafeHttpUrl,
  mergeImportPages,
  parseUploadedJsonFeed,
  planBulkCategoryAction,
  planImportRefetchPages,
  resolvePostImportCatalogLinks,
  slugifyCategoryId,
  summarizeBatchUpdateOutcome,
  validateCategoryDraft,
  type BulkCategoryActionPlan,
  type CategoryDraft,
} from '../notes/import-triage-helpers.js';
import { emitVaultConfigChanged } from '../notes/vault-sidebar-bus.js';
import { Icon } from './Icon.js';

const JOB_POLL_INTERVAL_MS = 500;
const STANDARD_ITEM_TYPES = ['answer', 'article', 'pin', 'zvideo'] as const;

const STATUS_TABS: ReadonlyArray<{
  id: ListVaultImportsStatusFilter;
  label: string;
}> = [
  { id: 'pending', label: 'Pending' },
  { id: 'approved', label: 'Approved' },
  { id: 'imported', label: 'Imported' },
  { id: 'skipped', label: 'Skipped' },
  { id: 'deleted_upstream', label: 'Deleted' },
  { id: 'all', label: 'All' },
];

const SOURCE_KIND_LABELS: Record<string, string> = {
  json_feed: 'JSON Feed',
  rss: 'RSS / Atom',
};

const NOTE_TYPE_LABELS: Record<VaultKnowledgeCategoryNoteType, string> = {
  raw: 'Raw (Wiki Ingest)',
  resource: 'Resource',
  reading: 'Reading Archive',
};

export interface VaultImportTriageViewProps {
  vaultId: string;
  vaultConfig: VaultConfigResponse | null;
  refreshNonce: number;
  onVaultConfigUpdated?: (next: VaultConfigResponse) => void;
  onNavigateNote: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  onRefreshTree?: () => Promise<void>;
  onTriggerChatPrompt?: (
    prompt: string,
    opts?: { mode?: 'send' | 'prefill'; kind?: 'pocket' | 'coding'; cwd?: string },
  ) => void;
  onApiError: (error: unknown) => void;
  onQueueCountsChange?: (counts: { pending: number; approved: number }) => void;
  /** Controlled active materialization job lifted into `KnowledgeHubView` so switching tabs preserves progress. */
  activeJob?: VaultImportJobProgressResponse | null;
  onActiveJobChange?: (next: VaultImportJobProgressResponse | null) => void;
  /** Optional initial triage response snapshot (tests / SSR). */
  initialData?: ListVaultImportsResponse | null;
  /** Optional initial materialization job snapshot (tests / SSR). */
  initialJob?: VaultImportJobProgressResponse | null;
  /** Optional initial LLM classify summary (tests / SSR). */
  initialClassifyResult?: ClassifyVaultImportsResponse | null;
  /** Optional initial status filter (defaults to `'pending'`). */
  initialStatusFilter?: ListVaultImportsStatusFilter;
  /** Optional initial state of the inline + New Category dialog (tests / SSR). */
  initialNewCategoryOpen?: boolean;
  /** Optional initial bulk confirmation dialog state (tests / SSR). */
  initialPendingBulkConfirm?: BulkCategoryActionPlan | null;
  /** Optional initial refusal banner state (tests / SSR). */
  initialBatchRefusals?: {
    summary: string;
    items: BatchUpdateVaultImportRefusal[];
  } | null;
}

/**
 * PA-345 (Knowledge Import, Phase 6): Phone-first Imports & Triage view hosted
 * inside the lazily loaded Knowledge Hub chunk. Strictly routes every API call
 * through `useHostApi()` so Hub `/h/<id>/...` proxying works identically.
 */
export function VaultImportTriageView({
  vaultId,
  vaultConfig,
  refreshNonce,
  onVaultConfigUpdated,
  onNavigateNote,
  onRefreshTree,
  onTriggerChatPrompt,
  onApiError,
  onQueueCountsChange,
  activeJob: controlledActiveJob,
  onActiveJobChange,
  initialData = null,
  initialJob = null,
  initialClassifyResult = null,
  initialStatusFilter = 'pending',
  initialNewCategoryOpen = false,
  initialPendingBulkConfirm = null,
  initialBatchRefusals = null,
}: VaultImportTriageViewProps): JSX.Element {
  const api = useHostApi();
  const hostId = useHostEndpoint().id;

  const knowledge = useMemo(
    () => normalizeVaultKnowledgeConfig(vaultConfig?.config.knowledge),
    [vaultConfig?.config.knowledge],
  );
  const knowledgeReadOnly = Boolean(
    vaultConfig?.readOnly || vaultConfig?.readOnlySections.includes('knowledge'),
  );

  const importSources = useMemo(
    () => knowledge.sources.filter((s) => s.kind === 'json_feed' || s.kind === 'rss'),
    [knowledge.sources],
  );
  const categoryById = useMemo(() => {
    const map = new Map<string, VaultKnowledgeCategory>();
    for (const cat of knowledge.categories) map.set(cat.id, cat);
    return map;
  }, [knowledge.categories]);
  const categoryLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cat of knowledge.categories) map.set(cat.id, cat.label);
    return map;
  }, [knowledge.categories]);
  const sourceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const src of knowledge.sources) map.set(src.id, src.name);
    return map;
  }, [knowledge.sources]);
  const validCategoryIds = useMemo(
    () => new Set(knowledge.categories.map((c) => c.id)),
    [knowledge.categories],
  );

  // Filter state
  const [statusFilter, setStatusFilter] = useState<ListVaultImportsStatusFilter>(initialStatusFilter);
  const [sourceFilter, setSourceFilter] = useState<string>('');
  const [collectionFilter, setCollectionFilter] = useState<string>('');
  const [itemTypeFilter, setItemTypeFilter] = useState<string>('');
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [searchInput, setSearchInput] = useState<string>('');
  const [appliedSearch, setAppliedSearch] = useState<string>('');

  // Queue data & offset-based pagination state (strictly fixed page size <= 200)
  const [data, setData] = useState<ListVaultImportsResponse | null>(initialData);
  const [nextOffset, setNextOffset] = useState<number>(() =>
    initialData ? initialData.offset + initialData.items.length : 0,
  );
  const [loading, setLoading] = useState<boolean>(initialData === null);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [jobGoneNotice, setJobGoneNotice] = useState<string | null>(null);
  const [batchRefusals, setBatchRefusals] = useState<{
    summary: string;
    items: BatchUpdateVaultImportRefusal[];
  } | null>(initialBatchRefusals);

  // Sync / push / classify / batch action states
  const [syncingKey, setSyncingKey] = useState<string | null>(null);
  const [lastSyncResponse, setLastSyncResponse] = useState<SyncVaultImportsResponse | null>(null);
  const [uploadingJson, setUploadingJson] = useState<boolean>(false);
  const [classifying, setClassifying] = useState<boolean>(false);
  const [classifyResult, setClassifyResult] = useState<ClassifyVaultImportsResponse | null>(
    initialClassifyResult,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Selection, bulk category & explicit filter-wide confirmation state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkCategoryId, setBulkCategoryId] = useState<string>(
    () => knowledge.categories[0]?.id ?? IMPORT_CATEGORY_SKIP,
  );
  const [pendingBulkConfirm, setPendingBulkConfirm] = useState<BulkCategoryActionPlan | null>(
    initialPendingBulkConfirm,
  );

  // Inline + New Category dialog
  const [newCatOpen, setNewCatOpen] = useState<boolean>(initialNewCategoryOpen);
  const [newCatAssignItemId, setNewCatAssignItemId] = useState<string | null>(null);
  const [newCatDraft, setNewCatDraft] = useState<CategoryDraft>(EMPTY_CATEGORY_DRAFT);
  const [newCatIdEdited, setNewCatIdEdited] = useState<boolean>(false);
  const [newCatFolderEdited, setNewCatFolderEdited] = useState<boolean>(false);
  const [newCatError, setNewCatError] = useState<string | null>(null);
  const [savingNewCat, setSavingNewCat] = useState<boolean>(false);

  // Materialize job state (controlled when parent supplies activeJob/onActiveJobChange, else local)
  const [startingMaterialize, setStartingMaterialize] = useState<boolean>(false);
  const [uncontrolledJob, setUncontrolledJob] = useState<VaultImportJobProgressResponse | null>(
    initialJob,
  );
  const activeJob = controlledActiveJob !== undefined ? controlledActiveJob : uncontrolledJob;
  const setActiveJob = useCallback(
    (next: VaultImportJobProgressResponse | null): void => {
      if (onActiveJobChange) {
        onActiveJobChange(next);
      } else {
        setUncontrolledJob(next);
      }
    },
    [onActiveJobChange],
  );
  const [showAllLanded, setShowAllLanded] = useState<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const loadGenRef = useRef<number>(0);
  const loadedCountRef = useRef<number>(initialData?.items.length ?? 0);

  // Keep bulkCategoryId pointing at an existing category if categories change
  useEffect(() => {
    if (
      bulkCategoryId !== IMPORT_CATEGORY_SKIP &&
      !validCategoryIds.has(bulkCategoryId) &&
      knowledge.categories.length > 0
    ) {
      setBulkCategoryId(knowledge.categories[0]!.id);
    }
  }, [bulkCategoryId, validCategoryIds, knowledge.categories]);

  // Debounce search text before querying server
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch) return;
    const timer = setTimeout(() => {
      setAppliedSearch(trimmed);
      setPendingBulkConfirm(null);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput, appliedSearch]);

  const buildBaseFilterQuery = useCallback(
    (): Omit<ListVaultImportsQuery, 'limit' | 'offset'> => ({
      status: statusFilter,
      ...(sourceFilter ? { sourceId: sourceFilter } : {}),
      ...(collectionFilter ? { collection: collectionFilter } : {}),
      ...(itemTypeFilter ? { itemType: itemTypeFilter } : {}),
      ...(categoryFilter ? { category: categoryFilter } : {}),
      ...(appliedSearch ? { q: appliedSearch } : {}),
    }),
    [statusFilter, sourceFilter, collectionFilter, itemTypeFilter, categoryFilter, appliedSearch],
  );

  const loadQueue = useCallback(
    async (opts?: {
      silent?: boolean;
      preserveLoadedWindow?: boolean;
    }): Promise<ListVaultImportsResponse | null> => {
      const gen = ++loadGenRef.current;
      if (!opts?.silent) setLoading(true);
      setError(null);
      try {
        const baseQuery = buildBaseFilterQuery();
        const targetCount = opts?.preserveLoadedWindow
          ? Math.max(IMPORT_TRIAGE_PAGE_SIZE, loadedCountRef.current)
          : IMPORT_TRIAGE_PAGE_SIZE;
        const pagePlan = planImportRefetchPages(targetCount, IMPORT_TRIAGE_PAGE_SIZE);

        let merged: ListVaultImportsResponse | null = null;
        let fetchedOffset = 0;

        for (let i = 0; i < pagePlan.length; i++) {
          const pageReq = pagePlan[i]!;
          const res = await api.listVaultImports(vaultId, {
            ...baseQuery,
            limit: pageReq.limit,
            offset: pageReq.offset,
          });
          if (gen !== loadGenRef.current) return null;
          merged = mergeImportPages(merged, res, { replace: i === 0 });
          fetchedOffset = res.offset + res.items.length;
          if (!res.hasMore || res.items.length === 0) break;
        }

        if (!merged || gen !== loadGenRef.current) return null;
        loadedCountRef.current = merged.items.length;
        setData(merged);
        setNextOffset(fetchedOffset);
        onQueueCountsChange?.({
          pending: merged.byStatus.pending,
          approved: merged.byStatus.approved,
        });
        setSelectedIds((prev) => {
          if (prev.size === 0) return prev;
          const visibleIds = new Set(merged!.items.map((item) => item.id));
          const next = new Set<string>();
          for (const id of prev) {
            if (visibleIds.has(id)) next.add(id);
          }
          return next.size === prev.size ? prev : next;
        });
        return merged;
      } catch (err) {
        if (gen !== loadGenRef.current) return null;
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not load import triage queue.');
        return null;
      } finally {
        if (gen === loadGenRef.current) setLoading(false);
      }
    },
    [api, vaultId, buildBaseFilterQuery, onApiError, onQueueCountsChange],
  );

  const handleLoadMore = useCallback(async (): Promise<void> => {
    if (!data || !data.hasMore || loadingMore || loading) return;
    const nextReq = computeNextPageRequest(nextOffset, data.total, IMPORT_TRIAGE_PAGE_SIZE);
    if (!nextReq) return;
    const gen = loadGenRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api.listVaultImports(vaultId, {
        ...buildBaseFilterQuery(),
        limit: nextReq.limit,
        offset: nextReq.offset,
      });
      if (gen !== loadGenRef.current) return;
      setData((prev) => {
        const merged = mergeImportPages(prev, res);
        loadedCountRef.current = merged.items.length;
        return merged;
      });
      setNextOffset(res.offset + res.items.length);
    } catch (err) {
      if (gen !== loadGenRef.current) return;
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load more import items.');
    } finally {
      if (gen === loadGenRef.current) setLoadingMore(false);
    }
  }, [api, vaultId, data, nextOffset, loadingMore, loading, buildBaseFilterQuery, onApiError]);

  useEffect(() => {
    void loadQueue({ silent: initialData !== null && loadGenRef.current === 0 });
  }, [loadQueue, refreshNonce]);

  // Poll active materialization job until completion, failure, or 404 recovery
  useEffect(() => {
    if (!activeJob || activeJob.status !== 'running') return;
    let cancelled = false;
    const jobId = activeJob.jobId;

    const poll = async (): Promise<void> => {
      try {
        const progress = await api.getVaultImportJob(vaultId, jobId);
        if (cancelled) return;
        setActiveJob(progress);
        if (progress.status !== 'running') {
          await loadQueue({ silent: true, preserveLoadedWindow: true });
          await onRefreshTree?.();
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setActiveJob(null);
          setJobGoneNotice(
            'Active import job is no longer available (the server may have restarted). Queue refreshed.',
          );
          await loadQueue({ silent: true, preserveLoadedWindow: true });
          await onRefreshTree?.();
          return;
        }
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not poll materialization job.');
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, JOB_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    api,
    vaultId,
    activeJob?.jobId,
    activeJob?.status,
    setActiveJob,
    loadQueue,
    onRefreshTree,
    onApiError,
  ]);

  const applyBatchOutcomeFeedback = useCallback(
    (
      responses: readonly BatchUpdateVaultImportsResponse[],
      actionPastTense: string,
      extraNotice?: string,
    ): void => {
      const summary = summarizeBatchUpdateOutcome(responses, actionPastTense);
      if (summary.refusedCount > 0 && summary.refusalSummary) {
        setBatchRefusals({
          summary: summary.refusalSummary,
          items: summary.refused,
        });
      } else {
        setBatchRefusals(null);
      }

      if (summary.updatedCount > 0) {
        setNotice(
          extraNotice ? `${summary.noticeMessage} ${extraNotice}` : summary.noticeMessage,
        );
      } else if (summary.refusedCount > 0) {
        setNotice(null);
      } else if (extraNotice) {
        setNotice(extraNotice);
      }
    },
    [],
  );

  const cursorBySourceId = useMemo(() => {
    const map = new Map<string, VaultImportCursor>();
    for (const c of data?.cursors ?? []) {
      map.set(c.sourceId, c);
    }
    return map;
  }, [data?.cursors]);

  const authRequiredCursors = useMemo(() => {
    const list: Array<{
      sourceId: string;
      sourceName: string;
      adminUrl: string | null;
      lastError: string | null;
    }> = [];
    const seen = new Set<string>();
    const sourceAdminById = new Map(knowledge.sources.map((s) => [s.id, s.adminUrl ?? null]));

    for (const c of data?.cursors ?? []) {
      if (!c.authRequired) continue;
      seen.add(c.sourceId);
      list.push({
        sourceId: c.sourceId,
        sourceName: sourceNameById.get(c.sourceId) ?? c.sourceId,
        adminUrl: c.adminUrl ?? sourceAdminById.get(c.sourceId) ?? null,
        lastError: c.lastError,
      });
    }
    if (lastSyncResponse?.authRequired && !seen.has(lastSyncResponse.sourceId)) {
      list.push({
        sourceId: lastSyncResponse.sourceId,
        sourceName: sourceNameById.get(lastSyncResponse.sourceId) ?? lastSyncResponse.sourceId,
        adminUrl:
          lastSyncResponse.adminUrl ?? sourceAdminById.get(lastSyncResponse.sourceId) ?? null,
        lastError: lastSyncResponse.error,
      });
    }
    return list;
  }, [data?.cursors, knowledge.sources, sourceNameById, lastSyncResponse]);

  const handleSyncSource = async (
    sourceId: string,
    mode: VaultImportSyncMode,
    resetCursor?: boolean,
  ): Promise<void> => {
    if (syncingKey !== null) return;
    setSyncingKey(`${sourceId}:${mode}`);
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const res = await api.syncVaultImports(vaultId, {
        sourceId,
        mode,
        ...(resetCursor ? { resetCursor: true } : {}),
      });
      setLastSyncResponse(res);
      if (res.authRequired) {
        setError(
          res.error ||
            `Authentication required for "${sourceId}". Re-authenticate in your sidecar to resume.`,
        );
      } else if (!res.ok) {
        setError(res.error || `Sync failed for "${sourceId}".`);
      } else {
        const modeLabel = mode === 'backfill' ? 'Backfill' : 'Sync New';
        const parts = [
          `${modeLabel} (${sourceId}): ${res.insertedCount} new`,
          `${res.dedupedCount} deduped`,
        ];
        if ((res.refilledCount ?? 0) > 0) parts.push(`${res.refilledCount} refilled`);
        if (res.autoSkippedCount > 0) parts.push(`${res.autoSkippedCount} auto-skipped`);
        parts.push(`${res.pagesFetched} ${res.pagesFetched === 1 ? 'page' : 'pages'}`);
        if (mode === 'backfill') {
          parts.push(res.backfillCompleted ? 'backfill complete' : 'more pages remaining');
        } else if (res.cursor?.incrementalPending) {
          parts.push('more recent pages pending — click Sync New again');
        }
        setNotice(parts.join(' · '));
      }
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : `Could not sync "${sourceId}".`);
    } finally {
      setSyncingKey(null);
    }
  };

  const handleUploadJsonFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || uploadingJson) return;
    setUploadingJson(true);
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const rawText = await file.text();
      const parsed = parseUploadedJsonFeed(rawText, {
        ...(sourceFilter ? { sourceId: sourceFilter } : {}),
      });
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      const res = await api.pushVaultImports(vaultId, parsed.payload);
      const parts = [
        `Imported JSON (${res.sourceId}): ${res.insertedCount} new`,
        `${res.dedupedCount} deduped`,
      ];
      if ((res.refilledCount ?? 0) > 0) parts.push(`${res.refilledCount} refilled`);
      if (res.autoSkippedCount > 0) parts.push(`${res.autoSkippedCount} auto-skipped`);
      if (res.invalidCount > 0) parts.push(`${res.invalidCount} invalid`);
      setNotice(parts.join(' · '));
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not upload JSON Feed.');
    } finally {
      setUploadingJson(false);
    }
  };

  const handleCardChooseCategory = async (
    item: VaultImportItem,
    categoryId: string,
  ): Promise<void> => {
    if (busyAction !== null || item.status === 'imported') return;
    const isSkip = categoryId === IMPORT_CATEGORY_SKIP;
    if (!isSkip && !canApproveImportItem(item)) return;
    setBusyAction(`item:${item.id}`);
    setError(null);
    setBatchRefusals(null);
    try {
      const nextStatus = isSkip ? 'skipped' : 'approved';
      const res = await api.batchUpdateVaultImports(vaultId, {
        ids: [item.id],
        chosenCategory: categoryId,
        status: nextStatus,
      });
      applyBatchOutcomeFeedback([res], isSkip ? 'Skipped' : 'Approved');
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update item category.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCardRestoreToPending = async (item: VaultImportItem): Promise<void> => {
    if (busyAction !== null || !canRestoreImportItem(item)) return;
    setBusyAction(`item:${item.id}`);
    setError(null);
    setBatchRefusals(null);
    try {
      const res = await api.batchUpdateVaultImports(vaultId, {
        ids: [item.id],
        status: 'pending',
        restore: true,
      });
      applyBatchOutcomeFeedback(
        [res],
        'Restored to Pending',
        res.updatedCount > 0 ? 'Run Sync New / Backfill or Import JSON to refill content.' : undefined,
      );
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not restore item to pending.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCardResetPending = async (item: VaultImportItem): Promise<void> => {
    if (busyAction !== null || item.status !== 'approved') return;
    setBusyAction(`item:${item.id}`);
    setError(null);
    setBatchRefusals(null);
    try {
      const res = await api.batchUpdateVaultImports(vaultId, {
        ids: [item.id],
        status: 'pending',
      });
      applyBatchOutcomeFeedback([res], 'Moved back to Pending');
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not reset item to pending.');
    } finally {
      setBusyAction(null);
    }
  };

  const items = data?.items ?? [];
  const selectableItems = useMemo(
    () => items.filter((item) => item.status !== 'imported'),
    [items],
  );
  const allVisibleSelected =
    selectableItems.length > 0 && selectableItems.every((item) => selectedIds.has(item.id));

  const selectedItems = useMemo(
    () => items.filter((i) => selectedIds.has(i.id) && i.status !== 'imported'),
    [items, selectedIds],
  );
  const selectedApprovableItems = useMemo(
    () => selectedItems.filter((i) => canApproveImportItem(i)),
    [selectedItems],
  );
  const selectedRestorableItems = useMemo(
    () => selectedItems.filter((i) => canRestoreImportItem(i)),
    [selectedItems],
  );

  const highConfidenceGroups = useMemo(
    () => groupHighConfidenceByCategory(items, validCategoryIds, 0.8),
    [items, validCategoryIds],
  );
  const highConfidenceCount = useMemo(() => {
    let total = 0;
    for (const ids of highConfidenceGroups.values()) total += ids.length;
    return total;
  }, [highConfidenceGroups]);

  const toggleSelectItem = (itemId: string): void => {
    setPendingBulkConfirm(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const toggleSelectAllVisible = (): void => {
    setPendingBulkConfirm(null);
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(selectableItems.map((i) => i.id)));
    }
  };

  const currentSelectionFilter = useMemo<VaultImportSelectionFilter>(() => {
    const f: VaultImportSelectionFilter = {};
    if (statusFilter !== 'all') f.status = statusFilter;
    if (sourceFilter) f.sourceId = sourceFilter;
    if (collectionFilter) f.collection = collectionFilter;
    if (itemTypeFilter) f.itemType = itemTypeFilter;
    if (categoryFilter) f.category = categoryFilter;
    if (appliedSearch) f.q = appliedSearch;
    return f;
  }, [statusFilter, sourceFilter, collectionFilter, itemTypeFilter, categoryFilter, appliedSearch]);

  const handleBulkApproveSelected = async (): Promise<void> => {
    if (busyAction !== null || selectedItems.length === 0) return;

    const grouped = new Map<string, string[]>();
    const uncategorizedIds: string[] = [];
    const ineligibleCount = selectedItems.length - selectedApprovableItems.length;

    for (const item of selectedApprovableItems) {
      const cat = effectiveItemCategory(item);
      if (cat && cat !== IMPORT_CATEGORY_SKIP && validCategoryIds.has(cat)) {
        const list = grouped.get(cat) ?? [];
        list.push(item.id);
        grouped.set(cat, list);
      } else {
        uncategorizedIds.push(item.id);
      }
    }

    if (grouped.size === 0) {
      if (selectedApprovableItems.length === 0) {
        setError(
          'None of the selected items can be approved (deleted upstream or content purged — restore skipped items and re-sync first).',
        );
      } else {
        setError(
          `${uncategorizedIds.length} selected ${
            uncategorizedIds.length === 1 ? 'item has' : 'items have'
          } no category yet — assign one with "Set Category…" or tap a category chip first.`,
        );
      }
      return;
    }

    setBusyAction('bulk:approve');
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const responses: BatchUpdateVaultImportsResponse[] = [];
      for (const [catId, ids] of grouped.entries()) {
        const res = await api.batchUpdateVaultImports(vaultId, {
          ids,
          chosenCategory: catId,
          status: 'approved',
        });
        responses.push(res);
      }
      setSelectedIds(new Set());
      const notes: string[] = [];
      if (uncategorizedIds.length > 0) {
        notes.push(
          `${uncategorizedIds.length} uncategorized ${
            uncategorizedIds.length === 1 ? 'item still needs' : 'items still need'
          } a category.`,
        );
      }
      if (ineligibleCount > 0) {
        notes.push(
          `${ineligibleCount} ineligible (deleted/purged) ${
            ineligibleCount === 1 ? 'item was' : 'items were'
          } omitted.`,
        );
      }
      applyBatchOutcomeFeedback(responses, 'Approved', notes.join(' ') || undefined);
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not approve selected items.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkApproveHighConfidence = async (): Promise<void> => {
    if (busyAction !== null || highConfidenceCount === 0) return;
    setBusyAction('bulk:high-conf');
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const responses: BatchUpdateVaultImportsResponse[] = [];
      for (const [catId, ids] of highConfidenceGroups.entries()) {
        const res = await api.batchUpdateVaultImports(vaultId, {
          ids,
          chosenCategory: catId,
          status: 'approved',
        });
        responses.push(res);
      }
      setSelectedIds(new Set());
      applyBatchOutcomeFeedback(responses, 'Approved high-confidence (>= 80%)');
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(
        err instanceof ApiError ? err.message : 'Could not approve high-confidence items.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const executeBulkSetCategory = async (plan: BulkCategoryActionPlan): Promise<void> => {
    if (busyAction !== null) return;
    setBusyAction('bulk:set-category');
    setPendingBulkConfirm(null);
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const res = await api.batchUpdateVaultImports(vaultId, {
        ...(plan.scope === 'selection'
          ? { ids: Array.from(selectedIds) }
          : { filter: currentSelectionFilter }),
        chosenCategory: plan.targetCategoryId,
        ...(plan.isDestructiveSkip ? { status: 'skipped' } : {}),
      });
      setSelectedIds(new Set());
      applyBatchOutcomeFeedback(
        [res],
        plan.isDestructiveSkip ? 'Skipped' : `Set category "${plan.targetLabel}" on`,
      );
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not set category on selection.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRequestBulkSetCategory = async (): Promise<void> => {
    if (busyAction !== null || !bulkCategoryId) return;
    const isSkip = bulkCategoryId === IMPORT_CATEGORY_SKIP;
    const targetLabel = isSkip
      ? 'Skip'
      : (categoryById.get(bulkCategoryId)?.label ?? bulkCategoryId);
    const hasExtraFilter = Boolean(
      sourceFilter || collectionFilter || itemTypeFilter || categoryFilter || appliedSearch,
    );
    const filteredCount =
      statusFilter === 'imported'
        ? 0
        : statusFilter === 'all' && !hasExtraFilter
          ? Math.max(0, (data?.total ?? items.length) - (data?.byStatus.imported ?? 0))
          : (data?.total ?? items.length);

    const plan = planBulkCategoryAction({
      selectedCount: selectedIds.size,
      filteredTotal: filteredCount,
      targetCategoryId: bulkCategoryId,
      targetLabel,
      filter: currentSelectionFilter,
      statusFilter,
      categoryLabels: categoryLabelById,
      sourceNames: sourceNameById,
    });
    if (!plan) return;
    if (plan.requiresConfirmation) {
      setPendingBulkConfirm(plan);
      return;
    }
    await executeBulkSetCategory(plan);
  };

  const handleBulkSkipSelected = async (): Promise<void> => {
    if (busyAction !== null || selectedIds.size === 0) return;
    setBusyAction('bulk:skip');
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const res = await api.batchUpdateVaultImports(vaultId, {
        ids: Array.from(selectedIds),
        chosenCategory: IMPORT_CATEGORY_SKIP,
        status: 'skipped',
      });
      setSelectedIds(new Set());
      applyBatchOutcomeFeedback([res], 'Skipped');
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not skip selected items.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkRestoreSelected = async (): Promise<void> => {
    if (busyAction !== null || selectedRestorableItems.length === 0) return;
    setBusyAction('bulk:restore');
    setError(null);
    setNotice(null);
    setBatchRefusals(null);
    try {
      const res = await api.batchUpdateVaultImports(vaultId, {
        ids: selectedRestorableItems.map((i) => i.id),
        status: 'pending',
        restore: true,
      });
      setSelectedIds(new Set());
      applyBatchOutcomeFeedback(
        [res],
        'Restored to Pending',
        res.updatedCount > 0 ? 'Run Sync New / Backfill or Import JSON to refill content.' : undefined,
      );
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not restore selected items.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAutoClassify = async (): Promise<void> => {
    if (classifying) return;
    setClassifying(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.classifyVaultImports(vaultId, {
        onlyUnclassified: true,
        ...(sourceFilter ? { sourceId: sourceFilter } : {}),
        ...(collectionFilter ? { collection: collectionFilter } : {}),
      });
      setClassifyResult(res);
      await loadQueue({ silent: true, preserveLoadedWindow: true });
    } catch (err) {
      onApiError(err);
      setError(
        err instanceof ApiError
          ? err.message
          : 'Auto-classification failed. Configure a default or fast model in Settings.',
      );
    } finally {
      setClassifying(false);
    }
  };

  const handleMaterializeApproved = async (): Promise<void> => {
    if (startingMaterialize || activeJob?.status === 'running') return;
    setStartingMaterialize(true);
    setError(null);
    setNotice(null);
    setJobGoneNotice(null);
    setShowAllLanded(false);
    try {
      const started = await api.materializeVaultImports(vaultId, {});
      const progress = await api.getVaultImportJob(vaultId, started.jobId);
      setActiveJob(progress);
      if (progress.status !== 'running') {
        await loadQueue({ silent: true, preserveLoadedWindow: true });
        await onRefreshTree?.();
      }
    } catch (err) {
      onApiError(err);
      setError(
        err instanceof ApiError ? err.message : 'Could not start batch materialization job.',
      );
    } finally {
      setStartingMaterialize(false);
    }
  };

  const openNewCategoryDialog = (assignItemId: string | null = null): void => {
    setNewCatAssignItemId(assignItemId);
    setNewCatDraft({
      ...EMPTY_CATEGORY_DRAFT,
      folder: 'resources/custom',
    });
    setNewCatIdEdited(false);
    setNewCatFolderEdited(false);
    setNewCatError(null);
    setNewCatOpen(true);
  };

  const handleSaveNewCategory = async (): Promise<void> => {
    if (savingNewCat || knowledgeReadOnly) return;
    if (knowledge.categories.length >= MAX_VAULT_KNOWLEDGE_CATEGORIES) {
      setNewCatError(`Maximum of ${MAX_VAULT_KNOWLEDGE_CATEGORIES} categories reached.`);
      return;
    }
    const validated = validateCategoryDraft(newCatDraft, knowledge.categories, null);
    if (!validated.ok) {
      setNewCatError(validated.error);
      return;
    }

    setSavingNewCat(true);
    setNewCatError(null);
    setError(null);
    setBatchRefusals(null);
    try {
      const nextCategories = [...knowledge.categories, validated.category];
      const updated = await api.patchVaultConfig(vaultId, {
        baseVersion: vaultConfig?.version ?? null,
        patch: { knowledge: { categories: nextCategories } },
      });
      onVaultConfigUpdated?.(updated);
      emitVaultConfigChanged({ hostId, vaultId });

      if (newCatAssignItemId) {
        const res = await api.batchUpdateVaultImports(vaultId, {
          ids: [newCatAssignItemId],
          chosenCategory: validated.category.id,
          status: 'approved',
        });
        applyBatchOutcomeFeedback(
          [res],
          `Created "${validated.category.label}" and assigned`,
        );
        await loadQueue({ silent: true, preserveLoadedWindow: true });
      } else {
        setNotice(`Created category "${validated.category.label}" (${validated.category.folder}/).`);
      }
      setNewCatOpen(false);
      setNewCatAssignItemId(null);
    } catch (err) {
      onApiError(err);
      setNewCatError(
        err instanceof ApiError ? err.message : 'Could not save new category to vault.json.',
      );
    } finally {
      setSavingNewCat(false);
    }
  };

  const byStatus = data?.byStatus ?? {
    pending: 0,
    approved: 0,
    imported: 0,
    skipped: 0,
    deleted_upstream: 0,
  };
  const totalAllStatuses =
    byStatus.pending +
    byStatus.approved +
    byStatus.imported +
    byStatus.skipped +
    byStatus.deleted_upstream;

  const collections = useMemo(
    () => Object.entries(data?.byCollection ?? {}),
    [data?.byCollection],
  );

  const itemTypeOptions = useMemo(() => {
    const set = new Set<string>(STANDARD_ITEM_TYPES);
    for (const item of items) {
      if (item.itemType) set.add(item.itemType);
    }
    return Array.from(set);
  }, [items]);

  const postImportCatalogs = useMemo(
    () =>
      activeJob ? resolvePostImportCatalogLinks(activeJob.landedPaths, knowledge.categories) : [],
    [activeJob, knowledge.categories],
  );
  const postImportRawPaths = useMemo(
    () => (activeJob ? findLandedRawPaths(activeJob.landedPaths, knowledge.categories) : []),
    [activeJob, knowledge.categories],
  );
  const jobOutcome = useMemo(
    () => (activeJob ? classifyMaterializeJobOutcome(activeJob) : null),
    [activeJob],
  );

  const jobPct =
    activeJob && activeJob.total > 0
      ? Math.min(100, Math.round((activeJob.processed / activeJob.total) * 100))
      : activeJob?.status === 'completed'
        ? 100
        : 0;

  const hasExtraFilter = Boolean(
    sourceFilter || collectionFilter || itemTypeFilter || categoryFilter || appliedSearch,
  );
  const filteredActionCount =
    statusFilter === 'imported'
      ? 0
      : statusFilter === 'all' && !hasExtraFilter
        ? Math.max(0, (data?.total ?? items.length) - byStatus.imported)
        : (data?.total ?? items.length);

  return (
    <div className="knowledge-hub-tab-panel import-triage-view" data-testid="knowledge-panel-imports">
      {/* ======================== AUTH REQUIRED WARNING BANNER ======================== */}
      {authRequiredCursors.length > 0 && (
        <section
          className="import-auth-banner"
          role="alert"
          data-testid="import-auth-banner"
        >
          <div className="import-auth-banner-icon">
            <Icon name="alert-triangle" size={18} />
          </div>
          <div className="import-auth-banner-body">
            <strong>Authentication required to resume syncing</strong>
            {authRequiredCursors.map((entry) => (
              <div key={entry.sourceId} className="import-auth-banner-row">
                <div className="import-auth-banner-text">
                  <span>
                    <strong>{entry.sourceName}</strong>
                    {entry.lastError ? `: ${entry.lastError}` : ' session expired upstream.'}
                  </span>
                </div>
                {isSafeHttpUrl(entry.adminUrl) ? (
                  <a
                    href={entry.adminUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="notes-btn small primary"
                    data-testid={`import-reauth-link-${entry.sourceId}`}
                  >
                    <span>Re-authenticate →</span>
                    <Icon name="external-link" size={12} />
                  </a>
                ) : (
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
                  >
                    Configure Login URL
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ======================== SYNC & SOURCES HEADER ======================== */}
      <section className="knowledge-card" data-testid="import-sync-header">
        <div className="knowledge-card-head">
          <div>
            <h2>Import Sources &amp; Sync</h2>
            <p className="knowledge-card-sub">
              {totalAllStatuses} queued {totalAllStatuses === 1 ? 'item' : 'items'} ·{' '}
              {byStatus.pending} pending · {byStatus.approved} approved · {byStatus.imported}{' '}
              imported
            </p>
          </div>
          <div className="knowledge-card-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="import-hidden-file-input"
              data-testid="import-push-json-input"
              aria-label="Upload JSON Feed file"
              onChange={(e) => void handleUploadJsonFile(e)}
            />
            <button
              type="button"
              className="notes-btn small"
              data-testid="import-push-json-btn"
              disabled={uploadingJson}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="upload" size={13} />
              <span>{uploadingJson ? 'Importing…' : 'Import JSON…'}</span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
            >
              <Icon name="settings" size={13} />
              <span>Sources &amp; Categories</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="error-box" role="alert" data-testid="import-error-box" style={{ marginBottom: 10 }}>
            {error}
          </div>
        )}
        {notice && !error && (
          <div
            className="vault-settings-notice"
            role="status"
            data-testid="import-notice-box"
            style={{ marginBottom: 10 }}
          >
            {notice}
          </div>
        )}
        {batchRefusals && (
          <div
            className="import-refusal-banner"
            role="alert"
            data-testid="import-batch-refusals"
            style={{ marginBottom: 10 }}
          >
            <div className="import-refusal-banner-head">
              <strong>{batchRefusals.summary}</strong>
              <button
                type="button"
                className="notes-link-btn"
                onClick={() => setBatchRefusals(null)}
              >
                Dismiss
              </button>
            </div>
            <ul className="import-refusal-list">
              {batchRefusals.items.slice(0, 8).map((refusal, idx) => (
                <li key={`${refusal.id}:${refusal.reason}:${idx}`}>
                  <code>{refusal.id}</code> —{' '}
                  <span>{formatRefusalReasonLabel(refusal.reason)}</span>
                  {refusal.message ? ` (${refusal.message})` : ''}
                </li>
              ))}
              {batchRefusals.items.length > 8 && (
                <li>+{batchRefusals.items.length - 8} more refused items</li>
              )}
            </ul>
          </div>
        )}

        {importSources.length === 0 ? (
          <div className="knowledge-empty-state" data-testid="import-no-sources">
            <p>
              No <code>json_feed</code> or <code>rss</code> import sources configured yet. Add a
              private feed bridge in Vault Settings → Wiki &amp; Learning, or upload a local JSON
              Feed file with <strong>Import JSON…</strong>.
            </p>
            <button
              type="button"
              className="notes-btn small primary"
              onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
            >
              Add Feed Source in Settings
            </button>
          </div>
        ) : (
          <ul className="knowledge-list" data-testid="import-sources-list">
            {importSources.map((src) => {
              const cursor = cursorBySourceId.get(src.id);
              const isSyncingNew = syncingKey === `${src.id}:incremental`;
              const isSyncingBackfill = syncingKey === `${src.id}:backfill`;
              const backfillLabel = cursor?.backfillNextUrl
                ? 'Continue Backfill'
                : cursor?.backfillCompleted
                  ? 'Re-run Backfill'
                  : 'Continue Backfill';
              const backfillReset = Boolean(cursor?.backfillCompleted && !cursor?.backfillNextUrl);
              return (
                <li
                  key={src.id}
                  className={`knowledge-list-row import-source-row${src.enabled ? '' : ' is-muted'}`}
                  data-testid={`import-source-row-${src.id}`}
                >
                  <div className="knowledge-list-main">
                    <div className="knowledge-source-title-line">
                      <strong>{src.name}</strong>
                      <span className="knowledge-pill tone-muted">
                        {SOURCE_KIND_LABELS[src.kind] ?? src.kind}
                      </span>
                      {cursor?.authRequired && (
                        <span className="knowledge-pill tone-warn">Auth required</span>
                      )}
                      {cursor?.incrementalPending && (
                        <span className="knowledge-pill tone-info">Sync catching up</span>
                      )}
                      {cursor?.backfillCompleted ? (
                        <span className="knowledge-pill tone-ok">Backfill complete</span>
                      ) : cursor?.backfillNextUrl ? (
                        <span className="knowledge-pill tone-info">Backfill in progress</span>
                      ) : (
                        <span className="knowledge-pill tone-muted">Backfill ready</span>
                      )}
                      {src.hasAuthToken && (
                        <span
                          className={`knowledge-pill ${src.tokenOriginMismatch ? 'tone-warn' : 'tone-ok'}`}
                        >
                          {src.tokenOriginMismatch ? 'Token origin mismatch' : 'Token saved'}
                        </span>
                      )}
                    </div>
                    <div className="knowledge-list-meta">
                      <span>
                        {importSources.length === 1
                          ? `${totalAllStatuses} ${totalAllStatuses === 1 ? 'item' : 'items'}`
                          : `${items.filter((i) => i.sourceId === src.id).length} shown`}
                      </span>
                      <span>· Last sync: {formatSyncTimestamp(cursor?.lastSyncAt)}</span>
                      {cursor?.lastSyncMode && <span>({cursor.lastSyncMode})</span>}
                    </div>
                  </div>
                  <div className="import-source-actions">
                    <button
                      type="button"
                      className="notes-btn small primary"
                      data-testid={`import-sync-new-${src.id}`}
                      disabled={syncingKey !== null}
                      onClick={() => void handleSyncSource(src.id, 'incremental')}
                    >
                      <Icon name="rotate" size={12} className={isSyncingNew ? 'spin' : undefined} />
                      <span>{isSyncingNew ? 'Syncing…' : 'Sync New'}</span>
                    </button>
                    <button
                      type="button"
                      className="notes-btn small"
                      data-testid={`import-backfill-${src.id}`}
                      disabled={syncingKey !== null}
                      onClick={() => void handleSyncSource(src.id, 'backfill', backfillReset)}
                    >
                      <Icon
                        name="download"
                        size={12}
                        className={isSyncingBackfill ? 'spin' : undefined}
                      />
                      <span>{isSyncingBackfill ? 'Backfilling…' : backfillLabel}</span>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* ======================== PRE-CLASSIFY & MATERIALIZE CONTROLS ======================== */}
      <section className="knowledge-card import-pipeline-card" data-testid="import-pipeline-controls">
        <div className="import-pipeline-bar">
          <div className="import-pipeline-info">
            <h2>Classify &amp; Import to Vault</h2>
            <p className="knowledge-card-sub">
              Optionally pre-classify pending items with your configured model, then materialize
              approved items into Markdown notes, local images, and GitHub catalogs.
            </p>
          </div>
          <div className="import-pipeline-actions">
            <button
              type="button"
              className="notes-btn small"
              data-testid="import-classify-btn"
              disabled={classifying || byStatus.pending === 0}
              onClick={() => void handleAutoClassify()}
            >
              <Icon name="sparkles" size={13} className={classifying ? 'spin' : undefined} />
              <span>{classifying ? 'Classifying…' : 'Auto-Classify Pending'}</span>
            </button>
            <button
              type="button"
              className="notes-btn small primary"
              data-testid="import-materialize-btn"
              disabled={
                startingMaterialize ||
                activeJob?.status === 'running' ||
                byStatus.approved === 0
              }
              onClick={() => void handleMaterializeApproved()}
            >
              <Icon
                name="check"
                size={13}
                className={
                  startingMaterialize || activeJob?.status === 'running' ? 'spin' : undefined
                }
              />
              <span>
                {activeJob?.status === 'running'
                  ? `Importing (${activeJob.processed}/${activeJob.total})…`
                  : `Import Approved (${byStatus.approved})`}
              </span>
            </button>
          </div>
        </div>

        {/* 404 Job recovery notice */}
        {jobGoneNotice && (
          <div
            className="import-refusal-banner"
            role="status"
            data-testid="import-job-gone-notice"
          >
            <div className="import-refusal-banner-head">
              <span>{jobGoneNotice}</span>
              <button
                type="button"
                className="notes-link-btn"
                onClick={() => setJobGoneNotice(null)}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Pre-classify summary */}
        {classifyResult && (
          <div
            className="import-classify-summary"
            role="status"
            data-testid="import-classify-summary"
          >
            <div className="import-classify-summary-head">
              <span className="knowledge-pill tone-info">
                Classified {classifyResult.classifiedCount}/{classifyResult.attemptedCount}
              </span>
              {classifyResult.model && <code>{classifyResult.model}</code>}
              <span>
                {classifyResult.batchesRun} {classifyResult.batchesRun === 1 ? 'batch' : 'batches'}
                {classifyResult.fallbackCount > 0
                  ? ` · ${classifyResult.fallbackCount} fallback`
                  : ''}
                {classifyResult.skippedCount > 0
                  ? ` · ${classifyResult.skippedCount} skipped`
                  : ''}
              </span>
              <button
                type="button"
                className="notes-link-btn"
                onClick={() => setClassifyResult(null)}
              >
                Dismiss
              </button>
            </div>
            {classifyResult.errors.length > 0 && (
              <ul className="import-inline-errors">
                {classifyResult.errors.map((msg, idx) => (
                  <li key={idx}>{msg}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Materialization Job Progress & Post-Import Links */}
        {activeJob && jobOutcome && (
          <div
            className={`import-job-panel status-${
              activeJob.status === 'completed' && jobOutcome.hasWarnings
                ? 'failed'
                : activeJob.status
            }`}
            role="status"
            data-testid="import-job-panel"
          >
            <div className="import-job-head">
              <div className="import-job-title-row">
                <span
                  className={`knowledge-pill ${
                    activeJob.status === 'running'
                      ? 'tone-info'
                      : activeJob.status === 'failed' || jobOutcome.hasWarnings
                        ? 'tone-warn'
                        : 'tone-ok'
                  }`}
                >
                  {activeJob.status === 'running'
                    ? 'Importing…'
                    : activeJob.status === 'failed'
                      ? 'Import finished with errors'
                      : jobOutcome.hasWarnings
                        ? 'Import completed with warnings'
                        : 'Import complete'}
                </span>
                <strong>
                  {activeJob.processed} / {activeJob.total} processed
                </strong>
              </div>
              {activeJob.status !== 'running' && (
                <button
                  type="button"
                  className="notes-link-btn"
                  onClick={() => setActiveJob(null)}
                >
                  Dismiss
                </button>
              )}
            </div>

            <div
              className="vault-settings-progress-track"
              role="progressbar"
              aria-valuenow={jobPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Import materialization progress"
            >
              <div className="vault-settings-progress-fill" style={{ width: `${jobPct}%` }} />
            </div>

            <div className="import-job-metrics">
              <span>{activeJob.succeeded} notes written</span>
              {jobOutcome.skippedCount > 0 && (
                <span className="import-metric-warn" data-testid="import-job-skipped-metric">
                  {jobOutcome.skippedCount} skipped (changed during job)
                </span>
              )}
              {activeJob.failed > 0 && (
                <span className="import-metric-warn">{activeJob.failed} failed</span>
              )}
              <span>
                {activeJob.downloadedImages} images downloaded
                {activeJob.reusedImages > 0 ? ` (${activeJob.reusedImages} reused)` : ''}
                {activeJob.missingImages > 0 ? ` · ${activeJob.missingImages} missing` : ''}
              </span>
              {activeJob.commitShas.length > 0 ? (
                <span data-testid="import-job-commits">
                  Git committed:{' '}
                  {activeJob.commitShas.map((sha) => (
                    <code key={sha} className="import-commit-sha">
                      {sha.slice(0, 7)}
                    </code>
                  ))}
                </span>
              ) : activeJob.status === 'completed' ? (
                <span>No git commit created</span>
              ) : null}
            </div>

            {/* Post-import quick links: GitHub catalogs & Ingest in AI Chat */}
            {(postImportCatalogs.length > 0 || postImportRawPaths.length > 0) && (
              <div className="import-job-post-actions" data-testid="import-job-post-actions">
                {postImportCatalogs.map((entry) => (
                  <button
                    key={entry.indexPath}
                    type="button"
                    className="notes-btn small"
                    data-testid={`import-catalog-link-${entry.category.id}`}
                    onClick={() => onNavigateNote(entry.indexPath)}
                  >
                    <Icon name="book" size={13} />
                    <span>Open {entry.indexPath}</span>
                  </button>
                ))}
                {postImportRawPaths.length > 0 && onTriggerChatPrompt && (
                  <button
                    type="button"
                    className="notes-btn small primary"
                    data-testid="import-ingest-raw-btn"
                    onClick={() =>
                      onTriggerChatPrompt(
                        buildIngestImportedRawPrompt(postImportRawPaths, knowledge.folders),
                        { mode: 'prefill', kind: 'pocket' },
                      )
                    }
                  >
                    <Icon name="sparkles" size={13} />
                    <span>
                      Ingest in AI Chat ({postImportRawPaths.length} raw{' '}
                      {postImportRawPaths.length === 1 ? 'note' : 'notes'})
                    </span>
                  </button>
                )}
              </div>
            )}

            {/* Landed notes list */}
            {activeJob.landedPaths.length > 0 && (
              <div className="import-job-landed" data-testid="import-job-landed-links">
                <span className="import-job-landed-label">Landed notes:</span>
                <div className="import-job-landed-list">
                  {(showAllLanded
                    ? activeJob.landedPaths
                    : activeJob.landedPaths.slice(0, 10)
                  ).map((relPath) => (
                    <button
                      key={relPath}
                      type="button"
                      className="knowledge-subtle-link import-landed-link"
                      onClick={() => onNavigateNote(relPath)}
                    >
                      <code>{relPath}</code>
                    </button>
                  ))}
                  {activeJob.landedPaths.length > 10 && !showAllLanded && (
                    <button
                      type="button"
                      className="notes-link-btn"
                      onClick={() => setShowAllLanded(true)}
                    >
                      Show all {activeJob.landedPaths.length} notes
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* PA-342 rework: Skipped mid-job items (`changed_during_job`) */}
            {jobOutcome.skippedItems.length > 0 && (
              <div className="import-job-skipped-box" data-testid="import-job-skipped-list">
                <strong>
                  Skipped during job ({jobOutcome.skippedItems.length}):
                </strong>
                <ul>
                  {jobOutcome.skippedItems.map((skipped, idx) => (
                    <li key={`${skipped.itemId}:${idx}`}>
                      <code>{skipped.itemId}</code> — {formatMaterializeSkipReason(skipped.reason)}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* PA-342 rework: Dedicated `content_unavailable` error guidance */}
            {jobOutcome.contentUnavailableErrors.length > 0 && (
              <div
                className="import-job-skipped-box is-danger"
                data-testid="import-job-content-unavailable"
              >
                <strong>
                  Content unavailable ({jobOutcome.contentUnavailableErrors.length}) — restore to
                  Pending and re-sync before re-approving:
                </strong>
                <ul>
                  {jobOutcome.contentUnavailableErrors.map((errEntry, idx) => (
                    <li key={`${errEntry.itemId}:${idx}`}>
                      {errEntry.itemId ? <code>{errEntry.itemId}</code> : null}{' '}
                      {errEntry.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {jobOutcome.otherErrors.length > 0 && (
              <ul className="import-inline-errors" data-testid="import-job-errors">
                {jobOutcome.otherErrors.map((errEntry, idx) => (
                  <li key={`${errEntry.itemId}:${idx}`}>
                    {errEntry.itemId ? <code>{errEntry.itemId}</code> : null}{' '}
                    {errEntry.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* ======================== TRIAGE QUEUE FILTERS & BULK ACTIONS ======================== */}
      <section className="knowledge-card" data-testid="import-triage-queue-card">
        {/* Status filter pills (phone-first horizontal scroll) */}
        <div
          className="import-filter-strip"
          role="group"
          aria-label="Filter imports by status"
          data-testid="import-status-pills"
        >
          {STATUS_TABS.map((tab) => {
            const count =
              tab.id === 'all' ? totalAllStatuses : byStatus[tab.id];
            const active = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`import-filter-status-${tab.id}`}
                aria-pressed={active}
                className={`knowledge-filter-pill import-touch-pill${active ? ' active' : ''}`}
                onClick={() => {
                  setStatusFilter(tab.id);
                  setSelectedIds(new Set());
                  setPendingBulkConfirm(null);
                }}
              >
                <span>{tab.label}</span>
                <span className="import-pill-count">{count}</span>
              </button>
            );
          })}
        </div>

        {/* Collection, Content Type, Category & Search controls */}
        <div className="import-filter-controls">
          <div className="import-search-wrap">
            <Icon name="search" size={14} className="import-search-icon" />
            <input
              type="search"
              className="settings-input import-search-input"
              data-testid="import-search-input"
              placeholder="Search title, author, excerpt…"
              aria-label="Search queued imports"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>

          <select
            className="settings-select import-filter-select"
            aria-label="Filter by collection"
            data-testid="import-filter-collection"
            value={collectionFilter}
            onChange={(e) => {
              setCollectionFilter(e.target.value);
              setPendingBulkConfirm(null);
            }}
          >
            <option value="">All collections</option>
            {collections.map(([name, count]) => (
              <option key={name} value={name}>
                {name} ({count})
              </option>
            ))}
          </select>

          <select
            className="settings-select import-filter-select"
            aria-label="Filter by category"
            data-testid="import-filter-category"
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPendingBulkConfirm(null);
            }}
          >
            <option value="">All categories</option>
            {knowledge.categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.label}
                {data?.byCategory[cat.id] !== undefined ? ` (${data.byCategory[cat.id]})` : ''}
              </option>
            ))}
            <option value={IMPORT_CATEGORY_SKIP}>
              Skip
              {data?.byCategory[IMPORT_CATEGORY_SKIP] !== undefined
                ? ` (${data.byCategory[IMPORT_CATEGORY_SKIP]})`
                : ''}
            </option>
            <option value="uncategorized">
              Uncategorized
              {data?.byCategory.uncategorized !== undefined
                ? ` (${data.byCategory.uncategorized})`
                : ''}
            </option>
          </select>

          {importSources.length > 1 && (
            <select
              className="settings-select import-filter-select"
              aria-label="Filter by source"
              data-testid="import-filter-source"
              value={sourceFilter}
              onChange={(e) => {
                setSourceFilter(e.target.value);
                setPendingBulkConfirm(null);
              }}
            >
              <option value="">All sources</option>
              {importSources.map((src) => (
                <option key={src.id} value={src.id}>
                  {src.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Content Type filter pills */}
        <div
          className="import-filter-strip import-type-pills"
          role="group"
          aria-label="Filter imports by content type"
          data-testid="import-type-pills"
        >
          <button
            type="button"
            data-testid="import-filter-type-all"
            aria-pressed={itemTypeFilter === ''}
            className={`knowledge-filter-pill import-touch-pill${itemTypeFilter === '' ? ' active' : ''}`}
            onClick={() => {
              setItemTypeFilter('');
              setPendingBulkConfirm(null);
            }}
          >
            All types
          </button>
          {itemTypeOptions.map((typeName) => (
            <button
              key={typeName}
              type="button"
              data-testid={`import-filter-type-${typeName}`}
              aria-pressed={itemTypeFilter === typeName}
              className={`knowledge-filter-pill import-touch-pill${
                itemTypeFilter === typeName ? ' active' : ''
              }`}
              onClick={() => {
                setItemTypeFilter(itemTypeFilter === typeName ? '' : typeName);
                setPendingBulkConfirm(null);
              }}
            >
              {typeName}
            </button>
          ))}
        </div>

        {/* Bulk Triage Actions Toolbar */}
        <div className="import-bulk-bar" data-testid="import-bulk-bar">
          <label className="import-select-all-label">
            <input
              type="checkbox"
              data-testid="import-select-all-checkbox"
              checked={allVisibleSelected}
              disabled={selectableItems.length === 0}
              onChange={toggleSelectAllVisible}
            />
            <span>
              {selectedIds.size > 0
                ? `${selectedIds.size} selected`
                : `Select all (${selectableItems.length})`}
            </span>
          </label>

          <div className="import-bulk-actions">
            <button
              type="button"
              className="notes-btn small primary"
              data-testid="import-bulk-approve-btn"
              disabled={busyAction !== null || selectedApprovableItems.length === 0}
              onClick={() => void handleBulkApproveSelected()}
            >
              Approve Selected
            </button>

            <button
              type="button"
              className="notes-btn small"
              data-testid="import-bulk-approve-high-conf-btn"
              disabled={busyAction !== null || highConfidenceCount === 0}
              onClick={() => void handleBulkApproveHighConfidence()}
            >
              Approve High-Confidence ({highConfidenceCount})
            </button>

            {selectedRestorableItems.length > 0 && (
              <button
                type="button"
                className="notes-btn small"
                data-testid="import-bulk-restore-btn"
                disabled={busyAction !== null}
                onClick={() => void handleBulkRestoreSelected()}
              >
                Restore Selected ({selectedRestorableItems.length})
              </button>
            )}

            <div className="import-bulk-cat-group">
              <select
                className="settings-select import-bulk-cat-select"
                aria-label="Bulk category"
                data-testid="import-bulk-category-select"
                value={bulkCategoryId}
                onChange={(e) => {
                  setBulkCategoryId(e.target.value);
                  setPendingBulkConfirm(null);
                }}
              >
                {knowledge.categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.label}
                  </option>
                ))}
                <option value={IMPORT_CATEGORY_SKIP}>Skip</option>
              </select>
              <button
                type="button"
                className="notes-btn small"
                data-testid="import-bulk-set-category-btn"
                disabled={
                  busyAction !== null ||
                  statusFilter === 'imported' ||
                  (selectedIds.size === 0 && filteredActionCount === 0)
                }
                onClick={() => void handleRequestBulkSetCategory()}
              >
                {selectedIds.size > 0
                  ? `Set Category (${selectedIds.size})`
                  : filteredActionCount > 0
                    ? `Set Category (${filteredActionCount} filtered)…`
                    : 'Set Category…'}
              </button>
            </div>

            <button
              type="button"
              className="notes-btn small"
              data-testid="import-bulk-skip-btn"
              disabled={busyAction !== null || selectedIds.size === 0}
              onClick={() => void handleBulkSkipSelected()}
            >
              Skip Selected
            </button>

            <button
              type="button"
              className="notes-btn small"
              data-testid="import-new-category-toolbar-btn"
              disabled={knowledgeReadOnly}
              onClick={() => openNewCategoryDialog(null)}
            >
              <Icon name="plus" size={12} />
              <span>New Category</span>
            </button>
          </div>
        </div>

        {/* Explicit confirmation card for filter-wide bulk mutations (Finding 2) */}
        {pendingBulkConfirm && (
          <div
            className={`import-bulk-confirm-dialog${
              pendingBulkConfirm.isDestructiveSkip ? ' is-destructive' : ''
            }`}
            role="alertdialog"
            aria-label={
              pendingBulkConfirm.isDestructiveSkip
                ? 'Confirm bulk skip across filtered items'
                : 'Confirm bulk category update across filtered items'
            }
            data-testid="import-bulk-confirm-dialog"
          >
            <div className="import-bulk-confirm-head">
              <Icon
                name="alert-triangle"
                size={16}
                className={
                  pendingBulkConfirm.isDestructiveSkip
                    ? 'import-bulk-confirm-icon-danger'
                    : 'import-bulk-confirm-icon-warn'
                }
              />
              <strong>
                {pendingBulkConfirm.isDestructiveSkip
                  ? `Skip all ${pendingBulkConfirm.targetCount} filtered ${
                      pendingBulkConfirm.targetCount === 1 ? 'item' : 'items'
                    } and drop cached content?`
                  : `Apply "${pendingBulkConfirm.targetLabel}" to all ${pendingBulkConfirm.targetCount} filtered ${
                      pendingBulkConfirm.targetCount === 1 ? 'item' : 'items'
                    }?`}
              </strong>
            </div>
            <p className="import-bulk-confirm-filter">
              Active filter: <code>{pendingBulkConfirm.filterSummary}</code>
            </p>
            {pendingBulkConfirm.warningMessage && (
              <p className="import-bulk-confirm-warning">{pendingBulkConfirm.warningMessage}</p>
            )}
            <div className="import-bulk-confirm-actions">
              <button
                type="button"
                className={`notes-btn small ${
                  pendingBulkConfirm.isDestructiveSkip ? 'danger' : 'primary'
                }`}
                data-testid="import-bulk-confirm-btn"
                disabled={busyAction !== null}
                onClick={() => void executeBulkSetCategory(pendingBulkConfirm)}
              >
                {pendingBulkConfirm.isDestructiveSkip
                  ? `Confirm Skip (${pendingBulkConfirm.targetCount})`
                  : `Confirm Update (${pendingBulkConfirm.targetCount})`}
              </button>
              <button
                type="button"
                className="notes-btn small"
                data-testid="import-bulk-cancel-btn"
                onClick={() => setPendingBulkConfirm(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Inline + New Category Dialog */}
        {newCatOpen && (
          <div
            className="import-new-category-dialog"
            role="region"
            aria-label="Create new import category"
            data-testid="import-new-category-dialog"
          >
            <div className="import-new-category-head">
              <h3>
                Create Import Category
                {newCatAssignItemId ? ' & Assign to Item' : ''}
              </h3>
              <button
                type="button"
                className="notes-btn small"
                aria-label="Close new category dialog"
                onClick={() => {
                  setNewCatOpen(false);
                  setNewCatAssignItemId(null);
                }}
              >
                <Icon name="close" size={13} />
              </button>
            </div>

            {newCatError && (
              <div className="error-box" role="alert" data-testid="new-cat-error">
                {newCatError}
              </div>
            )}

            <div className="knowledge-source-form-grid">
              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="new-cat-label">
                  Label
                </label>
                <input
                  id="new-cat-label"
                  type="text"
                  className="settings-input"
                  data-testid="new-cat-label"
                  placeholder="AI Engineering Tools"
                  value={newCatDraft.label}
                  onChange={(e) => {
                    const nextLabel = e.target.value;
                    const derivedId = slugifyCategoryId(nextLabel);
                    setNewCatDraft((prev) => ({
                      ...prev,
                      label: nextLabel,
                      ...(!newCatIdEdited ? { id: derivedId } : {}),
                      ...(!newCatFolderEdited
                        ? {
                            folder:
                              prev.noteType === 'raw'
                                ? knowledge.folders.raw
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
                <label className="settings-row-label" htmlFor="new-cat-id">
                  Category ID
                </label>
                <input
                  id="new-cat-id"
                  type="text"
                  className="settings-input mono"
                  data-testid="new-cat-id"
                  placeholder="ai-tools"
                  value={newCatDraft.id}
                  onChange={(e) => {
                    setNewCatIdEdited(true);
                    setNewCatDraft((prev) => ({ ...prev, id: e.target.value }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="new-cat-folder">
                  Target Vault Folder
                </label>
                <input
                  id="new-cat-folder"
                  type="text"
                  className="settings-input mono"
                  data-testid="new-cat-folder"
                  placeholder="resources/ai-tools"
                  value={newCatDraft.folder}
                  onChange={(e) => {
                    setNewCatFolderEdited(true);
                    setNewCatDraft((prev) => ({ ...prev, folder: e.target.value }));
                  }}
                />
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="new-cat-note-type">
                  Note Type
                </label>
                <select
                  id="new-cat-note-type"
                  className="settings-select"
                  data-testid="new-cat-note-type"
                  value={newCatDraft.noteType}
                  onChange={(e) => {
                    const nextType = e.target.value as VaultKnowledgeCategoryNoteType;
                    setNewCatDraft((prev) => {
                      const slug = prev.id || slugifyCategoryId(prev.label);
                      return {
                        ...prev,
                        noteType: nextType,
                        ...(!newCatFolderEdited
                          ? {
                              folder:
                                nextType === 'raw'
                                  ? knowledge.folders.raw
                                  : nextType === 'reading'
                                    ? `archive/${slug}`
                                    : `resources/${slug}`,
                            }
                          : {}),
                      };
                    });
                  }}
                >
                  <option value="resource">Resource (catalog / reference, outside raw/)</option>
                  <option value="raw">Raw (sets type: raw, queued for Wiki Ingest)</option>
                  <option value="reading">Reading Archive (long-form archive)</option>
                </select>
              </div>

              <div className="knowledge-folder-field">
                <label className="settings-row-label" htmlFor="new-cat-source-tier">
                  Source Tier
                </label>
                <select
                  id="new-cat-source-tier"
                  className="settings-select"
                  data-testid="new-cat-source-tier"
                  value={newCatDraft.sourceTier}
                  onChange={(e) =>
                    setNewCatDraft((prev) => ({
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
                <label className="settings-row-label" htmlFor="new-cat-description">
                  1-line Classifier Rubric
                </label>
                <input
                  id="new-cat-description"
                  type="text"
                  className="settings-input"
                  data-testid="new-cat-description"
                  placeholder="Describe what belongs here so Auto-Classify can match items accurately."
                  value={newCatDraft.description}
                  onChange={(e) =>
                    setNewCatDraft((prev) => ({ ...prev, description: e.target.value }))
                  }
                />
              </div>

              <div className="knowledge-folder-field import-new-cat-toggles import-new-cat-full-span">
                <label className="knowledge-source-toggle">
                  <input
                    type="checkbox"
                    data-testid="new-cat-download-images"
                    checked={newCatDraft.downloadImages}
                    onChange={(e) =>
                      setNewCatDraft((prev) => ({ ...prev, downloadImages: e.target.checked }))
                    }
                  />
                  <span>Download images locally into vault</span>
                </label>

                <label className="knowledge-source-toggle">
                  <input
                    type="checkbox"
                    data-testid="new-cat-extract-github"
                    checked={newCatDraft.extractGithubRepos}
                    onChange={(e) =>
                      setNewCatDraft((prev) => ({
                        ...prev,
                        extractGithubRepos: e.target.checked,
                      }))
                    }
                  />
                  <span>Extract GitHub repos &amp; maintain index.md catalog</span>
                </label>
              </div>
            </div>

            <div className="vault-settings-status-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="notes-btn small primary"
                data-testid="new-cat-save-btn"
                disabled={savingNewCat}
                onClick={() => void handleSaveNewCategory()}
              >
                {savingNewCat ? 'Saving…' : 'Save Category'}
              </button>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => {
                  setNewCatOpen(false);
                  setNewCatAssignItemId(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* ======================== TRIAGE ITEM CARDS ======================== */}
        {loading && !data ? (
          <div className="knowledge-empty-muted" data-testid="import-queue-loading">
            Loading import triage queue…
          </div>
        ) : items.length === 0 ? (
          <div className="knowledge-empty-muted" data-testid="import-queue-empty">
            No {statusFilter === 'all' ? '' : `${statusFilter.replace('_', ' ')} `}items match the
            current filters.
          </div>
        ) : (
          <>
            <div className="import-queue-meta">
              <span>
                Showing {items.length} of {data?.total ?? items.length}
              </span>
            </div>

            <ul className="import-card-list" data-testid="import-card-list">
              {items.map((item) => {
                const effectiveCat = effectiveItemCategory(item);
                const repoCount = countGithubReposInItem(item);
                const proposedLabel =
                  item.proposedCategory === IMPORT_CATEGORY_SKIP
                    ? 'Skip'
                    : item.proposedCategory
                      ? (categoryById.get(item.proposedCategory)?.label ?? item.proposedCategory)
                      : null;
                const confidenceText = formatConfidencePct(item.confidence);
                const isSelected = selectedIds.has(item.id);
                const isImported = item.status === 'imported';
                const isDeletedUpstream = item.status === 'deleted_upstream';
                const isSkipped = item.status === 'skipped';
                const canApprove = canApproveImportItem(item);
                const canRestore = canRestoreImportItem(item);
                const needsRefetchBanner =
                  !isImported &&
                  !isDeletedUpstream &&
                  !isSkipped &&
                  (item.needsRefetch === true || !item.hasRawHtml);
                const landedCat = effectiveCat ? categoryById.get(effectiveCat) : undefined;
                const canIngestLandedRaw =
                  isImported && Boolean(item.landedPath) && landedCat?.noteType === 'raw';

                return (
                  <li
                    key={item.id}
                    className={`import-card${isSelected ? ' is-selected' : ''}${
                      isImported ? ' is-imported' : ''
                    }`}
                    data-testid={`import-card-${item.id}`}
                  >
                    <div className="import-card-top">
                      <label className="import-card-checkbox-wrap">
                        <input
                          type="checkbox"
                          data-testid={`import-select-${item.id}`}
                          checked={isSelected}
                          disabled={isImported}
                          aria-label={`Select ${item.title}`}
                          onChange={() => toggleSelectItem(item.id)}
                        />
                      </label>
                      <div className="import-card-head-main">
                        <div className="import-card-title-row">
                          {isImported && item.landedPath ? (
                            <button
                              type="button"
                              className="knowledge-note-link import-card-title"
                              onClick={() => onNavigateNote(item.landedPath!)}
                            >
                              {item.title || item.externalId}
                            </button>
                          ) : isSafeHttpUrl(item.canonicalUrl) ? (
                            <a
                              href={item.canonicalUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="knowledge-note-link import-card-title"
                            >
                              {item.title || item.externalId}
                            </a>
                          ) : (
                            <span className="import-card-title">
                              {item.title || item.externalId}
                            </span>
                          )}
                          {isSafeHttpUrl(item.canonicalUrl) && (
                            <a
                              href={item.canonicalUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="knowledge-external-link"
                              aria-label={`Open source URL for ${item.title}`}
                            >
                              <Icon name="external-link" size={13} />
                            </a>
                          )}
                        </div>

                        <div className="import-card-badges">
                          {item.collectionName && (
                            <span
                              className="knowledge-pill tone-muted"
                              data-testid={`import-card-collection-${item.id}`}
                            >
                              {item.collectionName}
                            </span>
                          )}
                          {item.itemType && (
                            <span
                              className="knowledge-pill tone-info"
                              data-testid={`import-card-type-${item.id}`}
                            >
                              {item.itemType}
                            </span>
                          )}
                          {item.author && (
                            <span className="import-card-meta-text">{item.author}</span>
                          )}
                          {item.voteupCount !== null && (
                            <span
                              className="import-card-meta-text"
                              data-testid={`import-card-votes-${item.id}`}
                            >
                              ▲ {formatCompactCount(item.voteupCount)}
                            </span>
                          )}
                          {repoCount > 0 && (
                            <span
                              className="knowledge-pill tone-ok"
                              data-testid={`import-card-repos-${item.id}`}
                            >
                              <Icon name="code" size={11} />
                              <span>
                                {repoCount} {repoCount === 1 ? 'GitHub repo' : 'GitHub repos'}
                              </span>
                            </span>
                          )}
                          {proposedLabel && (
                            <span
                              className={`knowledge-pill ${
                                item.proposedCategory === IMPORT_CATEGORY_SKIP
                                  ? 'tone-warn'
                                  : (item.confidence ?? 0) >= 0.8
                                    ? 'tone-ok'
                                    : 'tone-info'
                              }`}
                              data-testid={`import-card-proposal-${item.id}`}
                            >
                              <Icon name="sparkles" size={11} />
                              <span>
                                {proposedLabel}
                                {confidenceText ? ` · ${confidenceText}` : ''}
                              </span>
                            </span>
                          )}
                          {needsRefetchBanner && (
                            <span
                              className="knowledge-pill tone-warn"
                              data-testid={`import-card-needs-refetch-${item.id}`}
                            >
                              Needs re-sync
                            </span>
                          )}
                          {isDeletedUpstream && (
                            <span
                              className="knowledge-pill tone-warn"
                              data-testid={`import-card-deleted-${item.id}`}
                            >
                              Deleted upstream
                            </span>
                          )}
                          {statusFilter === 'all' && !isDeletedUpstream && (
                            <span className="knowledge-pill tone-muted">
                              {item.status.replace('_', ' ')}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {item.excerpt && <p className="import-card-excerpt">{item.excerpt}</p>}
                    {item.reason && (
                      <p className="import-card-reason">Classifier note: {item.reason}</p>
                    )}

                    {needsRefetchBanner && (
                      <p className="import-card-state-hint">
                        Cached HTML content is missing or purged — run <strong>Sync New</strong> /{' '}
                        <strong>Continue Backfill</strong> or <strong>Import JSON…</strong> to
                        refill content before approving.
                      </p>
                    )}
                    {isDeletedUpstream && (
                      <p className="import-card-state-hint">
                        Deleted upstream — cannot be approved or restored.
                      </p>
                    )}
                    {isSkipped && !item.hasRawHtml && (
                      <p className="import-card-state-hint">
                        Cached content was purged on skip — click{' '}
                        <strong>Restore to Pending</strong> and re-sync to re-import.
                      </p>
                    )}

                    {item.landedPath && (
                      <div className="import-card-landed-row">
                        <button
                          type="button"
                          className="knowledge-subtle-link"
                          data-testid={`import-card-landed-${item.id}`}
                          onClick={() => onNavigateNote(item.landedPath!)}
                        >
                          <code>{item.landedPath}</code>
                        </button>
                        {canIngestLandedRaw && onTriggerChatPrompt && (
                          <button
                            type="button"
                            className="notes-btn small primary"
                            onClick={() =>
                              onTriggerChatPrompt(
                                buildIngestImportedRawPrompt([item.landedPath!], knowledge.folders),
                                { mode: 'prefill', kind: 'pocket' },
                              )
                            }
                          >
                            <Icon name="sparkles" size={12} />
                            <span>Ingest in AI Chat</span>
                          </button>
                        )}
                      </div>
                    )}

                    {/* One-tap Category Selector Chips & Restore Controls */}
                    {!isImported && (
                      <div
                        className="import-card-chips"
                        data-testid={`import-card-chips-${item.id}`}
                      >
                        {canApprove &&
                          knowledge.categories.map((cat) => {
                            const isChosen =
                              item.chosenCategory === cat.id && item.status === 'approved';
                            const isSuggested =
                              !item.chosenCategory && item.proposedCategory === cat.id;
                            return (
                              <button
                                key={cat.id}
                                type="button"
                                data-testid={`import-chip-${item.id}-${cat.id}`}
                                disabled={busyAction !== null}
                                className={`import-cat-chip${isChosen ? ' is-chosen' : ''}${
                                  isSuggested ? ' is-suggested' : ''
                                }`}
                                title={`${cat.folder}/ (${NOTE_TYPE_LABELS[cat.noteType]})`}
                                onClick={() => void handleCardChooseCategory(item, cat.id)}
                              >
                                {isChosen && <Icon name="check" size={12} />}
                                <span>{cat.label}</span>
                              </button>
                            );
                          })}

                        {!isSkipped && (
                          <button
                            type="button"
                            data-testid={`import-chip-${item.id}-skip`}
                            disabled={busyAction !== null}
                            className="import-cat-chip is-skip"
                            onClick={() =>
                              void handleCardChooseCategory(item, IMPORT_CATEGORY_SKIP)
                            }
                          >
                            <span>{isDeletedUpstream ? 'Dismiss to Skipped' : 'Skip'}</span>
                          </button>
                        )}

                        {canApprove && !knowledgeReadOnly && (
                          <button
                            type="button"
                            data-testid={`import-chip-new-cat-${item.id}`}
                            disabled={busyAction !== null}
                            className="import-cat-chip is-new"
                            onClick={() => openNewCategoryDialog(item.id)}
                          >
                            <Icon name="plus" size={11} />
                            <span>New Category</span>
                          </button>
                        )}

                        {canRestore && (
                          <button
                            type="button"
                            data-testid={`import-restore-${item.id}`}
                            disabled={busyAction !== null}
                            className="notes-btn small"
                            onClick={() => void handleCardRestoreToPending(item)}
                          >
                            <Icon name="rotate" size={12} />
                            <span>Restore to Pending</span>
                          </button>
                        )}

                        {item.status === 'approved' && (
                          <button
                            type="button"
                            data-testid={`import-reset-pending-${item.id}`}
                            disabled={busyAction !== null}
                            className="notes-link-btn import-reset-btn"
                            onClick={() => void handleCardResetPending(item)}
                          >
                            Back to Pending
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            {data?.hasMore && (
              <div className="import-load-more-wrap">
                <button
                  type="button"
                  className="notes-btn small"
                  data-testid="import-load-more-btn"
                  disabled={loading || loadingMore}
                  onClick={() => void handleLoadMore()}
                >
                  {loadingMore
                    ? 'Loading…'
                    : `Load more (${Math.max(0, data.total - items.length)} remaining)`}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
