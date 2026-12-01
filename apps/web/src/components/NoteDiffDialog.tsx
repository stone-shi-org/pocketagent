import { useEffect, useMemo, useState } from 'react';
import type { DocVersionCompareResponse } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { collapseContext, diffLines, diffStat, type DiffLine } from '../agent/diff.js';
import type { ChangedFileDiffTarget } from '../notes/turn-changed-files.js';
import { DocRedlineView } from './DocRedlineView.js';
import { Icon } from './Icon.js';

interface Props {
  vaultId: string;
  target: ChangedFileDiffTarget;
  onOpenNote: (relPath: string) => void;
  onClose: () => void;
}

/**
 * PA-191 (Notes 4): Modal diff viewer opened from a turn's changed-files chip
 * inside the vault chat panel.
 *
 * - Pocket Agent turns carry an explicit `versionId` and load directly from
 *   `GET /api/doc-workspaces/:id/versions/compare`.
 * - Coding-agent turns query the Notes 2 version store first (which captures
 *   real before → after disk snapshots even for full-file `Write` calls) and
 *   fall back to — or let the user toggle to — the inline tool-call diff.
 */
export function NoteDiffDialog({ vaultId, target, onOpenNote, onClose }: Props): JSX.Element {
  const api = useHostApi();
  const isWorktreeInlineOnly = Boolean(target.inWorktree && !target.versionId);
  const [loading, setLoading] = useState(!isWorktreeInlineOnly);
  const [error, setError] = useState<string | null>(null);
  const [compareResult, setCompareResult] = useState<DocVersionCompareResponse | null>(null);
  const [versionMeta, setVersionMeta] = useState<string | null>(null);
  const [showFull, setShowFull] = useState(false);
  const [viewMode, setViewMode] = useState<'version' | 'tool'>(isWorktreeInlineOnly ? 'tool' : 'version');

  const hasInlineDiffs = Boolean(target.inlineDiffs && target.inlineDiffs.length > 0);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setCompareResult(null);
    setVersionMeta(null);

    // PA-191: Edits made inside an opt-in vault worktree live in `.worktrees/`,
    // not in the main checkout's Notes 2 version store. Render the worktree's
    // inline tool diff directly instead of fetching main-checkout history.
    if (target.inWorktree && !target.versionId) {
      setLoading(false);
      setViewMode('tool');
      if (!hasInlineDiffs) {
        setError(
          'Edited in a vault worktree (not yet merged to the main vault). Preview the branch diff from Vault → Worktrees.',
        );
      }
      return;
    }

    setLoading(true);
    setViewMode('version');

    const load = async (): Promise<void> => {
      try {
        if (target.versionId) {
          const res = await api.compareDocFileVersions(vaultId, target.versionId, target.versionId);
          if (cancelled) return;
          setCompareResult(res);
          setVersionMeta(target.summary ?? res.summary);
          return;
        }
        // Coding-agent turn: inspect the Notes 2 version store for the latest
        // snapshot of this file (often recorded as actor = 'external').
        const versionsRes = await api.listDocFileVersions(vaultId, target.relPath);
        if (cancelled) return;
        const latest = versionsRes.versions[0];
        if (latest) {
          const res = await api.compareDocFileVersions(vaultId, latest.id, latest.id);
          if (cancelled) return;
          setCompareResult(res);
          const ts = new Date(latest.createdAt).toLocaleTimeString();
          setVersionMeta(`Latest saved version (${latest.actor}, ${ts})`);
          return;
        }
        if (hasInlineDiffs) {
          setViewMode('tool');
        } else {
          setError('No saved file version or inline edit diff is available for this file yet.');
        }
      } catch (err) {
        if (cancelled) return;
        if (hasInlineDiffs) {
          setViewMode('tool');
        } else {
          setError(err instanceof ApiError ? err.message : 'Could not load diff for this file.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, target, hasInlineDiffs]);

  const versionDiffLines = useMemo<DiffLine[] | null>(() => {
    if (!compareResult?.diffLines || compareResult.diffLines.length === 0) return null;
    let oldNum = 1;
    let newNum = 1;
    return compareResult.diffLines.map((line) => {
      if (line.type === 'add') {
        return { op: 'add', text: line.text, oldLine: null, newLine: newNum++ };
      }
      if (line.type === 'del') {
        return { op: 'remove', text: line.text, oldLine: oldNum++, newLine: null };
      }
      return { op: 'context', text: line.text, oldLine: oldNum++, newLine: newNum++ };
    });
  }, [compareResult]);

  const versionStat = useMemo(
    () => (versionDiffLines ? diffStat(versionDiffLines) : null),
    [versionDiffLines],
  );
  const visibleVersionLines = useMemo(
    () =>
      versionDiffLines
        ? showFull
          ? versionDiffLines
          : collapseContext(versionDiffLines, 3)
        : null,
    [versionDiffLines, showFull],
  );

  const inlineRendered = useMemo(() => {
    if (!target.inlineDiffs || target.inlineDiffs.length === 0) return [];
    return target.inlineDiffs.map((entry) => {
      const lines = diffLines(entry.before, entry.after);
      const stat = diffStat(lines);
      const visible = showFull ? lines : collapseContext(lines, 3);
      return { toolName: entry.toolName, stat, visible };
    });
  }, [target.inlineDiffs, showFull]);

  const showVersionView = viewMode === 'version' && compareResult !== null;

  return (
    <div
      className="dialog-backdrop notes-diff-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog notes-diff-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Diff for ${target.relPath}`}
      >
        <header className="notes-diff-dialog-header">
          <div className="notes-diff-dialog-title">
            <code className="notes-diff-dialog-path">{target.relPath}</code>
            <span className="notes-diff-dialog-sub">
              {showVersionView && versionMeta
                ? versionMeta
                : target.inWorktree
                  ? `${target.summary ?? 'Turn changes'} · worktree${target.worktreeBranch ? ` (${target.worktreeBranch})` : ''}`
                  : target.summary ?? 'Turn changes'}
              {showVersionView && versionStat && (
                <>
                  {' · '}
                  <span className="diff-stat">
                    <span className="add">+{versionStat.added}</span>{' '}
                    <span className="remove">-{versionStat.removed}</span>
                  </span>
                </>
              )}
            </span>
          </div>
          <div className="notes-diff-dialog-actions">
            {compareResult && hasInlineDiffs && (
              <div className="notes-segmented small" role="tablist" aria-label="Diff source">
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'version'}
                  className={viewMode === 'version' ? 'active' : ''}
                  onClick={() => setViewMode('version')}
                >
                  Disk diff
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'tool'}
                  className={viewMode === 'tool' ? 'active' : ''}
                  onClick={() => setViewMode('tool')}
                >
                  Tool edit
                </button>
              </div>
            )}
            {(visibleVersionLines || (!showVersionView && inlineRendered.length > 0)) && (
              <button
                type="button"
                className="notes-btn small"
                onClick={() => setShowFull((v) => !v)}
              >
                {showFull ? 'Context only' : 'Full diff'}
              </button>
            )}
            {!target.inWorktree && (
              <button
                type="button"
                className="notes-btn small primary"
                onClick={() => {
                  onOpenNote(target.relPath);
                  onClose();
                }}
              >
                Open note
              </button>
            )}
            <button
              type="button"
              className="round-btn plain"
              onClick={onClose}
              aria-label="Close diff"
              title="Close diff"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="notes-diff-dialog-body">
          {loading ? (
            <div className="notes-compare-empty">Loading diff…</div>
          ) : error && !showVersionView && !hasInlineDiffs ? (
            <div className="notes-compare-empty">{error}</div>
          ) : showVersionView && compareResult ? (
            compareResult.kind === 'xlsx' && compareResult.cellChanges ? (
              compareResult.cellChanges.length === 0 ? (
                <div className="notes-compare-empty">{compareResult.summary}</div>
              ) : (
                <div className="doc-workspace-sheet-table-wrap">
                  <table className="doc-workspace-sheet-table doc-version-cell-diff-table">
                    <thead>
                      <tr>
                        <th>Sheet</th>
                        <th>Cell</th>
                        <th>Before</th>
                        <th>After</th>
                      </tr>
                    </thead>
                    <tbody>
                      {compareResult.cellChanges.map((c, idx) => (
                        <tr key={`${c.sheet}:${c.cell}:${idx}`}>
                          <td>{c.sheet}</td>
                          <td><code>{c.cell}</code></td>
                          <td className="diff-cell-before">{c.before ?? ''}</td>
                          <td className="diff-cell-after">{c.after ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : compareResult.redlineBlocks && compareResult.redlineBlocks.length > 0 ? (
              <DocRedlineView blocks={compareResult.redlineBlocks} />
            ) : visibleVersionLines && visibleVersionLines.length > 0 ? (
              <div className="notes-compare-diff diff">
                {visibleVersionLines.map((line, idx) =>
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
            ) : (
              <div className="notes-compare-empty">{compareResult.summary || 'No text changes found.'}</div>
            )
          ) : inlineRendered.length > 0 ? (
            <div className="notes-inline-diff-list">
              {inlineRendered.map((block, blockIdx) => (
                <div key={blockIdx} className="notes-inline-diff-block">
                  <div className="notes-inline-diff-head">
                    <span>{block.toolName}</span>
                    <span className="diff-stat">
                      <span className="add">+{block.stat.added}</span>{' '}
                      <span className="remove">-{block.stat.removed}</span>
                    </span>
                  </div>
                  <div className="notes-compare-diff diff">
                    {block.visible.map((line, idx) =>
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
                </div>
              ))}
            </div>
          ) : (
            <div className="notes-compare-empty">No diff available for this change.</div>
          )}
        </div>
      </div>
    </div>
  );
}
