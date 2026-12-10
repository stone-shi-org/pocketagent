import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DRAG_CLICK_THRESHOLD, moveFromDrag } from '../notes/floating-panel.js';
import {
  collapseOutlineForPref,
  collapseOutlineToLevel,
  getOutlineLevels,
  isOutlineHeadingVisible,
  resolveVisibleActiveHeadingId,
  type OutlineHeading,
} from '../notes/outline.js';
import {
  clampOutlinePrefPosition,
  DEFAULT_OUTLINE_LEVEL_PREF,
  OUTLINE_FLOATING_MARGIN,
  type OutlineDockMode,
  type OutlineHeadingLevel,
  type OutlineLevelPref,
  type OutlinePanelPref,
} from '../notes/outline-panel-pref.js';
import { Icon } from './Icon.js';

export interface NoteOutlinePanelProps {
  variant: 'docked' | 'floating' | 'sheet';
  headings: readonly OutlineHeading[];
  activeHeadingId: string | null;
  noteKey: string;
  pref: OutlinePanelPref;
  /** PA-256: Global per-host saved heading-level selector choice (`1..6` or `'all'`). */
  levelPref?: OutlineLevelPref;
  /** When docked inside a tabbed right-side dock, omit the redundant top title row. */
  inTabbedDock?: boolean;
  /** Right inset (px) when floating so default position avoids overlapping a right-side dock. */
  rightInset?: number;
  onSelectHeading: (heading: OutlineHeading) => void;
  onChangeLevelPref?: (level: OutlineLevelPref) => void;
  onChangeMode?: (mode: OutlineDockMode) => void;
  onChangeCollapsed?: (collapsed: boolean) => void;
  onMoveFloating?: (x: number, y: number) => void;
  onClose: () => void;
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'button, select, option, input, textarea, a, [role="button"], [role="menu"], [role="menuitem"], [data-no-drag]',
    ),
  );
}

function notesHeaderTopInset(): number {
  if (typeof document === 'undefined') return 0;
  const topbar = document.querySelector('.notes-topbar');
  if (topbar) {
    const bottom = topbar.getBoundingClientRect().bottom;
    if (bottom > 0) return Math.round(bottom);
  }
  const tabBar = document.querySelector('.tab-bar');
  if (tabBar) {
    const bottom = tabBar.getBoundingClientRect().bottom;
    if (bottom > 0) return Math.round(bottom);
  }
  return 0;
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * PA-204 (Notes v2): Live document outline supporting:
 * - Desktop docked right-side panel (standalone or tabbed with Backlinks)
 * - Desktop floating draggable & collapsible panel over the editor
 * - Phone modal sheet opened from the note header
 * - Per-heading and by-level collapse/expand controls
 * - Scroll-synced active heading highlight
 */
export function NoteOutlinePanel({
  variant,
  headings,
  activeHeadingId,
  noteKey,
  pref,
  levelPref = DEFAULT_OUTLINE_LEVEL_PREF,
  inTabbedDock = false,
  rightInset = 0,
  onSelectHeading,
  onChangeLevelPref,
  onChangeMode,
  onChangeCollapsed,
  onMoveFloating,
  onClose,
}: NoteOutlinePanelProps): JSX.Element {
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() =>
    collapseOutlineForPref(headings, levelPref),
  );
  const [isDragging, setIsDragging] = useState(false);
  const [topInset, setTopInset] = useState<number>(() => notesHeaderTopInset());
  const floatingRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const appliedStateRef = useRef<{
    noteKey: string;
    levelPref: OutlineLevelPref;
    hadHeadings: boolean;
  }>({
    noteKey,
    levelPref,
    hadHeadings: headings.length > 0,
  });

  // Apply the saved heading-level selector when switching notes, changing the
  // saved level, or once initial headings arrive for a newly loaded note.
  // Never overwrites the saved preference on fallback or manual per-heading folds.
  useEffect(() => {
    const prev = appliedStateRef.current;
    const noteChanged = prev.noteKey !== noteKey;
    const prefChanged = prev.levelPref !== levelPref;
    const initialHeadingsArrived = !prev.hadHeadings && headings.length > 0;
    if (noteChanged || prefChanged || initialHeadingsArrived) {
      appliedStateRef.current = {
        noteKey,
        levelPref,
        hadHeadings: headings.length > 0,
      };
      setCollapsedIds(collapseOutlineForPref(headings, levelPref));
      return;
    }
    if (headings.length === 0 && prev.hadHeadings) {
      appliedStateRef.current = { noteKey, levelPref, hadHeadings: false };
    }
    // Prune stale collapsed IDs when headings change live while typing.
    setCollapsedIds((cur) => {
      if (cur.size === 0) return cur;
      const valid = new Set(headings.map((h) => h.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of cur) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : cur;
    });
  }, [noteKey, levelPref, headings]);

  // Keep floating panel inside viewport on window resize.
  useEffect(() => {
    if (variant !== 'floating') return;
    const syncBounds = (): void => {
      const inset = notesHeaderTopInset();
      setTopInset(inset);
      if (typeof pref.x === 'number' && typeof pref.y === 'number' && onMoveFloating) {
        const clamped = clampOutlinePrefPosition(pref, {
          width: window.innerWidth,
          height: window.innerHeight,
          topInset: inset,
          margin: OUTLINE_FLOATING_MARGIN,
        });
        if (clamped.x !== pref.x || clamped.y !== pref.y) {
          onMoveFloating(clamped.x!, clamped.y!);
        }
      }
    };
    syncBounds();
    window.addEventListener('resize', syncBounds);
    return () => window.removeEventListener('resize', syncBounds);
  }, [variant, pref, onMoveFloating]);

  useEffect(
    () => () => {
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
    },
    [],
  );

  // Close sheet on Escape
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

  const levels = useMemo(() => getOutlineLevels(headings), [headings]);
  const minLevel = levels[0] ?? 1;
  const collapsibleLevels = useMemo(() => {
    const parentLevels = new Set<number>();
    for (const h of headings) {
      if (h.hasChildren) parentLevels.add(h.level);
    }
    return Array.from(parentLevels).sort((a, b) => a - b);
  }, [headings]);

  const visibleActiveId = useMemo(
    () => resolveVisibleActiveHeadingId(headings, activeHeadingId, collapsedIds),
    [headings, activeHeadingId, collapsedIds],
  );

  const activeHeading = useMemo(
    () => headings.find((h) => h.id === activeHeadingId) ?? null,
    [headings, activeHeadingId],
  );

  // Keep the active heading row visible inside the outline's own scroll list without scrolling outer containers.
  useEffect(() => {
    if (!visibleActiveId || (variant === 'floating' && pref.collapsed)) return;
    const listEl = listRef.current;
    if (!listEl) return;
    const activeBtn = listEl.querySelector<HTMLElement>(
      `[data-outline-id="${CSS.escape(visibleActiveId)}"]`,
    );
    if (!activeBtn) return;
    const listRect = listEl.getBoundingClientRect();
    const itemRect = activeBtn.getBoundingClientRect();
    if (itemRect.top < listRect.top) {
      listEl.scrollTop -= listRect.top - itemRect.top + 8;
    } else if (itemRect.bottom > listRect.bottom) {
      listEl.scrollTop += itemRect.bottom - listRect.bottom + 8;
    }
  }, [visibleActiveId, variant, pref.collapsed]);

  const toggleHeadingCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const applyCollapseLevel = useCallback(
    (level: OutlineLevelPref) => {
      setCollapsedIds(level === 'all' ? new Set() : collapseOutlineToLevel(headings, level));
      onChangeLevelPref?.(level);
    },
    [headings, onChangeLevelPref],
  );

  const startFloatingDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (variant !== 'floating' || e.button !== 0 || !onMoveFloating) return;
      if (isInteractiveDragTarget(e.target)) return;
      const panelEl = floatingRef.current;
      if (!panelEl) return;

      const header = e.currentTarget;
      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const rect = panelEl.getBoundingClientRect();
      const startPos = { x: rect.left, y: rect.top };
      const itemSize = { width: rect.width, height: rect.height };
      const inset = notesHeaderTopInset();
      let moved = false;
      let prevUserSelect = '';
      let pending: { x: number; y: number } | null = null;

      const bounds = () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        topInset: inset,
        margin: OUTLINE_FLOATING_MARGIN,
      });

      const onMove = (ev: PointerEvent): void => {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (!moved) {
          if (Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD) return;
          moved = true;
          setIsDragging(true);
          prevUserSelect = document.body.style.userSelect;
          document.body.style.userSelect = 'none';
          try {
            header.setPointerCapture(e.pointerId);
          } catch {
            /* ignore */
          }
        }
        pending = { x: ev.clientX, y: ev.clientY };
        if (dragRafRef.current !== null) return;
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          if (!pending) return;
          const pos = moveFromDrag(
            startPos,
            pending.x - startClientX,
            pending.y - startClientY,
            itemSize,
            bounds(),
          );
          onMoveFloating(pos.x, pos.y);
        });
      };

      const onEnd = (ev: PointerEvent): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        if (moved) {
          try {
            header.releasePointerCapture(ev.pointerId);
          } catch {
            /* ignore */
          }
          if (dragRafRef.current !== null) {
            cancelAnimationFrame(dragRafRef.current);
            dragRafRef.current = null;
          }
          const pos = moveFromDrag(
            startPos,
            ev.clientX - startClientX,
            ev.clientY - startClientY,
            itemSize,
            bounds(),
          );
          onMoveFloating(pos.x, pos.y);
          document.body.style.userSelect = prevUserSelect;
          setIsDragging(false);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    },
    [variant, onMoveFloating],
  );

  const handleHeadingClick = (heading: OutlineHeading): void => {
    onSelectHeading(heading);
    if (variant === 'sheet') {
      onClose();
    }
  };

  const renderLevelControls = (): JSX.Element | null => {
    if (collapsibleLevels.length === 0) return null;
    const allExpanded = collapsedIds.size === 0;
    return (
      <div className="notes-outline-levels" role="group" aria-label="Collapse outline by heading level">
        {collapsibleLevels.map((lvl) => {
          const targetSet = collapseOutlineToLevel(headings, lvl);
          const isActive = !allExpanded && sameStringSet(collapsedIds, targetSet);
          return (
            <button
              key={lvl}
              type="button"
              className={`notes-outline-level-btn${isActive ? ' active' : ''}`}
              aria-pressed={isActive}
              onClick={() => applyCollapseLevel(lvl as OutlineHeadingLevel)}
              title={`Show headings up to H${lvl}`}
            >
              H{lvl}
            </button>
          );
        })}
        <button
          type="button"
          className={`notes-outline-level-btn${allExpanded ? ' active' : ''}`}
          aria-pressed={allExpanded}
          onClick={() => applyCollapseLevel('all')}
          title="Expand all headings"
        >
          All
        </button>
      </div>
    );
  };

  const renderBody = (): JSX.Element => (
    <>
      {renderLevelControls()}
      {headings.length === 0 ? (
        <div className="notes-outline-empty">No headings in this note.</div>
      ) : (
        <ul ref={listRef} className="notes-outline-list" role="tree" aria-label="Document headings">
          {headings.map((heading, idx) => {
            if (!isOutlineHeadingVisible(headings, idx, collapsedIds)) return null;
            const isCollapsed = collapsedIds.has(heading.id);
            const isActive = visibleActiveId === heading.id;
            const indentDepth = Math.max(0, heading.level - minLevel);
            return (
              <li
                key={heading.id}
                className={`notes-outline-item level-${heading.level}${isActive ? ' active' : ''}`}
                role="treeitem"
                aria-level={heading.level}
                aria-expanded={heading.hasChildren ? !isCollapsed : undefined}
                style={{ paddingLeft: `${8 + indentDepth * 14}px` }}
              >
                {heading.hasChildren ? (
                  <button
                    type="button"
                    className="notes-outline-caret"
                    onClick={() => toggleHeadingCollapse(heading.id)}
                    aria-label={isCollapsed ? `Expand ${heading.text}` : `Collapse ${heading.text}`}
                    aria-expanded={!isCollapsed}
                  >
                    <Icon
                      name="chevron-down"
                      size={12}
                      className={`project-caret${isCollapsed ? ' closed' : ''}`}
                    />
                  </button>
                ) : (
                  <span className="notes-outline-caret-spacer" aria-hidden="true" />
                )}
                <button
                  type="button"
                  className={`notes-outline-link${isActive ? ' active' : ''}`}
                  data-outline-id={heading.id}
                  data-outline-line={heading.lineNumber}
                  data-outline-slug={heading.slug}
                  aria-current={isActive ? 'location' : undefined}
                  onClick={() => handleHeadingClick(heading)}
                  title={`${heading.text} (H${heading.level})`}
                >
                  <span className="notes-outline-text">{heading.text}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );

  if (variant === 'sheet') {
    return (
      <div className="notes-outline-sheet-wrap">
        <div
          className="notes-outline-sheet-backdrop"
          onClick={onClose}
          role="presentation"
        />
        <div
          className="notes-outline-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Note outline"
          data-testid="notes-outline-sheet"
        >
          <div className="notes-outline-header">
            <div className="notes-outline-title">
              <Icon name="outline" size={15} />
              <strong>Outline</strong>
              <span className="project-count">{headings.length}</span>
            </div>
            <div className="notes-outline-actions">
              <button
                type="button"
                className="notes-outline-icon-btn"
                onClick={onClose}
                aria-label="Close outline"
              >
                <Icon name="close" size={15} />
              </button>
            </div>
          </div>
          {renderBody()}
        </div>
      </div>
    );
  }

  if (variant === 'floating') {
    const hasCustomPos = typeof pref.x === 'number' && typeof pref.y === 'number';
    const collapsed = pref.collapsed;
    return (
      <aside
        ref={floatingRef}
        className={`notes-outline-panel notes-outline-floating${collapsed ? ' is-collapsed' : ''}${isDragging ? ' is-dragging' : ''}`}
        role="region"
        aria-label="Note outline"
        data-testid="notes-outline-floating"
        style={{
          width: `${pref.width}px`,
          ...(collapsed ? {} : { maxHeight: `min(${pref.height}px, calc(100vh - ${topInset + 32}px))` }),
          ...(hasCustomPos
            ? { left: `${pref.x}px`, top: `${pref.y}px`, right: 'auto' }
            : {
                top: `${topInset + OUTLINE_FLOATING_MARGIN}px`,
                right: `${OUTLINE_FLOATING_MARGIN + rightInset}px`,
                left: 'auto',
              }),
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.defaultPrevented) {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <div
          className="notes-outline-header notes-outline-drag-handle"
          title="Drag to move · double-click to collapse"
          onPointerDown={startFloatingDrag}
          onDoubleClick={(e) => {
            if (!isInteractiveDragTarget(e.target) && onChangeCollapsed) {
              onChangeCollapsed(!collapsed);
            }
          }}
        >
          <div className="notes-outline-title">
            <Icon name="grip" size={12} className="notes-outline-grip" />
            <Icon name="outline" size={14} />
            <strong>Outline</strong>
            {collapsed && activeHeading ? (
              <span className="notes-outline-collapsed-current" title={activeHeading.text}>
                · {activeHeading.text}
              </span>
            ) : (
              <span className="project-count">{headings.length}</span>
            )}
          </div>
          <div className="notes-outline-actions">
            {onChangeCollapsed && (
              <button
                type="button"
                className="notes-outline-icon-btn"
                onClick={() => onChangeCollapsed(!collapsed)}
                aria-label={collapsed ? 'Expand outline' : 'Collapse outline'}
                aria-expanded={!collapsed}
                title={collapsed ? 'Expand outline' : 'Collapse outline'}
              >
                <Icon
                  name="chevron-down"
                  size={14}
                  className={`project-caret${collapsed ? ' closed' : ''}`}
                />
              </button>
            )}
            {onChangeMode && (
              <button
                type="button"
                className="notes-outline-icon-btn"
                onClick={() => onChangeMode('docked')}
                aria-label="Dock outline to right"
                title="Dock to right"
              >
                <Icon name="dock-right" size={14} />
              </button>
            )}
            <button
              type="button"
              className="notes-outline-icon-btn"
              onClick={onClose}
              aria-label="Close outline"
              title="Close outline (Ctrl/Cmd+Shift+O)"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
        {!collapsed && renderBody()}
      </aside>
    );
  }

  // Docked desktop right-side panel
  return (
    <div
      className={`notes-outline-panel notes-outline-docked${inTabbedDock ? ' in-tabbed-dock' : ''}`}
      role="region"
      aria-label="Note outline"
      data-testid="notes-outline-docked"
    >
      <div className="notes-outline-header">
        <div className="notes-outline-title">
          {!inTabbedDock ? (
            <>
              <Icon name="outline" size={14} />
              <strong>Outline</strong>
              <span className="project-count">{headings.length}</span>
            </>
          ) : (
            <span className="notes-outline-subtitle">
              {headings.length} {headings.length === 1 ? 'heading' : 'headings'}
            </span>
          )}
        </div>
        <div className="notes-outline-actions">
          {onChangeMode && (
            <button
              type="button"
              className="notes-outline-icon-btn"
              onClick={() => onChangeMode('floating')}
              aria-label="Float outline panel"
              title="Float over editor"
            >
              <Icon name="float-window" size={14} />
            </button>
          )}
          <button
            type="button"
            className="notes-outline-icon-btn"
            onClick={onClose}
            aria-label="Close outline"
            title="Close outline (Ctrl/Cmd+Shift+O)"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>
      {renderBody()}
    </div>
  );
}
