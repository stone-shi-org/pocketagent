import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_VAULT_KNOWLEDGE_FOLDERS,
  formatLocalIsoDate,
  isValidIsoDate,
  type DocFileEntry,
  type LearningNoteContext,
  type NoteMasteryLevel,
  type UpdateNoteMasteryResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  buildLessonQuizPrompt,
  buildMicroLabPrompt,
  findLinkedLabScripts,
  MASTERY_LEVELS,
  masteryMeta,
  prereqIndicator,
  suggestedNextReviewDate,
} from '../notes/knowledge-helpers.js';
import { useVisualViewportInset } from './annotations/useVisualViewportInset.js';
import { Icon } from './Icon.js';

export interface VaultStudyPanelProps {
  variant: 'docked' | 'sheet';
  /** When docked inside a tabbed right-side dock, omit the redundant top title. */
  inTabbedDock?: boolean;
  vaultId: string;
  notePath: string;
  noteTitle: string;
  noteVersion: string | null;
  noteContent?: string;
  entries: readonly DocFileEntry[];
  labsFolder?: string;
  noteContext: LearningNoteContext | null;
  loading?: boolean;
  annotationsCount: number;
  /** PA-332: True when the open note has unsaved edits in the editor buffer. */
  hasUnsavedEdits?: boolean;
  /** PA-332: True when the open note currently has an unresolved save conflict. */
  hasNoteConflict?: boolean;
  /**
   * PA-332: Flushes/saves any dirty editor draft before `PATCH /learning/mastery`
   * runs, returning the freshly committed `version` so mastery updates never
   * overwrite or discard unsaved typing.
   */
  onEnsureSavedBeforeMastery?: () => Promise<
    { ok: true; version: string | null } | { ok: false; reason: string }
  >;
  onMasteryUpdated?: (res: UpdateNoteMasteryResponse) => Promise<void> | void;
  /** Returns `false` if reload was refused (e.g. unsaved edits in the buffer). */
  onReloadNote?: () => Promise<boolean | void> | boolean | void;
  onRefreshLearning?: () => Promise<void> | void;
  onNavigateNote: (targetPath: string) => void;
  onOpenAnnotations?: () => void;
  onTriggerChatPrompt: (prompt: string) => void;
  onClose: () => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Lazily loaded Study inspector panel
 * rendered either inside `NotesRightDock` (`variant="docked"`) on desktop or as
 * a mobile bottom sheet (`variant="sheet"`) on phone.
 */
export function VaultStudyPanel({
  variant,
  inTabbedDock = false,
  vaultId,
  notePath,
  noteTitle,
  noteVersion,
  noteContent,
  entries,
  labsFolder = DEFAULT_VAULT_KNOWLEDGE_FOLDERS.labs,
  noteContext,
  loading = false,
  annotationsCount,
  hasUnsavedEdits = false,
  hasNoteConflict = false,
  onEnsureSavedBeforeMastery,
  onMasteryUpdated,
  onReloadNote,
  onRefreshLearning,
  onNavigateNote,
  onOpenAnnotations,
  onTriggerChatPrompt,
  onClose,
  onApiError,
}: VaultStudyPanelProps): JSX.Element {
  const api = useHostApi();
  useVisualViewportInset(variant === 'sheet');

  const [savingLevel, setSavingLevel] = useState<NoteMasteryLevel | null>(null);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [nextReviewDraft, setNextReviewDraft] = useState<string>(noteContext?.nextReview ?? '');
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [pendingRetryLevel, setPendingRetryLevel] = useState<NoteMasteryLevel | null>(null);
  const [reloadingConflict, setReloadingConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setNextReviewDraft(noteContext?.nextReview ?? '');
  }, [notePath, noteContext?.nextReview]);

  useEffect(() => {
    setConflictMessage(null);
    setPendingRetryLevel(null);
    setError(null);
    setNotice(null);
  }, [notePath]);

  useEffect(() => {
    if (variant !== 'sheet') return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [variant, onClose]);

  const linkedLabs = useMemo(
    () => findLinkedLabScripts(entries, labsFolder, notePath, noteContent),
    [entries, labsFolder, notePath, noteContent],
  );

  const currentMastery: NoteMasteryLevel | null = noteContext?.mastery ?? null;
  const currentMeta = currentMastery !== null ? masteryMeta(currentMastery) : null;

  const prepareBeforeMasteryWrite = useCallback(async (): Promise<
    { ok: true; version: string | null } | { ok: false; reason: string }
  > => {
    if (hasNoteConflict) {
      return {
        ok: false,
        reason: 'Resolve the save conflict on this note before updating mastery.',
      };
    }
    if (onEnsureSavedBeforeMastery) {
      return onEnsureSavedBeforeMastery();
    }
    if (hasUnsavedEdits) {
      return {
        ok: false,
        reason: 'Save your unsaved edits before updating mastery.',
      };
    }
    return { ok: true, version: noteVersion };
  }, [hasNoteConflict, hasUnsavedEdits, onEnsureSavedBeforeMastery, noteVersion]);

  const applyMastery = useCallback(
    async (
      level: NoteMasteryLevel,
      opts?: { customNextReview?: string | null; skipBaseVersion?: boolean },
    ): Promise<void> => {
      if (savingLevel !== null || savingSchedule) return;
      setSavingLevel(level);
      setError(null);
      setNotice(null);
      setConflictMessage(null);
      const todayIso = formatLocalIsoDate();
      const nextReview =
        opts?.customNextReview !== undefined
          ? opts.customNextReview
          : level === 0
            ? null
            : suggestedNextReviewDate(level, todayIso);
      try {
        const prep = await prepareBeforeMasteryWrite();
        if (!prep.ok) {
          setError(prep.reason);
          return;
        }
        const effectiveVersion = prep.version ?? noteVersion;
        const res = await api.updateNoteMastery(vaultId, {
          path: notePath,
          mastery: level,
          lastReviewed: todayIso,
          nextReview,
          ...(!opts?.skipBaseVersion && effectiveVersion ? { baseVersion: effectiveVersion } : {}),
        });
        setPendingRetryLevel(null);
        setNextReviewDraft(res.nextReview ?? '');
        setNotice(`Mastery saved as ${masteryMeta(res.mastery).badge} (${masteryMeta(res.mastery).label}).`);
        await onMasteryUpdated?.(res);
        await onRefreshLearning?.();
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || err.code === 'version_conflict')) {
          setConflictMessage(
            err.message ||
              'This note changed on disk since it was opened. Reload the latest version before updating mastery.',
          );
          setPendingRetryLevel(level);
        } else {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not update mastery.');
        }
      } finally {
        setSavingLevel(null);
      }
    },
    [
      api,
      vaultId,
      notePath,
      noteVersion,
      savingLevel,
      savingSchedule,
      prepareBeforeMasteryWrite,
      onMasteryUpdated,
      onRefreshLearning,
      onApiError,
    ],
  );

  const handleSaveNextReview = useCallback(async (): Promise<void> => {
    if (savingSchedule || savingLevel !== null) return;
    const trimmed = nextReviewDraft.trim();
    if (trimmed && !isValidIsoDate(trimmed)) {
      setError('Next review date must be a valid YYYY-MM-DD calendar date.');
      return;
    }
    setSavingSchedule(true);
    setError(null);
    setNotice(null);
    setConflictMessage(null);
    try {
      const prep = await prepareBeforeMasteryWrite();
      if (!prep.ok) {
        setError(prep.reason);
        return;
      }
      const effectiveVersion = prep.version ?? noteVersion;
      const level: NoteMasteryLevel = currentMastery ?? 1;
      const res = await api.updateNoteMastery(vaultId, {
        path: notePath,
        mastery: level,
        nextReview: trimmed || null,
        ...(effectiveVersion ? { baseVersion: effectiveVersion } : {}),
      });
      setNextReviewDraft(res.nextReview ?? '');
      setNotice(res.nextReview ? `Next review scheduled for ${res.nextReview}.` : 'Next review date cleared.');
      await onMasteryUpdated?.(res);
      await onRefreshLearning?.();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'version_conflict')) {
        setConflictMessage(
          err.message ||
            'This note changed on disk since it was opened. Reload the latest version before saving.',
        );
      } else {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not update review schedule.');
      }
    } finally {
      setSavingSchedule(false);
    }
  }, [
    api,
    vaultId,
    notePath,
    noteVersion,
    currentMastery,
    nextReviewDraft,
    savingSchedule,
    savingLevel,
    prepareBeforeMasteryWrite,
    onMasteryUpdated,
    onRefreshLearning,
    onApiError,
  ]);

  const handleReloadAfterConflict = useCallback(async (): Promise<void> => {
    if (reloadingConflict) return;
    if (hasUnsavedEdits) {
      setError(
        'This note has unsaved edits. Save or resolve them in the editor before reloading from disk.',
      );
      return;
    }
    setReloadingConflict(true);
    setError(null);
    try {
      const reloaded = await onReloadNote?.();
      if (reloaded === false) {
        setError(
          'This note has unsaved edits. Save or resolve them in the editor before reloading from disk.',
        );
        return;
      }
      await onRefreshLearning?.();
      setConflictMessage(null);
      setNotice(
        pendingRetryLevel !== null
          ? `Reloaded latest note. Click L${pendingRetryLevel} again to apply mastery.`
          : 'Reloaded latest note from disk.',
      );
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not reload note.');
    } finally {
      setReloadingConflict(false);
    }
  }, [
    reloadingConflict,
    hasUnsavedEdits,
    onReloadNote,
    onRefreshLearning,
    pendingRetryLevel,
    onApiError,
  ]);

  const prereqs = noteContext?.prereqs ?? [];
  const referencedLessons = noteContext?.referencedLessons ?? [];
  const prereqPaths = new Set(prereqs.map((p) => p.resolvedPath).filter((p): p is string => Boolean(p)));
  const bridgeLessons = referencedLessons.filter(
    (ref) => !ref.resolvedPath || !prereqPaths.has(ref.resolvedPath),
  );
  const dependentLessons = noteContext?.dependentLessons ?? [];
  const primaryLab = linkedLabs[0] ?? null;

  const content = (
    <div className="study-panel-content" data-testid="vault-study-panel">
      {(!inTabbedDock || variant === 'sheet') && (
        <div className="study-panel-header">
          <div className="study-panel-title">
            <Icon name="brain" size={15} />
            <span>Study</span>
          </div>
          <button
            type="button"
            className="round-btn plain"
            onClick={onClose}
            aria-label="Close Study panel"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}

      <div className="study-panel-body">
        {loading && !noteContext && (
          <div className="study-panel-muted">Loading learning metadata…</div>
        )}

        {conflictMessage && (
          <div
            className="study-panel-conflict"
            role="alert"
            data-testid="study-mastery-conflict"
          >
            <div className="study-panel-conflict-head">
              <Icon name="alert-triangle" size={14} />
              <strong>Note modified on disk (409 conflict)</strong>
            </div>
            <p>{conflictMessage}</p>
            <div className="study-panel-conflict-actions">
              <button
                type="button"
                className="notes-btn small primary"
                data-testid="study-conflict-reload-btn"
                disabled={reloadingConflict}
                onClick={() => void handleReloadAfterConflict()}
              >
                {reloadingConflict ? 'Reloading…' : 'Reload latest'}
              </button>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => {
                  setConflictMessage(null);
                  setPendingRetryLevel(null);
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="error-box" role="alert" data-testid="study-panel-error">
            {error}
          </div>
        )}
        {notice && !error && !conflictMessage && (
          <div className="vault-settings-notice" role="status" data-testid="study-panel-notice">
            {notice}
          </div>
        )}

        {/* Quick Mastery Picker ([1][2][3][4]) */}
        <section className="study-panel-section">
          <div className="study-panel-section-head">
            <h3>Mastery</h3>
            {currentMeta ? (
              <span
                className={`knowledge-mastery-badge level-${currentMeta.level}`}
                data-testid="study-current-mastery"
              >
                {currentMeta.badge} · {currentMeta.label}
              </span>
            ) : (
              <span className="knowledge-pill tone-muted" data-testid="study-current-mastery">
                Not tracked
              </span>
            )}
          </div>

          <div
            className="study-mastery-picker"
            role="group"
            aria-label="Set mastery level"
            data-testid="study-mastery-picker"
          >
            {MASTERY_LEVELS.filter((m) => m.level >= 1).map((meta) => {
              const active = currentMastery === meta.level;
              const busy = savingLevel === meta.level;
              return (
                <button
                  key={meta.level}
                  type="button"
                  data-testid={`study-mastery-btn-${meta.level}`}
                  className={`study-mastery-btn level-${meta.level}${active ? ' active' : ''}`}
                  aria-pressed={active}
                  disabled={savingLevel !== null || savingSchedule}
                  onClick={() => void applyMastery(meta.level)}
                  title={`${meta.badge}: ${meta.label} (+${meta.defaultIntervalDays}d review)`}
                >
                  <span className="study-mastery-num">{busy ? '…' : meta.level}</span>
                  <span className="study-mastery-short">{meta.shortLabel}</span>
                </button>
              );
            })}
          </div>
          {currentMastery !== null && currentMastery > 0 && (
            <button
              type="button"
              className="notes-link-btn study-reset-mastery-btn"
              disabled={savingLevel !== null || savingSchedule}
              onClick={() => void applyMastery(0)}
            >
              Reset to L0 Unseen
            </button>
          )}
        </section>

        {/* Review Schedule */}
        <section className="study-panel-section" data-testid="study-review-section">
          <div className="study-panel-section-head">
            <h3>Spaced Repetition</h3>
            {noteContext?.due && (
              <span className="knowledge-pill tone-warn">
                {noteContext.overdueDays > 0 ? `${noteContext.overdueDays}d overdue` : 'Due today'}
              </span>
            )}
          </div>
          <dl className="study-meta-list">
            <div className="study-meta-row">
              <dt>Last reviewed</dt>
              <dd>{noteContext?.lastReviewed ?? 'Never'}</dd>
            </div>
            <div className="study-meta-row">
              <dt>Next review</dt>
              <dd data-testid="study-next-review-value">
                {noteContext?.nextReview ?? 'Not scheduled'}
              </dd>
            </div>
          </dl>
          <div className="study-schedule-edit">
            <input
              type="date"
              className="settings-input study-date-input"
              aria-label="Next review date"
              data-testid="study-next-review-input"
              value={nextReviewDraft}
              disabled={savingSchedule || savingLevel !== null}
              onChange={(e) => setNextReviewDraft(e.target.value)}
            />
            <button
              type="button"
              className="notes-btn small"
              disabled={
                savingSchedule ||
                savingLevel !== null ||
                nextReviewDraft.trim() === (noteContext?.nextReview ?? '')
              }
              onClick={() => void handleSaveNextReview()}
            >
              {savingSchedule ? 'Saving…' : 'Set'}
            </button>
          </div>
        </section>

        {/* Actions: Quiz Me / Run Micro-Lab */}
        <section className="study-panel-section">
          <div className="study-primary-actions">
            <button
              type="button"
              className="notes-btn small primary"
              data-testid="study-quiz-me-btn"
              onClick={() => onTriggerChatPrompt(buildLessonQuizPrompt(notePath, noteTitle))}
            >
              <Icon name="sparkles" size={13} />
              <span>Quiz Me</span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              data-testid="study-run-lab-btn"
              onClick={() => onTriggerChatPrompt(buildMicroLabPrompt(notePath, primaryLab?.path))}
            >
              <Icon name="terminal" size={13} />
              <span>Run Micro-Lab</span>
            </button>
          </div>
        </section>

        {/* Open-Note Annotations Count */}
        <section className="study-panel-section" data-testid="study-annotations-summary">
          <div className="study-panel-section-head">
            <h3>Note Annotations</h3>
            <span className="knowledge-pill tone-muted">{annotationsCount}</span>
          </div>
          <p className="study-panel-hint">
            {annotationsCount > 0
              ? `${annotationsCount} ${annotationsCount === 1 ? 'annotation' : 'annotations'} on this note will be read by Quiz Me.`
              : 'Highlight or remark confusing sections so Quiz Me targets your questions.'}
          </p>
          {onOpenAnnotations && (
            <button
              type="button"
              className="notes-link-btn"
              onClick={onOpenAnnotations}
            >
              Open Annotations ({annotationsCount})
            </button>
          )}
        </section>

        {/* Prerequisites */}
        <section className="study-panel-section" data-testid="study-prereqs-section">
          <div className="study-panel-section-head">
            <h3>{prereqs.length > 0 || bridgeLessons.length === 0 ? 'Prerequisites' : 'Curriculum Bridge'}</h3>
            <span className="knowledge-pill tone-muted">
              {prereqs.length > 0 ? prereqs.length : bridgeLessons.length}
            </span>
          </div>
          {prereqs.length === 0 && bridgeLessons.length === 0 ? (
            <p className="study-panel-muted">No prerequisites declared for this note.</p>
          ) : (
            <ul className="study-link-list">
              {[...prereqs, ...bridgeLessons].map((item) => {
                const ind = prereqIndicator(item);
                const m = item.mastery !== null ? masteryMeta(item.mastery) : null;
                return (
                  <li key={`${item.target}:${item.resolvedPath ?? ''}`} className="study-link-item">
                    {item.resolvedPath ? (
                      <button
                        type="button"
                        className="study-link-btn"
                        onClick={() => onNavigateNote(item.resolvedPath!)}
                      >
                        <span className={`study-prereq-dot tone-${ind.tone}`} aria-hidden="true">
                          {ind.symbol}
                        </span>
                        <span className="study-link-title">{item.title}</span>
                        {m && <span className={`knowledge-mastery-badge level-${m.level}`}>{m.badge}</span>}
                      </button>
                    ) : (
                      <span className="study-link-btn is-unresolved">
                        <span className="study-prereq-dot tone-unseen" aria-hidden="true">
                          {ind.symbol}
                        </span>
                        <span className="study-link-title">{item.title}</span>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Linked labs/ scripts */}
        <section className="study-panel-section" data-testid="study-labs-section">
          <div className="study-panel-section-head">
            <h3>Linked Labs ({labsFolder}/)</h3>
            <span className="knowledge-pill tone-muted">{linkedLabs.length}</span>
          </div>
          {linkedLabs.length === 0 ? (
            <p className="study-panel-muted">
              No matching scripts found under <code>{labsFolder}/</code>. Use &ldquo;Run Micro-Lab&rdquo;
              to scaffold one.
            </p>
          ) : (
            <ul className="study-link-list">
              {linkedLabs.map((lab) => (
                <li key={lab.path} className="study-link-item">
                  <button
                    type="button"
                    className="study-link-btn"
                    onClick={() => onNavigateNote(lab.path)}
                  >
                    <Icon name="code" size={13} />
                    <span className="study-link-title">{lab.path}</span>
                  </button>
                  <button
                    type="button"
                    className="notes-link-btn"
                    onClick={() => onTriggerChatPrompt(buildMicroLabPrompt(notePath, lab.path))}
                  >
                    Run
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {dependentLessons.length > 0 && (
          <section className="study-panel-section">
            <div className="study-panel-section-head">
              <h3>Unlocks Lessons</h3>
              <span className="knowledge-pill tone-muted">{dependentLessons.length}</span>
            </div>
            <ul className="study-link-list">
              {dependentLessons.map((dep) => (
                <li key={dep.path} className="study-link-item">
                  <button
                    type="button"
                    className="study-link-btn"
                    onClick={() => onNavigateNote(dep.path)}
                  >
                    <Icon name="arrow-right" size={12} />
                    <span className="study-link-title">{dep.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );

  if (variant === 'sheet') {
    return (
      <div className="notes-outline-sheet-wrap study-sheet-wrap">
        <div
          className="notes-outline-sheet-backdrop study-sheet-backdrop"
          role="presentation"
          onClick={onClose}
        />
        <div
          className="notes-outline-sheet study-panel-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Study panel"
          data-testid="vault-study-sheet"
          onClick={(e) => e.stopPropagation()}
        >
          {content}
        </div>
      </div>
    );
  }

  return content;
}

export default VaultStudyPanel;
