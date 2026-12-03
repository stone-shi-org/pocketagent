import { useState } from 'react';
import type { NoteBacklinksResponse, VaultIconsResponse } from '@pocketagent/protocol';
import { parentDirOf } from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';
import { VaultIcon } from './VaultIcon.js';

interface Props {
  backlinks: NoteBacklinksResponse | null;
  loading: boolean;
  error: string | null;
  open: boolean;
  /** PA-204: Render full-height inside the desktop right-side dock instead of the bottom drawer. */
  docked?: boolean;
  /** PA-204: Hide redundant title when rendered inside a tabbed right-side dock. */
  inTabbedDock?: boolean;
  /** PA-205: Resolved icons for source notes in the vault. */
  iconsData?: VaultIconsResponse | null;
  onToggleOpen: () => void;
  onOpenNote: (path: string) => void;
}

function renderHighlightedContext(
  context: string,
  matchStart: number,
  matchEnd: number,
): JSX.Element {
  const safeStart = Math.max(0, Math.min(context.length, matchStart));
  const safeEnd = Math.max(safeStart, Math.min(context.length, matchEnd));
  if (safeEnd <= safeStart) {
    return <span>{context}</span>;
  }
  return (
    <>
      {context.slice(0, safeStart)}
      <mark className="notes-backlink-mark">{context.slice(safeStart, safeEnd)}</mark>
      {context.slice(safeEnd)}
    </>
  );
}

/**
 * PA-193 (Notes 6): Collapsible Backlinks panel displaying linked mentions and
 * unlinked mentions grouped by source note, with highlighted context lines.
 */
export function VaultBacklinksPanel({
  backlinks,
  loading,
  error,
  open,
  docked = false,
  inTabbedDock = false,
  iconsData = null,
  onToggleOpen,
  onOpenNote,
}: Props): JSX.Element {
  const [linkedExpanded, setLinkedExpanded] = useState(true);
  const [unlinkedExpanded, setUnlinkedExpanded] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());

  const linkedCount = backlinks?.linkedCount ?? 0;
  const unlinkedCount = backlinks?.unlinkedCount ?? 0;

  const toggleFile = (key: string): void => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section
      className={`notes-backlinks-panel${open ? ' open' : ' collapsed'}${docked ? ' docked' : ''}`}
      aria-label="Backlinks"
    >
      {docked ? (
        <div className="notes-backlinks-dock-header">
          {!inTabbedDock ? (
            <div className="notes-backlinks-dock-title">
              <Icon name="link" size={14} />
              <strong className="notes-backlinks-title">Backlinks</strong>
              <span className="notes-backlinks-pill">{linkedCount}</span>
              {unlinkedCount > 0 && (
                <span className="notes-backlinks-pill muted">{unlinkedCount}</span>
              )}
            </div>
          ) : (
            <div className="notes-backlinks-dock-title">
              <span className="notes-backlinks-pill">{linkedCount} linked</span>
              <span className="notes-backlinks-pill muted">{unlinkedCount} unlinked</span>
            </div>
          )}
          {loading && <span className="notes-backlinks-loading">Updating…</span>}
          <button
            type="button"
            className="notes-outline-icon-btn"
            onClick={onToggleOpen}
            aria-label="Close backlinks"
            title="Close backlinks"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="notes-backlinks-header"
          onClick={onToggleOpen}
          aria-expanded={open}
        >
          <Icon name="chevron-down" size={14} className={`project-caret${open ? '' : ' closed'}`} />
          <Icon name="link" size={14} />
          <strong className="notes-backlinks-title">Backlinks</strong>
          <span className="notes-backlinks-pill">
            {linkedCount} linked
          </span>
          <span className="notes-backlinks-pill muted">
            {unlinkedCount} unlinked
          </span>
          {loading && <span className="notes-backlinks-loading">Updating…</span>}
        </button>
      )}

      {open && (
        <div className="notes-backlinks-body">
          {error ? (
            <div className="notes-backlinks-empty error">{error}</div>
          ) : !backlinks && loading ? (
            <div className="notes-backlinks-empty">Loading backlinks…</div>
          ) : !backlinks || (linkedCount === 0 && unlinkedCount === 0) ? (
            <div className="notes-backlinks-empty">
              No linked backlinks or unlinked mentions for this note yet.
            </div>
          ) : (
            <>
              <div className="notes-backlinks-section">
                <button
                  type="button"
                  className="notes-backlinks-section-toggle"
                  onClick={() => setLinkedExpanded((v) => !v)}
                  aria-expanded={linkedExpanded}
                >
                  <Icon
                    name="chevron-down"
                    size={13}
                    className={`project-caret${linkedExpanded ? '' : ' closed'}`}
                  />
                  <span>Linked mentions</span>
                  <span className="project-count">{linkedCount}</span>
                </button>

                {linkedExpanded && (
                  <div className="notes-backlinks-groups">
                    {backlinks.linked.length === 0 ? (
                      <div className="notes-backlinks-empty small">No linked mentions.</div>
                    ) : (
                      backlinks.linked.map((group) => {
                        const key = `linked:${group.sourcePath}`;
                        const collapsed = collapsedFiles.has(key);
                        const folder = parentDirOf(group.sourcePath);
                        return (
                          <div key={key} className="notes-backlink-group">
                            <div className="notes-backlink-group-head">
                              <button
                                type="button"
                                className="notes-backlink-group-caret"
                                onClick={() => toggleFile(key)}
                                aria-label={collapsed ? `Expand ${group.sourceTitle}` : `Collapse ${group.sourceTitle}`}
                                aria-expanded={!collapsed}
                              >
                                <Icon
                                  name="chevron-down"
                                  size={12}
                                  className={`project-caret${collapsed ? ' closed' : ''}`}
                                />
                              </button>
                              <button
                                type="button"
                                className="notes-backlink-file-btn"
                                onClick={() => onOpenNote(group.sourcePath)}
                                title={group.sourcePath}
                              >
                                <VaultIcon
                                  icon={iconsData?.icons[group.sourcePath]}
                                  svgs={iconsData?.svgs}
                                  fallback="file"
                                  size={14}
                                  className="notes-backlink-file-icon"
                                />
                                <span className="notes-backlink-file-title">{group.sourceTitle}</span>
                                {folder && <span className="notes-backlink-file-dir">{folder}</span>}
                              </button>
                              <span className="project-count">{group.matches.length}</span>
                            </div>

                            {!collapsed && (
                              <ul className="notes-backlink-matches">
                                {group.matches.map((m, idx) => (
                                  <li key={`${m.line}:${idx}`}>
                                    <button
                                      type="button"
                                      className="notes-backlink-match-btn"
                                      onClick={() => onOpenNote(group.sourcePath)}
                                    >
                                      <span className="notes-backlink-line-num">L{m.line}</span>
                                      {m.isEmbed && <span className="notes-backlink-badge">embed</span>}
                                      {m.heading && (
                                        <span className="notes-backlink-badge">#{m.heading}</span>
                                      )}
                                      {m.blockRef && (
                                        <span className="notes-backlink-badge">#^{m.blockRef}</span>
                                      )}
                                      <span className="notes-backlink-context">
                                        {renderHighlightedContext(m.context, m.matchStart, m.matchEnd)}
                                      </span>
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              <div className="notes-backlinks-section">
                <button
                  type="button"
                  className="notes-backlinks-section-toggle"
                  onClick={() => setUnlinkedExpanded((v) => !v)}
                  aria-expanded={unlinkedExpanded}
                >
                  <Icon
                    name="chevron-down"
                    size={13}
                    className={`project-caret${unlinkedExpanded ? '' : ' closed'}`}
                  />
                  <span>Unlinked mentions</span>
                  <span className="project-count">{unlinkedCount}</span>
                </button>

                {unlinkedExpanded && (
                  <div className="notes-backlinks-groups">
                    {backlinks.unlinked.length === 0 ? (
                      <div className="notes-backlinks-empty small">No unlinked mentions.</div>
                    ) : (
                      backlinks.unlinked.map((group) => {
                        const key = `unlinked:${group.sourcePath}`;
                        const collapsed = collapsedFiles.has(key);
                        const folder = parentDirOf(group.sourcePath);
                        return (
                          <div key={key} className="notes-backlink-group">
                            <div className="notes-backlink-group-head">
                              <button
                                type="button"
                                className="notes-backlink-group-caret"
                                onClick={() => toggleFile(key)}
                                aria-label={collapsed ? `Expand ${group.sourceTitle}` : `Collapse ${group.sourceTitle}`}
                                aria-expanded={!collapsed}
                              >
                                <Icon
                                  name="chevron-down"
                                  size={12}
                                  className={`project-caret${collapsed ? ' closed' : ''}`}
                                />
                              </button>
                              <button
                                type="button"
                                className="notes-backlink-file-btn"
                                onClick={() => onOpenNote(group.sourcePath)}
                                title={group.sourcePath}
                              >
                                <VaultIcon
                                  icon={iconsData?.icons[group.sourcePath]}
                                  svgs={iconsData?.svgs}
                                  fallback="file"
                                  size={14}
                                  className="notes-backlink-file-icon"
                                />
                                <span className="notes-backlink-file-title">{group.sourceTitle}</span>
                                {folder && <span className="notes-backlink-file-dir">{folder}</span>}
                              </button>
                              <span className="project-count">{group.matches.length}</span>
                            </div>

                            {!collapsed && (
                              <ul className="notes-backlink-matches">
                                {group.matches.map((m, idx) => (
                                  <li key={`${m.line}:${idx}`}>
                                    <button
                                      type="button"
                                      className="notes-backlink-match-btn"
                                      onClick={() => onOpenNote(group.sourcePath)}
                                    >
                                      <span className="notes-backlink-line-num">L{m.line}</span>
                                      {m.matchedTerm.toLowerCase() !== backlinks.targetTitle.toLowerCase() && (
                                        <span className="notes-backlink-badge" title={`Matched alias: ${m.matchedTerm}`}>
                                          alias
                                        </span>
                                      )}
                                      <span className="notes-backlink-context">
                                        {renderHighlightedContext(m.context, m.matchStart, m.matchEnd)}
                                      </span>
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
