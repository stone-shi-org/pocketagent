import { useCallback, useEffect, useRef, useState } from 'react';
import { nativeBridge } from '../native-bridge.js';
import {
  clampOutlineWidth,
  OUTLINE_PANEL_MAX_WIDTH,
  OUTLINE_PANEL_MIN_WIDTH,
} from '../notes/outline-panel-pref.js';
import { Icon } from './Icon.js';

export type NotesRightDockTab = 'outline' | 'backlinks' | 'annotations' | 'study';

export interface NotesRightDockProps {
  showOutline: boolean;
  showBacklinks: boolean;
  showAnnotations?: boolean;
  showStudy?: boolean;
  activeTab: NotesRightDockTab;
  onSelectTab: (tab: NotesRightDockTab) => void;
  width: number;
  onResizeWidth: (width: number) => void;
  outlineCount: number;
  backlinksCount: number;
  annotationsCount?: number;
  studyBadge?: string | null;
  /** Narrow desktop mode: float over the right edge of the note instead of squeezing the editor. */
  overlay?: boolean;
  onDismissOverlay?: () => void;
  renderOutline: (inTabbedDock: boolean) => JSX.Element;
  renderBacklinks: (inTabbedDock: boolean) => JSX.Element;
  renderAnnotations?: (inTabbedDock: boolean) => JSX.Element;
  renderStudy?: (inTabbedDock: boolean) => JSX.Element;
}

/**
 * PA-204 (Notes v2): Desktop right-side inspector dock hosting docked Outline
 * and Backlinks side-by-side with the note content pane. When both panels are
 * open simultaneously they tab cleanly (`Outline | Backlinks`) instead of
 * overlapping or squeezing vertically.
 */
export function NotesRightDock({
  showOutline,
  showBacklinks,
  showAnnotations = false,
  showStudy = false,
  activeTab,
  onSelectTab,
  width,
  onResizeWidth,
  outlineCount,
  backlinksCount,
  annotationsCount = 0,
  studyBadge = null,
  overlay = false,
  onDismissOverlay,
  renderOutline,
  renderBacklinks,
  renderAnnotations,
  renderStudy,
}: NotesRightDockProps): JSX.Element | null {
  const [resizing, setResizing] = useState(false);
  const rafRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const handle = e.currentTarget;
      const startX = e.clientX;
      const startW = width;
      setResizing(true);
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }

      let pendingX: number | null = null;
      const apply = (clientX: number): void => {
        const nextW = clampOutlineWidth(startW + (startX - clientX));
        onResizeWidth(nextW);
      };

      const onMove = (ev: PointerEvent): void => {
        pendingX = ev.clientX;
        if (rafRef.current !== null) return;
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          if (pendingX !== null) apply(pendingX);
        });
      };

      const onEnd = (ev: PointerEvent): void => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onEnd);
        handle.removeEventListener('pointercancel', onEnd);
        try {
          handle.releasePointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        apply(ev.clientX);
        document.body.style.userSelect = prevUserSelect;
        setResizing(false);
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onEnd);
      handle.addEventListener('pointercancel', onEnd);
    },
    [width, onResizeWidth],
  );

  const canShowAnnotations = Boolean(showAnnotations && renderAnnotations);
  const canShowStudy = Boolean(showStudy && renderStudy);
  const openTabs: NotesRightDockTab[] = [];
  if (showOutline) openTabs.push('outline');
  if (showBacklinks) openTabs.push('backlinks');
  if (canShowAnnotations) openTabs.push('annotations');
  if (canShowStudy) openTabs.push('study');

  if (openTabs.length === 0) return null;

  const tabbed = openTabs.length > 1;
  const resolvedTab: NotesRightDockTab = openTabs.includes(activeTab)
    ? activeTab
    : openTabs[0]!;

  return (
    <>
      {overlay && (
        <div
          className="notes-right-dock-backdrop"
          role="presentation"
          onClick={onDismissOverlay}
        />
      )}
      <aside
        className={`notes-right-dock${overlay ? ' notes-right-dock--overlay' : ''}${resizing ? ' is-resizing' : ''}`}
        style={{ width: `${clampOutlineWidth(width)}px` }}
        aria-label="Note inspector"
        data-testid="notes-right-dock"
      >
        {!overlay && (
          <div
            className="notes-right-dock-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize right panel"
            aria-valuemin={OUTLINE_PANEL_MIN_WIDTH}
            aria-valuemax={OUTLINE_PANEL_MAX_WIDTH}
            aria-valuenow={clampOutlineWidth(width)}
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') {
                e.preventDefault();
                onResizeWidth(clampOutlineWidth(width + 16));
              } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                onResizeWidth(clampOutlineWidth(width - 16));
              }
            }}
          />
        )}

      {tabbed && (
        <div className="notes-right-dock-tabs" role="tablist" aria-label="Right panel tabs">
          {showOutline && (
            <button
              type="button"
              role="tab"
              aria-selected={resolvedTab === 'outline'}
              className={`notes-right-dock-tab${resolvedTab === 'outline' ? ' active' : ''}`}
              onClick={() => {
                if (resolvedTab !== 'outline') nativeBridge.haptic('selection');
                onSelectTab('outline');
              }}
            >
              <Icon name="outline" size={13} />
              <span>Outline</span>
              <span className="project-count">{outlineCount}</span>
            </button>
          )}
          {showBacklinks && (
            <button
              type="button"
              role="tab"
              aria-selected={resolvedTab === 'backlinks'}
              className={`notes-right-dock-tab${resolvedTab === 'backlinks' ? ' active' : ''}`}
              onClick={() => {
                if (resolvedTab !== 'backlinks') nativeBridge.haptic('selection');
                onSelectTab('backlinks');
              }}
            >
              <Icon name="link" size={13} />
              <span>Backlinks</span>
              <span className="project-count">{backlinksCount}</span>
            </button>
          )}
          {canShowAnnotations && (
            <button
              type="button"
              role="tab"
              aria-selected={resolvedTab === 'annotations'}
              className={`notes-right-dock-tab${resolvedTab === 'annotations' ? ' active' : ''}`}
              onClick={() => {
                if (resolvedTab !== 'annotations') nativeBridge.haptic('selection');
                onSelectTab('annotations');
              }}
            >
              <Icon name="highlighter" size={13} />
              <span>Annotations</span>
              <span className="project-count">{annotationsCount}</span>
            </button>
          )}
          {canShowStudy && (
            <button
              type="button"
              role="tab"
              data-testid="notes-right-dock-tab-study"
              aria-selected={resolvedTab === 'study'}
              className={`notes-right-dock-tab${resolvedTab === 'study' ? ' active' : ''}`}
              onClick={() => {
                if (resolvedTab !== 'study') nativeBridge.haptic('selection');
                onSelectTab('study');
              }}
            >
              <Icon name="brain" size={13} />
              <span>Study</span>
              {studyBadge && <span className="project-count">{studyBadge}</span>}
            </button>
          )}
        </div>
      )}

      <div className="notes-right-dock-body">
        {resolvedTab === 'outline'
          ? renderOutline(tabbed)
          : resolvedTab === 'backlinks'
            ? renderBacklinks(tabbed)
            : resolvedTab === 'annotations'
              ? renderAnnotations?.(tabbed)
              : renderStudy?.(tabbed)}
      </div>
    </aside>
    </>
  );
}
