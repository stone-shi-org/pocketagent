import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  clampSplitRatio,
  SPLIT_VIEW_DEFAULT_RATIO,
  SPLIT_VIEW_MAX_RATIO,
  SPLIT_VIEW_MIN_RATIO,
  type SplitEditorMode,
  type SplitEditorSide,
} from '../notes/split-view-pref.js';
import { Icon } from './Icon.js';

export interface NoteSplitViewProps {
  editorMode: SplitEditorMode;
  editorSide: SplitEditorSide;
  /** Fraction of split container width given to the left pane (0.25..0.75). */
  ratio: number;
  scrollSync: boolean;
  /** Label shown in the preview pane header (defaults to "Read Preview"). */
  previewLabel?: string;
  onChangeEditorMode: (mode: SplitEditorMode) => void;
  onToggleScrollSync: () => void;
  onSwapSides: () => void;
  onCloseSplit: () => void;
  onChangeRatio: (ratio: number) => void;
  onCommitRatio: (ratio: number) => void;
  editorPane: ReactNode;
  previewPane: ReactNode;
}

const KEYBOARD_RATIO_STEP = 0.05;

/**
 * Side-by-side split view container for Notes (Option 1 layout):
 * - Editor pane header owns the `[ Source | Live ]` switch and scroll-sync toggle.
 * - Preview pane header shows the preview label, `Swap`, and `Close split`.
 * - Flex `order` swaps left/right visually without detaching CodeMirror or resetting scroll.
 */
export function NoteSplitView({
  editorMode,
  editorSide,
  ratio,
  scrollSync,
  previewLabel = 'Read Preview',
  onChangeEditorMode,
  onToggleScrollSync,
  onSwapSides,
  onCloseSplit,
  onChangeRatio,
  onCommitRatio,
  editorPane,
  previewPane,
}: NoteSplitViewProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const latestRatioRef = useRef(clampSplitRatio(ratio));
  latestRatioRef.current = clampSplitRatio(ratio);

  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const handleDividerPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const container = containerRef.current;
      if (!container) return;
      e.preventDefault();

      const updateFromClientX = (clientX: number): number => {
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return latestRatioRef.current;
        const next = clampSplitRatio((clientX - rect.left) / rect.width);
        latestRatioRef.current = next;
        onChangeRatio(next);
        return next;
      };

      setDragging(true);
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onPointerMove = (moveEvent: PointerEvent): void => {
        updateFromClientX(moveEvent.clientX);
      };

      const finish = (): void => {
        cleanup();
        onCommitRatio(latestRatioRef.current);
      };

      const cleanup = (): void => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setDragging(false);
        dragCleanupRef.current = null;
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [onChangeRatio, onCommitRatio],
  );

  const handleDividerDoubleClick = useCallback(() => {
    latestRatioRef.current = SPLIT_VIEW_DEFAULT_RATIO;
    onChangeRatio(SPLIT_VIEW_DEFAULT_RATIO);
    onCommitRatio(SPLIT_VIEW_DEFAULT_RATIO);
  }, [onChangeRatio, onCommitRatio]);

  const handleDividerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      let next: number | null = null;
      if (e.key === 'ArrowLeft') {
        next = clampSplitRatio(latestRatioRef.current - KEYBOARD_RATIO_STEP);
      } else if (e.key === 'ArrowRight') {
        next = clampSplitRatio(latestRatioRef.current + KEYBOARD_RATIO_STEP);
      } else if (e.key === 'Home') {
        next = SPLIT_VIEW_MIN_RATIO;
      } else if (e.key === 'End') {
        next = SPLIT_VIEW_MAX_RATIO;
      } else if (e.key === 'Enter' || e.key === '0') {
        next = SPLIT_VIEW_DEFAULT_RATIO;
      }
      if (next === null) return;
      e.preventDefault();
      latestRatioRef.current = next;
      onChangeRatio(next);
      onCommitRatio(next);
    },
    [onChangeRatio, onCommitRatio],
  );

  const safeRatio = clampSplitRatio(ratio);
  const editorIsLeft = editorSide === 'left';
  const editorFlex = editorIsLeft ? safeRatio : clampSplitRatio(1 - safeRatio);
  const previewFlex = editorIsLeft ? clampSplitRatio(1 - safeRatio) : safeRatio;

  return (
    <div
      ref={containerRef}
      className={`notes-split-view${dragging ? ' is-dragging' : ''}`}
      data-testid="notes-split-view"
      data-editor-side={editorSide}
    >
      <div
        className="notes-split-pane notes-split-pane--editor"
        data-testid="notes-split-editor-pane"
        style={{ flex: `${editorFlex} 1 0%`, order: editorIsLeft ? 0 : 2 }}
      >
        <div className="notes-split-pane-header" data-testid="notes-split-editor-header">
          <div
            className="notes-split-mode-switch"
            role="group"
            aria-label="Split editor mode"
          >
            <button
              type="button"
              className={`notes-split-mode-btn${editorMode === 'source' ? ' active' : ''}`}
              aria-pressed={editorMode === 'source'}
              data-testid="notes-split-mode-source"
              onClick={() => onChangeEditorMode('source')}
              title="Source mode (raw markdown)"
            >
              Source
            </button>
            <button
              type="button"
              className={`notes-split-mode-btn${editorMode === 'live' ? ' active' : ''}`}
              aria-pressed={editorMode === 'live'}
              data-testid="notes-split-mode-live"
              onClick={() => onChangeEditorMode('live')}
              title="Live preview editor"
            >
              Live
            </button>
          </div>
          <div className="notes-split-pane-actions">
            <button
              type="button"
              className={`notes-split-action-btn notes-split-sync-btn${scrollSync ? ' active' : ''}`}
              aria-pressed={scrollSync}
              data-testid="notes-split-sync-btn"
              onClick={onToggleScrollSync}
              title={
                scrollSync
                  ? 'Scroll sync is ON — click to unlock independent scrolling'
                  : 'Scroll sync is OFF — click to sync editor and preview scroll'
              }
            >
              <Icon name="arrow-up-down" size={13} />
              <span>Sync</span>
            </button>
          </div>
        </div>
        <div className="notes-split-pane-body">{editorPane}</div>
      </div>

      <div
        className="notes-split-divider"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize split panes"
        aria-valuemin={Math.round(SPLIT_VIEW_MIN_RATIO * 100)}
        aria-valuemax={Math.round(SPLIT_VIEW_MAX_RATIO * 100)}
        aria-valuenow={Math.round(safeRatio * 100)}
        tabIndex={0}
        data-testid="notes-split-divider"
        title="Drag to resize panes (double-click to reset 50/50)"
        style={{ order: 1 }}
        onPointerDown={handleDividerPointerDown}
        onDoubleClick={handleDividerDoubleClick}
        onKeyDown={handleDividerKeyDown}
      >
        <span className="notes-split-divider-grip" aria-hidden="true" />
      </div>

      <div
        className="notes-split-pane notes-split-pane--preview"
        data-testid="notes-split-preview-pane"
        style={{ flex: `${previewFlex} 1 0%`, order: editorIsLeft ? 2 : 0 }}
      >
        <div className="notes-split-pane-header" data-testid="notes-split-preview-header">
          <span className="notes-split-preview-title">
            <Icon name="eye" size={13} />
            <span>{previewLabel}</span>
          </span>
          <div className="notes-split-pane-actions">
            <button
              type="button"
              className="notes-split-action-btn"
              data-testid="notes-split-swap-btn"
              onClick={onSwapSides}
              title="Swap editor and preview sides"
              aria-label="Swap editor and preview sides"
            >
              <Icon name="arrow-left-right" size={13} />
              <span>Swap</span>
            </button>
            <button
              type="button"
              className="notes-split-action-btn notes-split-close-btn"
              data-testid="notes-split-close-btn"
              onClick={onCloseSplit}
              title="Close split view"
              aria-label="Close split view"
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
        <div className="notes-split-pane-body">{previewPane}</div>
      </div>
    </div>
  );
}
