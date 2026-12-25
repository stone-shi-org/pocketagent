import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  generateUlid,
  INK_TEXT_BOX_COLORS,
  INK_TEXT_BOX_FONT_SIZES,
  type InkNotebookPageDate,
  type InkNotebookPoint,
  type InkNotebookRectPt,
  type InkNotebookSticker,
  type InkNotebookStroke,
  type InkNotebookStrokeTombstone,
  type InkNotebookTextBox,
  type InkNotebookTool,
  type PlannerTemplateLink,
  type TemplateDrawOp,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import {
  NOTEBOOK_DEFAULT_OPACITY,
  NOTEBOOK_HIGHLIGHTER_COLORS,
  NOTEBOOK_PEN_COLORS,
  applyNotebookPartialErase,
  applyNotebookStrokeErase,
  classifyNotebookPointerInput,
  clientToPagePt,
  computeStrokesBounds,
  createNotebookStrokeId,
  deleteSelectedStrokes,
  drawNotebookStrokeOnCanvas,
  extractNotebookPointerSamples,
  findStrokesInLasso,
  mergeTombstoneLists,
  recolorSelectedStrokes,
  renderNotebookStrokesToCanvas,
  scaleSelectedStrokes,
  shouldNotebookPreventTouch,
  simplifyAndQuantizeNotebookStroke,
  translateSelectedStrokes,
  type NotebookTool,
  type PageBoxRect,
  type StrokeBoundsPt,
} from '../notes/ink-notebook-engine.js';
import {
  buildSnappedArrowPoints,
  buildSnappedLinePoints,
  recognizeAndSnapShape,
  SHAPE_SNAP_HOLD_MS,
  type SnappedShapeKind,
} from '../notes/ink-shape-snap.js';
import { nativeBridge } from '../native-bridge.js';
import {
  extractPdfPageLinks,
  hitTestPdfLink,
  type PdfLinkResolutionCache,
  type PdfPageLink,
} from '../notes/pdf-links.js';
import {
  pdfRenderCacheKey,
  quantizePdfRenderScale,
  type PdfCanvasLruCache,
  type PdfDocumentProxy,
} from '../notes/pdf-loader.js';
import { renderTemplateDrawOpsToCanvas } from '../notes/template-renderer.js';
import { Icon } from './Icon.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Single mounted page card inside the
 * virtualized continuous scroll notebook view.
 *
 * Canvas layering:
 * 0. PDF background `<canvas>` (lazy rendered via pdf.js + bounded LRU cache)
 * 1. Cached committed strokes `<canvas>` (redrawn only on commit / zoom / DPR)
 * 2. Live stroke `<canvas>` on top (active stroke + predicted tail, eraser ring,
 *    lasso marquee, and live lasso move/resize preview at 60–120 fps)
 */

export interface InkHighlightedGroupOverlay {
  groupId: string;
  bbox: InkNotebookRectPt;
  strokeIds?: readonly string[];
  label?: string;
}

export interface InkNotebookPageSurfaceProps {
  pageNumber: number;
  /** PA-300: Optional non-numeric pageKey (planner dateKey or paper stable page ID). */
  pageKey?: string;
  /** PA-300: Optional custom corner badge label (defaults to `pageNumber`). */
  pageBadgeLabel?: string;
  widthPt: number;
  heightPt: number;
  displayWidthPx: number;
  displayHeightPx: number;
  topPx: number;
  pdfDoc: PdfDocumentProxy | null;
  pdfCache: PdfCanvasLruCache;
  linkCache: PdfLinkResolutionCache;
  /** PA-300: Vector template draw ops (for generated planner or paper notebooks). */
  templateDrawOps?: readonly TemplateDrawOp[] | null;
  /** PA-300: Computed navigation links for generated planner templates. */
  templateLinks?: readonly PlannerTemplateLink[] | null;
  /** PA-300: Hold-at-end shape snapping enabled (default true). */
  shapeSnapEnabled?: boolean;
  strokes: readonly InkNotebookStroke[];
  stickers?: readonly InkNotebookSticker[];
  textBoxes?: readonly InkNotebookTextBox[];
  tombstones: readonly InkNotebookStrokeTombstone[];
  stickerTombstones?: readonly InkNotebookStrokeTombstone[];
  textBoxTombstones?: readonly InkNotebookStrokeTombstone[];
  pageDate?: InkNotebookPageDate | null;
  pageInvalidError?: string | null;
  /** PA-298: Highlighted ink stroke group from search hit navigation. */
  highlightedGroup?: InkHighlightedGroupOverlay | null;
  onDismissHighlight?: () => void;
  tool: NotebookTool;
  lastInkTool: Exclude<NotebookTool, 'hand' | 'text'>;
  penColor: string;
  penWidthPt: number;
  highlighterColor: string;
  highlighterWidthPt: number;
  /** PA-299: Default font size & color for newly placed text boxes. */
  textFontSizePt?: number;
  textColor?: string;
  /** PA-299: Vault context so Markdown text boxes resolve [[wikilinks]] and #tags. */
  noteRenderContext?: NoteRenderContext | null;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  touchDraw: boolean;
  /** True only when zoomed in (`zoom > 1`), preventing accidental horizontal pan at 100% zoom. */
  allowHorizontalPan?: boolean;
  resolveStickerUrl?: (sticker: InkNotebookSticker) => string;
  onPenDetected: () => void;
  onCommitPageMutation: (
    pageNumber: number,
    nextStrokes: InkNotebookStroke[],
    nextTombstones: InkNotebookStrokeTombstone[],
  ) => void;
  onCommitElementsMutation?: (
    pageNumber: number,
    patch: {
      stickers?: InkNotebookSticker[];
      textBoxes?: InkNotebookTextBox[];
      tombstones?: InkNotebookStrokeTombstone[];
      stickerTombstones?: InkNotebookStrokeTombstone[];
      textBoxTombstones?: InkNotebookStrokeTombstone[];
    },
  ) => void;
  onAskAiWithImage?: (file: File, promptHint: string) => void;
  /** PA-298: Lasso → Convert to text action for selected pen strokes. */
  onConvertToText?: (pageNumber: number, strokeIds: string[], clearSelection: () => void) => void;
  onFollowInternalLink: (targetPage: number, fromPage: number) => void;
  onFollowTemplateLink?: (targetKey: string) => void;
  onRequestExternalLink: (url: string) => void;
}

type LassoCorner = 'nw' | 'ne' | 'sw' | 'se';

const TAP_MAX_DIST_PX = 10;
const TAP_MAX_DURATION_MS = 400;
const MAX_CANVAS_EDGE_PX = 4096;

function computeCanvasDpr(displayWidthPx: number, displayHeightPx: number): number {
  const rawDpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
  const capped = Math.min(rawDpr, 2.5);
  const longest = Math.max(displayWidthPx, displayHeightPx, 1);
  return Math.min(capped, MAX_CANVAS_EDGE_PX / longest);
}

export const InkNotebookPageSurface = memo(function InkNotebookPageSurface({
  pageNumber,
  pageKey,
  pageBadgeLabel,
  widthPt,
  heightPt,
  displayWidthPx,
  displayHeightPx,
  topPx,
  pdfDoc,
  pdfCache,
  linkCache,
  templateDrawOps = null,
  templateLinks = null,
  shapeSnapEnabled = true,
  strokes,
  stickers = [],
  textBoxes = [],
  tombstones,
  stickerTombstones = [],
  textBoxTombstones = [],
  pageDate = null,
  pageInvalidError,
  highlightedGroup = null,
  onDismissHighlight,
  tool,
  lastInkTool,
  penColor,
  penWidthPt,
  highlighterColor,
  highlighterWidthPt,
  textFontSizePt = 14,
  textColor = '#1f2937',
  noteRenderContext = null,
  onNavigateNote,
  touchDraw,
  allowHorizontalPan = false,
  resolveStickerUrl,
  onPenDetected,
  onCommitPageMutation,
  onCommitElementsMutation,
  onAskAiWithImage,
  onConvertToText,
  onFollowInternalLink,
  onFollowTemplateLink,
  onRequestExternalLink,
}: InkNotebookPageSurfaceProps): JSX.Element {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [pdfRendered, setPdfRendered] = useState(false);
  const [links, setLinks] = useState<PdfPageLink[]>(() => linkCache.pageLinks.get(pageNumber) ?? []);
  const [hoveredLink, setHoveredLink] = useState<PdfPageLink | null>(null);
  const templateLinkTargetByIdRef = useRef<Map<string, { targetKey: string; label: string }>>(new Map());

  // PA-300: Live feedback badge when hold-to-snap triggers
  const [snappedBadge, setSnappedBadge] = useState<SnappedShapeKind | null>(null);
  const [lastSnappedKind, setLastSnappedKind] = useState<SnappedShapeKind | null>(null);
  const snapHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shapeSnapEnabledRef = useRef(shapeSnapEnabled);
  shapeSnapEnabledRef.current = shapeSnapEnabled;

  // Lasso selection state local to this page
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [lassoAreaBounds, setLassoAreaBounds] = useState<StrokeBoundsPt | null>(null);
  const selectedIdsRef = useRef<Set<string>>(selectedIds);
  selectedIdsRef.current = selectedIds;
  const lassoAreaBoundsRef = useRef<StrokeBoundsPt | null>(lassoAreaBounds);
  lassoAreaBoundsRef.current = lassoAreaBounds;

  // Placed sticker / textBox selection + drag preview + active text editor state
  const [selectedElement, setSelectedElement] = useState<{ kind: 'sticker' | 'textBox'; id: string } | null>(null);
  const [editingTextBox, setEditingTextBox] = useState<{
    id: string;
    isNew: boolean;
    xPt: number;
    yPt: number;
    widthPt: number;
    heightPt: number;
    fontSizePt: number;
    color: string;
    draftText: string;
  } | null>(null);
  const editingTextBoxRef = useRef(editingTextBox);
  editingTextBoxRef.current = editingTextBox;
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const [dragPreviewRect, setDragPreviewRect] = useState<{
    id: string;
    xPt: number;
    yPt: number;
    widthPt: number;
    heightPt: number;
  } | null>(null);
  const elementDragRef = useRef<{
    pointerId: number;
    kind: 'sticker' | 'textBox';
    id: string;
    op: 'move' | 'resize';
    startXClient: number;
    startYClient: number;
    orig: { xPt: number; yPt: number; widthPt: number; heightPt: number };
    cur: { xPt: number; yPt: number; widthPt: number; heightPt: number };
  } | null>(null);

  // Refs for low-latency 120Hz pointer handling without per-sample React re-renders
  const highlightedGroupRef = useRef(highlightedGroup);
  highlightedGroupRef.current = highlightedGroup;
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const stickersRef = useRef(stickers);
  stickersRef.current = stickers;
  const textBoxesRef = useRef(textBoxes);
  textBoxesRef.current = textBoxes;
  const tombstonesRef = useRef(tombstones);
  tombstonesRef.current = tombstones;
  const stickerTombstonesRef = useRef(stickerTombstones);
  stickerTombstonesRef.current = stickerTombstones;
  const textBoxTombstonesRef = useRef(textBoxTombstones);
  textBoxTombstonesRef.current = textBoxTombstones;
  const linksRef = useRef(links);
  linksRef.current = links;

  const activePointerIdRef = useRef<number | null>(null);
  const activeModeRef = useRef<
    | null
    | {
        kind: 'draw';
        stroke: InkNotebookStroke;
        predicted: InkNotebookPoint[];
        startEpochMs: number;
        startPerfMs: number;
        holdAnchorPt: [number, number];
        snappedKind: SnappedShapeKind | null;
        snappedAnchorStart: [number, number] | null;
      }
    | {
        kind: 'erase';
        partial: boolean;
        lastPt: [number, number];
        workingStrokes: InkNotebookStroke[];
        workingTombstones: InkNotebookStrokeTombstone[];
        changed: boolean;
      }
    | { kind: 'lasso_draw'; polygon: Array<[number, number]> }
    | { kind: 'lasso_move'; startPt: [number, number]; curDx: number; curDy: number }
    | { kind: 'lasso_resize'; corner: LassoCorner; origBounds: StrokeBoundsPt; nextBounds: StrokeBoundsPt }
  >(null);

  // Tap tracking for finger / hand-mode link following
  const tapCandidateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    moved: boolean;
  } | null>(null);

  const rafLiveRef = useRef<number | null>(null);

  const cssToPtScale = displayWidthPx / Math.max(1, widthPt);
  const canvasDpr = computeCanvasDpr(displayWidthPx, displayHeightPx);
  const backingW = Math.max(1, Math.round(displayWidthPx * canvasDpr));
  const backingH = Math.max(1, Math.round(displayHeightPx * canvasDpr));
  const ptToBackingScale = backingW / Math.max(1, widthPt);

  // Clear lasso selection when switching away from lasso tool or when selected strokes disappear
  useEffect(() => {
    if (tool !== 'lasso' && (selectedIdsRef.current.size > 0 || lassoAreaBoundsRef.current)) {
      setSelectedIds(new Set());
      setLassoAreaBounds(null);
    }
  }, [tool]);

  useEffect(() => {
    if (selectedIdsRef.current.size === 0) return;
    const liveIds = new Set(strokes.map((s) => s.id));
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedIdsRef.current) {
      if (liveIds.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setSelectedIds(next);
  }, [strokes]);

  const selectionBounds = useMemo(
    () => (selectedIds.size > 0 ? computeStrokesBounds(strokes, selectedIds) : null),
    [strokes, selectedIds],
  );

  // -------------------------------------------------------------------------
  // Layer 0: Vector template render (generated planner / paper) OR lazy PDF page render

  useEffect(() => {
    if (!templateDrawOps || pdfDoc) return;
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    renderTemplateDrawOpsToCanvas(
      ctx,
      templateDrawOps,
      canvas.width / Math.max(1, widthPt),
      canvas.height / Math.max(1, heightPt),
    );
    setPdfRendered(true);
  }, [templateDrawOps, pdfDoc, backingW, backingH, widthPt, heightPt]);

  // Map generated planner templateLinks into PdfPageLink[] for unified link hit-testing
  useEffect(() => {
    if (!templateLinks) {
      templateLinkTargetByIdRef.current.clear();
      return;
    }
    const map = new Map<string, { targetKey: string; label: string }>();
    const mapped: PdfPageLink[] = templateLinks.map((tl) => {
      const id = `tpl:${tl.id}`;
      map.set(id, { targetKey: tl.targetKey, label: tl.label });
      return {
        id,
        kind: 'internal',
        targetPage: 1,
        rect: tl.rect,
      };
    });
    templateLinkTargetByIdRef.current = map;
    setLinks(mapped);
  }, [templateLinks]);

  const targetPdfRenderScale = quantizePdfRenderScale(cssToPtScale * canvasDpr);

  useEffect(() => {
    if (!pdfDoc) return;
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    const blitCached = (src: HTMLCanvasElement) => {
      if (canvas.width !== backingW || canvas.height !== backingH) {
        canvas.width = backingW;
        canvas.height = backingH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
      ctx.restore();
      setPdfRendered(true);
    };

    const exact = pdfCache.get(pageNumber, targetPdfRenderScale);
    if (exact) {
      blitCached(exact.canvas);
      return;
    }

    // Immediate scaled preview from any cached resolution while rendering sharper scale
    const preview = pdfCache.getBestForPage(pageNumber, targetPdfRenderScale);
    if (preview) {
      blitCached(preview.canvas);
    }

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const page = await pdfDoc.getPage(pageNumber);
          if (cancelled) return;
          const viewport = page.getViewport({ scale: targetPdfRenderScale });
          const offscreen = document.createElement('canvas');
          const pw = Math.max(1, Math.min(MAX_CANVAS_EDGE_PX, Math.round(viewport.width)));
          const ph = Math.max(1, Math.min(MAX_CANVAS_EDGE_PX, Math.round(viewport.height)));
          offscreen.width = pw;
          offscreen.height = ph;
          const offCtx = offscreen.getContext('2d');
          if (!offCtx) return;

          offCtx.fillStyle = '#ffffff';
          offCtx.fillRect(0, 0, pw, ph);

          const task = page.render({
            canvasContext: offCtx,
            canvas: offscreen,
            viewport,
          });
          renderTask = task;
          await task.promise;
          if (cancelled) {
            offscreen.width = 0;
            offscreen.height = 0;
            return;
          }

          pdfCache.set({
            key: pdfRenderCacheKey(pageNumber, targetPdfRenderScale),
            pageNumber,
            renderScale: targetPdfRenderScale,
            pixelWidth: pw,
            pixelHeight: ph,
            canvas: offscreen,
          });
          blitCached(offscreen);
        } catch {
          // RenderingCancelledException or transient cleanup; ignore silently.
        }
      })();
    }, preview ? 110 : 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
    };
  }, [pdfDoc, pageNumber, targetPdfRenderScale, backingW, backingH, pdfCache]);

  // -------------------------------------------------------------------------
  // Lazy PDF link annotation extraction (cached per page in `linkCache`)

  useEffect(() => {
    if (!pdfDoc) return;
    const cached = linkCache.pageLinks.get(pageNumber);
    if (cached) {
      setLinks(cached);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const extracted = await extractPdfPageLinks(pdfDoc, page, pageNumber, linkCache);
        if (!cancelled) setLinks(extracted);
      } catch {
        // Ignore link extraction failures on malformed annotations.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, pageNumber, linkCache]);

  // -------------------------------------------------------------------------
  // Layer 1: Cached committed strokes canvas

  const redrawCommittedCanvas = useCallback(
    (overrideStrokes?: readonly InkNotebookStroke[], skipIds?: ReadonlySet<string>) => {
      const canvas = committedCanvasRef.current;
      if (!canvas) return;
      if (canvas.width !== backingW || canvas.height !== backingH) {
        canvas.width = backingW;
        canvas.height = backingH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      renderNotebookStrokesToCanvas(ctx, overrideStrokes ?? strokesRef.current, ptToBackingScale, {
        skipIds,
      });
    },
    [backingW, backingH, ptToBackingScale],
  );

  useEffect(() => {
    redrawCommittedCanvas(strokes);
  }, [strokes, redrawCommittedCanvas]);

  // -------------------------------------------------------------------------
  // Layer 2: Live stroke / eraser ring / lasso overlay canvas

  const drawLiveCanvasNow = useCallback(() => {
    const canvas = liveCanvasRef.current;
    if (!canvas) return;
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const mode = activeModeRef.current;
    if (mode?.kind === 'draw') {
      drawNotebookStrokeOnCanvas(ctx, mode.stroke, ptToBackingScale, mode.predicted);
      return;
    }

    if (mode?.kind === 'erase') {
      const [ex, ey] = mode.lastPt;
      const radiusPx = Math.max(8, (mode.partial ? 10 : 12) * ptToBackingScale);
      ctx.save();
      ctx.strokeStyle = mode.partial ? '#ea580c' : '#ef4444';
      ctx.lineWidth = Math.max(1.5, 1.5 * canvasDpr);
      ctx.setLineDash([4 * canvasDpr, 3 * canvasDpr]);
      ctx.beginPath();
      ctx.arc(ex * ptToBackingScale, ey * ptToBackingScale, radiusPx, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (mode?.kind === 'lasso_draw' && mode.polygon.length > 1) {
      ctx.save();
      ctx.strokeStyle = '#2563eb';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
      ctx.lineWidth = Math.max(1.5, 1.5 * canvasDpr);
      ctx.setLineDash([6 * canvasDpr, 4 * canvasDpr]);
      ctx.beginPath();
      ctx.moveTo(mode.polygon[0]![0] * ptToBackingScale, mode.polygon[0]![1] * ptToBackingScale);
      for (let i = 1; i < mode.polygon.length; i++) {
        ctx.lineTo(mode.polygon[i]![0] * ptToBackingScale, mode.polygon[i]![1] * ptToBackingScale);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (mode?.kind === 'lasso_move') {
      const preview = translateSelectedStrokes(
        strokesRef.current.filter((s) => selectedIdsRef.current.has(s.id)),
        selectedIdsRef.current,
        mode.curDx,
        mode.curDy,
      );
      renderNotebookStrokesToCanvas(ctx, preview, ptToBackingScale);
      const b = computeStrokesBounds(preview, selectedIdsRef.current);
      if (b) drawSelectionBox(ctx, b, ptToBackingScale, canvasDpr);
      return;
    }

    if (mode?.kind === 'lasso_resize') {
      const preview = scaleSelectedStrokes(
        strokesRef.current.filter((s) => selectedIdsRef.current.has(s.id)),
        selectedIdsRef.current,
        mode.origBounds,
        mode.nextBounds,
      );
      renderNotebookStrokesToCanvas(ctx, preview, ptToBackingScale);
      drawSelectionBox(ctx, mode.nextBounds, ptToBackingScale, canvasDpr);
      return;
    }

    // PA-298: Highlighted ink group halo from search hit navigation
    const hl = highlightedGroupRef.current;
    if (hl && hl.strokeIds && hl.strokeIds.length > 0) {
      const idSet = new Set(hl.strokeIds);
      const matchedStrokes = strokesRef.current
        .filter((s) => idSet.has(s.id))
        .map((s) => ({
          ...s,
          tool: 'highlighter' as const,
          color: '#f59e0b',
          widthPt: Math.max(8, s.widthPt * 3.2),
          opacity: 0.42,
        }));
      if (matchedStrokes.length > 0) {
        renderNotebookStrokesToCanvas(ctx, matchedStrokes, ptToBackingScale);
      }
    }

    // Idle lasso selection outline
    if (selectedIdsRef.current.size > 0) {
      const b = computeStrokesBounds(strokesRef.current, selectedIdsRef.current);
      if (b) drawSelectionBox(ctx, b, ptToBackingScale, canvasDpr);
    } else if (lassoAreaBoundsRef.current) {
      drawSelectionBox(ctx, lassoAreaBoundsRef.current, ptToBackingScale, canvasDpr);
    }
  }, [backingW, backingH, ptToBackingScale, canvasDpr]);

  const scheduleLiveDraw = useCallback(() => {
    if (rafLiveRef.current !== null) return;
    rafLiveRef.current = requestAnimationFrame(() => {
      rafLiveRef.current = null;
      drawLiveCanvasNow();
    });
  }, [drawLiveCanvasNow]);

  useEffect(() => {
    drawLiveCanvasNow();
  }, [selectedIds, lassoAreaBounds, strokes, highlightedGroup, drawLiveCanvasNow]);

  const clearSnapHoldTimer = useCallback(() => {
    if (snapHoldTimerRef.current !== null) {
      clearTimeout(snapHoldTimerRef.current);
      snapHoldTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (rafLiveRef.current !== null) cancelAnimationFrame(rafLiveRef.current);
      if (snapHoldTimerRef.current !== null) clearTimeout(snapHoldTimerRef.current);
      if (snapBadgeTimerRef.current !== null) clearTimeout(snapBadgeTimerRef.current);
    };
  }, []);

  const armSnapHoldTimer = useCallback(() => {
    clearSnapHoldTimer();
    if (!shapeSnapEnabledRef.current) return;
    snapHoldTimerRef.current = setTimeout(() => {
      snapHoldTimerRef.current = null;
      const mode = activeModeRef.current;
      if (!mode || mode.kind !== 'draw' || mode.snappedKind !== null) return;
      const snapped = recognizeAndSnapShape(mode.stroke.points);
      if (!snapped) return;
      const firstPt = snapped.points[0]!;
      mode.stroke = {
        ...mode.stroke,
        points: snapped.points,
      };
      mode.predicted = [];
      mode.snappedKind = snapped.kind;
      mode.snappedAnchorStart = [firstPt[0], firstPt[1]];
      nativeBridge.haptic('selection');
      setSnappedBadge(snapped.kind);
      setLastSnappedKind(snapped.kind);
      if (snapBadgeTimerRef.current !== null) clearTimeout(snapBadgeTimerRef.current);
      snapBadgeTimerRef.current = setTimeout(() => {
        snapBadgeTimerRef.current = null;
        setSnappedBadge(null);
      }, 1400);
      drawLiveCanvasNow();
    }, SHAPE_SNAP_HOLD_MS);
  }, [clearSnapHoldTimer, drawLiveCanvasNow]);

  // -------------------------------------------------------------------------
  // Non-passive touch listeners for iPadOS Apple Pencil palm rejection

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onTouch = (e: TouchEvent) => {
      // Never preventDefault inside a text box editor so iPad Safari Apple Pencil Scribble works natively.
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('textarea, input, [data-textbox-editing="true"]')) {
        return;
      }
      const first = e.touches[0] as (Touch & { touchType?: string }) | undefined;
      if (
        shouldNotebookPreventTouch({
          tool,
          touchDraw,
          touchCount: e.touches.length,
          touchType: first?.touchType,
        })
      ) {
        e.preventDefault();
      }
    };
    el.addEventListener('touchstart', onTouch, { passive: false });
    el.addEventListener('touchmove', onTouch, { passive: false });
    return () => {
      el.removeEventListener('touchstart', onTouch);
      el.removeEventListener('touchmove', onTouch);
    };
  }, [tool, touchDraw]);

  useEffect(() => {
    if (editingTextBox?.id) {
      requestAnimationFrame(() => {
        textAreaRef.current?.focus();
      });
    }
  }, [editingTextBox?.id]);

  const getRect = (): PageBoxRect => {
    const el = surfaceRef.current;
    if (!el) return { left: 0, top: 0, width: displayWidthPx, height: displayHeightPx };
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width > 0 ? r.width : displayWidthPx,
      height: r.height > 0 ? r.height : displayHeightPx,
    };
  };

  const hitTestResizeHandle = (
    xPt: number,
    yPt: number,
    b: StrokeBoundsPt,
  ): LassoCorner | null => {
    const handleRadiusPt = Math.max(10 / Math.max(0.1, cssToPtScale), 8);
    const corners: Array<[LassoCorner, number, number]> = [
      ['nw', b.minX, b.minY],
      ['ne', b.maxX, b.minY],
      ['sw', b.minX, b.maxY],
      ['se', b.maxX, b.maxY],
    ];
    for (const [name, cx, cy] of corners) {
      if (Math.hypot(xPt - cx, yPt - cy) <= handleRadiusPt) return name;
    }
    return null;
  };

  const triggerLink = useCallback(
    (link: PdfPageLink) => {
      const tplTarget = templateLinkTargetByIdRef.current.get(link.id);
      if (tplTarget && onFollowTemplateLink) {
        onFollowTemplateLink(tplTarget.targetKey);
        return;
      }
      if (link.kind === 'internal') {
        onFollowInternalLink(link.targetPage, pageNumber);
      } else {
        onRequestExternalLink(link.url);
      }
    },
    [onFollowInternalLink, onFollowTemplateLink, onRequestExternalLink, pageNumber],
  );

  // -------------------------------------------------------------------------
  // Pointer handlers

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Let clicks on floating lasso toolbar or active text inputs pass through untouched (preserves Apple Pencil Scribble).
    if (
      (e.target as HTMLElement)?.closest?.(
        '[data-ink-lasso-bar="true"], textarea, input, [data-textbox-editing="true"], .ink-nb-element-actions',
      )
    ) {
      return;
    }

    if (editingTextBoxRef.current) {
      commitEditingTextBox(editingTextBoxRef.current);
    }

    if (e.pointerType === 'pen') {
      onPenDetected();
    }

    const action = classifyNotebookPointerInput({
      pointerType: e.pointerType,
      button: e.button,
      tool,
      touchDraw,
      altKey: e.altKey,
      metaKey: e.metaKey,
    });

    if (action === 'ignore') return;

    if (action === 'link_or_scroll') {
      setSelectedElement(null);
      // Do NOT call preventDefault so native scroll / pinch-zoom stays smooth on iPad/phone.
      if (e.isPrimary) {
        tapCandidateRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startTime: Date.now(),
          moved: false,
        };
      }
      return;
    }

    // Refuse writes onto a corrupt/newer-schema page JSON file.
    if (pageInvalidError) return;

    // PA-299: Text tool — click/tap places a new text box and opens the real `<textarea>` immediately.
    if (tool === 'text') {
      e.preventDefault();
      e.stopPropagation();
      const rect = getRect();
      const [rawX, rawY] = clientToPagePt(e.clientX, e.clientY, rect, widthPt, heightPt);
      const boxW = Math.min(240, Math.max(110, widthPt * 0.34));
      const boxH = Math.min(84, Math.max(48, textFontSizePt * 3.4));
      const xPt = Number(Math.max(8, Math.min(widthPt - boxW - 8, rawX)).toFixed(2));
      const yPt = Number(Math.max(8, Math.min(heightPt - boxH - 8, rawY)).toFixed(2));
      const newId = `tb_${generateUlid()}`;
      setSelectedElement({ kind: 'textBox', id: newId });
      setEditingTextBox({
        id: newId,
        isNew: true,
        xPt,
        yPt,
        widthPt: Number(boxW.toFixed(2)),
        heightPt: Number(boxH.toFixed(2)),
        fontSizePt: textFontSizePt,
        color: textColor,
        draftText: '',
      });
      return;
    }

    setSelectedElement(null);

    // Ink action (pen ALWAYS writes using lastInkTool if toolbar was on 'hand').
    const effectiveTool: Exclude<NotebookTool, 'hand' | 'text'> =
      tool === 'hand' ? lastInkTool : tool;

    e.preventDefault();
    e.stopPropagation();
    tapCandidateRef.current = null;
    activePointerIdRef.current = e.pointerId;
    try {
      surfaceRef.current?.setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }

    const rect = getRect();
    const [xPt, yPt] = clientToPagePt(e.clientX, e.clientY, rect, widthPt, heightPt);
    const nowIso = new Date().toISOString();

    if (effectiveTool === 'stroke_eraser' || effectiveTool === 'partial_eraser') {
      if (selectedIdsRef.current.size > 0) setSelectedIds(new Set());
      const partial = effectiveTool === 'partial_eraser';
      const eraserRadiusPt = Math.max(8, 12 / Math.max(0.15, cssToPtScale));
      const res = partial
        ? applyNotebookPartialErase(
            strokesRef.current,
            tombstonesRef.current,
            xPt,
            yPt,
            xPt,
            yPt,
            eraserRadiusPt,
            nowIso,
          )
        : applyNotebookStrokeErase(
            strokesRef.current,
            tombstonesRef.current,
            xPt,
            yPt,
            xPt,
            yPt,
            eraserRadiusPt,
            nowIso,
          );
      activeModeRef.current = {
        kind: 'erase',
        partial,
        lastPt: [xPt, yPt],
        workingStrokes: res.strokes,
        workingTombstones: res.tombstones,
        changed: res.changed,
      };
      if (res.changed) {
        redrawCommittedCanvas(res.strokes);
      }
      scheduleLiveDraw();
      return;
    }

    if (effectiveTool === 'lasso') {
      setSelectedElement(null);
      if (selectedIdsRef.current.size > 0) {
        const curBounds = computeStrokesBounds(strokesRef.current, selectedIdsRef.current);
        if (curBounds) {
          const corner = hitTestResizeHandle(xPt, yPt, curBounds);
          if (corner) {
            activeModeRef.current = {
              kind: 'lasso_resize',
              corner,
              origBounds: curBounds,
              nextBounds: { ...curBounds },
            };
            redrawCommittedCanvas(strokesRef.current, selectedIdsRef.current);
            scheduleLiveDraw();
            return;
          }
          if (
            xPt >= curBounds.minX &&
            xPt <= curBounds.maxX &&
            yPt >= curBounds.minY &&
            yPt <= curBounds.maxY
          ) {
            activeModeRef.current = {
              kind: 'lasso_move',
              startPt: [xPt, yPt],
              curDx: 0,
              curDy: 0,
            };
            redrawCommittedCanvas(strokesRef.current, selectedIdsRef.current);
            scheduleLiveDraw();
            return;
          }
        }
        setSelectedIds(new Set());
      }
      setLassoAreaBounds(null);
      activeModeRef.current = { kind: 'lasso_draw', polygon: [[xPt, yPt]] };
      scheduleLiveDraw();
      return;
    }

    // Pen or Highlighter drawing
    if (selectedElement) setSelectedElement(null);
    if (selectedIdsRef.current.size > 0) setSelectedIds(new Set());
    if (lassoAreaBoundsRef.current) setLassoAreaBounds(null);
    const inkTool: InkNotebookTool = effectiveTool === 'highlighter' ? 'highlighter' : 'pen';
    const startEpochMs = Date.now();
    const startPerfMs = e.nativeEvent.timeStamp || performance.now();
    const { coalesced, predicted } = extractNotebookPointerSamples(
      e.nativeEvent,
      rect,
      widthPt,
      heightPt,
      startEpochMs,
      startPerfMs,
    );
    const created: InkNotebookStroke = {
      id: createNotebookStrokeId(),
      tool: inkTool,
      color: inkTool === 'highlighter' ? highlighterColor : penColor,
      widthPt: inkTool === 'highlighter' ? highlighterWidthPt : penWidthPt,
      opacity: NOTEBOOK_DEFAULT_OPACITY[inkTool],
      createdAt: nowIso,
      updatedAt: nowIso,
      points: coalesced,
    };
    const firstPt = coalesced[0] ?? [xPt, yPt, 0.5, 0, 0, 0];
    activeModeRef.current = {
      kind: 'draw',
      stroke: created,
      predicted,
      startEpochMs,
      startPerfMs,
      holdAnchorPt: [firstPt[0], firstPt[1]],
      snappedKind: null,
      snappedAnchorStart: null,
    };
    armSnapHoldTimer();
    scheduleLiveDraw();
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Track tap cancellation if finger drags to scroll
    if (tapCandidateRef.current && tapCandidateRef.current.pointerId === e.pointerId) {
      if (
        Math.hypot(
          e.clientX - tapCandidateRef.current.startX,
          e.clientY - tapCandidateRef.current.startY,
        ) > TAP_MAX_DIST_PX
      ) {
        tapCandidateRef.current.moved = true;
      }
    }

    // Desktop hover link detection when not actively drawing
    if (activePointerIdRef.current === null) {
      if (e.pointerType === 'mouse' && (tool === 'hand' || e.altKey || e.metaKey) && linksRef.current.length > 0) {
        const rect = getRect();
        const [xPt, yPt] = clientToPagePt(e.clientX, e.clientY, rect, widthPt, heightPt);
        const hit = hitTestPdfLink(linksRef.current, xPt, yPt);
        if (hit?.id !== hoveredLink?.id) {
          setHoveredLink(hit);
        }
      } else if (hoveredLink !== null) {
        setHoveredLink(null);
      }
      return;
    }

    if (activePointerIdRef.current !== e.pointerId) return;
    const mode = activeModeRef.current;
    if (!mode) return;

    const rect = getRect();

    if (mode.kind === 'draw') {
      const prevCommittedPt =
        mode.stroke.points.length > 0 ? mode.stroke.points[mode.stroke.points.length - 1] : null;
      const { coalesced, predicted } = extractNotebookPointerSamples(
        e.nativeEvent,
        rect,
        widthPt,
        heightPt,
        mode.startEpochMs,
        mode.startPerfMs,
        prevCommittedPt,
      );
      const lastNewPt = coalesced[coalesced.length - 1];
      const holdTolPt = Math.max(6, 9 / Math.max(0.15, cssToPtScale));

      if (mode.snappedKind !== null) {
        // After snapping a line or arrow, allow smooth endpoint adjustment while pen stays down.
        if (
          lastNewPt &&
          mode.snappedAnchorStart &&
          (mode.snappedKind === 'line' || mode.snappedKind === 'arrow') &&
          Math.hypot(lastNewPt[0] - mode.holdAnchorPt[0], lastNewPt[1] - mode.holdAnchorPt[1]) > holdTolPt * 0.5
        ) {
          const [sx, sy] = mode.snappedAnchorStart;
          const meta = {
            pressure: lastNewPt[2],
            tiltX: lastNewPt[3],
            tiltY: lastNewPt[4],
            durationMs: Math.max(20, lastNewPt[5]),
          };
          mode.stroke = {
            ...mode.stroke,
            points:
              mode.snappedKind === 'arrow'
                ? buildSnappedArrowPoints(sx, sy, lastNewPt[0], lastNewPt[1], meta)
                : buildSnappedLinePoints(sx, sy, lastNewPt[0], lastNewPt[1], meta),
          };
          mode.holdAnchorPt = [lastNewPt[0], lastNewPt[1]];
          mode.predicted = [];
          scheduleLiveDraw();
        }
        return;
      }

      for (const pt of coalesced) mode.stroke.points.push(pt);
      mode.predicted = predicted;
      if (
        lastNewPt &&
        Math.hypot(lastNewPt[0] - mode.holdAnchorPt[0], lastNewPt[1] - mode.holdAnchorPt[1]) > holdTolPt
      ) {
        mode.holdAnchorPt = [lastNewPt[0], lastNewPt[1]];
        armSnapHoldTimer();
      }
      scheduleLiveDraw();
      return;
    }

    if (mode.kind === 'erase') {
      const { coalesced } = extractNotebookPointerSamples(
        e.nativeEvent,
        rect,
        widthPt,
        heightPt,
        Date.now(),
        e.nativeEvent.timeStamp || 0,
      );
      const eraserRadiusPt = Math.max(8, 12 / Math.max(0.15, cssToPtScale));
      const nowIso = new Date().toISOString();
      let workingS = mode.workingStrokes;
      let workingT = mode.workingTombstones;
      let prev = mode.lastPt;
      let anyHit = false;
      for (const pt of coalesced) {
        const res = mode.partial
          ? applyNotebookPartialErase(workingS, workingT, prev[0], prev[1], pt[0], pt[1], eraserRadiusPt, nowIso)
          : applyNotebookStrokeErase(workingS, workingT, prev[0], prev[1], pt[0], pt[1], eraserRadiusPt, nowIso);
        if (res.changed) {
          workingS = res.strokes;
          workingT = res.tombstones;
          anyHit = true;
        }
        prev = [pt[0], pt[1]];
      }
      mode.lastPt = prev;
      mode.workingStrokes = workingS;
      mode.workingTombstones = workingT;
      if (anyHit) {
        mode.changed = true;
        redrawCommittedCanvas(workingS);
      }
      scheduleLiveDraw();
      return;
    }

    const [xPt, yPt] = clientToPagePt(e.clientX, e.clientY, rect, widthPt, heightPt);

    if (mode.kind === 'lasso_draw') {
      const last = mode.polygon[mode.polygon.length - 1];
      if (!last || Math.hypot(xPt - last[0], yPt - last[1]) >= 2) {
        mode.polygon.push([xPt, yPt]);
        scheduleLiveDraw();
      }
      return;
    }

    if (mode.kind === 'lasso_move') {
      mode.curDx = xPt - mode.startPt[0];
      mode.curDy = yPt - mode.startPt[1];
      scheduleLiveDraw();
      return;
    }

    if (mode.kind === 'lasso_resize') {
      const o = mode.origBounds;
      const minSize = 12;
      let minX = o.minX;
      let maxX = o.maxX;
      let minY = o.minY;
      let maxY = o.maxY;
      if (mode.corner === 'nw' || mode.corner === 'sw') {
        minX = Math.min(o.maxX - minSize, xPt);
      } else {
        maxX = Math.max(o.minX + minSize, xPt);
      }
      if (mode.corner === 'nw' || mode.corner === 'ne') {
        minY = Math.min(o.maxY - minSize, yPt);
      } else {
        maxY = Math.max(o.minY + minSize, yPt);
      }
      mode.nextBounds = { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
      scheduleLiveDraw();
    }
  };

  const finishPointer = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    // Handle tap-to-follow-link for finger (when palm rejection on) or Hand tool
    const tap = tapCandidateRef.current;
    if (tap && tap.pointerId === e.pointerId) {
      tapCandidateRef.current = null;
      if (
        !cancelled &&
        !tap.moved &&
        Date.now() - tap.startTime <= TAP_MAX_DURATION_MS &&
        Math.hypot(e.clientX - tap.startX, e.clientY - tap.startY) <= TAP_MAX_DIST_PX &&
        linksRef.current.length > 0
      ) {
        const rect = getRect();
        const [xPt, yPt] = clientToPagePt(e.clientX, e.clientY, rect, widthPt, heightPt);
        const padPt = e.pointerType === 'touch' ? 4 / Math.max(0.2, cssToPtScale) : 0;
        const hit = hitTestPdfLink(linksRef.current, xPt, yPt, padPt);
        if (hit) {
          e.preventDefault();
          triggerLink(hit);
        }
      }
      return;
    }

    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    try {
      surfaceRef.current?.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }

    const mode = activeModeRef.current;
    activeModeRef.current = null;
    clearSnapHoldTimer();
    if (!mode) return;

    if (cancelled) {
      redrawCommittedCanvas(strokesRef.current);
      drawLiveCanvasNow();
      return;
    }

    if (mode.kind === 'draw') {
      // Preserve snapped vertices/arcs verbatim; RDP-simplify freehand strokes as usual.
      const finalStroke = mode.snappedKind
        ? simplifyAndQuantizeNotebookStroke(mode.stroke, 0)
        : simplifyAndQuantizeNotebookStroke(mode.stroke);
      const nextStrokes = [...strokesRef.current, finalStroke];
      redrawCommittedCanvas(nextStrokes);
      drawLiveCanvasNow();
      onCommitPageMutation(pageNumber, nextStrokes, [...tombstonesRef.current]);
      return;
    }

    if (mode.kind === 'erase') {
      drawLiveCanvasNow();
      if (mode.changed) {
        onCommitPageMutation(pageNumber, mode.workingStrokes, mode.workingTombstones);
      }
      return;
    }

    if (mode.kind === 'lasso_draw') {
      const ids = findStrokesInLasso(strokesRef.current, mode.polygon);
      setSelectedIds(new Set(ids));
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [px, py] of mode.polygon) {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (maxX - minX >= 6 && maxY - minY >= 6) {
        setLassoAreaBounds({
          minX,
          minY,
          maxX,
          maxY,
          width: maxX - minX,
          height: maxY - minY,
        });
      } else {
        setLassoAreaBounds(null);
      }
      drawLiveCanvasNow();
      return;
    }

    if (mode.kind === 'lasso_move') {
      if (Math.abs(mode.curDx) > 0.5 || Math.abs(mode.curDy) > 0.5) {
        const nextStrokes = translateSelectedStrokes(
          strokesRef.current,
          selectedIdsRef.current,
          mode.curDx,
          mode.curDy,
        );
        redrawCommittedCanvas(nextStrokes);
        onCommitPageMutation(pageNumber, nextStrokes, [...tombstonesRef.current]);
      } else {
        redrawCommittedCanvas(strokesRef.current);
      }
      drawLiveCanvasNow();
      return;
    }

    if (mode.kind === 'lasso_resize') {
      const nextStrokes = scaleSelectedStrokes(
        strokesRef.current,
        selectedIdsRef.current,
        mode.origBounds,
        mode.nextBounds,
      );
      redrawCommittedCanvas(nextStrokes);
      drawLiveCanvasNow();
      onCommitPageMutation(pageNumber, nextStrokes, [...tombstonesRef.current]);
    }
  };

  // Lasso floating toolbar actions
  const handleLassoRecolor = (hex: string) => {
    if (selectedIds.size === 0) return;
    const nextStrokes = recolorSelectedStrokes(strokes, selectedIds, hex);
    onCommitPageMutation(pageNumber, nextStrokes, [...tombstones]);
  };

  const handleLassoDelete = () => {
    if (selectedIds.size === 0) return;
    const res = deleteSelectedStrokes(strokes, tombstones, selectedIds);
    setSelectedIds(new Set());
    setLassoAreaBounds(null);
    if (res.changed) {
      onCommitPageMutation(pageNumber, res.strokes, res.tombstones);
    }
  };

  const handleLassoAskAi = () => {
    const activeBounds = selectionBounds ?? lassoAreaBounds;
    if (!activeBounds || !onAskAiWithImage) return;
    const padPt = 16;
    const cropMinX = Math.max(0, activeBounds.minX - padPt);
    const cropMinY = Math.max(0, activeBounds.minY - padPt);
    const cropMaxX = Math.min(widthPt, activeBounds.maxX + padPt);
    const cropMaxY = Math.min(heightPt, activeBounds.maxY + padPt);
    const cropW = Math.max(24, cropMaxX - cropMinX);
    const cropH = Math.max(24, cropMaxY - cropMinY);

    const outScale = Math.min(3, Math.max(1.5, ptToBackingScale));
    const outCanvas = document.createElement('canvas');
    outCanvas.width = Math.max(32, Math.round(cropW * outScale));
    outCanvas.height = Math.max(32, Math.round(cropH * outScale));
    const ctx = outCanvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);

    const pdfC = pdfCanvasRef.current;
    if (pdfC && pdfC.width > 0 && pdfC.height > 0) {
      const sx = (cropMinX / widthPt) * pdfC.width;
      const sy = (cropMinY / heightPt) * pdfC.height;
      const sw = (cropW / widthPt) * pdfC.width;
      const sh = (cropH / heightPt) * pdfC.height;
      ctx.drawImage(pdfC, sx, sy, sw, sh, 0, 0, outCanvas.width, outCanvas.height);
    }
    const comC = committedCanvasRef.current;
    if (comC && comC.width > 0 && comC.height > 0) {
      const sx = (cropMinX / widthPt) * comC.width;
      const sy = (cropMinY / heightPt) * comC.height;
      const sw = (cropW / widthPt) * comC.width;
      const sh = (cropH / heightPt) * comC.height;
      ctx.drawImage(comC, sx, sy, sw, sh, 0, 0, outCanvas.width, outCanvas.height);
    }
    // Render stickers overlapping the cropped area cleanly into the PNG
    const imgEls = surfaceRef.current?.querySelectorAll<HTMLImageElement>('.ink-nb-sticker-img') ?? [];
    for (const imgEl of Array.from(imgEls)) {
      const sid = imgEl.getAttribute('data-sticker-item-id');
      const st = stickersRef.current.find((item) => item.id === sid);
      if (!st || !imgEl.complete || imgEl.naturalWidth <= 0) continue;
      if (st.xPt + st.widthPt < cropMinX || st.xPt > cropMaxX || st.yPt + st.heightPt < cropMinY || st.yPt > cropMaxY) {
        continue;
      }
      ctx.save();
      const dx = (st.xPt - cropMinX) * outScale;
      const dy = (st.yPt - cropMinY) * outScale;
      const dw = st.widthPt * outScale;
      const dh = st.heightPt * outScale;
      ctx.translate(dx + dw / 2, dy + dh / 2);
      if (st.rotationDeg) ctx.rotate((st.rotationDeg * Math.PI) / 180);
      ctx.drawImage(imgEl, -dw / 2, -dh / 2, dw, dh);
      ctx.restore();
    }

    outCanvas.toBlob((blob) => {
      if (!blob) return;
      const file = new File([blob], `page-${pageNumber}-lasso.png`, { type: 'image/png' });
      const dateSuffix = pageDate?.date ? ` (${pageDate.date})` : '';
      onAskAiWithImage(file, `Looking at page ${pageNumber}${dateSuffix} of this planner (attached lasso crop): `);
    }, 'image/png');
  };

  // Sticker & text box interactive handlers
  const beginElementDrag = (
    e: ReactPointerEvent<HTMLElement>,
    kind: 'sticker' | 'textBox',
    id: string,
    op: 'move' | 'resize',
    orig: { xPt: number; yPt: number; widthPt: number; heightPt: number },
  ) => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedElement({ kind, id });
    elementDragRef.current = {
      pointerId: e.pointerId,
      kind,
      id,
      op,
      startXClient: e.clientX,
      startYClient: e.clientY,
      orig: { ...orig },
      cur: { ...orig },
    };
    setDragPreviewRect({ id, ...orig });
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const moveElementDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = elementDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const dxPt = (e.clientX - drag.startXClient) / Math.max(0.05, cssToPtScale);
    const dyPt = (e.clientY - drag.startYClient) / Math.max(0.05, cssToPtScale);
    if (drag.op === 'move') {
      drag.cur = {
        ...drag.orig,
        xPt: Math.max(0, Math.min(widthPt - drag.orig.widthPt, drag.orig.xPt + dxPt)),
        yPt: Math.max(0, Math.min(heightPt - drag.orig.heightPt, drag.orig.yPt + dyPt)),
      };
    } else {
      const nextW = Math.max(16, Math.min(widthPt - drag.orig.xPt, drag.orig.widthPt + dxPt));
      const aspect = drag.orig.widthPt / Math.max(1, drag.orig.heightPt);
      const nextH =
        drag.kind === 'sticker'
          ? Math.max(16, nextW / Math.max(0.1, aspect))
          : Math.max(18, Math.min(heightPt - drag.orig.yPt, drag.orig.heightPt + dyPt));
      drag.cur = { ...drag.orig, widthPt: nextW, heightPt: nextH };
    }
    setDragPreviewRect({ id: drag.id, ...drag.cur });
  };

  const endElementDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = elementDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    elementDragRef.current = null;
    setDragPreviewRect(null);
    const movedEnough =
      Math.abs(drag.cur.xPt - drag.orig.xPt) > 0.5 ||
      Math.abs(drag.cur.yPt - drag.orig.yPt) > 0.5 ||
      Math.abs(drag.cur.widthPt - drag.orig.widthPt) > 0.5 ||
      Math.abs(drag.cur.heightPt - drag.orig.heightPt) > 0.5;
    if (!movedEnough || !onCommitElementsMutation) return;
    const nowIso = new Date().toISOString();
    if (drag.kind === 'sticker') {
      onCommitElementsMutation(pageNumber, {
        stickers: stickersRef.current.map((s) =>
          s.id === drag.id
            ? {
                ...s,
                xPt: Number(drag.cur.xPt.toFixed(2)),
                yPt: Number(drag.cur.yPt.toFixed(2)),
                widthPt: Number(drag.cur.widthPt.toFixed(2)),
                heightPt: Number(drag.cur.heightPt.toFixed(2)),
                updatedAt: nowIso,
              }
            : s,
        ),
      });
    } else {
      onCommitElementsMutation(pageNumber, {
        textBoxes: textBoxesRef.current.map((tb) =>
          tb.id === drag.id
            ? {
                ...tb,
                xPt: Number(drag.cur.xPt.toFixed(2)),
                yPt: Number(drag.cur.yPt.toFixed(2)),
                widthPt: Number(drag.cur.widthPt.toFixed(2)),
                heightPt: Number(drag.cur.heightPt.toFixed(2)),
                updatedAt: nowIso,
              }
            : tb,
        ),
      });
    }
  };

  const rotateStickerBy = (stickerId: string, deltaDeg: number) => {
    if (!onCommitElementsMutation) return;
    const nowIso = new Date().toISOString();
    onCommitElementsMutation(pageNumber, {
      stickers: stickersRef.current.map((s) =>
        s.id === stickerId
          ? {
              ...s,
              rotationDeg: ((s.rotationDeg ?? 0) + deltaDeg) % 360,
              updatedAt: nowIso,
            }
          : s,
      ),
    });
  };

  const deleteElement = (kind: 'sticker' | 'textBox', id: string) => {
    if (editingTextBoxRef.current?.id === id) {
      setEditingTextBox(null);
      if (editingTextBoxRef.current.isNew) {
        setSelectedElement(null);
        return;
      }
    }
    if (!onCommitElementsMutation) return;
    const nowIso = new Date().toISOString();
    setSelectedElement(null);
    if (kind === 'sticker') {
      const nextStickerTombstones = mergeTombstoneLists(stickerTombstonesRef.current, [
        { id, deletedAt: nowIso },
      ]);
      onCommitElementsMutation(pageNumber, {
        stickers: stickersRef.current.filter((s) => s.id !== id),
        stickerTombstones: nextStickerTombstones,
      });
    } else {
      const nextTextBoxTombstones = mergeTombstoneLists(textBoxTombstonesRef.current, [
        { id, deletedAt: nowIso },
      ]);
      onCommitElementsMutation(pageNumber, {
        textBoxes: textBoxesRef.current.filter((tb) => tb.id !== id),
        textBoxTombstones: nextTextBoxTombstones,
      });
    }
  };

  const commitEditingTextBox = (draft: NonNullable<typeof editingTextBox>) => {
    setEditingTextBox(null);
    if (!onCommitElementsMutation) return;
    const trimmed = draft.draftText.trim();
    const nowIso = new Date().toISOString();
    if (!trimmed) {
      if (!draft.isNew) {
        deleteElement('textBox', draft.id);
      } else {
        setSelectedElement(null);
      }
      return;
    }
    if (draft.isNew) {
      const created: InkNotebookTextBox = {
        id: draft.id,
        text: trimmed,
        xPt: draft.xPt,
        yPt: draft.yPt,
        widthPt: draft.widthPt,
        heightPt: draft.heightPt,
        fontSizePt: draft.fontSizePt,
        color: draft.color,
        source: 'user',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      onCommitElementsMutation(pageNumber, {
        textBoxes: [...textBoxesRef.current, created],
      });
      setSelectedElement({ kind: 'textBox', id: draft.id });
      return;
    }
    const existing = textBoxesRef.current.find((t) => t.id === draft.id);
    if (!existing) return;
    if (
      existing.text === trimmed &&
      existing.fontSizePt === draft.fontSizePt &&
      existing.color.toLowerCase() === draft.color.toLowerCase()
    ) {
      return;
    }
    onCommitElementsMutation(pageNumber, {
      textBoxes: textBoxesRef.current.map((t) =>
        t.id === draft.id
          ? {
              ...t,
              text: trimmed,
              fontSizePt: draft.fontSizePt,
              color: draft.color,
              updatedAt: nowIso,
            }
          : t,
      ),
    });
  };

  const updateTextBoxStyle = (
    tbId: string,
    patch: { fontSizePt?: number; color?: string },
  ) => {
    if (editingTextBoxRef.current?.id === tbId) {
      setEditingTextBox((prev) => (prev ? { ...prev, ...patch } : prev));
      return;
    }
    if (!onCommitElementsMutation) return;
    const nowIso = new Date().toISOString();
    onCommitElementsMutation(pageNumber, {
      textBoxes: textBoxesRef.current.map((t) =>
        t.id === tbId
          ? {
              ...t,
              ...(patch.fontSizePt !== undefined ? { fontSizePt: patch.fontSizePt } : {}),
              ...(patch.color !== undefined ? { color: patch.color } : {}),
              updatedAt: nowIso,
            }
          : t,
      ),
    });
  };

  const openTextBoxEditor = (tb: InkNotebookTextBox) => {
    setSelectedElement({ kind: 'textBox', id: tb.id });
    setEditingTextBox({
      id: tb.id,
      isNew: false,
      xPt: tb.xPt,
      yPt: tb.yPt,
      widthPt: tb.widthPt,
      heightPt: tb.heightPt,
      fontSizePt: tb.fontSizePt ?? 14,
      color: tb.color || '#1f2937',
      draftText: tb.text,
    });
  };

  const handleTextBoxMarkdownClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const link = target?.closest<HTMLAnchorElement>('a.note-wikilink');
    if (!link) return;
    e.preventDefault();
    e.stopPropagation();
    const targetPath = link.getAttribute('data-note-path');
    const heading = link.getAttribute('data-note-heading') ?? undefined;
    if (targetPath && onNavigateNote) {
      onNavigateNote(targetPath, heading, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
    }
  };

  const cursorStyle =
    hoveredLink
      ? 'pointer'
      : tool === 'hand'
        ? 'grab'
        : tool === 'text'
          ? 'text'
          : tool === 'stroke_eraser' || tool === 'partial_eraser'
            ? 'cell'
            : 'crosshair';

  const touchActionStyle =
    touchDraw && tool !== 'hand'
      ? 'none'
      : allowHorizontalPan
        ? 'pan-x pan-y pinch-zoom'
        : 'pan-y pinch-zoom';

  const internalLinkCount = useMemo(
    () => links.filter((l) => l.kind === 'internal').length,
    [links],
  );
  const externalLinkCount = links.length - internalLinkCount;

  return (
    <div
      ref={surfaceRef}
      className="ink-nb-page-card"
      data-ink-page={pageNumber}
      data-pdf-rendered={pdfRendered ? 'true' : 'false'}
      data-link-count={links.length}
      data-internal-link-count={internalLinkCount}
      data-external-link-count={externalLinkCount}
      data-stroke-count={strokes.length}
      data-page-key={pageKey ?? String(pageNumber)}
      data-last-snapped-shape={lastSnappedKind ?? undefined}
      style={{
        position: 'absolute',
        top: `${topPx}px`,
        left: '50%',
        transform: 'translateX(-50%)',
        width: `${displayWidthPx}px`,
        height: `${displayHeightPx}px`,
        cursor: cursorStyle,
        touchAction: touchActionStyle,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onPointerLeave={() => {
        if (hoveredLink) setHoveredLink(null);
      }}
    >
      {/* Layer 0: Lazy-rendered PDF background */}
      <canvas
        ref={pdfCanvasRef}
        className="ink-nb-canvas ink-nb-pdf-canvas"
        aria-label={`Page ${pageNumber} background`}
      />

      {/* Layer 1: Cached committed ink strokes */}
      <canvas
        ref={committedCanvasRef}
        className="ink-nb-canvas ink-nb-committed-canvas"
        aria-hidden="true"
      />

      {/* Layer 2: Live stroke + predicted tail + eraser ring + lasso preview */}
      <canvas
        ref={liveCanvasRef}
        className="ink-nb-canvas ink-nb-live-canvas"
        aria-hidden="true"
      />

      {/* Layer 3: Placed stickers & text boxes */}
      {(stickers.length > 0 || textBoxes.length > 0 || editingTextBox !== null) && (
        <div
          className="ink-nb-elements-layer"
          data-sticker-count={stickers.length}
          data-textbox-count={textBoxes.length + (editingTextBox?.isNew ? 1 : 0)}
        >
          {[
            ...textBoxes,
            ...(editingTextBox?.isNew
              ? [
                  {
                    id: editingTextBox.id,
                    text: editingTextBox.draftText,
                    xPt: editingTextBox.xPt,
                    yPt: editingTextBox.yPt,
                    widthPt: editingTextBox.widthPt,
                    heightPt: editingTextBox.heightPt,
                    fontSizePt: editingTextBox.fontSizePt,
                    color: editingTextBox.color,
                    createdAt: '',
                    updatedAt: '',
                  } as InkNotebookTextBox,
                ]
              : []),
          ].map((tb) => {
            const boxRect = dragPreviewRect?.id === tb.id ? dragPreviewRect : tb;
            const isEditing = editingTextBox?.id === tb.id;
            const isSel = isEditing || (selectedElement?.kind === 'textBox' && selectedElement.id === tb.id);
            const activeFontSizePt = isEditing ? editingTextBox.fontSizePt : (tb.fontSizePt ?? 14);
            const activeColor = isEditing ? editingTextBox.color : (tb.color || '#1f2937');
            const renderedHtml = isEditing
              ? ''
              : renderMarkdown(tb.text, null, noteRenderContext ?? undefined);
            return (
              <div
                key={tb.id}
                className={`ink-nb-textbox-item${isSel ? ' selected' : ''}${isEditing ? ' editing' : ''}`}
                data-textbox-id={tb.id}
                data-textbox-editing={isEditing ? 'true' : 'false'}
                style={{
                  left: `${boxRect.xPt * cssToPtScale}px`,
                  top: `${boxRect.yPt * cssToPtScale}px`,
                  width: `${boxRect.widthPt * cssToPtScale}px`,
                  height: `${boxRect.heightPt * cssToPtScale}px`,
                  color: activeColor,
                  backgroundColor: 'rgba(255,255,255,0.92)',
                  fontSize: `${Math.max(9, activeFontSizePt * cssToPtScale)}px`,
                }}
                onPointerDown={(e) => {
                  if (isEditing) {
                    e.stopPropagation();
                    return;
                  }
                  // Let clicks on wikilinks trigger navigation instead of drag
                  if ((e.target as HTMLElement | null)?.closest?.('a.note-wikilink')) {
                    e.stopPropagation();
                    return;
                  }
                  beginElementDrag(e, 'textBox', tb.id, 'move', tb);
                }}
                onPointerMove={isEditing ? undefined : moveElementDrag}
                onPointerUp={isEditing ? undefined : endElementDrag}
                onPointerCancel={isEditing ? undefined : endElementDrag}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (!isEditing) openTextBoxEditor(tb);
                }}
              >
                {isEditing ? (
                  <textarea
                    ref={textAreaRef}
                    className="ink-nb-textbox-input"
                    data-testid="ink-nb-textbox-input"
                    aria-label="Notebook text box editor"
                    inputMode="text"
                    spellCheck={true}
                    placeholder="Write Markdown, [[wikilinks]], #tags…"
                    value={editingTextBox.draftText}
                    style={{
                      color: activeColor,
                      fontSize: `${Math.max(11, activeFontSizePt * cssToPtScale)}px`,
                    }}
                    onChange={(e) =>
                      setEditingTextBox((prev) =>
                        prev ? { ...prev, draftText: e.target.value } : prev,
                      )
                    }
                    onPointerDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
                        e.preventDefault();
                        commitEditingTextBox(editingTextBox);
                      }
                    }}
                  />
                ) : (
                  <div
                    className="ink-nb-textbox-markdown note-markdown-content"
                    data-testid="ink-nb-textbox-rendered"
                    onClick={handleTextBoxMarkdownClick}
                    dangerouslySetInnerHTML={{ __html: renderedHtml }}
                  />
                )}
                {isSel && (
                  <>
                    <div
                      className="ink-nb-element-actions ink-nb-textbox-actions"
                      data-testid="ink-nb-textbox-toolbar"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      {isEditing ? (
                        <button
                          type="button"
                          className="notes-btn small primary"
                          title="Finish editing (Ctrl/Cmd+Enter)"
                          data-testid="ink-nb-textbox-done"
                          onClick={() => commitEditingTextBox(editingTextBox)}
                        >
                          <Icon name="check" size={12} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="notes-btn small"
                          title="Edit text box (double-click)"
                          aria-label="Edit text box"
                          data-testid="ink-nb-textbox-edit"
                          onClick={() => openTextBoxEditor(tb)}
                        >
                          <Icon name="edit" size={12} />
                        </button>
                      )}
                      <select
                        className="ink-nb-textbox-size-select"
                        aria-label="Text box font size"
                        data-testid="ink-nb-textbox-size"
                        value={activeFontSizePt}
                        onChange={(e) =>
                          updateTextBoxStyle(tb.id, { fontSizePt: Number(e.target.value) })
                        }
                      >
                        {INK_TEXT_BOX_FONT_SIZES.map((sz) => (
                          <option key={sz} value={sz}>
                            {sz}pt
                          </option>
                        ))}
                        {!INK_TEXT_BOX_FONT_SIZES.includes(activeFontSizePt as 11 | 14 | 18 | 24 | 32) && (
                          <option value={activeFontSizePt}>{activeFontSizePt}pt</option>
                        )}
                      </select>
                      <div className="ink-nb-textbox-color-dots" role="group" aria-label="Text box color">
                        {INK_TEXT_BOX_COLORS.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className={`ink-nb-textbox-color-dot${activeColor.toLowerCase() === c.hex.toLowerCase() ? ' active' : ''}`}
                            style={{ backgroundColor: c.hex }}
                            title={c.label}
                            aria-label={`Text color ${c.label}`}
                            onClick={() => updateTextBoxStyle(tb.id, { color: c.hex })}
                          />
                        ))}
                      </div>
                      <button
                        type="button"
                        className="notes-btn small danger"
                        title="Delete text box"
                        aria-label="Delete text box"
                        data-testid="ink-nb-textbox-delete"
                        onClick={() => deleteElement('textBox', tb.id)}
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    </div>
                    {!isEditing && (
                      <div
                        className="ink-nb-element-resize-handle"
                        data-testid="ink-nb-textbox-resize"
                        onPointerDown={(e) => beginElementDrag(e, 'textBox', tb.id, 'resize', tb)}
                        onPointerMove={moveElementDrag}
                        onPointerUp={endElementDrag}
                        onPointerCancel={endElementDrag}
                      />
                    )}
                  </>
                )}
              </div>
            );
          })}

          {stickers.map((st) => {
            const boxRect = dragPreviewRect?.id === st.id ? dragPreviewRect : st;
            const isSel = selectedElement?.kind === 'sticker' && selectedElement.id === st.id;
            const src = resolveStickerUrl ? resolveStickerUrl(st) : `/api/clipart/${encodeURIComponent(st.stickerId)}/file`;
            return (
              <div
                key={st.id}
                className={`ink-nb-sticker-item${isSel ? ' selected' : ''}`}
                data-sticker-item={st.id}
                style={{
                  left: `${boxRect.xPt * cssToPtScale}px`,
                  top: `${boxRect.yPt * cssToPtScale}px`,
                  width: `${boxRect.widthPt * cssToPtScale}px`,
                  height: `${boxRect.heightPt * cssToPtScale}px`,
                  transform: st.rotationDeg ? `rotate(${st.rotationDeg}deg)` : undefined,
                }}
                onPointerDown={(e) => beginElementDrag(e, 'sticker', st.id, 'move', st)}
                onPointerMove={moveElementDrag}
                onPointerUp={endElementDrag}
                onPointerCancel={endElementDrag}
              >
                <img
                  className="ink-nb-sticker-img"
                  data-sticker-item-id={st.id}
                  src={src}
                  alt={st.name ?? st.stickerId}
                  draggable={false}
                />
                {isSel && (
                  <>
                    <div
                      className="ink-nb-element-actions"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="notes-btn small"
                        title="Rotate sticker +15°"
                        aria-label="Rotate sticker"
                        onClick={() => rotateStickerBy(st.id, 15)}
                      >
                        ↻
                      </button>
                      <button
                        type="button"
                        className="notes-btn small danger"
                        title="Delete sticker"
                        aria-label="Delete sticker"
                        onClick={() => deleteElement('sticker', st.id)}
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    </div>
                    <div
                      className="ink-nb-element-resize-handle"
                      title="Drag to resize"
                      onPointerDown={(e) => beginElementDrag(e, 'sticker', st.id, 'resize', st)}
                      onPointerMove={moveElementDrag}
                      onPointerUp={endElementDrag}
                      onPointerCancel={endElementDrag}
                    />
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Subtle hover highlight for PDF link annotations */}
      {hoveredLink && (
        <div
          className="ink-nb-link-hover"
          aria-hidden="true"
          title={
            templateLinkTargetByIdRef.current.get(hoveredLink.id)?.label ??
            (hoveredLink.kind === 'internal'
              ? `Go to page ${hoveredLink.targetPage}`
              : `Open ${hoveredLink.url}`)
          }
          style={{
            left: `${hoveredLink.rect.xPt * cssToPtScale}px`,
            top: `${hoveredLink.rect.yPt * cssToPtScale}px`,
            width: `${Math.max(4, hoveredLink.rect.widthPt * cssToPtScale)}px`,
            height: `${Math.max(4, hoveredLink.rect.heightPt * cssToPtScale)}px`,
          }}
        />
      )}

      {/* PA-300: Subtle hold-to-snap shape confirmation pill */}
      {snappedBadge && (
        <div
          className="ink-nb-snap-toast"
          data-testid="ink-nb-shape-snapped-badge"
          data-snapped-kind={snappedBadge}
          role="status"
        >
          Snapped: {snappedBadge}
        </div>
      )}

      {/* Corrupt/newer-schema page warning (non-destructive) */}
      {pageInvalidError && (
        <div className="ink-nb-page-invalid-banner" role="alert">
          <Icon name="alert-triangle" size={14} />
          <span>Page {pageNumber} ink file could not be read ({pageInvalidError}). Read-only.</span>
        </div>
      )}

      {/* PA-298: Highlighted ink group overlay when opening a search hit */}
      {highlightedGroup && (
        <div
          className="ink-nb-search-highlight"
          data-testid="ink-nb-search-highlight"
          data-highlight-group-id={highlightedGroup.groupId}
          style={{
            left: `${Math.max(0, (highlightedGroup.bbox.xPt - 6) * cssToPtScale)}px`,
            top: `${Math.max(0, (highlightedGroup.bbox.yPt - 6) * cssToPtScale)}px`,
            width: `${Math.max(24, (highlightedGroup.bbox.widthPt + 12) * cssToPtScale)}px`,
            height: `${Math.max(18, (highlightedGroup.bbox.heightPt + 12) * cssToPtScale)}px`,
          }}
        >
          {highlightedGroup.label && (
            <span className="ink-nb-search-highlight-pill">
              {highlightedGroup.label}
              {onDismissHighlight && (
                <button
                  type="button"
                  className="ink-nb-search-highlight-dismiss"
                  aria-label="Dismiss search highlight"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDismissHighlight();
                  }}
                >
                  ×
                </button>
              )}
            </span>
          )}
        </div>
      )}

      {/* Floating Lasso Selection action bar (Recolor + Delete + Ask AI + Done) */}
      {(selectionBounds && selectedIds.size > 0) || lassoAreaBounds ? (
        <div
          className="ink-nb-lasso-bar"
          data-ink-lasso-bar="true"
          style={{
            left: `${Math.max(8, Math.min(displayWidthPx - 280, (selectionBounds ?? lassoAreaBounds)!.minX * cssToPtScale))}px`,
            top: `${Math.max(8, (selectionBounds ?? lassoAreaBounds)!.minY * cssToPtScale - 44)}px`,
          }}
        >
          {selectionBounds && selectedIds.size > 0 && (
            <>
              <span className="ink-nb-lasso-count">{selectedIds.size} selected</span>
              <div className="ink-nb-lasso-colors" role="group" aria-label="Recolor selected strokes">
                {[...NOTEBOOK_PEN_COLORS.slice(0, 5), NOTEBOOK_HIGHLIGHTER_COLORS[0]].map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    className="ink-nb-swatch tiny"
                    style={{ backgroundColor: c.hex }}
                    title={`Recolor to ${c.label}`}
                    aria-label={`Recolor selection to ${c.label}`}
                    onClick={() => handleLassoRecolor(c.hex)}
                  />
                ))}
              </div>
              <button
                type="button"
                className="notes-btn small danger"
                title="Delete selected strokes"
                aria-label="Delete selected strokes"
                data-testid="ink-nb-lasso-delete"
                onClick={handleLassoDelete}
              >
                <Icon name="trash" size={13} />
              </button>
              {onConvertToText &&
                strokes.some((s) => selectedIds.has(s.id) && s.tool !== 'highlighter') && (
                  <button
                    type="button"
                    className="notes-btn small"
                    title="Convert selected handwriting to text"
                    aria-label="Convert to text"
                    data-testid="ink-nb-lasso-convert-text"
                    onClick={() => {
                      const penIds = strokes
                        .filter((s) => selectedIds.has(s.id) && s.tool !== 'highlighter')
                        .map((s) => s.id);
                      if (penIds.length === 0) return;
                      onConvertToText(pageNumber, penIds, () => {
                        setSelectedIds(new Set());
                        setLassoAreaBounds(null);
                      });
                    }}
                  >
                    <Icon name="file" size={13} />
                    <span>Convert to text</span>
                  </button>
                )}
            </>
          )}
          {onAskAiWithImage && (
            <button
              type="button"
              className="notes-btn small primary"
              title="Ask Vault AI about selected region"
              aria-label="Ask AI about selection"
              data-testid="ink-nb-lasso-ask-ai"
              onClick={handleLassoAskAi}
            >
              <Icon name="sparkles" size={13} />
              <span>Ask AI</span>
            </button>
          )}
          <button
            type="button"
            className="notes-btn small"
            title="Clear selection"
            aria-label="Clear selection"
            onClick={() => {
              setSelectedIds(new Set());
              setLassoAreaBounds(null);
            }}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}

      <span className="ink-nb-page-badge" aria-hidden="true">
        {pageBadgeLabel ?? pageNumber}
      </span>
    </div>
  );
});

function drawSelectionBox(
  ctx: CanvasRenderingContext2D,
  b: StrokeBoundsPt,
  scale: number,
  dpr: number,
): void {
  const x = b.minX * scale;
  const y = b.minY * scale;
  const w = b.width * scale;
  const h = b.height * scale;

  ctx.save();
  ctx.strokeStyle = '#2563eb';
  ctx.lineWidth = Math.max(1.5, 1.5 * dpr);
  ctx.setLineDash([5 * dpr, 3 * dpr]);
  ctx.strokeRect(x, y, w, h);

  // Corner resize handles
  ctx.setLineDash([]);
  ctx.fillStyle = '#ffffff';
  const r = Math.max(5, 5 * dpr);
  for (const [cx, cy] of [
    [x, y],
    [x + w, y],
    [x, y + h],
    [x + w, y + h],
  ] as const) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}
