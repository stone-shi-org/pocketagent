import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { nativeBridge } from '../native-bridge.js';
import {
  formatLocalIsoDate,
  normalizeVaultKnowledgeConfig,
  VAULT_SETTINGS_VIRTUAL_PATH,
  type FetchVaultFeedsResponse,
  type ListVaultImportsResponse,
  type VaultHealthResponse,
  type VaultImportJobProgressResponse,
  type VaultLearningStatusResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  buildDigestMarkdownFromFeedItems,
  buildIngestDigestPrompt,
  buildIngestRawFilePrompt,
  buildLessonQuizPrompt,
  buildLessonStudyPrompt,
  buildWorktreeLintBranchName,
  buildWorktreeLintPrompt,
  chunkMarkFeedSeenItems,
  findDigestEntries,
  markCheckedDigestItemsIngested,
  masteryMeta,
  parseDigestChecklistItems,
  prereqIndicator,
  setAllDigestChecklistItemsChecked,
} from '../notes/knowledge-helpers.js';
import type { VirtualViewComponentProps } from '../notes/view-registry.js';
import { Icon } from './Icon.js';
import { VaultImportTriageView } from './VaultImportTriageView.js';

export type KnowledgeHubTab = 'today' | 'learning' | 'feeds' | 'imports' | 'health';
export type LearningPathFilter = 'all' | 'due' | 'unlocked';

export interface KnowledgeHubViewProps extends VirtualViewComponentProps {
  /** Optional initial tab override (useful for deep links and deterministic unit tests). */
  initialTab?: KnowledgeHubTab;
  /** Optional initial learning status snapshot (tests / SSR). */
  initialLearning?: VaultLearningStatusResponse | null;
  /** Optional initial health snapshot (tests / SSR). */
  initialHealth?: VaultHealthResponse | null;
  /** Optional initial digest snapshot (tests / SSR). */
  initialDigest?: { path: string; version: string; content: string } | null;
  /** Optional initial feed scout result (tests / SSR). */
  initialFeedResult?: FetchVaultFeedsResponse | null;
  /** Optional initial import triage queue snapshot (tests / SSR). */
  initialImportData?: ListVaultImportsResponse | null;
  /** Optional initial import materialization job snapshot (tests / SSR). */
  initialImportJob?: VaultImportJobProgressResponse | null;
}

const SOURCE_KIND_LABELS: Record<string, string> = {
  rss: 'RSS / Atom',
  json_feed: 'JSON Feed',
  hf_papers: 'HF Papers',
  arxiv: 'arXiv',
  hn: 'Hacker News',
};

function formatShortTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Lazily loaded Knowledge Hub virtual
 * page (`#/notes/<vaultId>/__knowledge__`). Strictly opt-in via
 * `vault.json` `knowledge.enabled === true`; all API access routes through
 * `useHostApi()` so Hub `/h/<id>/...` works identically to standalone.
 */
export function KnowledgeHubView({
  vaultId,
  vault,
  entries,
  vaultConfig,
  refreshNonce,
  worktrees = [],
  onVaultConfigUpdated,
  onNavigateNote,
  onRefreshTree,
  onTriggerChatPrompt,
  onStartWorktreeLint,
  onOpenWorktreeMerge,
  onApiError,
  initialTab = 'today',
  initialLearning = null,
  initialHealth = null,
  initialDigest = null,
  initialFeedResult = null,
  initialImportData = null,
  initialImportJob = null,
}: KnowledgeHubViewProps): JSX.Element {
  const api = useHostApi();
  const knowledge = useMemo(
    () => normalizeVaultKnowledgeConfig(vaultConfig?.config.knowledge),
    [vaultConfig?.config.knowledge],
  );
  const knowledgeEnabled = Boolean(vaultConfig?.config.knowledge?.enabled);

  const [activeTab, setActiveTab] = useState<KnowledgeHubTab>(initialTab);
  const [learningFilter, setLearningFilter] = useState<LearningPathFilter>('all');

  const [learning, setLearning] = useState<VaultLearningStatusResponse | null>(initialLearning);
  const [loadingLearning, setLoadingLearning] = useState(
    knowledgeEnabled && initialLearning === null,
  );
  const [learningError, setLearningError] = useState<string | null>(null);

  const [health, setHealth] = useState<VaultHealthResponse | null>(initialHealth);
  const [loadingHealth, setLoadingHealth] = useState(
    knowledgeEnabled && initialHealth === null,
  );
  const [healthError, setHealthError] = useState<string | null>(null);

  const digestEntries = useMemo(
    () => findDigestEntries(entries, knowledge.folders.inbox),
    [entries, knowledge.folders.inbox],
  );
  const latestDigestPath = digestEntries[0]?.path ?? initialDigest?.path ?? null;

  const [digestDoc, setDigestDoc] = useState<{
    path: string;
    version: string;
    content: string;
  } | null>(initialDigest);
  const [loadingDigest, setLoadingDigest] = useState(false);
  const [digestError, setDigestError] = useState<string | null>(null);
  const [togglingLine, setTogglingLine] = useState<number | null>(null);
  const [bulkToggling, setBulkToggling] = useState(false);

  const [runningScout, setRunningScout] = useState(false);
  const [scoutResult, setScoutResult] = useState<FetchVaultFeedsResponse | null>(initialFeedResult);
  const [scoutError, setScoutError] = useState<string | null>(null);
  const [writingDigest, setWritingDigest] = useState(false);
  const [scoutNotice, setScoutNotice] = useState<string | null>(null);

  const [lintBusy, setLintBusy] = useState(false);
  const [lintError, setLintError] = useState<string | null>(null);
  const [importQueueCounts, setImportQueueCounts] = useState<{
    pending: number;
    approved: number;
  } | null>(() =>
    initialImportData
      ? {
          pending: initialImportData.byStatus.pending,
          approved: initialImportData.byStatus.approved,
        }
      : null,
  );
  // Persisted across Knowledge Hub tab switches so switching away and back never drops a running job.
  const [activeImportJob, setActiveImportJob] = useState<VaultImportJobProgressResponse | null>(
    initialImportJob,
  );
  const vaultActiveImportJob =
    activeImportJob && activeImportJob.vaultId === vaultId ? activeImportJob : null;

  const loadGenRef = useRef(0);

  const loadDigest = useCallback(
    async (targetPath: string | null, opts?: { preserveError?: boolean }): Promise<void> => {
      if (!targetPath) {
        setDigestDoc(null);
        setDigestError(null);
        return;
      }
      setLoadingDigest(true);
      if (!opts?.preserveError) {
        setDigestError(null);
      }
      try {
        const loaded = await api.readNote(vaultId, targetPath);
        setDigestDoc({
          path: loaded.path,
          version: loaded.version,
          content: loaded.content,
        });
      } catch (err) {
        onApiError(err);
        setDigestError(err instanceof ApiError ? err.message : 'Could not load latest digest.');
      } finally {
        setLoadingDigest(false);
      }
    },
    [api, vaultId, onApiError],
  );

  const loadAll = useCallback(async (): Promise<void> => {
    if (!knowledgeEnabled) return;
    const gen = ++loadGenRef.current;
    setLoadingLearning(true);
    setLoadingHealth(true);
    setLearningError(null);
    setHealthError(null);

    const [learningRes, healthRes] = await Promise.allSettled([
      api.getVaultLearningStatus(vaultId, { asOf: formatLocalIsoDate() }),
      api.getVaultHealth(vaultId),
    ]);

    if (gen !== loadGenRef.current) return;

    if (learningRes.status === 'fulfilled') {
      setLearning(learningRes.value);
    } else {
      onApiError(learningRes.reason);
      setLearningError(
        learningRes.reason instanceof ApiError
          ? learningRes.reason.message
          : 'Could not load learning progress.',
      );
    }
    setLoadingLearning(false);

    if (healthRes.status === 'fulfilled') {
      setHealth(healthRes.value);
    } else {
      onApiError(healthRes.reason);
      setHealthError(
        healthRes.reason instanceof ApiError
          ? healthRes.reason.message
          : 'Could not load vault health.',
      );
    }
    setLoadingHealth(false);
  }, [api, vaultId, knowledgeEnabled, onApiError]);

  useEffect(() => {
    if (!knowledgeEnabled) return;
    void loadAll();
  }, [knowledgeEnabled, loadAll, refreshNonce]);

  useEffect(() => {
    if (!knowledgeEnabled) return;
    if (latestDigestPath) {
      void loadDigest(latestDigestPath);
    } else {
      setDigestDoc(null);
    }
  }, [knowledgeEnabled, latestDigestPath, loadDigest, refreshNonce]);

  // Keep polling an active import materialization job while user views another Knowledge Hub tab.
  useEffect(() => {
    if (
      activeTab === 'imports' ||
      !vaultActiveImportJob ||
      vaultActiveImportJob.status !== 'running'
    ) {
      return;
    }
    let cancelled = false;
    const jobId = vaultActiveImportJob.jobId;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const progress = await api.getVaultImportJob(vaultId, jobId);
          if (cancelled) return;
          setActiveImportJob(progress);
          if (progress.status !== 'running') {
            await onRefreshTree?.();
          }
        } catch (err) {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 404) {
            setActiveImportJob(null);
            await onRefreshTree?.();
          }
        }
      })();
    }, 1_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    api,
    vaultId,
    activeTab,
    vaultActiveImportJob?.jobId,
    vaultActiveImportJob?.status,
    onRefreshTree,
  ]);

  const digestItems = useMemo(
    () => (digestDoc ? parseDigestChecklistItems(digestDoc.content) : []),
    [digestDoc],
  );
  const pendingDigestItems = useMemo(
    () => digestItems.filter((item) => !item.ingested),
    [digestItems],
  );
  const ingestedDigestItems = useMemo(
    () => digestItems.filter((item) => item.ingested),
    [digestItems],
  );
  const checkedDigestItems = useMemo(
    () => pendingDigestItems.filter((item) => item.checked),
    [pendingDigestItems],
  );
  const allDigestItemsChecked =
    pendingDigestItems.length > 0 && checkedDigestItems.length === pendingDigestItems.length;

  const handleToggleDigestItem = useCallback(
    async (line: number): Promise<void> => {
      if (!digestDoc || togglingLine !== null || bulkToggling) return;
      setTogglingLine(line);
      setDigestError(null);
      try {
        const res = await api.toggleVaultTask(vaultId, {
          path: digestDoc.path,
          line,
          baseVersion: digestDoc.version,
        });
        // Re-read the digest content cleanly so line numbers & version stay exact.
        const refreshed = await api.readNote(vaultId, digestDoc.path);
        setDigestDoc({
          path: refreshed.path,
          version: refreshed.version || res.version,
          content: refreshed.content,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          setDigestError('Digest changed on disk — reloaded latest version. Please click again.');
          await loadDigest(digestDoc.path, { preserveError: true });
        } else {
          onApiError(err);
          setDigestError(err instanceof ApiError ? err.message : 'Could not toggle digest checkbox.');
        }
      } finally {
        setTogglingLine(null);
      }
    },
    [api, vaultId, digestDoc, togglingLine, bulkToggling, loadDigest, onApiError],
  );

  const handleToggleAllDigestItems = useCallback(
    async (checked: boolean): Promise<void> => {
      if (!digestDoc || togglingLine !== null || bulkToggling) return;
      const updated = setAllDigestChecklistItemsChecked(digestDoc.content, checked);
      if (updated.changedCount === 0) return;
      setBulkToggling(true);
      setDigestError(null);
      try {
        const res = await api.saveNote(vaultId, {
          path: digestDoc.path,
          content: updated.content,
          baseVersion: digestDoc.version,
        });
        setDigestDoc({
          path: digestDoc.path,
          version: res.version,
          content: updated.content,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          setDigestError('Digest changed on disk — reloaded latest version. Please click again.');
          await loadDigest(digestDoc.path, { preserveError: true });
        } else {
          onApiError(err);
          setDigestError(
            err instanceof ApiError
              ? err.message
              : `Could not ${checked ? 'select' : 'deselect'} all digest items.`,
          );
        }
      } finally {
        setBulkToggling(false);
      }
    },
    [api, vaultId, digestDoc, togglingLine, bulkToggling, loadDigest, onApiError],
  );

  const handleMarkCheckedIngested = useCallback(async (): Promise<void> => {
    if (!digestDoc || togglingLine !== null || bulkToggling) return;
    const updated = markCheckedDigestItemsIngested(digestDoc.content);
    if (updated.changedCount === 0) return;
    setBulkToggling(true);
    setDigestError(null);
    try {
      const res = await api.saveNote(vaultId, {
        path: digestDoc.path,
        content: updated.content,
        baseVersion: digestDoc.version,
      });
      setDigestDoc({
        path: digestDoc.path,
        version: res.version,
        content: updated.content,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setDigestError('Digest changed on disk — reloaded latest version. Please click again.');
        await loadDigest(digestDoc.path, { preserveError: true });
      } else {
        onApiError(err);
        setDigestError(
          err instanceof ApiError
            ? err.message
            : 'Could not mark checked digest items as ingested.',
        );
      }
    } finally {
      setBulkToggling(false);
    }
  }, [api, vaultId, digestDoc, togglingLine, bulkToggling, loadDigest, onApiError]);

  const handleIngestChecked = useCallback(() => {
    if (!digestDoc || checkedDigestItems.length === 0) return;
    const prompt = buildIngestDigestPrompt(
      digestDoc.path,
      checkedDigestItems.length,
      knowledge.folders,
    );
    onTriggerChatPrompt?.(prompt, { mode: 'prefill', kind: 'pocket' });
  }, [digestDoc, checkedDigestItems.length, knowledge.folders, onTriggerChatPrompt]);

  const handleRunScoutNow = useCallback(async (): Promise<void> => {
    if (runningScout) return;
    setRunningScout(true);
    setScoutError(null);
    setScoutNotice(null);
    try {
      // PA-332: Fetch with `markSeen: false` first so navigating away, re-running
      // the scout, or hitting a digest write failure never silently loses unseen
      // items. Items are marked seen via `POST /feeds/mark-seen` only AFTER the
      // digest file has been durably saved to disk.
      const res = await api.fetchVaultFeeds(vaultId, { markSeen: false });
      setScoutResult(res);
      if (res.items.length === 0 && res.errors.length === 0) {
        setScoutNotice(
          res.sourcesChecked === 0
            ? 'No enabled feed sources configured. Enable a source in Vault Settings → Wiki & Learning.'
            : `Checked ${res.sourcesChecked} ${res.sourcesChecked === 1 ? 'source' : 'sources'}; no new unseen items.`,
        );
      }
    } catch (err) {
      onApiError(err);
      setScoutError(err instanceof ApiError ? err.message : 'Could not run Feed Scout.');
    } finally {
      setRunningScout(false);
    }
  }, [api, vaultId, runningScout, onApiError]);

  const handleSaveScoutDigest = useCallback(async (): Promise<void> => {
    if (!scoutResult || scoutResult.items.length === 0 || writingDigest) return;
    setWritingDigest(true);
    setScoutError(null);
    setScoutNotice(null);
    try {
      const dateIso = formatLocalIsoDate();
      const inboxDir = knowledge.folders.inbox.replace(/^\/+|\/+$/g, '');
      const targetPath = inboxDir ? `${inboxDir}/digest-${dateIso}.md` : `digest-${dateIso}.md`;
      const markdown = buildDigestMarkdownFromFeedItems(scoutResult.items, dateIso);

      let savedVersion = '';
      try {
        const created = await api.createNote(vaultId, { path: targetPath, content: markdown });
        savedVersion = created.version;
        setDigestDoc({ path: created.path, version: savedVersion, content: markdown });
      } catch (createErr) {
        if (
          createErr instanceof ApiError &&
          (createErr.status === 409 || createErr.code === 'already_exists')
        ) {
          const existing = await api.readNote(vaultId, targetPath);
          const appended = `${existing.content.trimEnd()}\n\n${markdown
            .replace(/^---[\s\S]*?---\s*/, '')
            .trimStart()}`;
          const saved = await api.saveNote(vaultId, {
            path: targetPath,
            content: appended,
            baseVersion: existing.version,
          });
          savedVersion = saved.version;
          setDigestDoc({ path: targetPath, version: savedVersion, content: appended });
        } else {
          throw createErr;
        }
      }

      // Only mark items seen AFTER the digest note is durably written on disk.
      // Send in bounded chunks (<= 200 items, <= 256 KiB) with normalized/capped
      // fields so large multi-source scouts or a single oversized URL never fail
      // the whole batch, and continue remaining chunks if any single chunk fails.
      let totalToMark = 0;
      let markedCount = 0;
      let failedItems = 0;
      let firstMarkError: string | null = null;
      if (!scoutResult.markedSeen) {
        const chunks = chunkMarkFeedSeenItems(scoutResult.items);
        totalToMark = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        for (const chunk of chunks) {
          try {
            const markRes = await api.markVaultFeedsSeen(vaultId, { items: chunk });
            markedCount += markRes.markedCount;
          } catch (markErr) {
            onApiError(markErr);
            failedItems += chunk.length;
            if (!firstMarkError) {
              firstMarkError =
                markErr instanceof ApiError
                  ? markErr.message
                  : 'Could not mark saved feed items as seen.';
            }
          }
        }
        if (failedItems === 0) {
          setScoutResult((prev) => (prev ? { ...prev, markedSeen: true } : prev));
        }
      }

      await onRefreshTree?.();
      if (failedItems > 0) {
        setScoutNotice(
          `Saved digest to ${targetPath} (${markedCount} of ${totalToMark} ${
            totalToMark === 1 ? 'item' : 'items'
          } marked seen).`,
        );
        setScoutError(
          `Warning: ${failedItems} of ${totalToMark} saved ${
            failedItems === 1 ? 'item' : 'items'
          } could not be marked seen (${firstMarkError}) and may re-appear on the next scout run.`,
        );
      } else {
        const reportedMarked = markedCount || scoutResult.items.length;
        setScoutNotice(
          `Saved digest to ${targetPath} and marked ${reportedMarked} ${
            reportedMarked === 1 ? 'item' : 'items'
          } seen. Switch to Today to check items and ingest.`,
        );
      }
    } catch (err) {
      onApiError(err);
      setScoutError(err instanceof ApiError ? err.message : 'Could not write digest note.');
    } finally {
      setWritingDigest(false);
    }
  }, [api, vaultId, scoutResult, writingDigest, knowledge.folders.inbox, onRefreshTree, onApiError]);

  const handleRunWorktreeLint = useCallback(async (): Promise<void> => {
    if (lintBusy) return;
    if (!vault?.isGitRepo) {
      setLintError(
        'Worktree lint requires a git-backed vault so changes can be reviewed as a diff before merging.',
      );
      return;
    }
    setLintBusy(true);
    setLintError(null);
    const branchName = buildWorktreeLintBranchName();
    const prompt = buildWorktreeLintPrompt(branchName, knowledge.folders);
    try {
      if (onStartWorktreeLint) {
        await onStartWorktreeLint({ branchName, prompt });
      } else {
        onTriggerChatPrompt?.(prompt, { mode: 'prefill', kind: 'coding' });
      }
    } catch (err) {
      onApiError(err);
      setLintError(err instanceof ApiError ? err.message : 'Could not launch worktree lint session.');
    } finally {
      setLintBusy(false);
    }
  }, [lintBusy, vault?.isGitRepo, knowledge.folders, onStartWorktreeLint, onTriggerChatPrompt, onApiError]);

  const lintWorktrees = useMemo(
    () => worktrees.filter((wt) => wt.branch.startsWith('wiki-lint-')),
    [worktrees],
  );

  const filteredTracks = useMemo(() => {
    if (!learning) return [];
    return learning.tracks
      .map((track) => {
        const lessons = track.lessons.filter((lesson) => {
          if (learningFilter === 'due') return lesson.due;
          if (learningFilter === 'unlocked') return lesson.unlocked;
          return true;
        });
        return { ...track, lessons };
      })
      .filter((track) => track.lessons.length > 0);
  }, [learning, learningFilter]);

  if (!knowledgeEnabled) {
    return (
      <div className="knowledge-hub-page" data-testid="knowledge-hub-page">
        <div className="knowledge-hub-disabled-card" data-testid="knowledge-hub-disabled">
          <Icon name="brain" size={28} />
          <h2>Knowledge Hub is turned off</h2>
          <p>
            Enable <strong>Wiki &amp; Learning</strong> in Vault Settings to unlock spaced-repetition
            reviews, curriculum tracks, deterministic feed scouting, and vault health linting.
          </p>
          <button
            type="button"
            className="notes-btn primary"
            onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
          >
            <Icon name="settings" size={14} />
            <span>Open Vault Settings</span>
          </button>
        </div>
      </div>
    );
  }

  const enabledSourceCount = knowledge.sources.filter((s) => s.enabled).length;

  return (
    <div className="knowledge-hub-page" data-testid="knowledge-hub-page">
      <div className="knowledge-hub-container">
        <header className="knowledge-hub-header">
          <div className="knowledge-hub-title-row">
            <div className="knowledge-hub-title-icon">
              <Icon name="brain" size={20} />
            </div>
            <div className="knowledge-hub-title-text">
              <h1>Knowledge Hub</h1>
              <p className="knowledge-hub-subtitle">
                {vault?.name ?? vaultId}
                {learning ? ` · ${learning.asOf}` : ''}
              </p>
            </div>
            <div className="knowledge-hub-header-actions">
              <button
                type="button"
                className="notes-btn small"
                disabled={loadingLearning || loadingHealth}
                onClick={() => {
                  void loadAll();
                  if (latestDigestPath) void loadDigest(latestDigestPath);
                }}
                title="Refresh Knowledge Hub"
              >
                <Icon
                  name="rotate"
                  size={13}
                  className={loadingLearning || loadingHealth ? 'spin' : undefined}
                />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
                title="Configure Wiki & Learning settings"
              >
                <Icon name="settings" size={13} />
                <span>Settings</span>
              </button>
            </div>
          </div>

          <nav
            className="knowledge-hub-tabs"
            role="tablist"
            aria-label="Knowledge Hub sections"
            data-testid="knowledge-hub-tabs"
          >
            {(
              [
                {
                  id: 'today',
                  label: 'Today',
                  badge: learning?.stats.dueCount ? String(learning.stats.dueCount) : null,
                },
                {
                  id: 'learning',
                  label: 'Learning Path',
                  badge: learning ? `${learning.stats.masteredCount}/${learning.stats.totalLessons}` : null,
                },
                {
                  id: 'feeds',
                  label: 'Feeds & Digest',
                  badge: knowledge.sources.length > 0 ? String(enabledSourceCount) : null,
                },
                {
                  id: 'imports',
                  label: 'Imports',
                  badge:
                    vaultActiveImportJob?.status === 'running'
                      ? `${vaultActiveImportJob.processed}/${vaultActiveImportJob.total}`
                      : importQueueCounts &&
                          importQueueCounts.pending + importQueueCounts.approved > 0
                        ? String(importQueueCounts.pending + importQueueCounts.approved)
                        : null,
                },
                {
                  id: 'health',
                  label: 'Health',
                  badge: health
                    ? String(
                        health.stats.unresolvedLinkCount +
                          health.stats.orphanCount +
                          health.stats.staleCount +
                          health.stats.uningestedRawCount,
                      )
                    : null,
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                data-testid={`knowledge-tab-${tab.id}`}
                aria-selected={activeTab === tab.id}
                className={`knowledge-hub-tab${activeTab === tab.id ? ' active' : ''}`}
                onClick={() => {
                  if (activeTab !== tab.id) nativeBridge.haptic('selection');
                  setActiveTab(tab.id);
                }}
              >
                <span>{tab.label}</span>
                {tab.badge !== null && <span className="knowledge-hub-tab-badge">{tab.badge}</span>}
              </button>
            ))}
          </nav>
        </header>

        {/* ======================== TAB 1: TODAY ======================== */}
        {activeTab === 'today' && (
          <div className="knowledge-hub-tab-panel" role="tabpanel" data-testid="knowledge-panel-today">
            {learningError && (
              <div className="error-box" role="alert" data-testid="knowledge-learning-error">
                {learningError}
              </div>
            )}
            {healthError && (
              <div className="error-box" role="alert" data-testid="knowledge-health-error">
                {healthError}
              </div>
            )}

            {/* Compact Wiki & Learning Pulse Card */}
            <section className="knowledge-card knowledge-pulse-card" data-testid="knowledge-pulse-card">
              <div className="knowledge-pulse-grid">
                <div className="knowledge-pulse-metric">
                  <span className="knowledge-pulse-value">{health?.stats.totalNotes ?? '—'}</span>
                  <span className="knowledge-pulse-label">Notes</span>
                </div>
                <div className="knowledge-pulse-metric">
                  <span className="knowledge-pulse-value">
                    {learning
                      ? `${learning.stats.masteredCount}/${learning.stats.totalLessons}`
                      : '—'}
                  </span>
                  <span className="knowledge-pulse-label">Lessons mastered</span>
                </div>
                <div className="knowledge-pulse-metric">
                  <span className="knowledge-pulse-value">{learning?.stats.dueCount ?? '—'}</span>
                  <span className="knowledge-pulse-label">Due reviews</span>
                </div>
                <div className="knowledge-pulse-metric">
                  <span className="knowledge-pulse-value">
                    {health?.stats.uningestedRawCount ?? '—'}
                  </span>
                  <span className="knowledge-pulse-label">Uningested raw</span>
                </div>
                <div className="knowledge-pulse-metric">
                  <span className="knowledge-pulse-value">
                    {health?.stats.unresolvedLinkCount ?? '—'}
                  </span>
                  <span className="knowledge-pulse-label">Broken links</span>
                </div>
              </div>
            </section>

            <div className="knowledge-today-grid">
              {/* Due Spaced-Repetition Reviews */}
              <section className="knowledge-card" data-testid="knowledge-today-due">
                <div className="knowledge-card-head">
                  <h2>Due Reviews</h2>
                  {learning && (
                    <span className="knowledge-pill tone-muted">
                      {learning.dueForReview.length} due
                    </span>
                  )}
                </div>
                {loadingLearning && !learning ? (
                  <div className="knowledge-empty-muted">Loading reviews…</div>
                ) : !learning || learning.dueForReview.length === 0 ? (
                  <div className="knowledge-empty-muted">
                    No spaced-repetition reviews due today.
                  </div>
                ) : (
                  <ul className="knowledge-list">
                    {learning.dueForReview.map((lesson) => {
                      const meta = masteryMeta(lesson.mastery);
                      return (
                        <li key={lesson.path} className="knowledge-list-row">
                          <div className="knowledge-list-main">
                            <button
                              type="button"
                              className="knowledge-note-link"
                              onClick={() => onNavigateNote(lesson.path)}
                            >
                              {lesson.title}
                            </button>
                            <div className="knowledge-list-meta">
                              <span className={`knowledge-mastery-badge level-${meta.level}`}>
                                {meta.badge} {meta.shortLabel}
                              </span>
                              <span>{lesson.trackTitle}</span>
                              {lesson.overdueDays > 0 ? (
                                <span className="knowledge-pill tone-warn">
                                  {lesson.overdueDays}d overdue
                                </span>
                              ) : (
                                <span className="knowledge-pill tone-info">Due today</span>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="notes-btn small primary"
                            data-testid={`knowledge-due-quiz-${lesson.path}`}
                            onClick={() =>
                              onTriggerChatPrompt?.(
                                buildLessonQuizPrompt(lesson.path, lesson.title),
                                { mode: 'prefill', kind: 'pocket' },
                              )
                            }
                          >
                            Quiz
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* Next Unlocked Lesson */}
              <section className="knowledge-card" data-testid="knowledge-today-next">
                <div className="knowledge-card-head">
                  <h2>Next Unlocked Lesson</h2>
                  {learning && (
                    <span className="knowledge-pill tone-muted">
                      {learning.unlockedNext.length} ready
                    </span>
                  )}
                </div>
                {loadingLearning && !learning ? (
                  <div className="knowledge-empty-muted">Loading curriculum…</div>
                ) : !learning || learning.unlockedNext.length === 0 ? (
                  <div className="knowledge-empty-muted">
                    No unlocked lessons queued. Add lessons under <code>{knowledge.folders.curriculum}/</code> or initialize the ML roadmap in Vault Settings.
                  </div>
                ) : (
                  <ul className="knowledge-list">
                    {learning.unlockedNext.slice(0, 4).map((lesson, idx) => {
                      const meta = masteryMeta(lesson.mastery);
                      return (
                        <li
                          key={lesson.path}
                          className={`knowledge-list-row${idx === 0 ? ' is-featured' : ''}`}
                        >
                          <div className="knowledge-list-main">
                            <button
                              type="button"
                              className="knowledge-note-link"
                              onClick={() => onNavigateNote(lesson.path)}
                            >
                              {lesson.title}
                            </button>
                            <div className="knowledge-list-meta">
                              <span className={`knowledge-mastery-badge level-${meta.level}`}>
                                {meta.badge}
                              </span>
                              <span>{lesson.trackTitle}</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            className={`notes-btn small${idx === 0 ? ' primary' : ''}`}
                            data-testid={idx === 0 ? 'knowledge-start-study-btn' : undefined}
                            onClick={() =>
                              onTriggerChatPrompt?.(
                                buildLessonStudyPrompt(lesson.path, lesson.title),
                                { mode: 'prefill', kind: 'pocket' },
                              )
                            }
                          >
                            Start Study Session
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>

            {/* Latest inbox/digest-*.md Preview with Interactive Checkboxes */}
            <section className="knowledge-card" data-testid="knowledge-today-digest">
              <div className="knowledge-card-head">
                <div>
                  <h2>Latest Digest Triage</h2>
                  {digestDoc && (
                    <button
                      type="button"
                      className="knowledge-subtle-link"
                      onClick={() => onNavigateNote(digestDoc.path)}
                    >
                      <code>{digestDoc.path}</code>
                    </button>
                  )}
                </div>
                <div className="knowledge-card-actions">
                  {digestDoc && pendingDigestItems.length === 0 && ingestedDigestItems.length > 0 ? (
                    <span
                      className="knowledge-pill tone-ok"
                      data-testid="knowledge-digest-all-ingested-badge"
                    >
                      All {ingestedDigestItems.length} ingested
                    </span>
                  ) : (
                    <>
                      {digestDoc && pendingDigestItems.length > 0 && !allDigestItemsChecked && (
                        <button
                          type="button"
                          className="notes-btn small"
                          data-testid="knowledge-digest-select-all-btn"
                          disabled={togglingLine !== null || bulkToggling}
                          onClick={() => void handleToggleAllDigestItems(true)}
                        >
                          Select all
                        </button>
                      )}
                      {digestDoc && checkedDigestItems.length > 0 && (
                        <button
                          type="button"
                          className="notes-btn small"
                          data-testid="knowledge-digest-deselect-all-btn"
                          disabled={togglingLine !== null || bulkToggling}
                          onClick={() => void handleToggleAllDigestItems(false)}
                        >
                          Deselect all
                        </button>
                      )}
                      {digestDoc && checkedDigestItems.length > 0 && (
                        <button
                          type="button"
                          className="notes-btn small"
                          data-testid="knowledge-digest-mark-ingested-btn"
                          title="Mark checked items as already ingested to clear them from the triage queue"
                          disabled={togglingLine !== null || bulkToggling}
                          onClick={() => void handleMarkCheckedIngested()}
                        >
                          Mark ingested
                        </button>
                      )}
                      {digestDoc && (
                        <button
                          type="button"
                          className="notes-btn small primary"
                          data-testid="knowledge-ingest-checked-btn"
                          disabled={checkedDigestItems.length === 0 || togglingLine !== null || bulkToggling}
                          onClick={handleIngestChecked}
                        >
                          <Icon name="sparkles" size={13} />
                          <span>Ingest Checked ({checkedDigestItems.length})</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              {digestError && (
                <div className="error-box" role="alert" style={{ marginBottom: 10 }}>
                  {digestError}
                </div>
              )}

              {loadingDigest && !digestDoc ? (
                <div className="knowledge-empty-muted">Loading latest digest…</div>
              ) : !digestDoc ? (
                <div className="knowledge-empty-state">
                  <p>
                    No <code>{knowledge.folders.inbox}/digest-*.md</code> found yet. Run Feed Scout
                    to gather fresh articles and papers into a checkable digest.
                  </p>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => setActiveTab('feeds')}
                  >
                    Go to Feeds &amp; Digest
                  </button>
                </div>
              ) : digestItems.length === 0 ? (
                <div className="knowledge-empty-muted">
                  No <code>- [ ]</code> checklist items found in <code>{digestDoc.path}</code>.
                </div>
              ) : pendingDigestItems.length === 0 ? (
                <div className="knowledge-empty-state" data-testid="knowledge-digest-all-ingested">
                  <p>
                    All {ingestedDigestItems.length}{' '}
                    {ingestedDigestItems.length === 1 ? 'item' : 'items'} from{' '}
                    <code>{digestDoc.path}</code>{' '}
                    {ingestedDigestItems.length === 1 ? 'has' : 'have'} been ingested into{' '}
                    <code>{knowledge.folders.wiki}/</code>.
                  </p>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => setActiveTab('feeds')}
                  >
                    Run Feed Scout
                  </button>
                </div>
              ) : (
                <ul className="knowledge-digest-checklist" data-testid="knowledge-digest-checklist">
                  {pendingDigestItems.map((item) => (
                    <li
                      key={`${digestDoc.path}:${item.line}`}
                      className={`knowledge-digest-item${item.checked ? ' is-checked' : ''}`}
                    >
                      <label className="knowledge-digest-checkbox-label">
                        <input
                          type="checkbox"
                          checked={item.checked}
                          disabled={togglingLine !== null || bulkToggling}
                          data-testid={`digest-checkbox-line-${item.line}`}
                          onChange={() => void handleToggleDigestItem(item.line)}
                        />
                        <span className="knowledge-digest-item-body">
                          <span className="knowledge-digest-item-text">{item.label}</span>
                          {item.section && (
                            <span className="knowledge-pill tone-muted">{item.section}</span>
                          )}
                        </span>
                      </label>
                      {item.url && (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="knowledge-external-link"
                          title={item.url}
                          aria-label={`Open ${item.label}`}
                        >
                          <Icon name="external-link" size={13} />
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {digestDoc && ingestedDigestItems.length > 0 && (
                <details
                  className="knowledge-digest-ingested-drawer"
                  data-testid="knowledge-digest-ingested-drawer"
                >
                  <summary className="knowledge-digest-ingested-summary">
                    Already ingested ({ingestedDigestItems.length})
                  </summary>
                  <ul className="knowledge-digest-checklist knowledge-digest-ingested-list">
                    {ingestedDigestItems.map((item) => (
                      <li
                        key={`${digestDoc.path}:ingested:${item.line}`}
                        className="knowledge-digest-item is-ingested"
                      >
                        <span className="knowledge-digest-item-body">
                          <span className="knowledge-digest-item-text">{item.label}</span>
                          {item.ingestedAt && (
                            <span className="knowledge-pill tone-ok">
                              Ingested {item.ingestedAt}
                            </span>
                          )}
                        </span>
                        {item.url && (
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="knowledge-external-link"
                            title={item.url}
                            aria-label={`Open ${item.label}`}
                          >
                            <Icon name="external-link" size={13} />
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          </div>
        )}

        {/* ======================== TAB 2: LEARNING PATH ======================== */}
        {activeTab === 'learning' && (
          <div className="knowledge-hub-tab-panel" role="tabpanel" data-testid="knowledge-panel-learning">
            <div className="knowledge-toolbar-row">
              <div className="knowledge-filter-pills" role="group" aria-label="Filter lessons">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'due', label: 'Due' },
                    { id: 'unlocked', label: 'Unlocked' },
                  ] as const
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    data-testid={`learning-filter-${pill.id}`}
                    className={`knowledge-filter-pill${learningFilter === pill.id ? ' active' : ''}`}
                    aria-pressed={learningFilter === pill.id}
                    onClick={() => setLearningFilter(pill.id)}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
              {learning && (
                <span className="knowledge-toolbar-summary">
                  {learning.stats.masteredCount} mastered · {learning.stats.inProgressCount} in
                  progress · {learning.stats.unseenCount} unseen
                </span>
              )}
            </div>

            {learningError && (
              <div className="error-box" role="alert">
                {learningError}
              </div>
            )}

            {loadingLearning && !learning ? (
              <div className="knowledge-empty-muted">Loading learning tracks…</div>
            ) : !learning || learning.tracks.length === 0 ? (
              <div className="knowledge-card knowledge-empty-state">
                <p>
                  No curriculum lessons indexed yet. Initialize the starter ML Engineering roadmap in
                  Vault Settings or add notes with <code>type: lesson</code> frontmatter.
                </p>
                <button
                  type="button"
                  className="notes-btn small primary"
                  onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
                >
                  Open Vault Settings
                </button>
              </div>
            ) : filteredTracks.length === 0 ? (
              <div className="knowledge-card knowledge-empty-state">
                <p>No lessons match the &ldquo;{learningFilter}&rdquo; filter.</p>
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => setLearningFilter('all')}
                >
                  Show all lessons
                </button>
              </div>
            ) : (
              <div className="knowledge-tracks-list" data-testid="knowledge-tracks-list">
                {filteredTracks.map((track) => {
                  const pct =
                    track.total > 0 ? Math.round((track.masteredCount / track.total) * 100) : 0;
                  return (
                    <section key={track.track} className="knowledge-card knowledge-track-card">
                      <div className="knowledge-track-head">
                        <div>
                          <h2>{track.trackTitle}</h2>
                          <span className="knowledge-track-meta">
                            {track.masteredCount} / {track.total} mastered
                            {track.inProgressCount > 0 ? ` · ${track.inProgressCount} in progress` : ''}
                          </span>
                        </div>
                        <span className="knowledge-track-pct">{pct}%</span>
                      </div>
                      <div
                        className="vault-settings-progress-track"
                        role="progressbar"
                        aria-valuenow={pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${track.trackTitle} completion`}
                      >
                        <div className="vault-settings-progress-fill" style={{ width: `${pct}%` }} />
                      </div>

                      <ul className="knowledge-lesson-list">
                        {track.lessons.map((lesson) => {
                          const meta = masteryMeta(lesson.mastery);
                          const unmetPrereqs = lesson.prereqs.filter((p) => !p.met);
                          return (
                            <li
                              key={lesson.path}
                              className={`knowledge-lesson-row${lesson.unlocked ? '' : ' is-locked'}`}
                              data-testid={`learning-lesson-${lesson.path}`}
                            >
                              <div className="knowledge-lesson-main">
                                <div className="knowledge-lesson-title-line">
                                  {lesson.order !== null && (
                                    <span className="knowledge-lesson-order">
                                      {String(lesson.order).padStart(2, '0')}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className="knowledge-note-link"
                                    onClick={() => onNavigateNote(lesson.path)}
                                  >
                                    {lesson.title}
                                  </button>
                                  <span className={`knowledge-mastery-badge level-${meta.level}`}>
                                    {meta.badge}
                                  </span>
                                  {lesson.unlocked ? (
                                    <span className="knowledge-pill tone-ok">Unlocked</span>
                                  ) : (
                                    <span className="knowledge-pill tone-muted">Locked</span>
                                  )}
                                  {lesson.due && (
                                    <span className="knowledge-pill tone-warn">
                                      {lesson.overdueDays > 0 ? `${lesson.overdueDays}d overdue` : 'Due'}
                                    </span>
                                  )}
                                </div>
                                {unmetPrereqs.length > 0 && (
                                  <div className="knowledge-lesson-prereqs">
                                    <span>Needs:</span>
                                    {unmetPrereqs.map((prereq) => {
                                      const ind = prereqIndicator(prereq);
                                      return prereq.resolvedPath ? (
                                        <button
                                          key={prereq.target}
                                          type="button"
                                          className={`knowledge-prereq-chip tone-${ind.tone}`}
                                          onClick={() => onNavigateNote(prereq.resolvedPath!)}
                                        >
                                          <span aria-hidden="true">{ind.symbol}</span>
                                          <span>{prereq.title}</span>
                                        </button>
                                      ) : (
                                        <span
                                          key={prereq.target}
                                          className="knowledge-prereq-chip tone-unseen"
                                        >
                                          <span aria-hidden="true">{ind.symbol}</span>
                                          <span>{prereq.title}</span>
                                        </span>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>

                              <div className="knowledge-lesson-actions">
                                <button
                                  type="button"
                                  className="notes-btn small"
                                  onClick={() => onNavigateNote(lesson.path)}
                                >
                                  Start Lesson
                                </button>
                                <button
                                  type="button"
                                  className="notes-btn small primary"
                                  onClick={() =>
                                    onTriggerChatPrompt?.(
                                      buildLessonQuizPrompt(lesson.path, lesson.title),
                                      { mode: 'prefill', kind: 'pocket' },
                                    )
                                  }
                                >
                                  Quiz
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ======================== TAB 3: FEEDS & DIGEST ======================== */}
        {activeTab === 'feeds' && (
          <div className="knowledge-hub-tab-panel" role="tabpanel" data-testid="knowledge-panel-feeds">
            <section className="knowledge-card">
              <div className="knowledge-card-head">
                <div>
                  <h2>Configured Feed Sources</h2>
                  <p className="knowledge-card-sub">
                    {enabledSourceCount} of {knowledge.sources.length} enabled · deterministic
                    SSRF-safe fetchers
                  </p>
                </div>
                <div className="knowledge-card-actions">
                  <button
                    type="button"
                    className="notes-btn small primary"
                    data-testid="knowledge-run-scout-btn"
                    disabled={runningScout}
                    onClick={() => void handleRunScoutNow()}
                  >
                    <Icon name="rotate" size={13} className={runningScout ? 'spin' : undefined} />
                    <span>{runningScout ? 'Scouting…' : 'Run Scout Now'}</span>
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => onNavigateNote(VAULT_SETTINGS_VIRTUAL_PATH)}
                  >
                    Manage Sources
                  </button>
                </div>
              </div>

              {scoutError && (
                <div className="error-box" role="alert" style={{ marginBottom: 12 }}>
                  {scoutError}
                </div>
              )}
              {scoutNotice && (
                <div className="vault-settings-notice" role="status" style={{ marginBottom: 12 }}>
                  {scoutNotice}
                </div>
              )}

              {knowledge.sources.length === 0 ? (
                <div className="knowledge-empty-muted">
                  No feed sources configured yet. Add RSS, HF Daily Papers, arXiv, or Hacker News
                  sources in Vault Settings → Wiki &amp; Learning.
                </div>
              ) : (
                <ul className="knowledge-list" data-testid="knowledge-sources-list">
                  {knowledge.sources.map((src) => (
                    <li
                      key={src.id}
                      className={`knowledge-list-row${src.enabled ? '' : ' is-muted'}`}
                    >
                      <div className="knowledge-list-main">
                        <div className="knowledge-source-title-line">
                          <strong>{src.name}</strong>
                          <span className="knowledge-pill tone-muted">
                            {SOURCE_KIND_LABELS[src.kind] ?? src.kind}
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
                          {!src.enabled && <span className="knowledge-pill tone-muted">Paused</span>}
                        </div>
                        <div className="knowledge-source-query">
                          <code>{src.urlOrQuery}</code>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {scoutResult && (
              <section className="knowledge-card" data-testid="knowledge-scout-results">
                <div className="knowledge-card-head">
                  <div>
                    <h2>Last Scout Run</h2>
                    <p className="knowledge-card-sub">
                      {formatShortTimestamp(scoutResult.fetchedAt)} · {scoutResult.sourcesChecked}{' '}
                      sources checked · {scoutResult.items.length} new · {scoutResult.dedupedCount}{' '}
                      deduped ·{' '}
                      {scoutResult.markedSeen
                        ? 'marked seen'
                        : 'not yet marked seen — save digest to record'}
                    </p>
                  </div>
                  {scoutResult.items.length > 0 && (
                    <button
                      type="button"
                      className="notes-btn small primary"
                      data-testid="knowledge-write-digest-btn"
                      disabled={writingDigest}
                      onClick={() => void handleSaveScoutDigest()}
                    >
                      <Icon name="file" size={13} />
                      <span>{writingDigest ? 'Saving…' : 'Save Digest to inbox/'}</span>
                    </button>
                  )}
                </div>

                {scoutResult.errors.length > 0 && (
                  <div className="knowledge-scout-errors" role="alert" data-testid="knowledge-scout-errors">
                    <strong>Source errors ({scoutResult.errors.length})</strong>
                    <ul>
                      {scoutResult.errors.map((errItem) => (
                        <li key={errItem.sourceId}>
                          <code>{errItem.sourceName ?? errItem.sourceId}</code>: {errItem.error}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {scoutResult.items.length === 0 ? (
                  <div className="knowledge-empty-muted">No new unseen items in this fetch.</div>
                ) : (
                  <ul className="knowledge-list">
                    {scoutResult.items.map((item) => (
                      <li key={`${item.sourceId}:${item.itemKey}`} className="knowledge-list-row">
                        <div className="knowledge-list-main">
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="knowledge-note-link"
                          >
                            {item.title}
                          </a>
                          <div className="knowledge-list-meta">
                            <span>{item.sourceName}</span>
                            <span
                              className={`knowledge-pill ${item.tier === 'vip' ? 'tone-info' : 'tone-muted'}`}
                            >
                              {item.tier === 'vip' ? 'VIP' : 'Triage'}
                            </span>
                            <span
                              className={`knowledge-pill ${item.authority === 'primary' ? 'tone-ok' : 'tone-warn'}`}
                            >
                              {item.authority === 'primary' ? 'Primary' : 'Commentary'}
                            </span>
                          </div>
                          {item.summary && (
                            <p className="knowledge-feed-summary">{item.summary}</p>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            <section className="knowledge-card" data-testid="knowledge-recent-digests">
              <div className="knowledge-card-head">
                <h2>Recent Digest Files</h2>
                <span className="knowledge-pill tone-muted">{digestEntries.length}</span>
              </div>
              {digestEntries.length === 0 ? (
                <div className="knowledge-empty-muted">
                  No digest files in <code>{knowledge.folders.inbox}/</code> yet.
                </div>
              ) : (
                <ul className="knowledge-list">
                  {digestEntries.slice(0, 10).map((entry) => (
                    <li key={entry.path} className="knowledge-list-row">
                      <button
                        type="button"
                        className="knowledge-note-link"
                        onClick={() => onNavigateNote(entry.path)}
                      >
                        <code>{entry.path}</code>
                      </button>
                      <span className="knowledge-list-meta">
                        {formatShortTimestamp(entry.mtimeMs)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}

        {/* ======================== TAB 4: IMPORTS & TRIAGE ======================== */}
        {activeTab === 'imports' && (
          <VaultImportTriageView
            vaultId={vaultId}
            vaultConfig={vaultConfig}
            refreshNonce={refreshNonce}
            onVaultConfigUpdated={onVaultConfigUpdated}
            onNavigateNote={onNavigateNote}
            onRefreshTree={onRefreshTree}
            onTriggerChatPrompt={onTriggerChatPrompt}
            onApiError={onApiError}
            onQueueCountsChange={setImportQueueCounts}
            activeJob={vaultActiveImportJob}
            onActiveJobChange={setActiveImportJob}
            initialData={initialImportData}
            initialJob={initialImportJob}
          />
        )}

        {/* ======================== TAB 5: HEALTH ======================== */}
        {activeTab === 'health' && (
          <div className="knowledge-hub-tab-panel" role="tabpanel" data-testid="knowledge-panel-health">
            {healthError && (
              <div className="error-box" role="alert">
                {healthError}
              </div>
            )}
            {lintError && (
              <div className="error-box" role="alert">
                {lintError}
              </div>
            )}

            <section className="knowledge-card knowledge-health-hero">
              <div className="knowledge-card-head">
                <div>
                  <h2>Wiki Health &amp; Lint</h2>
                  <p className="knowledge-card-sub">
                    Stale threshold: &gt; {health?.staleDays ?? knowledge.staleDays} days
                    {health ? ` · ${health.stats.totalNotes} notes · ${health.stats.totalLinks} links` : ''}
                  </p>
                </div>
                <div className="knowledge-card-actions">
                  <button
                    type="button"
                    className="notes-btn small primary"
                    data-testid="knowledge-run-worktree-lint-btn"
                    disabled={lintBusy || !vault?.isGitRepo}
                    title={
                      vault?.isGitRepo
                        ? 'Create .worktrees/wiki-lint-<date> and open a coding-agent lint session'
                        : 'Initialize git in this vault to run AI wiki lint in an isolated worktree.'
                    }
                    onClick={() => void handleRunWorktreeLint()}
                  >
                    <Icon name="branch" size={13} />
                    <span>{lintBusy ? 'Preparing worktree…' : 'Run AI Lint in Worktree'}</span>
                  </button>
                </div>
              </div>

              {!vault?.isGitRepo && (
                <p
                  className="knowledge-card-sub"
                  data-testid="knowledge-worktree-lint-git-required"
                  style={{ marginTop: 6 }}
                >
                  Worktree lint requires a git-backed vault so proposed edits can be reviewed in a
                  diff dialog before merging.
                </p>
              )}

              {lintWorktrees.length > 0 && (
                <div className="knowledge-lint-worktrees" data-testid="knowledge-lint-worktrees">
                  <span>Active lint worktrees:</span>
                  {lintWorktrees.map((wt) => (
                    <div key={wt.branch} className="knowledge-lint-wt-chip">
                      <code>{wt.branch}</code>
                      {onOpenWorktreeMerge && (
                        <button
                          type="button"
                          className="notes-btn small primary"
                          data-testid={`knowledge-review-merge-${wt.branch}`}
                          onClick={() => onOpenWorktreeMerge(wt.branch)}
                        >
                          Review &amp; merge diff…
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {health && (
                <div className="knowledge-pulse-grid" style={{ marginTop: 12 }}>
                  <div className="knowledge-pulse-metric">
                    <span className="knowledge-pulse-value">{health.stats.unresolvedLinkCount}</span>
                    <span className="knowledge-pulse-label">Broken links</span>
                  </div>
                  <div className="knowledge-pulse-metric">
                    <span className="knowledge-pulse-value">{health.stats.orphanCount}</span>
                    <span className="knowledge-pulse-label">Orphans</span>
                  </div>
                  <div className="knowledge-pulse-metric">
                    <span className="knowledge-pulse-value">{health.stats.staleCount}</span>
                    <span className="knowledge-pulse-label">Stale pages</span>
                  </div>
                  <div className="knowledge-pulse-metric">
                    <span className="knowledge-pulse-value">{health.stats.uningestedRawCount}</span>
                    <span className="knowledge-pulse-label">Uningested raw</span>
                  </div>
                </div>
              )}
            </section>

            {loadingHealth && !health ? (
              <div className="knowledge-empty-muted">Computing vault health…</div>
            ) : health ? (
              <div className="knowledge-health-grid">
                {/* Uningested Raw Files */}
                <section className="knowledge-card" data-testid="knowledge-health-uningested">
                  <div className="knowledge-card-head">
                    <h2>Uningested Raw Files</h2>
                    <span className="knowledge-pill tone-muted">{health.stats.uningestedRawCount}</span>
                  </div>
                  {health.uningestedRaw.length === 0 ? (
                    <div className="knowledge-empty-muted">All clipped raw sources have been ingested.</div>
                  ) : (
                    <ul className="knowledge-list">
                      {health.uningestedRaw.map((raw) => (
                        <li key={raw.path} className="knowledge-list-row">
                          <div className="knowledge-list-main">
                            <button
                              type="button"
                              className="knowledge-note-link"
                              onClick={() => onNavigateNote(raw.path)}
                            >
                              {raw.title}
                            </button>
                            <div className="knowledge-list-meta">
                              <code>{raw.path}</code>
                              {raw.sourceTier && (
                                <span className="knowledge-pill tone-muted">{raw.sourceTier}</span>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="notes-btn small primary"
                            data-testid={`knowledge-ingest-raw-${raw.path}`}
                            onClick={() =>
                              onTriggerChatPrompt?.(
                                buildIngestRawFilePrompt(raw.path, knowledge.folders),
                                { mode: 'prefill', kind: 'pocket' },
                              )
                            }
                          >
                            Ingest
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* Broken Wikilinks */}
                <section className="knowledge-card" data-testid="knowledge-health-broken-links">
                  <div className="knowledge-card-head">
                    <h2>Broken [[wikilinks]]</h2>
                    <span className="knowledge-pill tone-muted">{health.stats.unresolvedLinkCount}</span>
                  </div>
                  {health.unresolvedLinks.length === 0 ? (
                    <div className="knowledge-empty-muted">No broken wikilinks detected.</div>
                  ) : (
                    <ul className="knowledge-list">
                      {health.unresolvedLinks.map((item) => (
                        <li key={item.target} className="knowledge-list-row">
                          <div className="knowledge-list-main">
                            <div className="knowledge-source-title-line">
                              <code>[[{item.target}]]</code>
                              <span className="knowledge-pill tone-warn">{item.count}×</span>
                            </div>
                            <div className="knowledge-list-meta">
                              {item.sources.slice(0, 4).map((srcPath) => (
                                <button
                                  key={srcPath}
                                  type="button"
                                  className="knowledge-subtle-link"
                                  onClick={() => onNavigateNote(srcPath)}
                                >
                                  {srcPath}
                                </button>
                              ))}
                              {item.sources.length > 4 && (
                                <span>+{item.sources.length - 4} more</span>
                              )}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* Orphan Pages */}
                <section className="knowledge-card" data-testid="knowledge-health-orphans">
                  <div className="knowledge-card-head">
                    <h2>Orphan Pages</h2>
                    <span className="knowledge-pill tone-muted">{health.stats.orphanCount}</span>
                  </div>
                  {health.orphans.length === 0 ? (
                    <div className="knowledge-empty-muted">No orphan notes found.</div>
                  ) : (
                    <ul className="knowledge-list">
                      {health.orphans.map((orphan) => (
                        <li key={orphan.path} className="knowledge-list-row">
                          <div className="knowledge-list-main">
                            <button
                              type="button"
                              className="knowledge-note-link"
                              onClick={() => onNavigateNote(orphan.path)}
                            >
                              {orphan.title}
                            </button>
                            <div className="knowledge-list-meta">
                              <code>{orphan.path}</code>
                              <span>{orphan.outboundCount} outbound links</span>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* Stale Pages */}
                <section className="knowledge-card" data-testid="knowledge-health-stale">
                  <div className="knowledge-card-head">
                    <h2>Stale Pages (&gt; {health.staleDays}d)</h2>
                    <span className="knowledge-pill tone-muted">{health.stats.staleCount}</span>
                  </div>
                  {health.staleNotes.length === 0 ? (
                    <div className="knowledge-empty-muted">No stale pages beyond {health.staleDays} days.</div>
                  ) : (
                    <ul className="knowledge-list">
                      {health.staleNotes.map((stale) => (
                        <li key={stale.path} className="knowledge-list-row">
                          <div className="knowledge-list-main">
                            <button
                              type="button"
                              className="knowledge-note-link"
                              onClick={() => onNavigateNote(stale.path)}
                            >
                              {stale.title}
                            </button>
                            <div className="knowledge-list-meta">
                              <code>{stale.path}</code>
                              <span className="knowledge-pill tone-warn">{stale.ageDays}d old</span>
                              <span>
                                {stale.basis === 'last_verified'
                                  ? `verified ${stale.lastVerified ?? ''}`
                                  : 'by mtime'}
                              </span>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

export default KnowledgeHubView;
