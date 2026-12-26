import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { NoteAnnotation, NoteAnnotationColor } from '@pocketagent/protocol';
import { extractSelectionAnchor } from '../../notes/annotations-dom.js';
import {
  getNativeDockBottomReserve,
  toNoteSelectionAnchor,
  type NoteSelectionAnchor,
} from './helpers.js';

/**
 * PA-285 (Epic PA-280, Notes Annotations 5/5; ported from IQB IN-106 `usePencilHighlight.ts`):
 * Apple Pencil swipe-to-highlight for Read mode.
 *
 * - Non-passive `touchstart`/`touchmove` calls `preventDefault()` ONLY for
 *   stylus (`Touch.touchType === 'stylus'`) on prose; finger scroll and
 *   multi-touch pinch-zoom stay 100% native.
 * - Movement `<= 8 px` acts as a normal tap (opens popover or follows link);
 *   `> 8 px` draws live preview rectangles via `Range.getClientRects()` and
 *   commits an optimistic highlight on pointerup with a floating quick pill.
 * - Detects Apple Pencil on the first `pointerType === 'pen'` event anywhere
 *   in the document so the Pencil-mode pill appears automatically.
 */

export const PENCIL_SWIPE_THRESHOLD_PX = 8;

export interface CaretPoint {
  node: Node;
  offset: number;
}

export interface PreviewRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface PostPencilHighlight {
  annotationId: string | null;
  color: NoteAnnotationColor;
  anchor: NoteSelectionAnchor;
  top: number;
  left: number;
}

type CaretPositionDoc = {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

const INTERACTIVE_STYLUS_SELECTOR =
  'a, button, video, audio, input, textarea, select, label, [data-note-path], [data-note-create], [data-note-tag], [data-annotation-ui="true"]';

/**
 * Returns true if the target belongs to an interactive control or annotation UI
 * where stylus touch/pointer events must NOT be hijacked into highlighting.
 */
export function shouldIgnorePencilTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Node).nodeType !== 'number') return false;
  const el =
    (target as Node).nodeType === 1
      ? (target as Element)
      : (target as Node).parentElement;
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(el.closest(INTERACTIVE_STYLUS_SELECTOR));
}

/**
 * Pure check for non-passive `touchstart`/`touchmove` palm rejection:
 * Returns true ONLY when the first touch is an Apple Pencil (`touchType === 'stylus'`)
 * on note prose (never on interactive controls, and never for multi-touch pinch-zoom).
 */
export function shouldPreventStylusTouch(opts: {
  enabled: boolean;
  touchCount: number;
  touchType?: string;
  target: EventTarget | null;
}): boolean {
  if (!opts.enabled) return false;
  if (opts.touchCount !== 1) return false;
  if (opts.touchType !== 'stylus') return false;
  if (shouldIgnorePencilTarget(opts.target)) return false;
  return true;
}

/**
 * Pure movement threshold check: `<= 8px` is a tap (opens popover/link),
 * `> 8px` is a Pencil swipe-to-highlight gesture.
 */
export function isPenSwipeMovement(
  startX: number,
  startY: number,
  curX: number,
  curY: number,
  thresholdPx = PENCIL_SWIPE_THRESHOLD_PX,
): boolean {
  return Math.hypot(curX - startX, curY - startY) > thresholdPx;
}

/**
 * Resolves a DOM CaretPoint from viewport coordinates using `caretRangeFromPoint`
 * (WebKit/Blink) with `caretPositionFromPoint` (Firefox/W3C) fallback.
 */
export function resolveCaretPoint(
  doc: Document,
  clientX: number,
  clientY: number,
): CaretPoint | null {
  if (typeof doc.caretRangeFromPoint === 'function') {
    const r = doc.caretRangeFromPoint(clientX, clientY);
    if (r && r.startContainer) {
      return { node: r.startContainer, offset: r.startOffset };
    }
  }
  const dPos = doc as unknown as CaretPositionDoc;
  if (typeof dPos.caretPositionFromPoint === 'function') {
    const pos = dPos.caretPositionFromPoint(clientX, clientY);
    if (pos && pos.offsetNode) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  return null;
}

function isNodeInsideProse(node: Node, root: HTMLElement): boolean {
  if (!root.contains(node)) return false;
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === 1 && (cur as HTMLElement).getAttribute('data-annotation-ui') === 'true') {
      return false;
    }
    cur = cur.parentNode;
  }
  return true;
}

function compareCaretPoints(a: CaretPoint, b: CaretPoint): number {
  if (a.node === b.node) return a.offset - b.offset;
  const pos = a.node.compareDocumentPosition(b.node);
  if ((pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return -1;
  if ((pos & Node.DOCUMENT_POSITION_PRECEDING) !== 0) return 1;
  return 0;
}

export function buildOrderedRange(
  doc: Document,
  root: HTMLElement,
  a: CaretPoint,
  b: CaretPoint,
): Range | null {
  if (!isNodeInsideProse(a.node, root) || !isNodeInsideProse(b.node, root)) return null;
  const cmp = compareCaretPoints(a, b);
  const start = cmp <= 0 ? a : b;
  const end = cmp <= 0 ? b : a;
  try {
    const range = doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    if (range.collapsed) return null;
    return range;
  } catch {
    return null;
  }
}

export interface UsePencilHighlightOptions {
  bodyRef: RefObject<HTMLElement | null>;
  disabled?: boolean;
  vaultId: string;
  notePath: string | null;
  noteTitle: string;
  onPenDetected?: () => void;
  onCommitHighlight: (
    color: NoteAnnotationColor,
    anchor: NoteSelectionAnchor,
  ) => Promise<NoteAnnotation | null> | NoteAnnotation | null;
}

export interface UsePencilHighlightResult {
  pencilDetected: boolean;
  pencilEnabled: boolean;
  setPencilEnabled: (enabled: boolean) => void;
  activeColor: NoteAnnotationColor;
  setActiveColor: (color: NoteAnnotationColor) => void;
  previewRects: PreviewRect[];
  postHighlight: PostPencilHighlight | null;
  setPostHighlightAnnotationId: (id: string) => void;
  updatePostHighlightColor: (color: NoteAnnotationColor) => void;
  dismissPostHighlight: () => void;
  shouldSuppressClick: () => boolean;
}

export function usePencilHighlight({
  bodyRef,
  disabled = false,
  vaultId,
  notePath,
  noteTitle,
  onPenDetected,
  onCommitHighlight,
}: UsePencilHighlightOptions): UsePencilHighlightResult {
  const [pencilDetected, setPencilDetected] = useState(false);
  const [pencilEnabled, setPencilEnabledState] = useState(false);
  const [activeColor, setActiveColor] = useState<NoteAnnotationColor>('yellow');
  const [previewRects, setPreviewRects] = useState<PreviewRect[]>([]);
  const [postHighlight, setPostHighlight] = useState<PostPencilHighlight | null>(null);

  const userToggledRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const activeColorRef = useRef(activeColor);
  activeColorRef.current = activeColor;
  const pencilEnabledRef = useRef(pencilEnabled);
  pencilEnabledRef.current = pencilEnabled;
  const onCommitHighlightRef = useRef(onCommitHighlight);
  onCommitHighlightRef.current = onCommitHighlight;
  const onPenDetectedRef = useRef(onPenDetected);
  onPenDetectedRef.current = onPenDetected;

  const setPencilEnabled = useCallback((enabled: boolean) => {
    userToggledRef.current = true;
    setPencilEnabledState(enabled);
    if (!enabled) setPreviewRects([]);
  }, []);

  const dismissPostHighlight = useCallback(() => {
    setPostHighlight(null);
  }, []);

  const setPostHighlightAnnotationId = useCallback((id: string) => {
    setPostHighlight((prev) => (prev ? { ...prev, annotationId: id } : prev));
  }, []);

  const updatePostHighlightColor = useCallback((color: NoteAnnotationColor) => {
    setActiveColor(color);
    setPostHighlight((prev) => (prev ? { ...prev, color } : prev));
  }, []);

  const shouldSuppressClick = useCallback(() => {
    return Date.now() < suppressClickUntilRef.current;
  }, []);

  // Dismiss stale pill when switching notes or leaving Read mode.
  useEffect(() => {
    setPostHighlight(null);
    setPreviewRects([]);
  }, [notePath, disabled]);

  // Detect Apple Pencil on first `pointerType === 'pen'` anywhere in the document;
  // defaults Pencil Highlight ON unless the user manually toggled it off.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onGlobalPointer = (e: PointerEvent) => {
      if (e.pointerType !== 'pen') return;
      setPencilDetected(true);
      onPenDetectedRef.current?.();
      if (!userToggledRef.current) {
        setPencilEnabledState(true);
      }
    };
    document.addEventListener('pointerdown', onGlobalPointer, { capture: true, passive: true });
    document.addEventListener('pointerover', onGlobalPointer, { capture: true, passive: true });
    return () => {
      document.removeEventListener('pointerdown', onGlobalPointer, { capture: true });
      document.removeEventListener('pointerover', onGlobalPointer, { capture: true });
    };
  }, []);

  // Auto-dismiss post-highlight quick pill on scroll (window or .notes-reader-scroll).
  useEffect(() => {
    if (!postHighlight || typeof document === 'undefined') return;
    const onScroll = () => setPostHighlight(null);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', onScroll, { capture: true });
  }, [postHighlight]);

  // Attach stylus palm-rejection touch listeners & pen pointer swipe listeners to bodyRef.
  useEffect(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl || disabled || !notePath) return;

    const doc = bodyEl.ownerDocument || document;
    let rafId: number | null = null;
    let session: {
      pointerId: number;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      isSwiping: boolean;
      startCaret: CaretPoint | null;
      endCaret: CaretPoint | null;
    } | null = null;

    const cancelRaf = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const resetSession = () => {
      cancelRaf();
      session = null;
      setPreviewRects([]);
    };

    const renderPreview = () => {
      rafId = null;
      if (!session || !session.isSwiping) return;
      const startPt = session.startCaret ?? resolveCaretPoint(doc, session.startX, session.startY);
      const endPt = resolveCaretPoint(doc, session.lastX, session.lastY) ?? session.endCaret;
      if (startPt) session.startCaret = startPt;
      if (endPt) session.endCaret = endPt;
      if (!startPt || !endPt) return;

      const range = buildOrderedRange(doc, bodyEl, startPt, endPt);
      if (!range) {
        setPreviewRects([]);
        return;
      }
      const clientRects = Array.from(range.getClientRects())
        .filter((r) => r.width > 0.5 && r.height > 0.5)
        .slice(0, 64)
        .map((r) => ({
          top: Math.round(r.top),
          left: Math.round(r.left),
          width: Math.round(r.width),
          height: Math.round(r.height),
        }));
      setPreviewRects(clientRects);
    };

    const onTouchStart = (e: TouchEvent) => {
      const first = e.touches[0] as (Touch & { touchType?: string }) | undefined;
      if (first?.touchType !== 'stylus') {
        // Finger touch auto-dismisses the post-highlight pill without blocking native scroll.
        setPostHighlight(null);
      }
      const effectiveEnabled = userToggledRef.current ? pencilEnabledRef.current : true;
      if (
        shouldPreventStylusTouch({
          enabled: effectiveEnabled,
          touchCount: e.touches.length,
          touchType: first?.touchType,
          target: e.target,
        })
      ) {
        setPostHighlight(null);
        e.preventDefault();
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const first = e.touches[0] as (Touch & { touchType?: string }) | undefined;
      const effectiveEnabled = userToggledRef.current ? pencilEnabledRef.current : true;
      if (
        shouldPreventStylusTouch({
          enabled: effectiveEnabled,
          touchCount: e.touches.length,
          touchType: first?.touchType,
          target: e.target,
        })
      ) {
        e.preventDefault();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'pen') return;
      setPencilDetected(true);
      onPenDetectedRef.current?.();
      const willEnable = userToggledRef.current ? pencilEnabledRef.current : true;
      if (!userToggledRef.current) {
        pencilEnabledRef.current = true;
        setPencilEnabledState(true);
      }
      if (!willEnable) return;
      if (shouldIgnorePencilTarget(e.target)) return;

      setPostHighlight(null);
      const startCaret = resolveCaretPoint(doc, e.clientX, e.clientY);
      session = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        isSwiping: false,
        startCaret,
        endCaret: startCaret,
      };
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!session || e.pointerType !== 'pen' || e.pointerId !== session.pointerId) return;
      session.lastX = e.clientX;
      session.lastY = e.clientY;
      if (!session.isSwiping) {
        if (!isPenSwipeMovement(session.startX, session.startY, e.clientX, e.clientY)) return;
        session.isSwiping = true;
        try {
          bodyEl.setPointerCapture?.(e.pointerId);
        } catch {
          /* ignore pointer capture errors in non-supporting envs */
        }
      }
      if (rafId === null) {
        rafId = window.requestAnimationFrame(renderPreview);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!session || e.pointerType !== 'pen' || e.pointerId !== session.pointerId) return;
      const finished = session;
      const movedEnough =
        finished.isSwiping ||
        isPenSwipeMovement(finished.startX, finished.startY, e.clientX, e.clientY);
      resetSession();

      if (!movedEnough) {
        // <= 8px movement acts as normal tap (opens popover or follows link).
        return;
      }

      suppressClickUntilRef.current = Date.now() + 350;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* ignore */
      }

      const startPt =
        finished.startCaret ?? resolveCaretPoint(doc, finished.startX, finished.startY);
      const endPt = resolveCaretPoint(doc, e.clientX, e.clientY) ?? finished.endCaret;
      if (!startPt || !endPt) return;

      const range = buildOrderedRange(doc, bodyEl, startPt, endPt);
      if (!range) return;

      const extracted = extractSelectionAnchor(bodyEl, range, {
        vaultId,
        notePath,
        noteTitle,
      });
      if (!extracted) return;

      const anchor = toNoteSelectionAnchor(extracted, {
        vaultId,
        notePath,
        noteTitle,
      });
      const color = activeColorRef.current;
      const rect = range.getBoundingClientRect();
      const usableHeight = Math.max(200, window.innerHeight - getNativeDockBottomReserve());
      const top = Math.min(usableHeight - 72, Math.max(56, rect.bottom + 10));
      const left = Math.max(150, Math.min(window.innerWidth - 150, rect.left + rect.width / 2));

      setPostHighlight({
        annotationId: null,
        color,
        anchor,
        top,
        left,
      });

      void Promise.resolve(onCommitHighlightRef.current(color, anchor)).then((created) => {
        if (created) {
          setPostHighlight((prev) =>
            prev &&
            prev.anchor.startOffset === anchor.startOffset &&
            prev.anchor.endOffset === anchor.endOffset
              ? { ...prev, annotationId: created.id }
              : prev,
          );
        }
      });
    };

    const onPointerCancel = (e: PointerEvent) => {
      if (!session || e.pointerId !== session.pointerId) return;
      resetSession();
    };

    bodyEl.addEventListener('touchstart', onTouchStart, { passive: false });
    bodyEl.addEventListener('touchmove', onTouchMove, { passive: false });
    bodyEl.addEventListener('pointerdown', onPointerDown);
    bodyEl.addEventListener('pointermove', onPointerMove);
    bodyEl.addEventListener('pointerup', onPointerUp);
    bodyEl.addEventListener('pointercancel', onPointerCancel);

    return () => {
      resetSession();
      bodyEl.removeEventListener('touchstart', onTouchStart);
      bodyEl.removeEventListener('touchmove', onTouchMove);
      bodyEl.removeEventListener('pointerdown', onPointerDown);
      bodyEl.removeEventListener('pointermove', onPointerMove);
      bodyEl.removeEventListener('pointerup', onPointerUp);
      bodyEl.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [bodyRef, disabled, vaultId, notePath, noteTitle]);

  return {
    pencilDetected,
    pencilEnabled,
    setPencilEnabled,
    activeColor,
    setActiveColor,
    previewRects,
    postHighlight,
    setPostHighlightAnnotationId,
    updatePostHighlightColor,
    dismissPostHighlight,
    shouldSuppressClick,
  };
}
