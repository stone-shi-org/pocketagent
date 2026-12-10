import { useEffect, useMemo, useState } from 'react';
import type {
  VaultSyncConflictFileDetail,
  VaultSyncConflictFileResolution,
  VaultSyncConflictResolutionChoice,
  VaultSyncConflictSummary,
  VaultSyncStatus,
} from '@pocketagent/protocol';
import { collapseContext, diffLines, diffStat } from '../agent/diff.js';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { buildAgentConflictPrompt } from '../notes/sync-format.js';
import { Icon } from './Icon.js';

interface Props {
  vaultId: string;
  vaultName: string;
  vaultPath: string;
  onResolved: (status: VaultSyncStatus) => void;
  onAskCodingAgent?: (cwd: string, prompt: string) => void;
  onAskPocketAgent?: (prompt: string) => void;
  onClose: () => void;
  onApiError: (error: unknown) => void;
}

interface ResolutionDraft {
  choice: VaultSyncConflictResolutionChoice;
  content?: string;
}

function buildCombinedSeed(file: VaultSyncConflictFileDetail): string {
  const local = file.localContent ?? '';
  const remote = file.remoteContent ?? '';
  if (!local) return remote;
  if (!remote) return local;
  return `${local}\n\n---\n\n${remote}`;
}

/**
 * PA-190 (Notes 3): Interactive two-sided git sync conflict resolution dialog.
 *
 * Nothing auto-resolves: the primary "Complete merge & resume sync" action
 * stays disabled until every conflicted file has an explicit human decision
 * (Keep local, Keep remote, Use current file on disk, Edit merged, or Delete).
 */
export function VaultConflictDialog({
  vaultId,
  vaultName,
  vaultPath,
  onResolved,
  onAskCodingAgent,
  onAskPocketAgent,
  onClose,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<VaultSyncConflictSummary | null>(null);
  const [files, setFiles] = useState<VaultSyncConflictFileDetail[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'diff' | 'sides'>('diff');
  const [resolutions, setResolutions] = useState<Record<string, ResolutionDraft>>({});
  const [resumeSync, setResumeSync] = useState(true);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .getVaultSyncConflicts(vaultId)
      .then((res) => {
        if (cancelled) return;
        setConflict(res.conflict);
        setFiles(res.files);
        setSelectedPath(res.files[0]?.path ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not load conflict details.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, onApiError]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const activeFile = useMemo(
    () => files.find((f) => f.path === selectedPath) ?? files[0] ?? null,
    [files, selectedPath],
  );

  const activeDraft = activeFile ? resolutions[activeFile.path] : undefined;

  const diffData = useMemo(() => {
    if (!activeFile || activeFile.isBinary) return null;
    const lines = diffLines(activeFile.remoteContent ?? '', activeFile.localContent ?? '');
    return {
      lines: collapseContext(lines, 4),
      stat: diffStat(lines),
    };
  }, [activeFile]);

  const resolvedCount = files.filter((f) => Boolean(resolutions[f.path])).length;
  const allResolved = files.length > 0 && resolvedCount === files.length;

  const setFileChoice = (
    file: VaultSyncConflictFileDetail,
    choice: VaultSyncConflictResolutionChoice,
    customSeed?: string,
  ): void => {
    setResolutions((prev) => ({
      ...prev,
      [file.path]: {
        choice,
        ...(choice === 'custom'
          ? { content: customSeed ?? prev[file.path]?.content ?? buildCombinedSeed(file) }
          : {}),
      },
    }));
  };

  const handleSubmit = async (): Promise<void> => {
    if (!allResolved || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload: VaultSyncConflictFileResolution[] = files.map((file) => {
        const draft = resolutions[file.path]!;
        return {
          path: file.path,
          choice: draft.choice,
          ...(draft.choice === 'custom' ? { content: draft.content ?? '' } : {}),
        };
      });
      const res = await api.resolveVaultSyncConflicts(vaultId, {
        resolutions: payload,
        resumeSync,
      });
      onResolved(res.syncStatus);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not complete conflict resolution.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyPrompt = (): void => {
    if (!conflict) return;
    const text = buildAgentConflictPrompt(vaultName, conflict);
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2000);
    });
  };

  return (
    <div className="sheet-backdrop" role="presentation">
      <div
        className="sheet notes-conflict-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Resolve vault sync conflicts"
      >
        <div className="notes-dialog-header">
          <div>
            <div className="sheet-title">Resolve sync conflicts — {vaultName}</div>
            {conflict && (
              <div className="notes-dialog-subtitle">
                Branch <code>{conflict.branch}</code> vs. <code>{conflict.upstream}</code> ·{' '}
                {resolvedCount}/{files.length} decided · Rebase was aborted safely so neither side was lost.
              </div>
            )}
          </div>
          <button
            type="button"
            className="round-btn plain"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        {loading ? (
          <div className="notes-dialog-empty">Loading conflicted files…</div>
        ) : !conflict || files.length === 0 ? (
          <div className="notes-dialog-empty">No active sync conflicts found for this vault.</div>
        ) : (
          <div className="notes-conflict-layout">
            <aside className="notes-conflict-sidebar" aria-label="Conflicted files">
              {files.map((file) => {
                const chosen = resolutions[file.path];
                return (
                  <button
                    key={file.path}
                    type="button"
                    className={`notes-conflict-file-btn${activeFile?.path === file.path ? ' active' : ''}`}
                    onClick={() => setSelectedPath(file.path)}
                  >
                    <span className="notes-conflict-file-name">{file.path}</span>
                    <span className={`notes-conflict-chip${chosen ? ' resolved' : ''}`}>
                      {chosen ? chosen.choice : 'pending'}
                    </span>
                  </button>
                );
              })}

              {(onAskPocketAgent || onAskCodingAgent) && (
                <div className="notes-conflict-agent-box">
                  <div className="notes-conflict-agent-title">Prefer an agent to merge?</div>
                  <p className="notes-conflict-agent-hint">
                    Ask an agent to combine both sides on disk, then reopen this dialog and choose{' '}
                    <strong>Use on-disk file</strong>.
                  </p>
                  <div className="notes-conflict-agent-actions">
                    {onAskPocketAgent && (
                      <button
                        type="button"
                        className="notes-btn small"
                        onClick={() => onAskPocketAgent(buildAgentConflictPrompt(vaultName, conflict))}
                      >
                        <Icon name="agent-generic" size={14} />
                        <span>Ask Pocket Agent</span>
                      </button>
                    )}
                    {onAskCodingAgent && (
                      <button
                        type="button"
                        className="notes-btn small"
                        onClick={() =>
                          onAskCodingAgent(vaultPath, buildAgentConflictPrompt(vaultName, conflict))
                        }
                      >
                        <Icon name="compose" size={14} />
                        <span>Ask coding agent</span>
                      </button>
                    )}
                    <button type="button" className="notes-btn small" onClick={handleCopyPrompt}>
                      <Icon name={copiedPrompt ? 'check' : 'copy'} size={14} />
                      <span>{copiedPrompt ? 'Prompt copied' : 'Copy prompt'}</span>
                    </button>
                  </div>
                </div>
              )}
            </aside>

            {activeFile && (
              <div className="notes-conflict-detail">
                <div className="notes-conflict-detail-head">
                  <div className="notes-conflict-detail-path">
                    <strong>{activeFile.path}</strong>
                    <span>
                      Local: {activeFile.localStatus} · Remote: {activeFile.remoteStatus}
                    </span>
                  </div>
                  {!activeFile.isBinary && (
                    <div className="segmented compact" role="tablist">
                      <button
                        type="button"
                        className={viewMode === 'diff' ? 'active' : ''}
                        onClick={() => setViewMode('diff')}
                      >
                        Diff
                      </button>
                      <button
                        type="button"
                        className={viewMode === 'sides' ? 'active' : ''}
                        onClick={() => setViewMode('sides')}
                      >
                        Side-by-side
                      </button>
                    </div>
                  )}
                </div>

                <div className="notes-conflict-choices" role="radiogroup" aria-label="Resolution choice">
                  <button
                    type="button"
                    className={`notes-btn small${activeDraft?.choice === 'local' ? ' primary' : ''}`}
                    onClick={() => setFileChoice(activeFile, 'local')}
                  >
                    Keep local
                  </button>
                  <button
                    type="button"
                    className={`notes-btn small${activeDraft?.choice === 'remote' ? ' primary' : ''}`}
                    onClick={() => setFileChoice(activeFile, 'remote')}
                  >
                    Keep remote
                  </button>
                  <button
                    type="button"
                    className={`notes-btn small${activeDraft?.choice === 'disk' ? ' primary' : ''}`}
                    onClick={() => setFileChoice(activeFile, 'disk')}
                    title="Use whatever is currently saved on disk (useful after asking an agent to combine both sides)"
                  >
                    Use on-disk file
                  </button>
                  {!activeFile.isBinary && (
                    <button
                      type="button"
                      className={`notes-btn small${activeDraft?.choice === 'custom' ? ' primary' : ''}`}
                      onClick={() => setFileChoice(activeFile, 'custom')}
                    >
                      Edit merged
                    </button>
                  )}
                  {(activeFile.localStatus === 'deleted' || activeFile.remoteStatus === 'deleted') && (
                    <button
                      type="button"
                      className={`notes-btn small danger${activeDraft?.choice === 'delete' ? ' primary' : ''}`}
                      onClick={() => setFileChoice(activeFile, 'delete')}
                    >
                      Delete file
                    </button>
                  )}
                </div>

                {activeDraft?.choice === 'custom' && !activeFile.isBinary ? (
                  <div className="notes-conflict-editor-wrap">
                    <div className="notes-conflict-editor-bar">
                      <span>Edit combined content:</span>
                      <button
                        type="button"
                        className="notes-link-btn"
                        onClick={() =>
                          setFileChoice(activeFile, 'custom', activeFile.localContent ?? '')
                        }
                      >
                        Start from local
                      </button>
                      <button
                        type="button"
                        className="notes-link-btn"
                        onClick={() =>
                          setFileChoice(activeFile, 'custom', activeFile.remoteContent ?? '')
                        }
                      >
                        Start from remote
                      </button>
                      <button
                        type="button"
                        className="notes-link-btn"
                        onClick={() =>
                          setFileChoice(activeFile, 'custom', buildCombinedSeed(activeFile))
                        }
                      >
                        Include both
                      </button>
                    </div>
                    <textarea
                      className="notes-conflict-textarea"
                      value={activeDraft.content ?? ''}
                      onChange={(e) =>
                        setResolutions((prev) => ({
                          ...prev,
                          [activeFile.path]: { choice: 'custom', content: e.target.value },
                        }))
                      }
                      aria-label={`Merged content for ${activeFile.path}`}
                    />
                  </div>
                ) : activeFile.isBinary ? (
                  <div className="notes-dialog-empty">
                    Binary file — choose <strong>Keep local</strong>, <strong>Keep remote</strong>, or{' '}
                    <strong>Use on-disk file</strong>.
                  </div>
                ) : viewMode === 'sides' ? (
                  <div className="notes-conflict-sides">
                    <div className="notes-conflict-side">
                      <div className="notes-conflict-side-head">
                        Local (this server · {conflict.localHeadSha.slice(0, 7)})
                      </div>
                      <pre className="notes-conflict-pre">
                        {activeFile.localContent ?? '(deleted on local)'}
                      </pre>
                    </div>
                    <div className="notes-conflict-side">
                      <div className="notes-conflict-side-head">
                        Remote ({conflict.upstream} · {conflict.remoteSha.slice(0, 7)})
                      </div>
                      <pre className="notes-conflict-pre">
                        {activeFile.remoteContent ?? '(deleted on remote)'}
                      </pre>
                    </div>
                  </div>
                ) : diffData ? (
                  <div className="notes-compare-diff diff">
                    <div className="notes-conflict-diff-legend">
                      Remote (<code>-</code>) → Local (<code>+</code>) ·{' '}
                      <span className="diff-stat">
                        <span className="add">+{diffData.stat.added}</span>{' '}
                        <span className="remove">-{diffData.stat.removed}</span>
                      </span>
                    </div>
                    {diffData.lines.map((line, idx) =>
                      line === null ? (
                        <div key={`gap-${idx}`} className="diff-gap">
                          ···
                        </div>
                      ) : (
                        <div key={idx} className={`diff-line ${line.op}`}>
                          <span className="notes-diff-num">{line.oldLine ?? ''}</span>
                          <span className="notes-diff-num">{line.newLine ?? ''}</span>
                          <span className="notes-diff-sign">
                            {line.op === 'add' ? '+' : line.op === 'remove' ? '-' : ' '}
                          </span>
                          <span className="notes-diff-text">{line.text || ' '}</span>
                        </div>
                      ),
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        )}

        <div className="notes-dialog-footer">
          <label className="notes-checkbox">
            <input
              type="checkbox"
              checked={resumeSync}
              onChange={(e) => setResumeSync(e.target.checked)}
              disabled={submitting}
            />
            <span>Resume automatic sync &amp; push immediately</span>
          </label>
          <span className="spacer" />
          <button type="button" className="notes-btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="button"
            className="notes-btn primary"
            disabled={!allResolved || submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting
              ? 'Merging…'
              : resumeSync
                ? 'Complete merge & sync'
                : 'Complete merge (stay paused)'}
          </button>
        </div>
      </div>
    </div>
  );
}
