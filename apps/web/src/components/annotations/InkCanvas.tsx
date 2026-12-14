import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  NoteAnnotationInkPoint,
  NoteAnnotationInkStroke,
  NoteAnnotationInkTool,
} from '@pocketagent/protocol';
import {
  INK_DEFAULT_OPACITY,
  buildInkStrokeSvgPath,
  createInkStrokeId,
  findHitStrokeIndex,
  pixelToNormalized,
  simplifyAndQuantizeStroke,
} from '../../notes/ink-engine.js';

/**
 * PA-285 (ported from IQB IN-109 `InkCanvas.tsx`):
 * Normalized `viewBox="0 0 1 1"` vector SVG freehand ink surface supporting
 * `getCoalescedEvents()`, stylus pressure ribbons, iPadOS palm rejection
 * (Pencil Only vs Touch + Pen), Pen / Ink highlighter / stroke eraser, and
 * per-surface undo/redo history.
 */

export type InkCanvasTool = 'pen' | 'ink_highlighter' | 'eraser';

export interface InkCanvasHistoryState {
  canUndo: boolean;
  canRedo: boolean;
}

export interface InkCanvasHandle {
  undo: () => void;
  redo: () => void;
  clear: () => void;
}

export interface InkCanvasProps {
  strokes: readonly NoteAnnotationInkStroke[];
  refWidth: number;
  refHeight: number;
  onChangeStrokes?: (
    nextStrokes: NoteAnnotationInkStroke[],
    reason: 'draw' | 'erase' | 'undo' | 'redo' | 'clear',
  ) => void;
  interactive?: boolean;
  tool?: InkCanvasTool;
  color?: string;
  strokeWidth?: number;
  opacity?: number;
  pencilOnly?: boolean;
  allowMarginBleed?: boolean;
  onPenDetected?: () => void;
  onHistoryStateChange?: (state: InkCanvasHistoryState) => void;
  undoRedoSignal?: { type: 'undo' | 'redo'; seq: number } | null;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
}

export function shouldInkCanvasAcceptPointer(
  pencilOnly: boolean,
  pointerType: string,
  button?: number,
): boolean {
  if (pointerType === 'mouse' && button !== undefined && button !== 0) {
    return false;
  }
  if (pencilOnly) {
    return pointerType === 'pen';
  }
  return true;
}

export function shouldInkCanvasPreventTouch(opts: {
  interactive: boolean;
  pencilOnly: boolean;
  touchCount: number;
  touchType?: string;
}): boolean {
  if (!opts.interactive) return false;
  if (opts.touchCount !== 1) return false;
  if (opts.touchType === 'stylus') return true;
  if (!opts.pencilOnly) return true;
  return false;
}

export function applyStrokeEraseAtPoint(
  strokes: readonly NoteAnnotationInkStroke[],
  nx: number,
  ny: number,
  refWidth: number,
  refHeight: number,
  eraserRadiusPx = 12,
): NoteAnnotationInkStroke[] | null {
  const hitIdx = findHitStrokeIndex(strokes, nx, ny, refWidth, refHeight, eraserRadiusPx);
  if (hitIdx < 0) return null;
  const next = strokes.slice();
  next.splice(hitIdx, 1);
  return next;
}

export interface InkStrokeHistory {
  undoStack: NoteAnnotationInkStroke[][];
  redoStack: NoteAnnotationInkStroke[][];
}

function cloneStrokes(strokes: readonly NoteAnnotationInkStroke[]): NoteAnnotationInkStroke[] {
  return strokes.map((s) => ({ ...s, points: [...s.points] }));
}

export function createInkStrokeHistory(): InkStrokeHistory {
  return { undoStack: [], redoStack: [] };
}

export function pushInkStrokeHistory(
  history: InkStrokeHistory,
  prevStrokes: readonly NoteAnnotationInkStroke[],
): InkCanvasHistoryState {
  history.undoStack.push(cloneStrokes(prevStrokes));
  history.redoStack = [];
  return { canUndo: history.undoStack.length > 0, canRedo: false };
}

export function undoInkStrokeHistory(
  history: InkStrokeHistory,
  currentStrokes: readonly NoteAnnotationInkStroke[],
): { strokes: NoteAnnotationInkStroke[]; state: InkCanvasHistoryState } | null {
  const prev = history.undoStack.pop();
  if (!prev) return null;
  history.redoStack.push(cloneStrokes(currentStrokes));
  return {
    strokes: prev,
    state: { canUndo: history.undoStack.length > 0, canRedo: history.redoStack.length > 0 },
  };
}

export function redoInkStrokeHistory(
  history: InkStrokeHistory,
  currentStrokes: readonly NoteAnnotationInkStroke[],
): { strokes: NoteAnnotationInkStroke[]; state: InkCanvasHistoryState } | null {
  const next = history.redoStack.pop();
  if (!next) return null;
  history.undoStack.push(cloneStrokes(currentStrokes));
  return {
    strokes: next,
    state: { canUndo: history.undoStack.length > 0, canRedo: history.redoStack.length > 0 },
  };
}

export function extractCoalescedInkPoints(
  ev: PointerEvent,
  rect: { left: number; top: number; width: number; height: number },
  allowMarginBleed = false,
): NoteAnnotationInkPoint[] {
  const coalesced =
    typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : null;
  let events: PointerEvent[] =
    coalesced && coalesced.length > 0 ? Array.from(coalesced) : [ev];
  if (events.length > 1) {
    events = events
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const ta = Number.isFinite(a.item.timeStamp) ? a.item.timeStamp : 0;
        const tb = Number.isFinite(b.item.timeStamp) ? b.item.timeStamp : 0;
        return ta !== tb ? ta - tb : a.idx - b.idx;
      })
      .map((x) => x.item);
  }
  const out: NoteAnnotationInkPoint[] = [];
  for (const item of events) {
    const [nx, ny] = pixelToNormalized(
      item.clientX - rect.left,
      item.clientY - rect.top,
      rect.width,
      rect.height,
      !allowMarginBleed,
    );
    const rawP = item.pressure;
    const pressure =
      item.pointerType === 'pen'
        ? Number.isFinite(rawP) && rawP > 0
          ? Math.min(1, rawP)
          : 0.5
        : 0.5;
    out.push([nx, ny, pressure]);
  }
  return out;
}

export const InkCanvas = forwardRef<InkCanvasHandle, InkCanvasProps>(function InkCanvas(
  {
    strokes,
    refWidth,
    refHeight,
    onChangeStrokes,
    interactive = true,
    tool = 'pen',
    color = '#0f172a',
    strokeWidth = 3.5,
    opacity,
    pencilOnly = false,
    allowMarginBleed = false,
    onPenDetected,
    onHistoryStateChange,
    undoRedoSignal,
    className,
    style,
    ariaLabel = 'Freehand ink canvas',
  },
  ref,
) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [activeStroke, setActiveStroke] = useState<NoteAnnotationInkStroke | null>(null);

  const strokesRef = useRef<readonly NoteAnnotationInkStroke[]>(strokes);
  strokesRef.current = strokes;
  const activeStrokeRef = useRef<NoteAnnotationInkStroke | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const erasingRef = useRef(false);
  const eraseSnapshotRef = useRef<NoteAnnotationInkStroke[] | null>(null);
  const eraseChangedRef = useRef(false);

  const historyRef = useRef<InkStrokeHistory>(createInkStrokeHistory());
  const lastSignalSeqRef = useRef<number>(undoRedoSignal?.seq ?? 0);

  const emitHistoryState = useCallback(() => {
    onHistoryStateChange?.({
      canUndo: historyRef.current.undoStack.length > 0,
      canRedo: historyRef.current.redoStack.length > 0,
    });
  }, [onHistoryStateChange]);

  const undo = useCallback(() => {
    const res = undoInkStrokeHistory(historyRef.current, strokesRef.current);
    if (!res) return;
    emitHistoryState();
    onChangeStrokes?.(res.strokes, 'undo');
  }, [emitHistoryState, onChangeStrokes]);

  const redo = useCallback(() => {
    const res = redoInkStrokeHistory(historyRef.current, strokesRef.current);
    if (!res) return;
    emitHistoryState();
    onChangeStrokes?.(res.strokes, 'redo');
  }, [emitHistoryState, onChangeStrokes]);

  const clear = useCallback(() => {
    if (strokesRef.current.length === 0) return;
    pushInkStrokeHistory(historyRef.current, strokesRef.current);
    emitHistoryState();
    onChangeStrokes?.([], 'clear');
  }, [emitHistoryState, onChangeStrokes]);

  useImperativeHandle(ref, () => ({ undo, redo, clear }), [undo, redo, clear]);

  useEffect(() => {
    if (!undoRedoSignal || undoRedoSignal.seq === lastSignalSeqRef.current) return;
    lastSignalSeqRef.current = undoRedoSignal.seq;
    if (undoRedoSignal.type === 'undo') undo();
    else if (undoRedoSignal.type === 'redo') redo();
  }, [undoRedoSignal, undo, redo]);

  // Non-passive touchstart / touchmove for iPadOS Apple Pencil palm rejection.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const onTouchStart = (e: TouchEvent) => {
      const first = e.touches[0] as (Touch & { touchType?: string }) | undefined;
      if (
        shouldInkCanvasPreventTouch({
          interactive,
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
          interactive,
          pencilOnly,
          touchCount: e.touches.length,
          touchType: first?.touchType,
        })
      ) {
        e.preventDefault();
      }
    };

    svg.addEventListener('touchstart', onTouchStart, { passive: false });
    svg.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      svg.removeEventListener('touchstart', onTouchStart);
      svg.removeEventListener('touchmove', onTouchMove);
    };
  }, [interactive, pencilOnly]);

  const getBoxRect = useCallback(() => {
    const svg = svgRef.current;
    if (!svg) {
      return { left: 0, top: 0, width: Math.max(1, refWidth), height: Math.max(1, refHeight) };
    }
    const r = svg.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width > 0 ? r.width : Math.max(1, refWidth),
      height: r.height > 0 ? r.height : Math.max(1, refHeight),
    };
  }, [refWidth, refHeight]);

  const handlePointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!interactive) return;
    if (e.pointerType === 'pen') {
      onPenDetected?.();
    }
    if (!shouldInkCanvasAcceptPointer(pencilOnly, e.pointerType, e.button)) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const svg = svgRef.current;
    try {
      svg?.setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore pointer capture failures in non-supporting environments */
    }

    const rect = getBoxRect();
    pointerIdRef.current = e.pointerId;

    if (tool === 'eraser') {
      erasingRef.current = true;
      eraseSnapshotRef.current = strokesRef.current.map((s) => ({ ...s, points: [...s.points] }));
      eraseChangedRef.current = false;
      const [nx, ny] = pixelToNormalized(
        e.clientX - rect.left,
        e.clientY - rect.top,
        rect.width,
        rect.height,
        !allowMarginBleed,
      );
      const next = applyStrokeEraseAtPoint(
        strokesRef.current,
        nx,
        ny,
        refWidth,
        refHeight,
      );
      if (next) {
        eraseChangedRef.current = true;
        onChangeStrokes?.(next, 'erase');
      }
      return;
    }

    const inkTool: NoteAnnotationInkTool = tool === 'ink_highlighter' ? 'highlighter' : 'pen';
    const pts = extractCoalescedInkPoints(e.nativeEvent, rect, allowMarginBleed);
    const created: NoteAnnotationInkStroke = {
      id: createInkStrokeId(),
      tool: inkTool,
      color,
      width: strokeWidth,
      opacity: opacity ?? INK_DEFAULT_OPACITY[inkTool],
      points: pts,
    };
    activeStrokeRef.current = created;
    setActiveStroke(created);
  };

  const handlePointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!interactive || pointerIdRef.current !== e.pointerId) return;
    if (!shouldInkCanvasAcceptPointer(pencilOnly, e.pointerType)) return;

    const rect = getBoxRect();

    if (erasingRef.current && tool === 'eraser') {
      const pts = extractCoalescedInkPoints(e.nativeEvent, rect, allowMarginBleed);
      let working = strokesRef.current;
      let changed = false;
      for (const [nx, ny] of pts) {
        const next = applyStrokeEraseAtPoint(working, nx, ny, refWidth, refHeight);
        if (next) {
          working = next;
          changed = true;
        }
      }
      if (changed) {
        eraseChangedRef.current = true;
        onChangeStrokes?.(working as NoteAnnotationInkStroke[], 'erase');
      }
      return;
    }

    const cur = activeStrokeRef.current;
    if (!cur) return;
    const pts = extractCoalescedInkPoints(e.nativeEvent, rect, allowMarginBleed);
    if (pts.length === 0) return;

    const updated: NoteAnnotationInkStroke = {
      ...cur,
      points: [...cur.points, ...pts],
    };
    activeStrokeRef.current = updated;
    setActiveStroke(updated);
  };

  const finishStrokeSession = (e: ReactPointerEvent<SVGSVGElement>, cancelled: boolean) => {
    if (pointerIdRef.current !== e.pointerId) return;
    pointerIdRef.current = null;
    try {
      svgRef.current?.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }

    if (erasingRef.current) {
      erasingRef.current = false;
      if (eraseChangedRef.current && eraseSnapshotRef.current) {
        pushInkStrokeHistory(historyRef.current, eraseSnapshotRef.current);
        emitHistoryState();
      }
      eraseSnapshotRef.current = null;
      eraseChangedRef.current = false;
      return;
    }

    const finished = activeStrokeRef.current;
    activeStrokeRef.current = null;
    setActiveStroke(null);
    if (!finished || cancelled || finished.points.length === 0) return;

    const simplified = simplifyAndQuantizeStroke(finished, refWidth, refHeight);
    pushInkStrokeHistory(historyRef.current, strokesRef.current);
    emitHistoryState();
    onChangeStrokes?.([...strokesRef.current, simplified], 'draw');
  };

  const renderedPaths = useMemo(() => {
    const all = activeStroke ? [...strokes, activeStroke] : strokes;
    return all.map((st) => ({
      id: st.id,
      tool: st.tool,
      color: st.color,
      opacity: st.opacity,
      d: buildInkStrokeSvgPath(st, refWidth, refHeight, 'normalized'),
    }));
  }, [strokes, activeStroke, refWidth, refHeight]);

  const svgClasses = [
    'pa-ink-svg',
    interactive ? 'is-interactive' : 'is-readonly',
    interactive && tool === 'eraser' ? 'is-eraser' : '',
    className || '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <svg
      ref={svgRef}
      className={svgClasses}
      viewBox="0 0 1 1"
      preserveAspectRatio="none"
      role={interactive ? 'img' : undefined}
      aria-label={interactive ? ariaLabel : undefined}
      aria-hidden={interactive ? undefined : 'true'}
      data-annotation-ui="true"
      data-tts-skip="true"
      data-pencil-only={pencilOnly ? 'true' : 'false'}
      style={{
        pointerEvents: interactive ? 'auto' : 'none',
        touchAction: interactive ? (pencilOnly ? 'pan-y pinch-zoom' : 'none') : 'auto',
        overflow: allowMarginBleed ? 'visible' : 'hidden',
        ...style,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishStrokeSession(e, false)}
      onPointerCancel={(e) => finishStrokeSession(e, true)}
    >
      {renderedPaths.map((item) =>
        item.d ? (
          <path
            key={item.id}
            d={item.d}
            fill={item.color}
            fillOpacity={item.opacity}
            style={item.tool === 'highlighter' ? { mixBlendMode: 'multiply' } : undefined}
          />
        ) : null,
      )}
    </svg>
  );
});
