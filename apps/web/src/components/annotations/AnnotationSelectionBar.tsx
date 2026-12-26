import { useEffect, useRef, useState, type RefObject } from 'react';
import type { NoteAnnotation, NoteAnnotationColor } from '@pocketagent/protocol';
import { extractSelectionAnchor } from '../../notes/annotations-dom.js';
import { extractSurroundingContext } from '../../notes/note-translate.js';
import { Icon } from '../Icon.js';
import type { TranslateRequestPayload } from './TranslatePopover.js';
import {
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_META,
  getNativeDockBottomReserve,
  isCoarsePointerDevice,
  toNoteSelectionAnchor,
  type AnchoredRect,
  type NoteSelectionAnchor,
} from './helpers.js';
import { useVisualViewportInset } from './useVisualViewportInset.js';

/**
 * PA-282 (ported from IQB `SelectionPopover.tsx`):
 * Read-mode text selection bar for personal annotations.
 *
 * - Desktop (`pointer: fine`): floating bar above/below the selected range.
 * - Phone / Touch (`pointer: coarse`): docked bottom bar above
 *   `var(--safe-bottom)` + `--vv-kb-inset`, with eager selection
 *   snapshot (`selectionchange` debounced ~140 ms + `touchend`) so iOS Safari
 *   collapsing the native selection on tap never loses the range.
 * - Supports re-attach mode when re-anchoring an unanchored annotation.
 */

export interface SelectionSnapshot {
  text: string;
  top: number;
  left: number;
  below: boolean;
  anchor: NoteSelectionAnchor | null;
  rect: AnchoredRect;
  /** PA-286: Surrounding paragraph/block text for translation disambiguation. */
  surroundingText?: string | null;
}

export interface AnnotationSelectionBarProps {
  containerRef: RefObject<HTMLElement | null>;
  vaultId: string;
  notePath: string;
  noteTitle: string;
  /** True when sidecar is `invalid` (read-only): disables creation controls. */
  readOnly?: boolean;
  /** When set, shows a primary "Re-attach here" action to re-anchor this orphaned annotation. */
  reattachingAnnotation?: NoteAnnotation | null;
  onQuickHighlight?: (color: NoteAnnotationColor, anchor: NoteSelectionAnchor) => void;
  onStartCompose?: (
    kind: 'remark' | 'callout',
    anchor: NoteSelectionAnchor,
    triggerRect?: AnchoredRect,
  ) => void;
  /** PA-285: Insert an inline SketchCalloutCard anchored to the selected text (Read mode only). */
  onStartSketch?: (anchor: NoteSelectionAnchor) => void;
  /** Hook for 4/5 Ask AI flow (opens vault AI chat with the selected quote in 2/5). */
  onAskAi?: (anchor: NoteSelectionAnchor) => void;
  /** PA-286: Open context-aware Fast AI Translate popover for the current selection. */
  onTranslate?: (payload: TranslateRequestPayload) => void;
  onConfirmReattach?: (annotation: NoteAnnotation, anchor: NoteSelectionAnchor) => void;
  onCancelReattach?: () => void;
  /**
   * PA-283: Externally driven selection snapshot (used by desktop CodeMirror 6
   * Live & Source modes so the editor reuses this exact toolbar).
   */
  externalSnapshot?: SelectionSnapshot | null;
  onDismissExternalSnapshot?: () => void;
  /** Optional overrides used for deterministic SSR/unit testing in Node. */
  testSnapshot?: SelectionSnapshot | null;
  testMode?: 'desktop' | 'coarse';
}

export function captureSelectionSnapshot(opts: {
  container: HTMLElement | null;
  selection: Selection | null;
  vaultId: string;
  notePath: string;
  noteTitle: string;
  coarse: boolean;
  viewportWidth: number;
  viewportHeight: number;
}): SelectionSnapshot | null {
  const {
    container,
    selection,
    vaultId,
    notePath,
    noteTitle,
    coarse,
    viewportWidth,
    viewportHeight,
  } = opts;
  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const text = selection.toString().trim();
  if (text.length < 1) return null;

  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;

  const startEl =
    range.startContainer.nodeType === 1
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  if (startEl?.closest?.('[data-annotation-ui="true"]')) return null;

  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return null;

  const extracted = extractSelectionAnchor(container, range, {
    vaultId,
    notePath,
    noteTitle,
  });
  if (!extracted) return null;

  const anchor = toNoteSelectionAnchor(extracted, {
    vaultId,
    notePath,
    noteTitle,
  });

  const below = coarse || rect.top < 110;
  const left = Math.max(170, Math.min(viewportWidth - 170, rect.left + rect.width / 2));
  const top = below
    ? Math.min(viewportHeight - 64, rect.bottom + 10)
    : Math.max(56, rect.top - 10);

  return {
    text: text.slice(0, 4_000),
    top,
    left,
    below,
    anchor,
    rect: {
      top: rect.top,
      left: rect.left,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    },
    surroundingText: extractSurroundingContext(range.startContainer, container),
  };
}

export function AnnotationSelectionBar({
  containerRef,
  vaultId,
  notePath,
  noteTitle,
  readOnly = false,
  reattachingAnnotation = null,
  onQuickHighlight,
  onStartCompose,
  onStartSketch,
  onAskAi,
  onTranslate,
  onConfirmReattach,
  onCancelReattach,
  externalSnapshot,
  onDismissExternalSnapshot,
  testSnapshot,
  testMode,
}: AnnotationSelectionBarProps): JSX.Element | null {
  const [popover, setPopover] = useState<SelectionSnapshot | null>(testSnapshot ?? null);
  const [coarseDevice, setCoarseDevice] = useState<boolean>(() =>
    testMode ? testMode === 'coarse' : isCoarsePointerDevice(),
  );
  const lastBarInteractionRef = useRef(0);

  const isExternalDriven = externalSnapshot !== undefined;
  const activePopover =
    testSnapshot !== undefined ? testSnapshot : isExternalDriven ? externalSnapshot : popover;
  const isCoarse = testMode ? testMode === 'coarse' : isExternalDriven ? false : coarseDevice;

  useVisualViewportInset(Boolean(activePopover && isCoarse));

  useEffect(() => {
    if (testMode) return;
    setCoarseDevice(isCoarsePointerDevice());
  }, [testMode]);

  useEffect(() => {
    if (testSnapshot !== undefined || isExternalDriven) return;
    let selTimer: number | null = null;

    const updateSelection = (): void => {
      const coarse = isCoarsePointerDevice();
      setCoarseDevice(coarse);
      const snap = captureSelectionSnapshot({
        container: containerRef.current,
        selection: window.getSelection(),
        vaultId,
        notePath,
        noteTitle,
        coarse,
        viewportWidth: window.innerWidth,
        viewportHeight: Math.max(200, window.innerHeight - getNativeDockBottomReserve()),
      });

      if (snap) {
        setPopover(snap);
        return;
      }

      // On iOS/iPadOS Safari, tapping a button inside our docked touch bar can
      // collapse the native selection before the click fires; preserve the snapshot briefly.
      if (coarse && Date.now() - lastBarInteractionRef.current < 450) {
        return;
      }
      setPopover(null);
    };

    const scheduleUpdate = (delayMs: number): void => {
      if (selTimer !== null) window.clearTimeout(selTimer);
      selTimer = window.setTimeout(updateSelection, delayMs);
    };

    const onMouseUp = (): void => scheduleUpdate(10);
    const onKeyUp = (): void => scheduleUpdate(10);
    const onTouchEnd = (): void => scheduleUpdate(80);
    const onSelectionChange = (): void => scheduleUpdate(140);
    const onScroll = (): void => {
      if (!isCoarsePointerDevice()) {
        setPopover(null);
      }
    };
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Element | null;
      if (target?.closest?.('[data-selection-bar="true"]')) {
        lastBarInteractionRef.current = Date.now();
        return;
      }
      if (isCoarsePointerDevice()) {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) {
          setPopover(null);
        }
      }
    };

    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (selTimer !== null) window.clearTimeout(selTimer);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll);
    };
  }, [containerRef, vaultId, notePath, noteTitle, testSnapshot, isExternalDriven]);

  if (!activePopover || !activePopover.anchor) return null;
  const anchor = activePopover.anchor;

  const clearNativeAndDismiss = (): void => {
    if (isExternalDriven) {
      onDismissExternalSnapshot?.();
      return;
    }
    if (typeof window !== 'undefined') {
      window.getSelection()?.removeAllRanges();
    }
    setPopover(null);
  };

  const handleQuickHighlight = (color: NoteAnnotationColor): void => {
    if (readOnly || !onQuickHighlight) return;
    clearNativeAndDismiss();
    onQuickHighlight(color, anchor);
  };

  const handleStartCompose = (kind: 'remark' | 'callout'): void => {
    if (readOnly || !onStartCompose) return;
    const { rect } = activePopover;
    clearNativeAndDismiss();
    onStartCompose(kind, anchor, rect);
  };

  const handleStartSketch = (): void => {
    if (readOnly || !onStartSketch) return;
    clearNativeAndDismiss();
    onStartSketch(anchor);
  };

  const handleAskAi = (): void => {
    if (!onAskAi) return;
    clearNativeAndDismiss();
    onAskAi(anchor);
  };

  const handleTranslate = (): void => {
    if (!onTranslate) return;
    const { text, rect, surroundingText } = activePopover;
    const fallbackSurrounding = `${anchor.prefix}${anchor.exact}${anchor.suffix}`
      .replace(/\s+/g, ' ')
      .trim();
    const payload: TranslateRequestPayload = {
      text,
      anchorRect: rect,
      anchor,
      context: {
        articleTitle: noteTitle || null,
        sectionHeading: anchor.headingLabel ?? null,
        surroundingText: surroundingText || fallbackSurrounding || null,
      },
    };
    clearNativeAndDismiss();
    onTranslate(payload);
  };

  const handleConfirmReattach = (): void => {
    if (!reattachingAnnotation || !onConfirmReattach) return;
    clearNativeAndDismiss();
    onConfirmReattach(reattachingAnnotation, anchor);
  };

  const markBarInteraction = (): void => {
    lastBarInteractionRef.current = Date.now();
  };

  const canCreate = !readOnly && (Boolean(onQuickHighlight) || Boolean(onStartCompose) || Boolean(onStartSketch));
  const hasAnyAction =
    Boolean(reattachingAnnotation && onConfirmReattach) ||
    canCreate ||
    Boolean(onAskAi) ||
    Boolean(onTranslate);
  if (!hasAnyAction) return null;

  const renderButtons = (): JSX.Element => {
    if (reattachingAnnotation && onConfirmReattach) {
      return (
        <>
          <button
            type="button"
            className="pa-selection-btn is-primary"
            onClick={handleConfirmReattach}
          >
            <Icon name="check" size={13} />
            <span>Re-attach here</span>
          </button>
          {onCancelReattach && (
            <button
              type="button"
              className="pa-selection-btn"
              onClick={() => {
                clearNativeAndDismiss();
                onCancelReattach();
              }}
            >
              <Icon name="close" size={13} />
              <span>Cancel</span>
            </button>
          )}
        </>
      );
    }

    return (
      <>
        {!readOnly && onQuickHighlight && (
          <>
            <span className="pa-selection-colors" role="group" aria-label="Highlight color">
              {ANNOTATION_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className="pa-selection-color-dot"
                  style={{ backgroundColor: ANNOTATION_COLOR_META[color].dot }}
                  aria-label={`Highlight ${ANNOTATION_COLOR_META[color].label}`}
                  title={`Highlight ${ANNOTATION_COLOR_META[color].label}`}
                  onClick={() => handleQuickHighlight(color)}
                />
              ))}
            </span>
            <span className="pa-selection-sep" aria-hidden="true" />
          </>
        )}
        {!readOnly && onStartCompose && (
          <>
            <button
              type="button"
              className="pa-selection-btn"
              onClick={() => handleStartCompose('remark')}
            >
              <Icon name="message-square" size={13} />
              <span>Remark</span>
            </button>
            <button
              type="button"
              className="pa-selection-btn"
              onClick={() => handleStartCompose('callout')}
            >
              <Icon name="callout" size={13} />
              <span>Callout</span>
            </button>
            {onStartSketch && (
              <button
                type="button"
                className="pa-selection-btn"
                onClick={handleStartSketch}
                title="Insert a handwritten sketch card below this paragraph"
              >
                <Icon name="sketch" size={13} />
                <span>+ Sketch</span>
              </button>
            )}
            {(onAskAi || onTranslate) && <span className="pa-selection-sep" aria-hidden="true" />}
          </>
        )}
        {!readOnly && !onStartCompose && onStartSketch && (
          <>
            <button
              type="button"
              className="pa-selection-btn"
              onClick={handleStartSketch}
              title="Insert a handwritten sketch card below this paragraph"
            >
              <Icon name="sketch" size={13} />
              <span>+ Sketch</span>
            </button>
            {(onAskAi || onTranslate) && <span className="pa-selection-sep" aria-hidden="true" />}
          </>
        )}
        {onAskAi && (
          <button type="button" className="pa-selection-btn" onClick={handleAskAi}>
            <Icon name="sparkles" size={13} />
            <span>Ask AI</span>
          </button>
        )}
        {onTranslate && (
          <button type="button" className="pa-selection-btn" onClick={handleTranslate}>
            <Icon name="languages" size={13} />
            <span>Translate</span>
          </button>
        )}
        {isCoarse && (
          <button
            type="button"
            className="pa-selection-btn pa-selection-close"
            aria-label="Dismiss selection bar"
            onClick={clearNativeAndDismiss}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </>
    );
  };

  if (isCoarse) {
    return (
      <div
        className="pa-selection-dock"
        role="toolbar"
        aria-label="Touch selection actions"
        data-selection-bar="true"
        data-annotation-ui="true"
        onPointerDown={markBarInteraction}
        onTouchStart={markBarInteraction}
        onMouseDown={(e) => e.preventDefault()}
      >
        <div className="pa-selection-dock-inner">{renderButtons()}</div>
      </div>
    );
  }

  return (
    <div
      className={`pa-selection-bar${activePopover.below ? ' is-below' : ''}`}
      role="toolbar"
      aria-label="Selection actions"
      data-selection-bar="true"
      data-annotation-ui="true"
      style={{ top: activePopover.top, left: activePopover.left }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {renderButtons()}
    </div>
  );
}
