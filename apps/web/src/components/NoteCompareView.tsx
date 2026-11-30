import { useMemo, useState } from 'react';
import { collapseContext, diffLines, diffStat } from '../agent/diff.js';
import { Icon } from './Icon.js';

interface Props {
  diskContent: string;
  draftContent: string;
  actorLabel: string;
  changedAtLabel: string;
  loading?: boolean;
  onReload: () => void;
  onKeepMine: () => void;
  onClose: () => void;
}

/**
 * PA-189 (Notes 2): Inline unified diff view shown when the user clicks
 * "Compare" on a live-reload conflict banner. Compares the current on-disk
 * note (before / `-`) against the user's unsaved editor draft (after / `+`)
 * using the existing LCS line diff helper.
 */
export function NoteCompareView({
  diskContent,
  draftContent,
  actorLabel,
  changedAtLabel,
  loading = false,
  onReload,
  onKeepMine,
  onClose,
}: Props): JSX.Element {
  const [showFull, setShowFull] = useState(false);

  const lines = useMemo(() => diffLines(diskContent, draftContent), [diskContent, draftContent]);
  const stat = useMemo(() => diffStat(lines), [lines]);
  const visibleLines = useMemo(
    () => (showFull ? lines : collapseContext(lines, 3)),
    [lines, showFull],
  );
  const identical = stat.added === 0 && stat.removed === 0;

  return (
    <div className="notes-compare-panel" role="region" aria-label="Compare on-disk changes with your unsaved edits">
      <div className="notes-compare-header">
        <div className="notes-compare-title">
          <strong>Compare: on disk vs. your unsaved edits</strong>
          <span className="notes-compare-subtitle">
            On disk ({actorLabel} at {changedAtLabel}) → Your draft
            {' · '}
            <span className="diff-stat">
              <span className="add">+{stat.added}</span>{' '}
              <span className="remove">-{stat.removed}</span>
            </span>
          </span>
        </div>
        <div className="notes-compare-actions">
          {!identical && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => setShowFull((v) => !v)}
            >
              {showFull ? 'Context only' : 'Full diff'}
            </button>
          )}
          <button type="button" className="notes-btn small" onClick={onReload}>
            Reload
          </button>
          <button type="button" className="notes-btn small primary" onClick={onKeepMine}>
            Keep mine
          </button>
          <button
            type="button"
            className="round-btn plain"
            onClick={onClose}
            aria-label="Close compare view"
            title="Close compare view"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="notes-compare-empty">Loading latest version from disk…</div>
      ) : identical ? (
        <div className="notes-compare-empty">
          Your unsaved draft matches the version currently on disk.
        </div>
      ) : (
        <div className="notes-compare-diff diff">
          {visibleLines.map((line, idx) =>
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
      )}
    </div>
  );
}
