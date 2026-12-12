import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type {
  NoteAnnotation,
  NoteAnnotationInkData,
  NoteAnnotationInkStroke,
  NoteAnnotationInkTool,
} from '@pocketagent/protocol';
import {
  BLOCK_ELEMENT_SELECTOR,
  INK_DEFAULT_OPACITY,
  buildInkStrokeSvgPath,
  computeElementBlockFingerprint,
  createInkStrokeId,
  findHitStrokeIndex,
  findNearestHeadingAnchorForElement,
  findTargetBlockElement,
  isEligibleBlockElement,
  isWidthMismatch,
  pixelToNormalized,
  resolveBlockElementByFingerprint,
  simplifyAndQuantizeStroke,
} from '../../notes/ink-engine.js';
import { Icon } from '../Icon.js';
import { formatExcerpt } from './helpers.js';
import {
  InkCanvas,
  extractCoalescedInkPoints,
  shouldInkCanvasAcceptPointer,
  shouldInkCanvasPreventTouch,
  type InkCanvasHistoryState,
  type InkCanvasTool,
} from './InkCanvas.js';

/**
 * PA-285 (ported from IQB IN-109 `ProseInkOverlay.tsx`):
 * Page Ink mode overlay anchored to individual content blocks by fingerprint
 * (`<heading>:<tag>:<hash8>`). When the rendered block width differs from the
 * recorded `refWidth` by > 25%, renders an "Ink markup (drawn on wider screen)"
 * chip that opens an aspect-ratio-preserved modal preview instead of distorting
 * strokes across reflowed lines.
 */

export interface ProseInkBlockRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface ResolvedProseInkEntry {
  annotation: NoteAnnotation;
  targetRef: string;
  rect: ProseInkBlockRect;
  headingAnchor: string | null;
  quoteExcerpt: string;
  widthMismatch: boolean;
}

export interface ProseInkOverlayProps {
  bodyRef: RefObject<HTMLElement | null>;
  annotations: readonly NoteAnnotation[];
  annotationsVisible?: boolean;
  pageInkActive: boolean;
  readOnly?: boolean;
  focusedAnnotationId?: string | null;
  tool: InkCanvasTool;
  color: string;
  strokeWidth: number;
  pencilOnly: boolean;
  undoRedoSignal?: { type: 'undo' | 'redo'; seq: number } | null;
  layoutTick?: number;
  onPenDetected?: () => void;
  onSaveBlockInk: (payload: {
    existing: NoteAnnotation | null;
    targetRef: string;
    headingAnchor: string | null;
    quoteExcerpt: string;
    inkData: NoteAnnotationInkData;
  }) => void;
  onDeleteAnnotation: (annotation: NoteAnnotation) => void;
  onHistoryStateChange?: (state: InkCanvasHistoryState) => void;
  onOrphanedChange?: (orphanedIds: string[]) => void;
  /** Optional pre-resolved entries for deterministic unit testing in Node. */
  testEntries?: ResolvedProseInkEntry[];
}

function findBlockUnderPoint(
  bodyEl: HTMLElement,
  clientX: number,
  clientY: number,
  fallbackTarget: EventTarget | null,
): HTMLElement | null {
  const doc = bodyEl.ownerDocument;
  if (doc && typeof doc.elementsFromPoint === 'function') {
    const stack = doc.elementsFromPoint(clientX, clientY);
    for (const el of stack) {
      if (!bodyEl.contains(el)) continue;
      const block = findTargetBlockElement(bodyEl, el);
      if (block) return block;
    }
  }
  const direct = findTargetBlockElement(bodyEl, fallbackTarget);
  if (direct) return direct;

  // Fallback geometric hit-test across eligible blocks inside bodyEl
  const blocks = Array.from(bodyEl.querySelectorAll<HTMLElement>(BLOCK_ELEMENT_SELECTOR));
  for (const el of blocks) {
    if (!isEligibleBlockElement(el)) continue;
    const r = el.getBoundingClientRect();
    if (
      clientX >= r.left - 16 &&
      clientX <= r.right + 16 &&
      clientY >= r.top - 12 &&
      clientY <= r.bottom + 12
    ) {
      return el;
    }
  }
  return null;
}

export function ProseInkOverlay({
  bodyRef,
  annotations,
  annotationsVisible = true,
  pageInkActive,
  readOnly = false,
  focusedAnnotationId = null,
  tool,
  color,
  strokeWidth,
  pencilOnly,
  undoRedoSignal = null,
  layoutTick = 0,
  onPenDetected,
  onSaveBlockInk,
  onDeleteAnnotation,
  onHistoryStateChange,
  onOrphanedChange,
  testEntries,
}: ProseInkOverlayProps): JSX.Element {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [resolvedEntries, setResolvedEntries] = useState<ResolvedProseInkEntry[]>(
    () => testEntries ?? [],
  );
  const [previewModalAnn, setPreviewModalAnn] = useState<NoteAnnotation | null>(null);
  const [draftStroke, setDraftStroke] = useState<{
    targetRef: string;
    rect: ProseInkBlockRect;
    stroke: NoteAnnotationInkStroke;
  } | null>(null);

  const proseAnnotations = useMemo(
    () =>
      annotations.filter(
        (a) =>
          a.deleted !== true &&
          a.kind === 'ink' &&
          a.anchorType === 'block' &&
          a.inkData?.mode === 'prose_overlay',
      ),
    [annotations],
  );

  const measureEntries = useCallback(() => {
    if (testEntries !== undefined) return;
    const bodyEl = bodyRef.current;
    if (!bodyEl) {
      setResolvedEntries([]);
      onOrphanedChange?.([]);
      return;
    }

    const bodyRect = bodyEl.getBoundingClientRect();
    const next: ResolvedProseInkEntry[] = [];
    const orphanedIds: string[] = [];

    for (const ann of proseAnnotations) {
      const targetRef = ann.targetRef || '';
      const ink = ann.inkData;
      if (!targetRef || !ink) {
        orphanedIds.push(ann.id);
        continue;
      }
      const blockEl = resolveBlockElementByFingerprint(bodyEl, targetRef);
      if (!blockEl) {
        orphanedIds.push(ann.id);
        continue;
      }
      const r = blockEl.getBoundingClientRect();
      const width = r.width > 0 ? r.width : ink.refWidth;
      const height = r.height > 0 ? r.height : ink.refHeight;
      next.push({
        annotation: ann,
        targetRef,
        rect: {
          top: Math.round(r.top - bodyRect.top),
          left: Math.round(r.left - bodyRect.left),
          width: Math.round(width),
          height: Math.round(height),
        },
        headingAnchor: ann.headingAnchor,
        quoteExcerpt: ann.quote.exact || (blockEl.textContent || '').trim().slice(0, 120),
        widthMismatch: isWidthMismatch(width, ink.refWidth),
      });
    }

    setResolvedEntries(next);
    onOrphanedChange?.(orphanedIds);
  }, [bodyRef, proseAnnotations, onOrphanedChange, testEntries]);

  useEffect(() => {
    if (testEntries !== undefined) {
      setResolvedEntries(testEntries);
      return;
    }
    measureEntries();
  }, [measureEntries, layoutTick, testEntries]);

  useEffect(() => {
    if (testEntries !== undefined) return;
    const bodyEl = bodyRef.current;
    if (!bodyEl || typeof window === 'undefined') return;
    const onResize = () => measureEntries();
    window.addEventListener('resize', onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => measureEntries());
      ro.observe(bodyEl);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [bodyRef, measureEntries, testEntries]);

  // Close modal on Escape
  useEffect(() => {
    if (!previewModalAnn || typeof window === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPreviewModalAnn(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewModalAnn]);

  // History stack for Page Ink mode (stores targetRef + previous/next InkData)
  const undoStackRef = useRef<
    Array<{
      targetRef: string;
      prevInk: NoteAnnotationInkData;
      nextInk: NoteAnnotationInkData;
      headingAnchor: string | null;
      quoteExcerpt: string;
    }>
  >([]);
  const redoStackRef = useRef<
    Array<{
      targetRef: string;
      prevInk: NoteAnnotationInkData;
      nextInk: NoteAnnotationInkData;
      headingAnchor: string | null;
      quoteExcerpt: string;
    }>
  >([]);
  const lastSignalSeqRef = useRef<number>(undoRedoSignal?.seq ?? 0);

  const emitHistory = useCallback(() => {
    onHistoryStateChange?.({
      canUndo: undoStackRef.current.length > 0,
      canRedo: redoStackRef.current.length > 0,
    });
  }, [onHistoryStateChange]);

  const proseByTargetRef = useMemo(() => {
    const map = new Map<string, NoteAnnotation>();
    for (const ann of proseAnnotations) {
      if (ann.targetRef) map.set(ann.targetRef, ann);
    }
    return map;
  }, [proseAnnotations]);

  useEffect(() => {
    if (!undoRedoSignal || undoRedoSignal.seq === lastSignalSeqRef.current) return;
    lastSignalSeqRef.current = undoRedoSignal.seq;
    if (!pageInkActive || readOnly) return;

    if (undoRedoSignal.type === 'undo') {
      const item = undoStackRef.current.pop();
      if (!item) return;
      redoStackRef.current.push(item);
      emitHistory();
      const existing = proseByTargetRef.get(item.targetRef) ?? null;
      onSaveBlockInk({
        existing,
        targetRef: item.targetRef,
        headingAnchor: item.headingAnchor,
        quoteExcerpt: item.quoteExcerpt,
        inkData: item.prevInk,
      });
    } else if (undoRedoSignal.type === 'redo') {
      const item = redoStackRef.current.pop();
      if (!item) return;
      undoStackRef.current.push(item);
      emitHistory();
      const existing = proseByTargetRef.get(item.targetRef) ?? null;
      onSaveBlockInk({
        existing,
        targetRef: item.targetRef,
        headingAnchor: item.headingAnchor,
        quoteExcerpt: item.quoteExcerpt,
        inkData: item.nextInk,
      });
    }
  }, [undoRedoSignal, pageInkActive, readOnly, proseByTargetRef, onSaveBlockInk, emitHistory]);

  // Non-passive touchstart / touchmove on the Page Ink stage for stylus palm rejection
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl || testEntries !== undefined) return;

    const onTouchStart = (e: TouchEvent) => {
      const first = e.touches[0] as (Touch & { touchType?: string }) | undefined;
      if (
        shouldInkCanvasPreventTouch({
          interactive: pageInkActive && !readOnly,
          pencilOnly,
          touchCount: e.touches.length,
          touchType: first?.touchType,
        })
      ) {
        e.preventDefault();
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const first = e.touches[0] as (Touch & { touchType?: string }) | undefined;
      if (
        shouldInkCanvasPreventTouch({
          interactive: pageInkActive && !readOnly,
          pencilOnly,
          touchCount: e.touches.length,
          touchType: first?.touchType,
        })
      ) {
        e.preventDefault();
      }
    };

    stageEl.addEventListener('touchstart', onTouchStart, { passive: false });
    stageEl.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      stageEl.removeEventListener('touchstart', onTouchStart);
      stageEl.removeEventListener('touchmove', onTouchMove);
    };
  }, [pageInkActive, readOnly, pencilOnly, testEntries]);

  // Active Page Ink drawing session over arbitrary note blocks
  const activeSessionRef = useRef<{
    pointerId: number;
    targetRef: string;
    headingAnchor: string | null;
    quoteExcerpt: string;
    blockScreenRect: { left: number; top: number; width: number; height: number };
    localRect: ProseInkBlockRect;
    existing: NoteAnnotation | null;
    stroke: NoteAnnotationInkStroke | null;
    erasing: boolean;
    eraseBaseInk: NoteAnnotationInkData | null;
    eraseCurrentInk: NoteAnnotationInkData | null;
    eraseChanged: boolean;
  } | null>(null);

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pageInkActive || readOnly || !bodyRef.current) return;
    if ((e.target as Element | null)?.closest?.('[data-prose-chip="true"]')) return;
    if (e.pointerType === 'pen') onPenDetected?.();
    if (!shouldInkCanvasAcceptPointer(pencilOnly, e.pointerType, e.button)) return;

    const bodyEl = bodyRef.current;
    const blockEl = findBlockUnderPoint(bodyEl, e.clientX, e.clientY, e.target);
    if (!blockEl) return;

    e.preventDefault();
    e.stopPropagation();

    try {
      stageRef.current?.setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }

    const bodyRect = bodyEl.getBoundingClientRect();
    const bRect = blockEl.getBoundingClientRect();
    const targetRef = computeElementBlockFingerprint(bodyEl, blockEl);
    const headingAnchor = findNearestHeadingAnchorForElement(bodyEl, blockEl);
    const quoteExcerpt = (blockEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const existing = proseByTargetRef.get(targetRef) ?? null;

    const localRect: ProseInkBlockRect = {
      top: Math.round(bRect.top - bodyRect.top),
      left: Math.round(bRect.left - bodyRect.left),
      width: Math.max(1, Math.round(bRect.width)),
      height: Math.max(1, Math.round(bRect.height)),
    };
    const blockScreenRect = {
      left: bRect.left,
      top: bRect.top,
      width: Math.max(1, bRect.width),
      height: Math.max(1, bRect.height),
    };

    if (tool === 'eraser') {
      if (!existing?.inkData || existing.inkData.strokes.length === 0) return;
      const baseInk = existing.inkData;
      const [nx, ny] = pixelToNormalized(
        e.clientX - blockScreenRect.left,
        e.clientY - blockScreenRect.top,
        blockScreenRect.width,
        blockScreenRect.height,
        false,
      );
      const hitIdx = findHitStrokeIndex(
        baseInk.strokes,
        nx,
        ny,
        baseInk.refWidth,
        baseInk.refHeight,
      );
      let workingInk = baseInk;
      let changed = false;
      if (hitIdx >= 0) {
        const nextStrokes = baseInk.strokes.slice();
        nextStrokes.splice(hitIdx, 1);
        workingInk = { ...baseInk, strokes: nextStrokes };
        changed = true;
        onSaveBlockInk({
          existing,
          targetRef,
          headingAnchor,
          quoteExcerpt,
          inkData: workingInk,
        });
      }
      activeSessionRef.current = {
        pointerId: e.pointerId,
        targetRef,
        headingAnchor,
        quoteExcerpt,
        blockScreenRect,
        localRect,
        existing,
        stroke: null,
        erasing: true,
        eraseBaseInk: baseInk,
        eraseCurrentInk: workingInk,
        eraseChanged: changed,
      };
      return;
    }

    const inkTool: NoteAnnotationInkTool = tool === 'ink_highlighter' ? 'highlighter' : 'pen';
    const pts = extractCoalescedInkPoints(e.nativeEvent, blockScreenRect, true);
    const created: NoteAnnotationInkStroke = {
      id: createInkStrokeId(),
      tool: inkTool,
      color,
      width: strokeWidth,
      opacity: INK_DEFAULT_OPACITY[inkTool],
      points: pts,
    };

    activeSessionRef.current = {
      pointerId: e.pointerId,
      targetRef,
      headingAnchor,
      quoteExcerpt,
      blockScreenRect,
      localRect,
      existing,
      stroke: created,
      erasing: false,
      eraseBaseInk: null,
      eraseCurrentInk: null,
      eraseChanged: false,
    };
    setDraftStroke({ targetRef, rect: localRect, stroke: created });
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const sess = activeSessionRef.current;
    if (!sess || sess.pointerId !== e.pointerId) return;
    if (!shouldInkCanvasAcceptPointer(pencilOnly, e.pointerType)) return;

    if (sess.erasing) {
      const curInk = sess.eraseCurrentInk;
      if (!curInk || curInk.strokes.length === 0) return;
      const pts = extractCoalescedInkPoints(e.nativeEvent, sess.blockScreenRect, true);
      let nextStrokes = curInk.strokes;
      let changed = false;
      for (const [nx, ny] of pts) {
        const hitIdx = findHitStrokeIndex(
          nextStrokes,
          nx,
          ny,
          curInk.refWidth,
          curInk.refHeight,
        );
        if (hitIdx >= 0) {
          const copy = nextStrokes.slice();
          copy.splice(hitIdx, 1);
          nextStrokes = copy;
          changed = true;
        }
      }
      if (changed) {
        const nextInk: NoteAnnotationInkData = { ...curInk, strokes: nextStrokes };
        sess.eraseCurrentInk = nextInk;
        sess.eraseChanged = true;
        onSaveBlockInk({
          existing: sess.existing,
          targetRef: sess.targetRef,
          headingAnchor: sess.headingAnchor,
          quoteExcerpt: sess.quoteExcerpt,
          inkData: nextInk,
        });
      }
      return;
    }

    if (!sess.stroke) return;
    const pts = extractCoalescedInkPoints(e.nativeEvent, sess.blockScreenRect, true);
    if (pts.length === 0) return;
    const updated: NoteAnnotationInkStroke = {
      ...sess.stroke,
      points: [...sess.stroke.points, ...pts],
    };
    sess.stroke = updated;
    setDraftStroke({ targetRef: sess.targetRef, rect: sess.localRect, stroke: updated });
  };

  const finishStagePointer = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const sess = activeSessionRef.current;
    if (!sess || sess.pointerId !== e.pointerId) return;
    activeSessionRef.current = null;
    setDraftStroke(null);
    try {
      stageRef.current?.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }

    if (sess.erasing) {
      if (sess.eraseChanged && sess.eraseBaseInk && sess.eraseCurrentInk) {
        undoStackRef.current.push({
          targetRef: sess.targetRef,
          prevInk: sess.eraseBaseInk,
          nextInk: sess.eraseCurrentInk,
          headingAnchor: sess.headingAnchor,
          quoteExcerpt: sess.quoteExcerpt,
        });
        redoStackRef.current = [];
        emitHistory();
      }
      return;
    }

    if (cancelled || !sess.stroke || sess.stroke.points.length === 0) return;

    const existingInk = sess.existing?.inkData;
    const refWidth = existingInk?.refWidth || sess.localRect.width;
    const refHeight = existingInk?.refHeight || sess.localRect.height;
    const prevInk: NoteAnnotationInkData = existingInk ?? {
      version: 1,
      mode: 'prose_overlay',
      refWidth,
      refHeight,
      strokes: [],
    };
    const simplified = simplifyAndQuantizeStroke(sess.stroke, refWidth, refHeight);
    const nextInk: NoteAnnotationInkData = {
      version: 1,
      mode: 'prose_overlay',
      refWidth,
      refHeight,
      strokes: [...prevInk.strokes, simplified],
    };

    undoStackRef.current.push({
      targetRef: sess.targetRef,
      prevInk,
      nextInk,
      headingAnchor: sess.headingAnchor,
      quoteExcerpt: sess.quoteExcerpt,
    });
    redoStackRef.current = [];
    emitHistory();

    onSaveBlockInk({
      existing: sess.existing,
      targetRef: sess.targetRef,
      headingAnchor: sess.headingAnchor,
      quoteExcerpt: sess.quoteExcerpt,
      inkData: nextInk,
    });
  };

  const visibleEntries = annotationsVisible || pageInkActive ? resolvedEntries : [];
  const draftOnlyNewBlock =
    draftStroke && !visibleEntries.some((e) => e.targetRef === draftStroke.targetRef)
      ? draftStroke
      : null;

  return (
    <>
      <div
        ref={stageRef}
        className={`pa-prose-ink-layer${pageInkActive && !readOnly ? ' is-active' : ''}`}
        data-annotation-ui="true"
        data-tts-skip="true"
        data-page-ink={pageInkActive && !readOnly ? 'true' : 'false'}
        style={{
          pointerEvents: pageInkActive && !readOnly ? 'auto' : 'none',
          touchAction: pageInkActive && !readOnly ? (pencilOnly ? 'pan-y pinch-zoom' : 'none') : 'auto',
        }}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={(e) => finishStagePointer(e, false)}
        onPointerCancel={(e) => finishStagePointer(e, true)}
      >
        {visibleEntries.map((entry) => {
          const { annotation, rect, widthMismatch, targetRef } = entry;
          const ink = annotation.inkData;
          if (!ink) return null;
          const isFocused = focusedAnnotationId === annotation.id;

          if (widthMismatch) {
            return (
              <div
                key={annotation.id}
                className={`pa-prose-ink-mismatch-anchor${isFocused ? ' pa-ann-pulse' : ''}`}
                style={{ top: rect.top, left: rect.left, width: rect.width }}
                data-annotation-ui="true"
                data-tts-skip="true"
                data-prose-chip="true"
                data-ann-ink-id={annotation.id}
              >
                <button
                  type="button"
                  className="pa-prose-ink-mismatch-chip"
                  onClick={() => setPreviewModalAnn(annotation)}
                >
                  <Icon name="monitor-smartphone" size={13} />
                  <span>Ink markup (drawn on wider screen)</span>
                </button>
              </div>
            );
          }

          const mergedStrokes =
            draftStroke && draftStroke.targetRef === targetRef
              ? [...ink.strokes, draftStroke.stroke]
              : ink.strokes;

          return (
            <div
              key={annotation.id}
              className={`pa-prose-ink-box${isFocused ? ' pa-ann-pulse' : ''}`}
              style={{
                top: rect.top,
                left: rect.left,
                width: rect.width,
                height: rect.height,
              }}
              data-annotation-ui="true"
              data-tts-skip="true"
              data-ann-ink-id={annotation.id}
            >
              <InkCanvas
                strokes={mergedStrokes}
                refWidth={ink.refWidth}
                refHeight={ink.refHeight}
                interactive={false}
                allowMarginBleed={true}
              />
            </div>
          );
        })}

        {draftOnlyNewBlock && (
          <div
            className="pa-prose-ink-box is-draft"
            style={{
              top: draftOnlyNewBlock.rect.top,
              left: draftOnlyNewBlock.rect.left,
              width: draftOnlyNewBlock.rect.width,
              height: draftOnlyNewBlock.rect.height,
            }}
            data-annotation-ui="true"
            data-tts-skip="true"
          >
            <InkCanvas
              strokes={[draftOnlyNewBlock.stroke]}
              refWidth={draftOnlyNewBlock.rect.width}
              refHeight={draftOnlyNewBlock.rect.height}
              interactive={false}
              allowMarginBleed={true}
            />
          </div>
        )}
      </div>

      {previewModalAnn?.inkData && (
        <div
          className="pa-ann-composer-backdrop"
          data-annotation-ui="true"
          data-tts-skip="true"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) setPreviewModalAnn(null);
          }}
        >
          <div
            className="pa-prose-ink-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Ink markup preview"
            data-annotation-ui="true"
            data-testid="pa-prose-ink-modal"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="pa-prose-ink-modal-head">
              <div className="pa-prose-ink-modal-title">
                <Icon name="monitor-smartphone" size={15} />
                <span>
                  Ink markup (drawn at {Math.round(previewModalAnn.inkData.refWidth)}px width)
                </span>
              </div>
              <div className="pa-ann-inline-actions">
                {!readOnly && (
                  <button
                    type="button"
                    className="pa-ann-icon-btn danger"
                    aria-label="Delete prose ink"
                    title="Delete ink markup"
                    onClick={() => {
                      onDeleteAnnotation(previewModalAnn);
                      setPreviewModalAnn(null);
                    }}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="pa-ann-icon-btn"
                  aria-label="Close preview"
                  onClick={() => setPreviewModalAnn(null)}
                >
                  <Icon name="close" size={15} />
                </button>
              </div>
            </div>
            {previewModalAnn.quote.exact && (
              <div className="pa-ann-quote-chip">
                “{formatExcerpt(previewModalAnn.quote.exact, 140)}”
              </div>
            )}
            <div
              className="pa-prose-ink-modal-canvas"
              style={{
                aspectRatio: `${previewModalAnn.inkData.refWidth} / ${Math.max(40, previewModalAnn.inkData.refHeight)}`,
              }}
            >
              <svg
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                style={{ width: '100%', height: '100%', overflow: 'visible' }}
              >
                {previewModalAnn.inkData.strokes.map((st) => {
                  const d = buildInkStrokeSvgPath(
                    st,
                    previewModalAnn.inkData!.refWidth,
                    previewModalAnn.inkData!.refHeight,
                    'normalized',
                  );
                  return d ? (
                    <path
                      key={st.id}
                      d={d}
                      fill={st.color}
                      fillOpacity={st.opacity}
                      style={st.tool === 'highlighter' ? { mixBlendMode: 'multiply' } : undefined}
                    />
                  ) : null;
                })}
              </svg>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
