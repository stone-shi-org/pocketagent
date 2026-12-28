import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  clusterInkStrokes,
  collectPageObstacleRects,
  computeStickerPlacementRect,
  generatePaperPageSpec,
  generatePlannerPageSpec,
  generateUlid,
  INK_PAGE_SCHEMA_VERSION,
  INK_TEXT_BOX_COLORS,
  INK_TEXT_BOX_FONT_SIZES,
  inkNotebookDirRelPath,
  normalizeFlaggedNotebookPages,
  normalizeHiddenPdfPages,
  pageSizeForNotebookPage,
  paperTemplateForNotebookPage,
  parseInkNotebookFrontmatter,
  parseInkNotebookPageRelPath,
  parsePlannerDateKey,
  plannerWeekKeyForDate,
  stripInkNotebookExtension,
  type ClipartSticker,
  type InkNotebookPageData,
  type InkNotebookPageDate,
  type InkNotebookPaperBackground,
  type InkNotebookPdfBackground,
  type InkNotebookRectPt,
  type InkNotebookSticker,
  type InkNotebookStroke,
  type InkNotebookStrokeTombstone,
  type InkNotebookTextBox,
  type InkPaperTemplate,
  type InkRecognitionStatusResponse,
  type InkRecognizedGroupDto,
  type ManagePaperNotebookPagesAction,
  type ManagePdfNotebookPagesAction,
  type NoteAnnotation,
  type NotebookDailyCrossLinksResponse,
  type NoteSearchHit,
  type PlannerTemplateLink,
  type TemplateDrawOp,
} from '@pocketagent/protocol';
import { copyText } from '../agent/clipboard.js';
import { type NoteRenderContext } from '../agent/markdown.js';
import { ApiError } from '../api/client.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { useHostApi, useHubHostId } from '../hosts/HostContext.js';
import { nativeBridge, type NativeInkDoneResult } from '../native-bridge.js';
import {
  MAX_PNG_RANGE_EXPORT_PAGES,
  exportNotebookPagesToPdfBytes,
  exportNotebookPagesToPngArchiveOrBlob,
  parsePageRange,
  triggerBrowserDownload,
} from '../notes/ink-export.js';
import {
  exportTemplatePagesToPdfBytes,
  exportTemplatePageToPngBlob,
} from '../notes/template-renderer.js';
import {
  loadInkPanelPref,
  saveInkPanelPref,
  type InkPanelPref,
  type InkPanelTab,
} from '../notes/ink-panel-pref.js';
import {
  canGoBackInkNav,
  canGoForwardInkNav,
  createInkNavHistory,
  goBackInkNav,
  goForwardInkNav,
  pushInkNavPage,
  type InkNavHistoryState,
} from '../notes/ink-nav-history.js';
import {
  applyNotebookRedo,
  applyNotebookUndo,
  createEmptyNotebookPage,
  createNotebookUndoHistory,
  pushNotebookUndoEntry,
  type NotebookTool,
  type NotebookUndoHistory,
} from '../notes/ink-notebook-engine.js';
import {
  THICKNESS_RANGES,
  formatThicknessMm,
  isLightHexColor,
  loadInkToolSlotsPref,
  mmToPageWidthPt,
  saveInkToolSlotsPref,
  selectColorSlot,
  selectThicknessSlot,
  updateColorSlot,
  updateThicknessSlot,
  type ColorSlotIndex,
  type InkCustomizableTool,
  type InkToolSlotsPref,
  type ThicknessSlotIndex,
} from '../notes/ink-tool-slots-pref.js';
import { InkPageSaveQueue } from '../notes/ink-page-save-queue.js';
import {
  convertNativeInkStrokesToPageStrokes,
  formatByteSize,
  formatNativeInkFilename,
  nativeInkPngDataUrl,
  nativeInkResultToPngFile,
} from '../notes/native-ink.js';
import {
  applyNativePdfPagesToNotebookState,
  buildNativePdfAskAiPrompt,
  describeNativePdfInkCancelReason,
  inkNotebookPageToNativePdfSeed,
  nativePdfCropToPngFile,
  parsePdfPageTargetRef,
  saveNativePdfResultToAnnotations,
} from '../notes/native-pdf-ink.js';
import { createPdfLinkResolutionCache, type PdfLinkResolutionCache } from '../notes/pdf-links.js';
import {
  PdfCanvasLruCache,
  destroyPdfDocument,
  loadVaultPdfDocument,
  type PdfDocumentProxy,
} from '../notes/pdf-loader.js';
import { subscribeVaultInkEvents } from '../notes/vault-ink-bus.js';
import type { NoteViewComponentProps } from '../notes/view-registry.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from './Icon.js';
import { InkFloatingActionBar, type InkFloatingExtraAction } from './InkFloatingActionBar.js';
import { InkNotebookCalendarDrawer } from './InkNotebookCalendarDrawer.js';
import {
  InkNotebookPageSurface,
  type InkHighlightedGroupOverlay,
} from './InkNotebookPageSurface.js';
import { InkNotebookThumbnailStrip } from './InkNotebookThumbnailStrip.js';
import { InkColorPopover, InkThicknessPopover } from './InkToolSlotPopovers.js';
import { StickerTray } from './StickerTray.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Registered `.ink.md` PDF-backed
 * Goodnotes-style ink notebook editor & phone viewer.
 */

const PAGE_GAP_PX = 12;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 4.0;

interface PageStateEntry {
  strokes: InkNotebookStroke[];
  stickers: InkNotebookSticker[];
  textBoxes: InkNotebookTextBox[];
  tombstones: InkNotebookStrokeTombstone[];
  stickerTombstones: InkNotebookStrokeTombstone[];
  textBoxTombstones: InkNotebookStrokeTombstone[];
  loaded: boolean;
  invalidError: string | null;
}

function localTodayIso(): string {
  const now = new Date();
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function findNearestVisiblePdfPage(
  target: number,
  pageCount: number,
  hidden: ReadonlySet<number>,
): number {
  const clamped = Math.max(1, Math.min(Math.max(1, pageCount), Math.trunc(target)));
  if (!hidden.has(clamped)) return clamped;
  for (let p = clamped + 1; p <= pageCount; p++) {
    if (!hidden.has(p)) return p;
  }
  for (let p = clamped - 1; p >= 1; p--) {
    if (!hidden.has(p)) return p;
  }
  return clamped;
}

export default function InkNotebookView({
  vaultId,
  path,
  content,
  entries,
  initialPage,
  initialDate,
  initialHighlightGroupId,
  notebookJumpSeq,
  onReloadNote,
  onNavigateNote,
  onNotebookPageContextChange,
  onAskAiWithImage,
  onTranslateText,
  onShowSource,
  statusBarLeftSlot,
  pagesPanelOpen: controlledPagesPanelOpen,
  onPagesPanelOpenChange,
  hideToolbarPagesToggle = false,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();
  const hubHostId = useHubHostId();
  const isDesktop = useIsDesktop();

  const parsedManifest = useMemo(
    () => parseInkNotebookFrontmatter(content, path),
    [content, path],
  );
  const manifestBackground = parsedManifest.ok ? parsedManifest.metadata.background : null;
  const [paperBgOverride, setPaperBgOverride] = useState<InkNotebookPaperBackground | null>(null);
  const [pdfBgOverride, setPdfBgOverride] = useState<InkNotebookPdfBackground | null>(null);
  const [flaggedPagesOverride, setFlaggedPagesOverride] = useState<string[] | null>(null);
  useEffect(() => {
    setPaperBgOverride(null);
    setPdfBgOverride(null);
    setFlaggedPagesOverride(null);
  }, [content, path]);

  const flaggedPageKeys = useMemo(
    () =>
      new Set(
        flaggedPagesOverride ??
          (parsedManifest.ok ? normalizeFlaggedNotebookPages(parsedManifest.metadata.flaggedPages) : []),
      ),
    [flaggedPagesOverride, parsedManifest],
  );

  const background = useMemo(() => {
    if (manifestBackground?.kind === 'paper' && paperBgOverride) {
      return paperBgOverride;
    }
    if (manifestBackground?.kind === 'pdf' && pdfBgOverride) {
      return pdfBgOverride;
    }
    return manifestBackground;
  }, [manifestBackground, paperBgOverride, pdfBgOverride]);

  const isPlanner = background?.kind === 'planner';
  const isPaper = background?.kind === 'paper';
  const isPdf = background?.kind === 'pdf';
  const hiddenPdfPages = useMemo(
    () =>
      background?.kind === 'pdf'
        ? normalizeHiddenPdfPages(background.hiddenPages, background.pageCount)
        : [],
    [background],
  );
  const hiddenPdfPagesSet = useMemo(() => new Set(hiddenPdfPages), [hiddenPdfPages]);
  const [pdfPageBusy, setPdfPageBusy] = useState(false);
  const backgroundPath = parsedManifest.ok ? parsedManifest.backgroundPath : null;
  const pageDates: Readonly<Record<string, InkNotebookPageDate>> = useMemo(
    () => (parsedManifest.ok && parsedManifest.metadata.pageDates ? parsedManifest.metadata.pageDates : {}),
    [parsedManifest],
  );
  const datesConfirmed =
    isPlanner || (parsedManifest.ok ? parsedManifest.metadata.datesConfirmed !== false : true);
  const inkDirRelPath = useMemo(() => inkNotebookDirRelPath(path), [path]);
  const notebookTitle = useMemo(
    () => stripInkNotebookExtension(path.split('/').pop() ?? 'Notebook'),
    [path],
  );

  // PA-300: Generated planner active dateKey & back/forward history
  const initialPlannerDateKey =
    background?.kind === 'planner'
      ? initialDate && initialDate !== 'today' && parsePlannerDateKey(initialDate, background.weekStart)
        ? initialDate
        : initialDate === 'today'
          ? localTodayIso()
          : String(background.startYear)
      : '2027';
  const [currentDateKey, setCurrentDateKey] = useState<string>(initialPlannerDateKey);
  const [plannerHistory, setPlannerHistory] = useState<{ stack: string[]; index: number }>(() => ({
    stack: [initialPlannerDateKey],
    index: 0,
  }));
  const [paperBusy, setPaperBusy] = useState(false);

  // PDF document & raw bytes (for vector PDF export)
  const [pdfDoc, setPdfDoc] = useState<PdfDocumentProxy | null>(null);
  const pdfBytesRef = useRef<Uint8Array | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  const pdfCacheRef = useRef<PdfCanvasLruCache | null>(null);
  if (!pdfCacheRef.current) {
    pdfCacheRef.current = new PdfCanvasLruCache({ maxEntries: 12, maxPixels: 48_000_000 });
  }
  const linkCacheRef = useRef<PdfLinkResolutionCache>(createPdfLinkResolutionCache());

  // Sparse written pages set + per-page loaded ink state (keyed by storage key: "1" for PDF, dateKey for planner, pageId for paper)
  const [writtenPages, setWrittenPages] = useState<Set<number>>(() => new Set());
  const [writtenPageKeys, setWrittenPageKeys] = useState<Set<string>>(() => new Set());
  const [pagesState, setPagesState] = useState<Map<string, PageStateEntry>>(() => new Map());
  const pagesStateRef = useRef(pagesState);
  pagesStateRef.current = pagesState;
  const loadingPagesRef = useRef<Set<string>>(new Set());

  // Save queue & status
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const saveStateRef = useRef<'saved' | 'saving' | 'error'>('saved');
  const saveErrorCountRef = useRef(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveQueueRef = useRef<InkPageSaveQueue | null>(null);

  // PA-355: Non-destructive `.annotations/` entries (e.g. Apple Pencil Pro Highlight -> Annotate)
  const [pdfAnnotations, setPdfAnnotations] = useState<NoteAnnotation[]>([]);
  const [annotationsSidecarState, setAnnotationsSidecarState] = useState<'ok' | 'invalid'>('ok');
  const [annotationsSidecarError, setAnnotationsSidecarError] = useState<string | null>(null);
  const [annotationsPanelOpen, setAnnotationsPanelOpen] = useState(false);

  const loadNotebookAnnotations = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (typeof api.listNoteAnnotations !== 'function') return;
      try {
        const res = await api.listNoteAnnotations(vaultId, path, signal);
        if (signal?.aborted) return;
        setAnnotationsSidecarState(res.state);
        setAnnotationsSidecarError(res.state === 'invalid' ? (res.error ?? 'Invalid annotations file') : null);
        setPdfAnnotations(res.annotations.filter((a) => a.deleted !== true && a.kind !== 'ink'));
      } catch {
        // Non-fatal: keep previously loaded annotations.
      }
    },
    [api, vaultId, path],
  );

  useEffect(() => {
    const ac = new AbortController();
    void loadNotebookAnnotations(ac.signal);
    return () => ac.abort();
  }, [loadNotebookAnnotations]);

  // Tool & palette state (phone starts in 'hand' view mode; desktop starts in 'pen' or 'hand')
  const [tool, setTool] = useState<NotebookTool>(() => (isDesktop ? 'pen' : 'hand'));
  const [lastInkTool, setLastInkTool] = useState<Exclude<NotebookTool, 'hand' | 'text'>>('pen');
  const [phoneDrawBarOpen, setPhoneDrawBarOpen] = useState(false);
  const [touchDraw, setTouchDraw] = useState(false);
  const [shapeSnapEnabled, setShapeSnapEnabled] = useState(true);
  const [textFontSizePt, setTextFontSizePt] = useState<number>(14);
  const [textColor, setTextColor] = useState<string>(INK_TEXT_BOX_COLORS[0].hex);

  const noteRenderContext = useMemo<NoteRenderContext>(
    () => ({
      entries,
      sourcePath: path,
      resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    }),
    [api, entries, path, vaultId],
  );

  const defaultWidthPt = background?.defaultSize[0] ?? 612;
  const defaultHeightPt = background?.defaultSize[1] ?? 792;
  const nativeInkAvailable = nativeBridge.capabilities.pencilKit;
  const nativePdfInkAvailable = isPdf && Boolean(backgroundPath) && nativeBridge.capabilities.pdfInk;
  const isAndroidNativeHost =
    nativeBridge.platform === 'android' || nativeBridge.platform === 'android-tablet';
  const nativeInkEngineLabel = isAndroidNativeHost ? 'Jetpack Ink' : 'PencilKit';
  const [nativeInkBusy, setNativeInkBusy] = useState(false);
  const [nativeInkPreview, setNativeInkPreview] = useState<{
    result: NativeInkDoneResult;
    dataUrl: string;
    byteLength: number;
    saving: boolean;
    savedPath: string | null;
    error: string | null;
    copiedJson: boolean;
  } | null>(null);
  const [toolSlots, setToolSlots] = useState<InkToolSlotsPref>(() => loadInkToolSlotsPref());
  const [activeSlotPopover, setActiveSlotPopover] = useState<
    | { kind: 'thickness'; tool: InkCustomizableTool; slotIndex: ThicknessSlotIndex }
    | { kind: 'color'; tool: InkCustomizableTool; slotIndex: ColorSlotIndex }
    | null
  >(null);
  const slotPopoverAnchorRef = useRef<HTMLElement | null>(null);
  const thicknessSlotRefs = useRef<[HTMLButtonElement | null, HTMLButtonElement | null, HTMLButtonElement | null]>([
    null,
    null,
    null,
  ]);
  const colorSlotRefs = useRef<
    [HTMLButtonElement | null, HTMLButtonElement | null, HTMLButtonElement | null, HTMLButtonElement | null]
  >([null, null, null, null]);

  const mutateToolSlots = useCallback((updater: (prev: InkToolSlotsPref) => InkToolSlotsPref) => {
    setToolSlots((prev) => {
      const next = updater(prev);
      if (next !== prev) {
        saveInkToolSlotsPref(next);
      }
      return next;
    });
  }, []);

  const penColor = toolSlots.pen.colors[toolSlots.pen.activeColorIndex];
  const penThicknessMm = toolSlots.pen.thicknessesMm[toolSlots.pen.activeThicknessIndex];
  const penWidthPt = mmToPageWidthPt(penThicknessMm, defaultWidthPt);
  const highlighterColor = toolSlots.highlighter.colors[toolSlots.highlighter.activeColorIndex];
  const highlighterThicknessMm =
    toolSlots.highlighter.thicknessesMm[toolSlots.highlighter.activeThicknessIndex];
  const highlighterWidthPt = mmToPageWidthPt(highlighterThicknessMm, defaultWidthPt);

  // Undo / Redo history
  const undoHistoryRef = useRef<NotebookUndoHistory>(createNotebookUndoHistory(100));
  const [undoRedoState, setUndoRedoState] = useState({ canUndo: false, canRedo: false });

  // Viewport, zoom, thumbnails, navigation history
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState({ width: 900, height: 700 });
  const [scrollTop, setScrollTop] = useState(0);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const [internalThumbsOpen, setInternalThumbsOpen] = useState(isDesktop);
  const thumbsOpen =
    controlledPagesPanelOpen !== undefined ? controlledPagesPanelOpen : internalThumbsOpen;
  const setThumbsOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(thumbsOpen) : next;
      if (controlledPagesPanelOpen === undefined) {
        setInternalThumbsOpen(resolved);
      }
      onPagesPanelOpenChange?.(resolved);
    },
    [controlledPagesPanelOpen, onPagesPanelOpenChange, thumbsOpen],
  );
  const [panelPref, setPanelPref] = useState<InkPanelPref>(() => loadInkPanelPref());
  const [panelTab, setPanelTab] = useState<InkPanelTab>('all');
  const [inkedOnly, setInkedOnly] = useState(false);
  const [stickerTrayOpen, setStickerTrayOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [fabOpen, setFabOpen] = useState(false);
  const stickersBtnRef = useRef<HTMLButtonElement | null>(null);
  const calendarBtnRef = useRef<HTMLButtonElement | null>(null);
  const fabLauncherRef = useRef<HTMLButtonElement | null>(null);

  const handleChangePanelPref = useCallback((next: InkPanelPref) => {
    setPanelPref(next);
    saveInkPanelPref(next);
  }, []);

  const handleSelectPanelTab = useCallback((next: InkPanelTab) => {
    setPanelTab(next);
    setInkedOnly(next === 'inked');
  }, []);
  const [dailyCrossLinks, setDailyCrossLinks] = useState<NotebookDailyCrossLinksResponse | null>(null);
  const deepLinkAppliedRef = useRef<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [navHistory, setNavHistory] = useState<InkNavHistoryState>(() => createInkNavHistory(1));

  // External link confirmation modal
  const [pendingExternalUrl, setPendingExternalUrl] = useState<string | null>(null);

  // PA-298: Highlighted ink group target from search hit navigation & cached recognition metadata
  const [highlightedTarget, setHighlightedTarget] = useState<{
    page: number;
    groupId: string;
    label?: string;
  } | null>(null);
  const [pageRecognitionByPage, setPageRecognitionByPage] = useState<
    Map<number, InkRecognizedGroupDto[]>
  >(() => new Map());

  // PA-298: Inline search within this notebook (expanded in-place inside the floating Start ribbon)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchLastQuery, setSearchLastQuery] = useState('');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchHits, setSearchHits] = useState<NoteSearchHit[]>([]);
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const [searchExecuted, setSearchExecuted] = useState(false);

  // PA-298: Lasso -> Convert to text dialog + opt-in confirmation
  const [convertDialog, setConvertDialog] = useState<{
    page: number;
    strokeIds: string[];
    text: string;
    bbox: InkNotebookRectPt;
    fromCache: boolean;
    confidence: number;
    removeOriginalStrokes: boolean;
    copied: boolean;
    clearSelection: () => void;
  } | null>(null);
  const [convertBusy, setConvertBusy] = useState(false);
  const [convertError, setConvertError] = useState<string | null>(null);
  const [convertEnableConfirm, setConvertEnableConfirm] = useState<{
    page: number;
    strokeIds: string[];
    clearSelection: () => void;
    status: InkRecognitionStatusResponse;
  } | null>(null);

  // Export dialog state
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'pdf' | 'png'>('pdf');
  const [exportScope, setExportScope] = useState<'current' | 'written' | 'range' | 'all'>('current');
  const [exportRangeInput, setExportRangeInput] = useState('1');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // Select tool helper keeping `lastInkTool` in sync so Apple Pencil always writes
  const selectTool = useCallback((next: NotebookTool) => {
    setTool(next);
    setActiveSlotPopover(null);
    setStickerTrayOpen(false);
    if (next !== 'hand' && next !== 'text') {
      setLastInkTool(next);
    }
  }, []);

  const handlePenDetected = useCallback(() => {
    setTouchDraw(false);
  }, []);

  // Helper resolving storage key (`"1"` for PDF, `currentDateKey` for planner, `pages[page-1].id` for paper)
  const resolveStorageKey = useCallback(
    (pageNumber: number, explicitKey?: string): string => {
      if (explicitKey) return explicitKey;
      if (background?.kind === 'planner') return currentDateKey;
      if (background?.kind === 'paper') {
        return background.pages[pageNumber - 1]?.id ?? String(pageNumber);
      }
      return String(pageNumber);
    },
    [background, currentDateKey],
  );

  // -------------------------------------------------------------------------
  // Initialize per-notebook save queue & pagehide flush

  useEffect(() => {
    const queue = new InkPageSaveQueue({
      api,
      vaultId,
      notebookPath: path,
      callbacks: {
        onSaveStart: () => {
          saveStateRef.current = 'saving';
          setSaveState('saving');
          setSaveError(null);
        },
        onSaveSuccess: (pageNum, res, mergedOnConflict) => {
          const storageKey = res.pageKey ?? String(pageNum);
          if (res.version) {
            setWrittenPages((prev) => {
              if (prev.has(pageNum)) return prev;
              const next = new Set(prev);
              next.add(pageNum);
              return next;
            });
            setWrittenPageKeys((prev) => {
              if (prev.has(storageKey)) return prev;
              const next = new Set(prev);
              next.add(storageKey);
              return next;
            });
          }
          if (mergedOnConflict) {
            setPagesState((prev) => {
              const next = new Map(prev);
              next.set(storageKey, {
                strokes: res.data.strokes,
                stickers: res.data.stickers ?? [],
                textBoxes: res.data.textBoxes ?? [],
                tombstones: res.data.tombstones ?? [],
                stickerTombstones: res.data.stickerTombstones ?? [],
                textBoxTombstones: res.data.textBoxTombstones ?? [],
                loaded: true,
                invalidError: null,
              });
              return next;
            });
          }
          if (!queue.hasPendingWork()) {
            saveStateRef.current = 'saved';
            setSaveState('saved');
          }
        },
        onSaveError: (pageNum, err, pageKey) => {
          saveErrorCountRef.current += 1;
          saveStateRef.current = 'error';
          setSaveState('error');
          const label = pageKey ?? `Page ${pageNum}`;
          setSaveError(
            err instanceof Error ? `${label}: ${err.message}` : `Failed to save ${label}.`,
          );
        },
      },
    });
    saveQueueRef.current = queue;

    const onPageHide = () => {
      queue.flushAll({ keepalive: true });
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      queue.dispose({ flushKeepalive: true });
      if (saveQueueRef.current === queue) saveQueueRef.current = null;
    };
  }, [api, vaultId, path]);

  // Reset per-notebook state on notebook path switch
  useEffect(() => {
    setWrittenPages(new Set());
    setWrittenPageKeys(new Set());
    setPagesState(new Map());
    loadingPagesRef.current.clear();
    undoHistoryRef.current = createNotebookUndoHistory(100);
    setUndoRedoState({ canUndo: false, canRedo: false });
    setCurrentPage(1);
    setPageInput('1');
    setNavHistory(createInkNavHistory(1));
    if (background?.kind === 'planner') {
      const startKey =
        initialDate && initialDate !== 'today' && parsePlannerDateKey(initialDate, background.weekStart)
          ? initialDate
          : initialDate === 'today'
            ? localTodayIso()
            : String(background.startYear);
      setCurrentDateKey(startKey);
      setPlannerHistory({ stack: [startKey], index: 0 });
    }
    setSaveState('saved');
    setSaveError(null);
  }, [vaultId, path]);

  // -------------------------------------------------------------------------
  // Load background PDF (for PDF notebooks) & list sparse written pages (all kinds!)

  useEffect(() => {
    const ac = new AbortController();
    let loadedDoc: PdfDocumentProxy | null = null;

    if (!isPdf || !backgroundPath) {
      setPdfDoc(null);
      pdfBytesRef.current = null;
      setPdfLoading(false);
      setPdfError(null);
      // List written sparse pages for generated planner or paper notebooks
      if (background) {
        void api
          .listInkNotebookPages(vaultId, path, ac.signal)
          .then((pagesList) => {
            if (ac.signal.aborted) return;
            const nextWritten = new Set<number>();
            const nextKeys = new Set<string>();
            for (const item of pagesList.writtenPages) {
              const key = item.pageKey ?? String(item.page);
              nextWritten.add(item.page);
              nextKeys.add(key);
              saveQueueRef.current?.setKnownVersion(key, item.version);
            }
            setWrittenPages(nextWritten);
            setWrittenPageKeys(nextKeys);
          })
          .catch(() => undefined);
      }
      return () => {
        ac.abort();
      };
    }

    setPdfLoading(true);
    setPdfError(null);
    pdfCacheRef.current?.clear();
    linkCacheRef.current = createPdfLinkResolutionCache();

    const downloadUrl = api.docWorkspaceFileDownloadUrl(vaultId, backgroundPath, true);
    void (async () => {
      try {
        const [{ pdfDoc: doc, rawBytes }, pagesList] = await Promise.all([
          loadVaultPdfDocument(downloadUrl, ac.signal),
          api.listInkNotebookPages(vaultId, path, ac.signal).catch(() => null),
        ]);
        if (ac.signal.aborted) {
          await destroyPdfDocument(doc);
          return;
        }
        loadedDoc = doc;
        pdfBytesRef.current = rawBytes;
        setPdfDoc(doc);
        if (pagesList) {
          const nextWritten = new Set<number>();
          const nextKeys = new Set<string>();
          for (const item of pagesList.writtenPages) {
            const key = item.pageKey ?? String(item.page);
            nextWritten.add(item.page);
            nextKeys.add(key);
            saveQueueRef.current?.setKnownVersion(key, item.version);
          }
          setWrittenPages(nextWritten);
          setWrittenPageKeys(nextKeys);
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          setPdfError(err instanceof Error ? err.message : 'Failed to load notebook PDF.');
        }
      } finally {
        if (!ac.signal.aborted) {
          setPdfLoading(false);
        }
      }
    })();

    return () => {
      ac.abort();
      pdfCacheRef.current?.clear();
      pdfBytesRef.current = null;
      if (loadedDoc) {
        void destroyPdfDocument(loadedDoc);
      }
    };
  }, [api, vaultId, path, isPdf, backgroundPath, background?.kind]);

  // -------------------------------------------------------------------------
  // Live reload via vault SSE bus (`file_changed` / `file_deleted` on `*.ink/*.json`)

  const loadPageFromServer = useCallback(
    async (
      pageNumber: number,
      force = false,
      explicitPageKey?: string,
    ): Promise<PageStateEntry | null> => {
      const storageKey = explicitPageKey ?? resolveStorageKey(pageNumber);
      const nonNumericKey = isPlanner || isPaper ? storageKey : undefined;
      const existingLoaded = pagesStateRef.current.get(storageKey);
      if (!force && existingLoaded?.loaded) {
        return existingLoaded;
      }
      if (!force && loadingPagesRef.current.has(storageKey)) {
        return null;
      }
      loadingPagesRef.current.add(storageKey);
      try {
        const res = await api.readInkNotebookPage(
          vaultId,
          path,
          pageNumber,
          nonNumericKey ? { pageKey: nonNumericKey } : undefined,
        );
        saveQueueRef.current?.setKnownVersion(storageKey, res.version);
        if (res.exists) {
          setWrittenPages((prev) => {
            if (prev.has(pageNumber)) return prev;
            const next = new Set(prev);
            next.add(pageNumber);
            return next;
          });
          setWrittenPageKeys((prev) => {
            if (prev.has(storageKey)) return prev;
            const next = new Set(prev);
            next.add(storageKey);
            return next;
          });
        }
        const prevEntry = pagesStateRef.current.get(storageKey);
        let nextEntry: PageStateEntry;
        if (res.state === 'invalid') {
          nextEntry = {
            strokes: prevEntry?.strokes ?? [],
            stickers: prevEntry?.stickers ?? [],
            textBoxes: prevEntry?.textBoxes ?? [],
            tombstones: prevEntry?.tombstones ?? [],
            stickerTombstones: prevEntry?.stickerTombstones ?? [],
            textBoxTombstones: prevEntry?.textBoxTombstones ?? [],
            loaded: true,
            invalidError: res.error ?? 'Invalid JSON',
          };
        } else if (res.exists && res.data) {
          nextEntry = {
            strokes: res.data.strokes,
            stickers: res.data.stickers ?? [],
            textBoxes: res.data.textBoxes ?? [],
            tombstones: res.data.tombstones ?? [],
            stickerTombstones: res.data.stickerTombstones ?? [],
            textBoxTombstones: res.data.textBoxTombstones ?? [],
            loaded: true,
            invalidError: null,
          };
        } else {
          nextEntry = {
            strokes: [],
            stickers: [],
            textBoxes: [],
            tombstones: [],
            stickerTombstones: [],
            textBoxTombstones: [],
            loaded: true,
            invalidError: null,
          };
        }
        // Synchronously update `pagesStateRef.current` before returning so async callers
        // awaiting `loadPageFromServer` immediately see the fresh page fields (stickers,
        // textBoxes, tombstones, invalidError) before React flushes the next render.
        const syncedMap = new Map(pagesStateRef.current);
        syncedMap.set(storageKey, nextEntry);
        pagesStateRef.current = syncedMap;
        setPagesState((prev) => {
          const next = new Map(prev);
          next.set(storageKey, nextEntry);
          return next;
        });
        return nextEntry;
      } catch {
        // Transient network failure; keep local state and signal failure to callers.
        return null;
      } finally {
        loadingPagesRef.current.delete(storageKey);
      }
    },
    [api, vaultId, path, isPlanner, isPaper, resolveStorageKey],
  );

  useEffect(() => {
    return subscribeVaultInkEvents(vaultId, (event) => {
      if (event.type === 'file_changed' && event.path) {
        const parsed = parseInkNotebookPageRelPath(event.path);
        if (!parsed || parsed.inkDirRelPath.toLowerCase() !== inkDirRelPath.toLowerCase()) return;
        const storageKey = parsed.pageKey ?? String(parsed.page);
        const q = saveQueueRef.current;
        if (q?.shouldSkipSseRefresh(storageKey, event.version)) return;
        setWrittenPages((prev) => {
          if (prev.has(parsed.page)) return prev;
          const next = new Set(prev);
          next.add(parsed.page);
          return next;
        });
        setWrittenPageKeys((prev) => {
          if (prev.has(storageKey)) return prev;
          const next = new Set(prev);
          next.add(storageKey);
          return next;
        });
        if (!q?.hasPendingWork(storageKey)) {
          void loadPageFromServer(parsed.page, true, storageKey);
        }
      } else if (event.type === 'file_deleted' && event.path) {
        const parsed = parseInkNotebookPageRelPath(event.path);
        if (!parsed || parsed.inkDirRelPath.toLowerCase() !== inkDirRelPath.toLowerCase()) return;
        const storageKey = parsed.pageKey ?? String(parsed.page);
        setWrittenPages((prev) => {
          if (!prev.has(parsed.page)) return prev;
          const next = new Set(prev);
          next.delete(parsed.page);
          return next;
        });
        setWrittenPageKeys((prev) => {
          if (!prev.has(storageKey)) return prev;
          const next = new Set(prev);
          next.delete(storageKey);
          return next;
        });
        saveQueueRef.current?.setKnownVersion(storageKey, null);
        if (!saveQueueRef.current?.hasPendingWork(storageKey)) {
          setPagesState((prev) => {
            const next = new Map(prev);
            next.set(storageKey, {
              strokes: [],
              stickers: [],
              textBoxes: [],
              tombstones: [],
              stickerTombstones: [],
              textBoxTombstones: [],
              loaded: true,
              invalidError: null,
            });
            return next;
          });
        }
      }
    });
  }, [vaultId, inkDirRelPath, loadPageFromServer]);

  // -------------------------------------------------------------------------
  // Virtualized continuous vertical layout (O(N) geometry, O(log N) visible slice)

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setViewportSize({
        width: Math.max(240, el.clientWidth || 900),
        height: Math.max(240, el.clientHeight || 700),
      });
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [thumbsOpen]);

  const effectivePageCount =
    background?.kind === 'planner'
      ? 1
      : background?.kind === 'paper'
        ? background.pages.length
        : pdfDoc?.numPages ?? background?.pageCount ?? 0;

  // PA-300: Generated planner active page spec (pure vector drawOps, links, native regions)
  const plannerSpec = useMemo(() => {
    if (background?.kind !== 'planner') return null;
    const validKey = parsePlannerDateKey(currentDateKey, background.weekStart)
      ? currentDateKey
      : String(background.startYear);
    return generatePlannerPageSpec(validKey, {
      template: background.template,
      weekStart: background.weekStart,
      widthPt: background.defaultSize[0],
      heightPt: background.defaultSize[1],
    });
  }, [background, currentDateKey]);

  const layout = useMemo(() => {
    if (!background || effectivePageCount <= 0) {
      return { items: [], totalHeight: 0, maxWidthPx: 0 };
    }
    const availableW = Math.max(220, viewportSize.width);
    const items: Array<{
      page: number;
      storageKey: string;
      pageKey?: string;
      badgeLabel?: string;
      widthPt: number;
      heightPt: number;
      displayWidthPx: number;
      displayHeightPx: number;
      topPx: number;
      templateDrawOps?: readonly TemplateDrawOp[];
      templateLinks?: readonly PlannerTemplateLink[];
    }> = [];
    let y = 0;
    let maxW = 0;

    if (background.kind === 'planner' && plannerSpec) {
      const [wPt, hPt] = [plannerSpec.widthPt, plannerSpec.heightPt];
      const baseScale = availableW / Math.max(1, wPt);
      const displayWidthPx = Math.max(120, Math.floor(wPt * baseScale * zoom));
      const displayHeightPx = Math.max(120, Math.round(hPt * baseScale * zoom));
      items.push({
        page: 1,
        storageKey: plannerSpec.dateKey,
        pageKey: plannerSpec.dateKey,
        badgeLabel: plannerSpec.dateKey,
        widthPt: wPt,
        heightPt: hPt,
        displayWidthPx,
        displayHeightPx,
        topPx: y,
        templateDrawOps: plannerSpec.drawOps,
        templateLinks: plannerSpec.links,
      });
      maxW = displayWidthPx;
      y += displayHeightPx + PAGE_GAP_PX;
      return { items, totalHeight: y, maxWidthPx: maxW };
    }

    if (background.kind === 'paper') {
      for (let i = 0; i < background.pages.length; i++) {
        const entry = background.pages[i]!;
        const p = i + 1;
        if (inkedOnly && !writtenPageKeys.has(entry.id)) continue;
        const [wPt, hPt] = pageSizeForNotebookPage(background, entry.id);
        const tpl = paperTemplateForNotebookPage(background, entry.id);
        const spec = generatePaperPageSpec({ template: tpl, widthPt: wPt, heightPt: hPt });
        const baseScale = availableW / Math.max(1, wPt);
        const displayWidthPx = Math.max(120, Math.floor(wPt * baseScale * zoom));
        const displayHeightPx = Math.max(120, Math.round(hPt * baseScale * zoom));
        items.push({
          page: p,
          storageKey: entry.id,
          pageKey: entry.id,
          badgeLabel: `${p} · ${tpl}`,
          widthPt: wPt,
          heightPt: hPt,
          displayWidthPx,
          displayHeightPx,
          topPx: y,
          templateDrawOps: spec.drawOps,
        });
        if (displayWidthPx > maxW) maxW = displayWidthPx;
        y += displayHeightPx + PAGE_GAP_PX;
      }
      return { items, totalHeight: y, maxWidthPx: maxW };
    }

    for (let p = 1; p <= effectivePageCount; p++) {
      if (hiddenPdfPagesSet.has(p)) continue;
      if (inkedOnly && !writtenPages.has(p)) continue;
      const [wPt, hPt] = pageSizeForNotebookPage(background, p);
      // Fill the full viewport width at zoom=1.0 with only vertical gaps between pages.
      const baseScale = availableW / Math.max(1, wPt);
      const displayWidthPx = Math.max(120, Math.floor(wPt * baseScale * zoom));
      const displayHeightPx = Math.max(120, Math.round(hPt * baseScale * zoom));
      items.push({
        page: p,
        storageKey: String(p),
        widthPt: wPt,
        heightPt: hPt,
        displayWidthPx,
        displayHeightPx,
        topPx: y,
      });
      if (displayWidthPx > maxW) maxW = displayWidthPx;
      y += displayHeightPx + PAGE_GAP_PX;
    }

    return { items, totalHeight: y, maxWidthPx: maxW };
  }, [background, plannerSpec, effectivePageCount, viewportSize.width, zoom, inkedOnly, writtenPages, writtenPageKeys, hiddenPdfPagesSet]);

  const visiblePages = useMemo(() => {
    const arr = layout.items;
    if (arr.length === 0) return [];
    const overscan = Math.max(500, viewportSize.height * 0.9);
    const minY = scrollTop - overscan;
    const maxY = scrollTop + viewportSize.height + overscan;

    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const it = arr[mid]!;
      if (it.topPx + it.displayHeightPx < minY) lo = mid + 1;
      else hi = mid;
    }
    const out: typeof arr = [];
    for (let i = lo; i < arr.length; i++) {
      const it = arr[i]!;
      if (it.topPx > maxY) break;
      out.push(it);
    }
    return out;
  }, [layout.items, scrollTop, viewportSize.height]);

  // Lazily fetch page JSON ONLY for visible pages that exist in `writtenPages` / `writtenPageKeys`
  useEffect(() => {
    for (const item of visiblePages) {
      const hasFile =
        isPlanner || isPaper ? writtenPageKeys.has(item.storageKey) : writtenPages.has(item.page);
      if (hasFile) {
        const cur = pagesStateRef.current.get(item.storageKey);
        if (!cur || !cur.loaded) {
          void loadPageFromServer(item.page, false, item.storageKey);
        }
      }
    }
  }, [visiblePages, isPlanner, isPaper, writtenPages, writtenPageKeys, loadPageFromServer]);

  // Track current centered page during scroll
  const scrollRafRef = useRef<number | null>(null);
  const handleViewportScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const top = el.scrollTop;
      setScrollTop(top);
      const midY = top + el.clientHeight * 0.35;
      const arr = layout.items;
      if (arr.length === 0) return;
      let lo = 0;
      let hi = arr.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const it = arr[mid]!;
        if (it.topPx + it.displayHeightPx < midY) lo = mid + 1;
        else hi = mid;
      }
      const foundPage = arr[lo]?.page ?? 1;
      setCurrentPage((prev) => {
        if (prev !== foundPage) setPageInput(String(foundPage));
        return foundPage;
      });
    });
  }, [layout.items]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  // -------------------------------------------------------------------------
  // Zoom & Two-finger Pinch-Zoom

  const applyZoom = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoomRaw)) * 100) / 100;
      const el = scrollRef.current;
      const prevZoom = zoomRef.current;
      if (el && prevZoom > 0 && nextZoom !== prevZoom) {
        const ratio = nextZoom / prevZoom;
        const centerOffset = el.scrollTop + el.clientHeight / 2;
        setZoom(nextZoom);
        requestAnimationFrame(() => {
          if (scrollRef.current) {
            scrollRef.current.scrollTop = Math.max(0, centerOffset * ratio - scrollRef.current.clientHeight / 2);
            if (nextZoom <= 1) {
              scrollRef.current.scrollLeft = 0;
            }
          }
        });
      } else {
        setZoom(nextZoom);
      }
    },
    [],
  );

  // Ctrl+Wheel desktop zoom + two-finger pinch zoom on touch devices
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 1.12 : 0.89;
      applyZoom(zoomRef.current * delta);
    };

    let pinchStartDist: number | null = null;
    let pinchStartZoom = 1;
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const a = e.touches[0]!;
        const b = e.touches[1]!;
        pinchStartDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        pinchStartZoom = zoomRef.current;
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchStartDist && pinchStartDist > 10) {
        e.preventDefault();
        const a = e.touches[0]!;
        const b = e.touches[1]!;
        const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        applyZoom(pinchStartZoom * (dist / pinchStartDist));
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinchStartDist = null;
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, [applyZoom]);

  // -------------------------------------------------------------------------
  // Page Jumping + Back / Forward History

  const scrollToPage = useCallback(
    (targetPage: number, opts?: { recordHistory?: boolean; fromPage?: number }) => {
      const clampedRaw = Math.max(1, Math.min(Math.max(1, effectivePageCount), Math.trunc(targetPage)));
      const clamped = isPdf
        ? findNearestVisiblePdfPage(clampedRaw, effectivePageCount, hiddenPdfPagesSet)
        : clampedRaw;
      if (inkedOnly && !writtenPages.has(clamped)) {
        setInkedOnly(false);
      }
      const item = layout.items.find((it) => it.page === clamped);
      if (item && scrollRef.current) {
        scrollRef.current.scrollTop = Math.max(0, item.topPx - PAGE_GAP_PX / 2);
        setScrollTop(scrollRef.current.scrollTop);
      }
      setCurrentPage(clamped);
      setPageInput(String(clamped));
      if (opts?.recordHistory !== false) {
        setNavHistory((prev) => {
          const withFrom = opts?.fromPage ? pushInkNavPage(prev, opts.fromPage) : prev;
          return pushInkNavPage(withFrom, clamped);
        });
      }
    },
    [effectivePageCount, isPdf, hiddenPdfPagesSet, layout.items, inkedOnly, writtenPages],
  );

  // PA-297: Resolve date mapping -> page number helper (prefers day pages)
  const findPageForDate = useCallback(
    (isoDate: string): number | null => {
      const order: Record<string, number> = { day: 0, week: 1, month: 2, year: 3, other: 4 };
      let bestPage: number | null = null;
      let bestRank = 99;
      for (const [pKey, pd] of Object.entries(pageDates)) {
        const pNum = Number(pKey);
        if (!Number.isInteger(pNum) || pNum < 1) continue;
        if (isPdf && hiddenPdfPagesSet.has(pNum)) continue;
        const matches =
          pd.date === isoDate ||
          Boolean(pd.startDate && pd.endDate && isoDate >= pd.startDate && isoDate <= pd.endDate);
        if (!matches) continue;
        const rank = order[pd.kind] ?? 4;
        if (bestPage === null || rank < bestRank || (rank === bestRank && pNum < bestPage)) {
          bestPage = pNum;
          bestRank = rank;
        }
      }
      return bestPage;
    },
    [pageDates, isPdf, hiddenPdfPagesSet],
  );

  const todayPage = useMemo(() => findPageForDate(localTodayIso()), [findPageForDate]);

  // Reset PA-298 search/highlight/convert state when switching notebooks
  useEffect(() => {
    setHighlightedTarget(null);
    setPageRecognitionByPage(new Map());
    setSearchOpen(false);
    setSearchQuery('');
    setSearchHits([]);
    setSearchError(null);
    setSearchExecuted(false);
    setConvertDialog(null);
    setConvertError(null);
    setConvertEnableConfirm(null);
  }, [vaultId, path]);

  // PA-300: Generated planner dateKey navigation + back/forward history
  const navigateToDateKey = useCallback(
    (targetKey: string, opts?: { recordHistory?: boolean }) => {
      if (background?.kind !== 'planner') return;
      if (!parsePlannerDateKey(targetKey, background.weekStart)) return;
      setCurrentDateKey(targetKey);
      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0;
        setScrollTop(0);
      }
      if (opts?.recordHistory !== false) {
        setPlannerHistory((prev) => {
          const cur = prev.stack[prev.index];
          if (cur === targetKey) return prev;
          const sliced = prev.stack.slice(0, prev.index + 1);
          sliced.push(targetKey);
          if (sliced.length > 60) sliced.shift();
          return { stack: sliced, index: sliced.length - 1 };
        });
      }
    },
    [background],
  );

  // PA-300: Switch view granularity (year / month / week / day) on a generated planner
  const switchPlannerView = useCallback(
    (targetView: 'year' | 'month' | 'week' | 'day') => {
      if (background?.kind !== 'planner') return;
      const parsed = parsePlannerDateKey(currentDateKey, background.weekStart);
      if (!parsed) {
        navigateToDateKey(String(background.startYear));
        return;
      }
      if (targetView === 'year') {
        navigateToDateKey(String(parsed.year));
      } else if (targetView === 'month') {
        navigateToDateKey(parsed.startDate.slice(0, 7));
      } else if (targetView === 'week') {
        navigateToDateKey(plannerWeekKeyForDate(parsed.startDate, background.weekStart));
      } else {
        navigateToDateKey(parsed.startDate);
      }
    },
    [background, currentDateKey, navigateToDateKey],
  );

  // PA-300: Paper notebook page management helper
  const runPaperPageAction = useCallback(
    async (action: ManagePaperNotebookPagesAction, focusPageNumAfter?: number) => {
      if (background?.kind !== 'paper') return;
      setPaperBusy(true);
      setSaveError(null);
      try {
        saveQueueRef.current?.flushAll();
        await saveQueueRef.current?.waitForIdle();
        const res = await api.managePaperNotebookPages(vaultId, { path, action });
        setPaperBgOverride(res.background);
        if (res.addedPageId) {
          const addedIdx = res.background.pages.findIndex((p) => p.id === res.addedPageId);
          if (addedIdx >= 0) {
            setCurrentPage(addedIdx + 1);
            setPageInput(String(addedIdx + 1));
          }
          // If duplicating a written page, refresh written keys from server
          const list = await api.listInkNotebookPages(vaultId, path).catch(() => null);
          if (list) {
            const nextKeys = new Set<string>();
            for (const item of list.writtenPages) {
              const key = item.pageKey ?? String(item.page);
              nextKeys.add(key);
              saveQueueRef.current?.setKnownVersion(key, item.version);
            }
            setWrittenPageKeys(nextKeys);
          }
        } else if (action.op === 'delete') {
          setWrittenPageKeys((prev) => {
            if (!prev.has(action.pageId)) return prev;
            const next = new Set(prev);
            next.delete(action.pageId);
            return next;
          });
          const clamped = Math.max(1, Math.min(res.background.pages.length, focusPageNumAfter ?? currentPage));
          setCurrentPage(clamped);
          setPageInput(String(clamped));
        } else if (focusPageNumAfter !== undefined) {
          const clamped = Math.max(1, Math.min(res.background.pages.length, focusPageNumAfter));
          setCurrentPage(clamped);
          setPageInput(String(clamped));
        }
        await onReloadNote?.();
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : 'Failed to update paper pages.');
      } finally {
        setPaperBusy(false);
      }
    },
    [api, background, currentPage, onReloadNote, path, vaultId],
  );

  // PDF notebook view-only page hide/restore helper (never modifies the underlying PDF)
  const runPdfPageAction = useCallback(
    async (action: ManagePdfNotebookPagesAction) => {
      if (background?.kind !== 'pdf') return;
      setPdfPageBusy(true);
      setSaveError(null);
      try {
        saveQueueRef.current?.flushAll();
        await saveQueueRef.current?.waitForIdle();
        const res = await api.managePdfNotebookPages(vaultId, { path, action });
        setPdfBgOverride(res.background);
        const nextHidden = new Set(normalizeHiddenPdfPages(res.background.hiddenPages, res.background.pageCount));
        if (action.op === 'hide' && action.page === currentPage) {
          const nextPage = findNearestVisiblePdfPage(action.page, res.background.pageCount, nextHidden);
          setCurrentPage(nextPage);
          setPageInput(String(nextPage));
        } else if (action.op === 'restore') {
          setCurrentPage(action.page);
          setPageInput(String(action.page));
        }
        await onReloadNote?.();
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : 'Failed to update notebook pages.');
      } finally {
        setPdfPageBusy(false);
      }
    },
    [api, background, currentPage, onReloadNote, path, vaultId],
  );

  // Keep currentPage pointing at a visible page when opening a PDF notebook with hidden pages
  useEffect(() => {
    if (!isPdf || !hiddenPdfPagesSet.has(currentPage)) return;
    const nextPage = findNearestVisiblePdfPage(currentPage, effectivePageCount, hiddenPdfPagesSet);
    setCurrentPage(nextPage);
    setPageInput(String(nextPage));
  }, [isPdf, hiddenPdfPagesSet, currentPage, effectivePageCount]);

  // Toggle bookmark / flag for any page key (`"1"`, `"p_..."`, `"2027-12-14"`)
  const handleToggleFlagPage = useCallback(
    async (pageKey: string) => {
      const nextFlagged = !flaggedPageKeys.has(pageKey);
      const optimistic = new Set(flaggedPageKeys);
      if (nextFlagged) optimistic.add(pageKey);
      else optimistic.delete(pageKey);
      setFlaggedPagesOverride(normalizeFlaggedNotebookPages([...optimistic]));
      try {
        const res = await api.setInkNotebookPageFlagged(vaultId, {
          path,
          pageKey,
          flagged: nextFlagged,
        });
        setFlaggedPagesOverride(res.flaggedPages);
        await onReloadNote?.();
      } catch (err) {
        setFlaggedPagesOverride(null);
        setSaveError(err instanceof Error ? err.message : 'Failed to update flagged page.');
      }
    },
    [api, flaggedPageKeys, onReloadNote, path, vaultId],
  );

  // Apply deep links (`?date=today|YYYY-MM-DD`, `?page=N`, `?highlight=<groupId>`) once ready
  useEffect(() => {
    if (background?.kind === 'planner') {
      const key = `${path}|${initialDate ?? ''}|${initialPage ?? ''}|${initialHighlightGroupId ?? ''}|${notebookJumpSeq ?? 0}`;
      if (deepLinkAppliedRef.current === key) return;
      if (initialDate) {
        const targetIso = initialDate === 'today' ? localTodayIso() : initialDate;
        if (parsePlannerDateKey(targetIso, background.weekStart)) {
          deepLinkAppliedRef.current = key;
          navigateToDateKey(targetIso, { recordHistory: false });
          if (initialHighlightGroupId) {
            setHighlightedTarget({ page: 1, groupId: initialHighlightGroupId });
          }
        }
      }
      return;
    }
    if (!pdfDoc && background?.kind !== 'paper') return;
    if (layout.items.length === 0) return;
    const key = `${path}|${initialDate ?? ''}|${initialPage ?? ''}|${initialHighlightGroupId ?? ''}|${notebookJumpSeq ?? 0}`;
    if (deepLinkAppliedRef.current === key) return;
    if (initialPage && initialPage >= 1 && initialPage <= effectivePageCount) {
      deepLinkAppliedRef.current = key;
      scrollToPage(initialPage, { recordHistory: false });
      if (initialHighlightGroupId) {
        setHighlightedTarget({ page: initialPage, groupId: initialHighlightGroupId });
      } else {
        setHighlightedTarget(null);
      }
      return;
    }
    if (initialDate) {
      const targetIso = initialDate === 'today' ? localTodayIso() : initialDate;
      const hit = findPageForDate(targetIso);
      if (hit) {
        deepLinkAppliedRef.current = key;
        scrollToPage(hit, { recordHistory: false });
        if (initialHighlightGroupId) {
          setHighlightedTarget({ page: hit, groupId: initialHighlightGroupId });
        } else {
          setHighlightedTarget(null);
        }
      }
    }
  }, [
    background,
    pdfDoc,
    path,
    initialDate,
    initialPage,
    initialHighlightGroupId,
    notebookJumpSeq,
    effectivePageCount,
    layout.items.length,
    findPageForDate,
    scrollToPage,
    navigateToDateKey,
  ]);

  // PA-298: Fetch cached recognized groups + strokes for a highlighted target page so bbox & label resolve
  useEffect(() => {
    if (!highlightedTarget) return;
    const targetPage = highlightedTarget.page;
    const storageKey = resolveStorageKey(targetPage);
    const cur = pagesStateRef.current.get(storageKey);
    if (!cur || !cur.loaded) {
      void loadPageFromServer(targetPage, false, storageKey);
    }
    const ac = new AbortController();
    void api
      .getInkNotebookPageRecognition(
        vaultId,
        path,
        targetPage,
        isPlanner || isPaper ? { pageKey: storageKey, signal: ac.signal } : ac.signal,
      )
      .then((res) => {
        if (ac.signal.aborted) return;
        setPageRecognitionByPage((prev) => {
          const next = new Map(prev);
          next.set(targetPage, res.groups);
          return next;
        });
      })
      .catch(() => {
        // Local clustering fallback still highlights the group bbox if strokes are loaded.
      });
    return () => ac.abort();
  }, [api, vaultId, path, highlightedTarget, isPlanner, isPaper, resolveStorageKey, loadPageFromServer]);

  const resolveHighlightForPage = useCallback(
    (pageNumber: number, storageKey?: string): InkHighlightedGroupOverlay | null => {
      if (!highlightedTarget || highlightedTarget.page !== pageNumber) return null;
      const recognizedGroups = pageRecognitionByPage.get(pageNumber);
      const recMatch = recognizedGroups?.find((g) => g.groupId === highlightedTarget.groupId);
      if (recMatch) {
        const label =
          highlightedTarget.label ??
          [recMatch.contextLabel, recMatch.text].filter(Boolean).join(' · ') ??
          undefined;
        return {
          groupId: recMatch.groupId,
          bbox: recMatch.bbox,
          strokeIds: recMatch.strokeIds,
          ...(label ? { label } : {}),
        };
      }
      const st = pagesState.get(storageKey ?? resolveStorageKey(pageNumber));
      if (st && st.strokes.length > 0) {
        const clustered = clusterInkStrokes(st.strokes);
        const grp = clustered.groups.find((g) => g.id === highlightedTarget.groupId);
        if (grp) {
          return {
            groupId: grp.id,
            bbox: grp.bbox,
            strokeIds: grp.strokeIds,
            ...(highlightedTarget.label ? { label: highlightedTarget.label } : {}),
          };
        }
      }
      return null;
    },
    [highlightedTarget, pageRecognitionByPage, pagesState, resolveStorageKey],
  );

  const handleSelectNotebookSearchHit = useCallback(
    (hit: NoteSearchHit, index?: number) => {
      if (typeof index === 'number') {
        setSearchActiveIndex(index);
      }
      const targetPage = hit.inkMatch?.page;
      if (targetPage && targetPage >= 1 && targetPage <= effectivePageCount) {
        scrollToPage(targetPage, { fromPage: currentPage });
        if (hit.inkMatch?.groupId) {
          setHighlightedTarget({
            page: targetPage,
            groupId: hit.inkMatch.groupId,
            label: hit.inkMatch.summary ?? hit.inkMatch.matchedText,
          });
        } else {
          setHighlightedTarget(null);
        }
      }
    },
    [effectivePageCount, scrollToPage, currentPage],
  );

  const handleStepSearchHit = useCallback(
    (delta: -1 | 1) => {
      if (searchHits.length === 0) return;
      const nextIndex = (searchActiveIndex + delta + searchHits.length) % searchHits.length;
      const hit = searchHits[nextIndex];
      if (hit) {
        handleSelectNotebookSearchHit(hit, nextIndex);
      }
    },
    [searchHits, searchActiveIndex, handleSelectNotebookSearchHit],
  );

  const handleChangeSearchQuery = useCallback((next: string) => {
    setSearchQuery(next);
    setSearchError(null);
    if (!next.trim()) {
      setSearchHits([]);
      setSearchActiveIndex(0);
      setSearchExecuted(false);
      setSearchLastQuery('');
    }
  }, []);

  const handleRunNotebookSearch = useCallback(
    async (e?: FormEvent) => {
      if (e) e.preventDefault();
      const q = searchQuery.trim();
      if (!q) {
        setSearchHits([]);
        setSearchActiveIndex(0);
        setSearchError(null);
        setSearchExecuted(false);
        setSearchLastQuery('');
        return;
      }
      // Pressing Enter/Find again on the same executed query steps to the next match.
      if (q === searchLastQuery && searchExecuted && searchHits.length > 0 && !searchLoading) {
        handleStepSearchHit(1);
        return;
      }
      setSearchLoading(true);
      setSearchError(null);
      try {
        const res = await api.searchNotes({
          query: q,
          vaults: [vaultId],
          path,
          limit: 20,
        });
        setSearchLastQuery(q);
        setSearchHits(res.results);
        setSearchActiveIndex(0);
        setSearchExecuted(true);
        if (res.results.length > 0) {
          handleSelectNotebookSearchHit(res.results[0]!, 0);
        }
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : 'Search failed.');
        setSearchHits([]);
        setSearchActiveIndex(0);
      } finally {
        setSearchLoading(false);
      }
    },
    [
      api,
      vaultId,
      path,
      searchQuery,
      searchLastQuery,
      searchExecuted,
      searchHits.length,
      searchLoading,
      handleStepSearchHit,
      handleSelectNotebookSearchHit,
    ],
  );

  // Report active page context for the AI composer chip & clear on unmount
  const currentPageDate =
    background?.kind === 'planner'
      ? plannerSpec?.pageDate ?? null
      : pageDates[String(currentPage)] ?? null;
  useEffect(() => {
    onNotebookPageContextChange?.({
      page: currentPage,
      ...(currentPageDate?.date ? { date: currentPageDate.date } : {}),
      ...(currentPageDate?.kind ? { view: currentPageDate.kind } : {}),
      ...(currentPageDate?.label ? { label: currentPageDate.label } : {}),
    });
  }, [path, currentPage, currentPageDate, onNotebookPageContextChange]);

  useEffect(() => {
    return () => {
      onNotebookPageContextChange?.(null);
    };
  }, [onNotebookPageContextChange]);

  // Fetch daily-note cross-links whenever current page has a YYYY-MM-DD date
  const currentDayIso =
    currentPageDate?.date && /^\d{4}-\d{2}-\d{2}$/.test(currentPageDate.date)
      ? currentPageDate.date
      : null;
  useEffect(() => {
    if (!currentDayIso) {
      setDailyCrossLinks(null);
      return;
    }
    const ac = new AbortController();
    void api
      .getInkNotebookDailyLinks(vaultId, currentDayIso, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) setDailyCrossLinks(res);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [api, vaultId, currentDayIso]);

  const canGoBack = isPlanner ? plannerHistory.index > 0 : canGoBackInkNav(navHistory);
  const canGoForward = isPlanner
    ? plannerHistory.index + 1 < plannerHistory.stack.length
    : canGoForwardInkNav(navHistory);

  const handleNavBack = useCallback(() => {
    if (isPlanner) {
      setPlannerHistory((prev) => {
        if (prev.index <= 0) return prev;
        const nextIdx = prev.index - 1;
        const target = prev.stack[nextIdx]!;
        setCurrentDateKey(target);
        return { ...prev, index: nextIdx };
      });
      return;
    }
    setNavHistory((prev) => {
      const res = goBackInkNav(prev);
      if (!res) return prev;
      scrollToPage(res.page, { recordHistory: false });
      return res.state;
    });
  }, [isPlanner, scrollToPage]);

  const handleNavForward = useCallback(() => {
    if (isPlanner) {
      setPlannerHistory((prev) => {
        if (prev.index + 1 >= prev.stack.length) return prev;
        const nextIdx = prev.index + 1;
        const target = prev.stack[nextIdx]!;
        setCurrentDateKey(target);
        return { ...prev, index: nextIdx };
      });
      return;
    }
    setNavHistory((prev) => {
      const res = goForwardInkNav(prev);
      if (!res) return prev;
      scrollToPage(res.page, { recordHistory: false });
      return res.state;
    });
  }, [isPlanner, scrollToPage]);

  const handlePageJumpSubmit = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(pageInput.trim());
    if (Number.isInteger(n) && n >= 1 && n <= effectivePageCount) {
      scrollToPage(n, { fromPage: currentPage });
    } else {
      setPageInput(String(currentPage));
    }
  };

  // -------------------------------------------------------------------------
  // Ink mutations, Undo / Redo, and Keyboard Shortcuts

  const persistPage = useCallback(
    (
      pageNumber: number,
      strokes: InkNotebookStroke[],
      tombstones: InkNotebookStrokeTombstone[],
      stickers: InkNotebookSticker[] = [],
      textBoxes: InkNotebookTextBox[] = [],
      stickerTombstones: InkNotebookStrokeTombstone[] = [],
      textBoxTombstones: InkNotebookStrokeTombstone[] = [],
      explicitKey?: string,
    ) => {
      if (!background) return;
      const storageKey = explicitKey ?? resolveStorageKey(pageNumber);
      const nonNumericKey = isPlanner || isPaper ? storageKey : undefined;
      const [widthPt, heightPt] = pageSizeForNotebookPage(background, nonNumericKey ?? pageNumber);
      const pageData: InkNotebookPageData = {
        version: INK_PAGE_SCHEMA_VERSION,
        page: nonNumericKey ? 1 : pageNumber,
        ...(nonNumericKey ? { pageKey: nonNumericKey } : {}),
        widthPt,
        heightPt,
        strokes,
        ...(stickers.length > 0 ? { stickers } : {}),
        ...(textBoxes.length > 0 ? { textBoxes } : {}),
        ...(tombstones.length > 0 ? { tombstones } : {}),
        ...(stickerTombstones.length > 0 ? { stickerTombstones } : {}),
        ...(textBoxTombstones.length > 0 ? { textBoxTombstones } : {}),
        updatedAt: new Date().toISOString(),
      };
      saveQueueRef.current?.enqueueSave(pageNumber, pageData, nonNumericKey);
    },
    [background, isPlanner, isPaper, resolveStorageKey],
  );

  const handleCommitPageMutation = useCallback(
    (
      pageNumber: number,
      nextStrokes: InkNotebookStroke[],
      nextTombstones: InkNotebookStrokeTombstone[],
      explicitKey?: string,
      baseEntryOverride?: PageStateEntry,
    ) => {
      const storageKey = explicitKey ?? resolveStorageKey(pageNumber);
      const prevEntry = baseEntryOverride ?? pagesStateRef.current.get(storageKey);
      if (prevEntry?.invalidError) {
        setSaveError(
          `Page ${storageKey} ink file is invalid (${prevEntry.invalidError}); refusing to overwrite.`,
        );
        return;
      }
      const curStickers = prevEntry?.stickers ?? [];
      const curTextBoxes = prevEntry?.textBoxes ?? [];
      const curStickerTombstones = prevEntry?.stickerTombstones ?? [];
      const curTextBoxTombstones = prevEntry?.textBoxTombstones ?? [];
      const before = {
        strokes: prevEntry?.strokes ?? [],
        stickers: curStickers,
        textBoxes: curTextBoxes,
        tombstones: prevEntry?.tombstones ?? [],
        stickerTombstones: curStickerTombstones,
        textBoxTombstones: curTextBoxTombstones,
      };
      const after = {
        strokes: nextStrokes,
        stickers: curStickers,
        textBoxes: curTextBoxes,
        tombstones: nextTombstones,
        stickerTombstones: curStickerTombstones,
        textBoxTombstones: curTextBoxTombstones,
      };

      const hState = pushNotebookUndoEntry(undoHistoryRef.current, {
        page: pageNumber,
        ...(isPlanner || isPaper ? { pageKey: storageKey } : {}),
        before,
        after,
      });
      setUndoRedoState(hState);

      const nextEntry: PageStateEntry = {
        strokes: nextStrokes,
        stickers: curStickers,
        textBoxes: curTextBoxes,
        tombstones: nextTombstones,
        stickerTombstones: curStickerTombstones,
        textBoxTombstones: curTextBoxTombstones,
        loaded: true,
        invalidError: null,
      };
      const syncedMap = new Map(pagesStateRef.current);
      syncedMap.set(storageKey, nextEntry);
      pagesStateRef.current = syncedMap;
      setPagesState((prev) => {
        const next = new Map(prev);
        next.set(storageKey, nextEntry);
        return next;
      });
      persistPage(
        pageNumber,
        nextStrokes,
        nextTombstones,
        curStickers,
        curTextBoxes,
        curStickerTombstones,
        curTextBoxTombstones,
        storageKey,
      );
    },
    [isPlanner, isPaper, persistPage, resolveStorageKey],
  );

  const handleCommitElementsMutation = useCallback(
    (
      pageNumber: number,
      patch: {
        stickers?: InkNotebookSticker[];
        textBoxes?: InkNotebookTextBox[];
        tombstones?: InkNotebookStrokeTombstone[];
        stickerTombstones?: InkNotebookStrokeTombstone[];
        textBoxTombstones?: InkNotebookStrokeTombstone[];
      },
      explicitKey?: string,
    ) => {
      const storageKey = explicitKey ?? resolveStorageKey(pageNumber);
      const prevEntry = pagesStateRef.current.get(storageKey);
      const curStrokes = prevEntry?.strokes ?? [];
      const curStickers = prevEntry?.stickers ?? [];
      const curTextBoxes = prevEntry?.textBoxes ?? [];
      const curTombstones = prevEntry?.tombstones ?? [];
      const curStickerTombstones = prevEntry?.stickerTombstones ?? [];
      const curTextBoxTombstones = prevEntry?.textBoxTombstones ?? [];
      const nextStickers = patch.stickers ?? curStickers;
      const nextTextBoxes = patch.textBoxes ?? curTextBoxes;
      const nextTombstones = patch.tombstones ?? curTombstones;
      const nextStickerTombstones = patch.stickerTombstones ?? curStickerTombstones;
      const nextTextBoxTombstones = patch.textBoxTombstones ?? curTextBoxTombstones;

      const hState = pushNotebookUndoEntry(undoHistoryRef.current, {
        page: pageNumber,
        ...(isPlanner || isPaper ? { pageKey: storageKey } : {}),
        before: {
          strokes: curStrokes,
          stickers: curStickers,
          textBoxes: curTextBoxes,
          tombstones: curTombstones,
          stickerTombstones: curStickerTombstones,
          textBoxTombstones: curTextBoxTombstones,
        },
        after: {
          strokes: curStrokes,
          stickers: nextStickers,
          textBoxes: nextTextBoxes,
          tombstones: nextTombstones,
          stickerTombstones: nextStickerTombstones,
          textBoxTombstones: nextTextBoxTombstones,
        },
      });
      setUndoRedoState(hState);

      setPagesState((prev) => {
        const next = new Map(prev);
        next.set(storageKey, {
          strokes: curStrokes,
          stickers: nextStickers,
          textBoxes: nextTextBoxes,
          tombstones: nextTombstones,
          stickerTombstones: nextStickerTombstones,
          textBoxTombstones: nextTextBoxTombstones,
          loaded: true,
          invalidError: null,
        });
        return next;
      });
      persistPage(
        pageNumber,
        curStrokes,
        nextTombstones,
        nextStickers,
        nextTextBoxes,
        nextStickerTombstones,
        nextTextBoxTombstones,
        storageKey,
      );
    },
    [isPlanner, isPaper, persistPage, resolveStorageKey],
  );

  // PA-298: Lasso -> Convert to text
  const executeConvertToTextRequest = useCallback(
    async (pageNumber: number, strokeIds: string[], clearSelection: () => void, explicitKey?: string) => {
      if (strokeIds.length === 0) return;
      const storageKey = explicitKey ?? resolveStorageKey(pageNumber);
      const nonNumericKey = isPlanner || isPaper ? storageKey : undefined;
      setConvertBusy(true);
      setConvertError(null);
      try {
        // Flush any pending ink saves so the server sees the newly lassoed strokes.
        saveQueueRef.current?.flushAll();
        await saveQueueRef.current?.waitForIdle();
        const res = await api.convertInkToText(vaultId, {
          path,
          page: pageNumber,
          ...(nonNumericKey ? { pageKey: nonNumericKey } : {}),
          strokeIds,
        });
        setConvertDialog({
          page: pageNumber,
          strokeIds,
          text: res.text,
          bbox: res.bbox,
          fromCache: res.fromCache,
          confidence: res.confidence,
          removeOriginalStrokes: false,
          copied: false,
          clearSelection,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 403 && err.code === 'recognition_disabled') {
          try {
            const status = await api.getInkRecognitionStatus(vaultId);
            if (status.configured) {
              setConvertEnableConfirm({ page: pageNumber, strokeIds, clearSelection, status });
              return;
            }
            setConvertError(
              'Select an image-capable Handwriting model in Settings → Providers and Models first.',
            );
            return;
          } catch {
            // Fall through to generic message below
          }
        }
        setConvertError(
          err instanceof Error ? err.message : 'Failed to convert handwriting to text.',
        );
      } finally {
        setConvertBusy(false);
      }
    },
    [api, vaultId, path],
  );

  const handleConfirmEnableForConvert = useCallback(async () => {
    const pending = convertEnableConfirm;
    if (!pending) return;
    setConvertEnableConfirm(null);
    setConvertBusy(true);
    setConvertError(null);
    try {
      await api.updateVault(vaultId, { handwritingRecognitionEnabled: true });
      await executeConvertToTextRequest(pending.page, pending.strokeIds, pending.clearSelection);
    } catch (err) {
      setConvertError(
        err instanceof Error ? err.message : 'Failed to enable handwriting recognition.',
      );
      setConvertBusy(false);
    }
  }, [api, vaultId, convertEnableConfirm, executeConvertToTextRequest]);

  const handleCopyConvertedText = useCallback(async () => {
    if (!convertDialog) return;
    try {
      await navigator.clipboard.writeText(convertDialog.text);
      setConvertDialog((prev) => (prev ? { ...prev, copied: true } : null));
    } catch {
      setConvertError('Could not copy to clipboard — copy the text directly from the box.');
    }
  }, [convertDialog]);

  const handleInsertConvertedTextBox = useCallback(() => {
    if (!convertDialog || !background) return;
    const trimmed = convertDialog.text.trim();
    if (!trimmed) return;
    const pageNumber = convertDialog.page;
    const storageKey = resolveStorageKey(pageNumber);
    const [pageW, pageH] = pageSizeForNotebookPage(background, isPlanner || isPaper ? storageKey : pageNumber);
    const prevEntry = pagesStateRef.current.get(storageKey);
    const curStrokes = prevEntry?.strokes ?? [];
    const curStickers = prevEntry?.stickers ?? [];
    const curTextBoxes = prevEntry?.textBoxes ?? [];
    const curTombstones = prevEntry?.tombstones ?? [];
    const curStickerTombstones = prevEntry?.stickerTombstones ?? [];
    const curTextBoxTombstones = prevEntry?.textBoxTombstones ?? [];

    const nowIso = new Date().toISOString();
    const boxW = Math.min(pageW - 12, Math.max(72, convertDialog.bbox.widthPt + 16));
    const boxH = Math.min(pageH - 12, Math.max(24, convertDialog.bbox.heightPt + 10));
    const xPt = Math.max(6, Math.min(pageW - boxW - 6, convertDialog.bbox.xPt));
    const yPt = Math.max(6, Math.min(pageH - boxH - 6, convertDialog.bbox.yPt));
    const fontSizePt = Math.max(10, Math.min(24, Math.round(convertDialog.bbox.heightPt * 0.65) || 14));

    const newTextBox: InkNotebookTextBox = {
      id: `tb_${generateUlid()}`,
      text: trimmed,
      xPt,
      yPt,
      widthPt: boxW,
      heightPt: boxH,
      fontSizePt,
      color: '#1f2937',
      source: 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const removeSet = convertDialog.removeOriginalStrokes
      ? new Set(convertDialog.strokeIds)
      : new Set<string>();
    const nextStrokes =
      removeSet.size > 0 ? curStrokes.filter((s) => !removeSet.has(s.id)) : curStrokes;
    const existingTombIds = new Set(curTombstones.map((t) => t.id));
    const addedTombstones: InkNotebookStrokeTombstone[] = [];
    for (const sid of removeSet) {
      if (!existingTombIds.has(sid)) {
        addedTombstones.push({ id: sid, deletedAt: nowIso });
      }
    }
    const nextTombstones =
      addedTombstones.length > 0 ? [...curTombstones, ...addedTombstones] : curTombstones;
    const nextTextBoxes = [...curTextBoxes, newTextBox];

    const hState = pushNotebookUndoEntry(undoHistoryRef.current, {
      page: pageNumber,
      ...(isPlanner || isPaper ? { pageKey: storageKey } : {}),
      before: {
        strokes: curStrokes,
        stickers: curStickers,
        textBoxes: curTextBoxes,
        tombstones: curTombstones,
        stickerTombstones: curStickerTombstones,
        textBoxTombstones: curTextBoxTombstones,
      },
      after: {
        strokes: nextStrokes,
        stickers: curStickers,
        textBoxes: nextTextBoxes,
        tombstones: nextTombstones,
        stickerTombstones: curStickerTombstones,
        textBoxTombstones: curTextBoxTombstones,
      },
    });
    setUndoRedoState(hState);

    setPagesState((prev) => {
      const next = new Map(prev);
      next.set(storageKey, {
        strokes: nextStrokes,
        stickers: curStickers,
        textBoxes: nextTextBoxes,
        tombstones: nextTombstones,
        stickerTombstones: curStickerTombstones,
        textBoxTombstones: curTextBoxTombstones,
        loaded: true,
        invalidError: null,
      });
      return next;
    });
    persistPage(
      pageNumber,
      nextStrokes,
      nextTombstones,
      curStickers,
      nextTextBoxes,
      curStickerTombstones,
      curTextBoxTombstones,
      storageKey,
    );
    if (removeSet.size > 0 && highlightedTarget?.page === pageNumber) {
      setHighlightedTarget(null);
    }
    convertDialog.clearSelection();
    setConvertDialog(null);
  }, [convertDialog, background, isPlanner, isPaper, resolveStorageKey, persistPage, highlightedTarget]);

  const handleOneTapStickerPlace = useCallback(
    async (sticker: ClipartSticker) => {
      if (!background) return;
      const targetPage = currentPage;
      const storageKey = resolveStorageKey(targetPage);
      const nonNumericKey = isPlanner || isPaper ? storageKey : undefined;
      // Ensure page is loaded first if it has existing elements
      const hasFile = nonNumericKey ? writtenPageKeys.has(storageKey) : writtenPages.has(targetPage);
      if (hasFile && !pagesStateRef.current.get(storageKey)?.loaded) {
        await loadPageFromServer(targetPage, true, storageKey);
      }
      const [widthPt, heightPt] = pageSizeForNotebookPage(background, nonNumericKey ?? targetPage);
      const curEntry = pagesStateRef.current.get(storageKey);
      const existingData: InkNotebookPageData | null = curEntry
        ? {
            version: INK_PAGE_SCHEMA_VERSION,
            page: nonNumericKey ? 1 : targetPage,
            ...(nonNumericKey ? { pageKey: nonNumericKey } : {}),
            widthPt,
            heightPt,
            strokes: curEntry.strokes,
            stickers: curEntry.stickers,
            textBoxes: curEntry.textBoxes,
            tombstones: curEntry.tombstones,
            updatedAt: new Date().toISOString(),
          }
        : null;

      // Stage file into <vault>/Assets/clipart/ and fetch page layout (or use native plannerSpec regions)
      const [stagedRes, layoutRes] = await Promise.all([
        api.stageClipartInVault(vaultId, sticker.id),
        isPlanner && plannerSpec
          ? Promise.resolve({ regions: plannerSpec.regions })
          : api
              .getInkNotebookLayout(vaultId, path, {
                page: targetPage,
                ...(nonNumericKey ? { pageKey: nonNumericKey } : {}),
              })
              .catch(() => null),
      ]);

      const curDateIso = isPlanner ? plannerSpec?.pageDate.date : pageDates[String(targetPage)]?.date;
      const region =
        (curDateIso
          ? layoutRes?.regions.find((r) => r.kind === 'day-cell' && r.date === curDateIso) ??
            layoutRes?.regions.find((r) => r.date === curDateIso)
          : undefined) ??
        layoutRes?.regions[0] ??
        null;

      const cellRect = region?.rect ?? {
        xPt: Math.max(24, widthPt * 0.15),
        yPt: Math.max(24, heightPt * 0.15),
        widthPt: Math.max(80, widthPt * 0.7),
        heightPt: Math.max(80, heightPt * 0.7),
      };

      const rect = computeStickerPlacementRect({
        cellRect,
        labelRect: region?.labelRect ?? null,
        obstacles: collectPageObstacleRects(existingData),
        stickerAspect: sticker.aspect,
        anchor: 'auto',
        size: sticker.defaultSize === 'large' ? 'medium' : 'small',
      });

      const nowIso = new Date().toISOString();
      const placed: InkNotebookSticker = {
        id: `stk_${generateUlid()}`,
        stickerId: sticker.id,
        assetPath: stagedRes.assetPath,
        sha256: stagedRes.sha256,
        name: sticker.name,
        xPt: rect.xPt,
        yPt: rect.yPt,
        widthPt: rect.widthPt,
        heightPt: rect.heightPt,
        rotationDeg: 0,
        opacity: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const prevStickers = pagesStateRef.current.get(storageKey)?.stickers ?? [];
      handleCommitElementsMutation(targetPage, { stickers: [...prevStickers, placed] }, storageKey);
    },
    [
      api,
      background,
      currentPage,
      handleCommitElementsMutation,
      isPaper,
      isPlanner,
      loadPageFromServer,
      pageDates,
      path,
      plannerSpec,
      resolveStorageKey,
      vaultId,
      writtenPageKeys,
      writtenPages,
    ],
  );

  const handleUndo = useCallback(() => {
    const res = applyNotebookUndo(undoHistoryRef.current, (p, pk) => {
      const e = pagesStateRef.current.get(pk ?? String(p));
      return {
        strokes: e?.strokes ?? [],
        stickers: e?.stickers ?? [],
        textBoxes: e?.textBoxes ?? [],
        tombstones: e?.tombstones ?? [],
        stickerTombstones: e?.stickerTombstones ?? [],
        textBoxTombstones: e?.textBoxTombstones ?? [],
      };
    });
    if (!res) return;
    const storageKey = res.pageKey ?? String(res.page);
    setUndoRedoState({ canUndo: res.canUndo, canRedo: res.canRedo });
    const nextStickers = res.snapshot.stickers ?? [];
    const nextTextBoxes = res.snapshot.textBoxes ?? [];
    const nextStickerTombstones = res.snapshot.stickerTombstones ?? [];
    const nextTextBoxTombstones = res.snapshot.textBoxTombstones ?? [];
    setPagesState((prev) => {
      const next = new Map(prev);
      next.set(storageKey, {
        strokes: res.snapshot.strokes,
        stickers: nextStickers,
        textBoxes: nextTextBoxes,
        tombstones: res.snapshot.tombstones,
        stickerTombstones: nextStickerTombstones,
        textBoxTombstones: nextTextBoxTombstones,
        loaded: true,
        invalidError: null,
      });
      return next;
    });
    persistPage(
      res.page,
      res.snapshot.strokes,
      res.snapshot.tombstones,
      nextStickers,
      nextTextBoxes,
      nextStickerTombstones,
      nextTextBoxTombstones,
      storageKey,
    );
  }, [persistPage]);

  const handleRedo = useCallback(() => {
    const res = applyNotebookRedo(undoHistoryRef.current, (p, pk) => {
      const e = pagesStateRef.current.get(pk ?? String(p));
      return {
        strokes: e?.strokes ?? [],
        stickers: e?.stickers ?? [],
        textBoxes: e?.textBoxes ?? [],
        tombstones: e?.tombstones ?? [],
        stickerTombstones: e?.stickerTombstones ?? [],
        textBoxTombstones: e?.textBoxTombstones ?? [],
      };
    });
    if (!res) return;
    const storageKey = res.pageKey ?? String(res.page);
    setUndoRedoState({ canUndo: res.canUndo, canRedo: res.canRedo });
    const nextStickers = res.snapshot.stickers ?? [];
    const nextTextBoxes = res.snapshot.textBoxes ?? [];
    const nextStickerTombstones = res.snapshot.stickerTombstones ?? [];
    const nextTextBoxTombstones = res.snapshot.textBoxTombstones ?? [];
    setPagesState((prev) => {
      const next = new Map(prev);
      next.set(storageKey, {
        strokes: res.snapshot.strokes,
        stickers: nextStickers,
        textBoxes: nextTextBoxes,
        tombstones: res.snapshot.tombstones,
        stickerTombstones: nextStickerTombstones,
        textBoxTombstones: nextTextBoxTombstones,
        loaded: true,
        invalidError: null,
      });
      return next;
    });
    persistPage(
      res.page,
      res.snapshot.strokes,
      res.snapshot.tombstones,
      nextStickers,
      nextTextBoxes,
      nextStickerTombstones,
      nextTextBoxTombstones,
      storageKey,
    );
  }, [persistPage]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      } else if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        handleNavBack();
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        handleNavForward();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, handleNavBack, handleNavForward]);

  // -------------------------------------------------------------------------
  // PA-336: Opt-in native PencilKit benchmark sheet (iPad only; strict no-op elsewhere)

  const handleOpenNativeInk = useCallback(() => {
    if (!nativeInkAvailable || nativeInkBusy) return;
    setFabOpen(false);
    setActiveSlotPopover(null);
    setStickerTrayOpen(false);
    setCalendarOpen(false);
    setSearchOpen(false);
    setNativeInkBusy(true);
    void nativeBridge
      .openNativeInkSheet({
        title: notebookTitle,
        includeVectorStrokes: true,
        background: 'white',
        drawingPolicy: touchDraw ? 'anyInput' : 'pencilOnly',
        canvasWidthPt: defaultWidthPt,
        canvasHeightPt: defaultHeightPt,
      })
      .then((result) => {
        if (result.status !== 'done') return;
        const file = nativeInkResultToPngFile(result);
        const dataUrl = nativeInkPngDataUrl(result.pngBase64);
        if (!file || !dataUrl) return;
        setNativeInkPreview({
          result,
          dataUrl,
          byteLength: file.size,
          saving: false,
          savedPath: null,
          error: null,
          copiedJson: false,
        });
      })
      .finally(() => setNativeInkBusy(false));
  }, [nativeInkAvailable, nativeInkBusy, notebookTitle, touchDraw, defaultWidthPt, defaultHeightPt]);

  const handleInsertNativeInkStrokes = useCallback(
    async (result: NativeInkDoneResult) => {
      if (!background || !result.vector || result.vector.strokes.length === 0) return;
      const targetPage = currentPage;
      const storageKey = resolveStorageKey(targetPage);
      const nonNumericKey = isPlanner || isPaper ? storageKey : undefined;
      const hasFile = nonNumericKey ? writtenPageKeys.has(storageKey) : writtenPages.has(targetPage);
      let curEntry = pagesStateRef.current.get(storageKey);
      if (hasFile && !curEntry?.loaded) {
        const loaded = await loadPageFromServer(targetPage, true, storageKey);
        if (!loaded) {
          setSaveError(`Could not load page ${storageKey} before inserting strokes.`);
          return;
        }
        curEntry = loaded;
      }
      if (curEntry?.invalidError) {
        setSaveError(
          `Page ${storageKey} ink file is invalid (${curEntry.invalidError}); refusing to overwrite.`,
        );
        return;
      }
      const [widthPt, heightPt] = pageSizeForNotebookPage(background, nonNumericKey ?? targetPage);
      const imported = convertNativeInkStrokesToPageStrokes(result.vector, widthPt, heightPt, {
        idFactory: generateUlid,
      });
      if (imported.length === 0) return;
      handleCommitPageMutation(
        targetPage,
        [...(curEntry?.strokes ?? []), ...imported],
        curEntry?.tombstones ?? [],
        storageKey,
        curEntry,
      );
      setNativeInkPreview(null);
    },
    [
      background,
      currentPage,
      handleCommitPageMutation,
      isPaper,
      isPlanner,
      loadPageFromServer,
      resolveStorageKey,
      writtenPageKeys,
      writtenPages,
    ],
  );

  const handleOpenNativePdfInk = useCallback(() => {
    if (!nativePdfInkAvailable || nativeInkBusy || !background || !backgroundPath) return;
    setFabOpen(false);
    setActiveSlotPopover(null);
    setStickerTrayOpen(false);
    setCalendarOpen(false);
    setSearchOpen(false);
    setNativeInkBusy(true);

    void (async () => {
      try {
        const seedMap = new Map(pagesStateRef.current);
        const curKey = String(currentPage);
        if (writtenPages.has(currentPage) && !seedMap.get(curKey)?.loaded) {
          const loaded = await loadPageFromServer(currentPage, true);
          if (loaded) seedMap.set(curKey, loaded);
        }
        const seeds = [];
        for (const [key, entry] of seedMap.entries()) {
          const pNum = Number(key);
          if (
            !Number.isInteger(pNum) ||
            pNum < 1 ||
            entry.invalidError ||
            entry.strokes.length === 0
          ) {
            continue;
          }
          const [wPt, hPt] = pageSizeForNotebookPage(background, pNum);
          seeds.push(inkNotebookPageToNativePdfSeed(pNum, wPt, hPt, entry.strokes));
        }
        seeds.sort((a, b) => a.page - b.page);

        const pdfUrl = api.docWorkspaceFileDownloadUrl(vaultId, backgroundPath, true);
        const result = await nativeBridge.openNativePdfInk({
          pdfUrl,
          title: notebookTitle,
          initialPage: currentPage,
          drawingPolicy: touchDraw ? 'anyInput' : 'pencilOnly',
          allowAnnotations: true,
          vaultId,
          ...(hubHostId ? { hostId: hubHostId } : {}),
          notebookPath: path,
          notePath: path,
          pages: seeds,
        });

        if (result.status !== 'done') {
          const msg = describeNativePdfInkCancelReason(result.reason);
          if (msg) setSaveError(msg);
          return;
        }

        const { skippedPages } = await applyNativePdfPagesToNotebookState({
          pages: result.pages,
          writtenPages,
          getCachedEntry: (storageKey) => pagesStateRef.current.get(storageKey),
          loadPage: (pNum) => loadPageFromServer(pNum, true),
          getPageSize: (pNum) => pageSizeForNotebookPage(background, pNum),
          commitPage: (pNum, strokes, tombstones, storageKey, baseEntry) => {
            handleCommitPageMutation(pNum, strokes, tombstones, storageKey, baseEntry);
          },
          idFactory: generateUlid,
        });

        if (skippedPages.length > 0) {
          setSaveError(
            `Skipped saving ${skippedPages.length} ${skippedPages.length === 1 ? 'page' : 'pages'}: ${skippedPages.map((s) => `Page ${s.page} (${s.reason})`).join('; ')}`,
          );
        }

        if (result.currentPage >= 1 && result.currentPage !== currentPage) {
          scrollToPage(result.currentPage, { recordHistory: false });
        }

        if (result.action) {
          const act = result.action;
          if (act.kind === 'highlight-annotate') {
            const saved = await saveNativePdfResultToAnnotations(api, {
              vaultId,
              notePath: path,
              highlightAction: act,
            });
            if (saved.savedAnnotations.length > 0) {
              setPdfAnnotations((prev) => {
                const byId = new Map(prev.map((a) => [a.id, a]));
                for (const ann of saved.savedAnnotations) {
                  if (ann.deleted !== true && ann.kind !== 'ink') {
                    byId.set(ann.id, ann);
                  }
                }
                return [...byId.values()];
              });
              setAnnotationsPanelOpen(true);
            }
            void loadNotebookAnnotations();
            nativeBridge.showToast({
              kind: 'success',
              message: `Saved annotation on page ${act.page}`,
            });
          } else if (act.kind === 'ask-ai-region' && onAskAiWithImage) {
            const cropFile = nativePdfCropToPngFile(act, notebookTitle);
            if (cropFile) {
              onAskAiWithImage(cropFile, buildNativePdfAskAiPrompt(act, notebookTitle));
            }
          } else if (act.kind === 'fast-translate' && act.selectedText?.trim()) {
            onTranslateText?.(act.selectedText.trim(), {
              title: notebookTitle,
              heading: `Page ${act.page}`,
            });
          }
        }
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : 'Failed to save native PDF annotations.');
      } finally {
        setNativeInkBusy(false);
      }
    })();
  }, [
    api,
    background,
    backgroundPath,
    currentPage,
    handleCommitPageMutation,
    hubHostId,
    loadNotebookAnnotations,
    loadPageFromServer,
    nativeInkBusy,
    nativePdfInkAvailable,
    notebookTitle,
    onAskAiWithImage,
    onTranslateText,
    path,
    scrollToPage,
    touchDraw,
    vaultId,
    writtenPages,
  ]);

  const handleOpenNativePdfAnnotator = useCallback(() => {
    if (!isPdf || !backgroundPath || !nativeBridge.capabilities.pdfAnnotator || nativeInkBusy) return;
    setFabOpen(false);
    setActiveSlotPopover(null);
    setStickerTrayOpen(false);
    setCalendarOpen(false);
    setSearchOpen(false);
    setNativeInkBusy(true);
    void (async () => {
      try {
        // Flush any pending web ink edits before opening the native annotator so the
        // native layer reads fresh server state and post-close reload never clobbers edits.
        // Abort the handoff with a visible message if the web flush fails or prior saves errored.
        const queue = saveQueueRef.current;
        if (saveStateRef.current === 'error' && !queue?.hasPendingWork()) {
          setSaveError(
            'Could not open Native PDF Ink because recent web edits failed to save. Retry saving or reload first.',
          );
          nativeBridge.showToast({
            kind: 'info',
            message: 'Save web edits before opening Native PDF Ink.',
          });
          return;
        }
        const errorsBefore = saveErrorCountRef.current;
        queue?.flushAll();
        await queue?.waitForIdle();
        if (
          saveErrorCountRef.current !== errorsBefore ||
          saveStateRef.current === 'error' ||
          queue?.hasPendingWork()
        ) {
          setSaveError(
            'Could not open Native PDF Ink because pending web edits failed to save. Retry saving or reload first.',
          );
          nativeBridge.showToast({
            kind: 'info',
            message: 'Pending web edits failed to save; stayed in web view.',
          });
          return;
        }
        const result = await nativeBridge.openPdfAnnotator({
          vaultId,
          pdfPath: backgroundPath,
          notebookPath: path,
          ...(hubHostId ? { hostId: hubHostId } : {}),
          initialPage: currentPage,
          title: notebookTitle,
          drawingPolicy: touchDraw ? 'anyInput' : 'pencilOnly',
        });
        if (result.status !== 'done') return;
        const pagesToReload =
          result.savedPages && result.savedPages.length > 0 ? result.savedPages : [currentPage];
        for (const p of pagesToReload) {
          void loadPageFromServer(p, true, String(p));
        }
      } finally {
        setNativeInkBusy(false);
      }
    })();
  }, [
    backgroundPath,
    currentPage,
    hubHostId,
    isPdf,
    loadPageFromServer,
    nativeInkBusy,
    notebookTitle,
    path,
    touchDraw,
    vaultId,
  ]);

  const nativeInkExtraActions = useMemo<readonly InkFloatingExtraAction[] | undefined>(() => {
    const actions: InkFloatingExtraAction[] = [];
    if (nativePdfInkAvailable) {
      actions.push({
        id: 'pdf-ink',
        label: 'PDF Pencil',
        title: 'Annotate PDF natively at 120 Hz with Apple PencilKit & Pencil Pro gestures',
        icon: 'pen-tool',
        disabled: nativeInkBusy,
        onClick: handleOpenNativePdfInk,
      });
    }
    if (isPdf && backgroundPath && nativeBridge.capabilities.pdfAnnotator) {
      actions.push({
        id: 'native-pdf-ink',
        label: 'Native PDF Ink',
        title: `Annotate PDF directly with native ${isAndroidNativeHost ? 'PdfRenderer + Jetpack Ink' : 'PDFKit + PencilKit'}`,
        icon: 'pen-tool',
        disabled: nativeInkBusy,
        onClick: handleOpenNativePdfAnnotator,
      });
    }
    if (nativeInkAvailable) {
      actions.push({
        id: 'pencilkit',
        label: 'Native Ink',
        title: `Experimental: open native ${isAndroidNativeHost ? 'Jetpack Ink' : 'Apple PencilKit'} sheet (compare latency & export PNG/strokes)`,
        icon: 'pen-tool',
        disabled: nativeInkBusy,
        onClick: handleOpenNativeInk,
      });
    }
    return actions.length > 0 ? actions : undefined;
  }, [
    backgroundPath,
    handleOpenNativeInk,
    handleOpenNativePdfAnnotator,
    handleOpenNativePdfInk,
    isAndroidNativeHost,
    isPdf,
    nativeInkAvailable,
    nativeInkBusy,
    nativePdfInkAvailable,
  ]);

  // -------------------------------------------------------------------------
  // Export (Flattened PDF & PNG)

  const openExportDialog = () => {
    setExportError(null);
    setExportRangeInput(String(currentPage));
    setExportScope('current');
    setExportOpen(true);
  };

  const handleRunExport = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!background) return;
    setExportError(null);

    const safeName = notebookTitle.replace(/[^A-Za-z0-9._ -]+/g, '_').trim() || 'notebook';

    // ---- PA-300: Export for generated planner & blank/paper notebooks ----
    if (background.kind === 'planner' || background.kind === 'paper') {
      setExportBusy(true);
      try {
        const readStrokesForKey = async (pageNum: number, pageKey: string): Promise<readonly InkNotebookStroke[]> => {
          const local = pagesStateRef.current.get(pageKey);
          if (local?.loaded) return local.strokes;
          if (!writtenPageKeys.has(pageKey)) return [];
          const res = await api.readInkNotebookPage(vaultId, path, pageNum, { pageKey });
          return res.exists && res.data ? res.data.strokes : [];
        };

        const exportSpecs: Array<{
          label: string;
          widthPt: number;
          heightPt: number;
          drawOps: readonly TemplateDrawOp[];
          strokes: readonly InkNotebookStroke[];
        }> = [];

        if (background.kind === 'planner') {
          const targetKeys =
            exportScope === 'written'
              ? [...writtenPageKeys].sort()
              : [currentDateKey];
          if (targetKeys.length === 0) {
            setExportError('No pages have ink strokes yet.');
            setExportBusy(false);
            return;
          }
          for (const key of targetKeys) {
            if (!parsePlannerDateKey(key, background.weekStart)) continue;
            const spec = generatePlannerPageSpec(key, {
              template: background.template,
              weekStart: background.weekStart,
              widthPt: background.defaultSize[0],
              heightPt: background.defaultSize[1],
            });
            exportSpecs.push({
              label: key,
              widthPt: spec.widthPt,
              heightPt: spec.heightPt,
              drawOps: spec.drawOps,
              strokes: await readStrokesForKey(1, key),
            });
          }
        } else {
          let targetIndices: number[] = [];
          if (exportScope === 'current') {
            targetIndices = [Math.max(0, Math.min(background.pages.length - 1, currentPage - 1))];
          } else if (exportScope === 'written') {
            targetIndices = background.pages
              .map((p, idx) => (writtenPageKeys.has(p.id) ? idx : -1))
              .filter((idx) => idx >= 0);
            if (targetIndices.length === 0) {
              setExportError('No pages have ink strokes yet.');
              setExportBusy(false);
              return;
            }
          } else if (exportScope === 'all') {
            targetIndices = background.pages.map((_, idx) => idx);
          } else {
            const parsedRange = parsePageRange(exportRangeInput, background.pages.length);
            if (!parsedRange.ok) {
              setExportError(parsedRange.error);
              setExportBusy(false);
              return;
            }
            targetIndices = parsedRange.pages.map((p) => p - 1);
          }

          for (const idx of targetIndices) {
            const entry = background.pages[idx]!;
            const [wPt, hPt] = pageSizeForNotebookPage(background, entry.id);
            const tpl = paperTemplateForNotebookPage(background, entry.id);
            const spec = generatePaperPageSpec({ template: tpl, widthPt: wPt, heightPt: hPt });
            exportSpecs.push({
              label: `p${idx + 1}`,
              widthPt: wPt,
              heightPt: hPt,
              drawOps: spec.drawOps,
              strokes: await readStrokesForKey(idx + 1, entry.id),
            });
          }
        }

        if (exportFormat === 'pdf') {
          const outBytes = await exportTemplatePagesToPdfBytes({ pages: exportSpecs });
          const suffix =
            exportSpecs.length === 1
              ? exportSpecs[0]!.label
              : `${exportSpecs[0]!.label}-${exportSpecs[exportSpecs.length - 1]!.label}`;
          triggerBrowserDownload(
            new Blob([outBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
            `${safeName}-${suffix}.pdf`,
          );
        } else {
          const first = exportSpecs[0];
          if (!first) throw new Error('No pages selected for export.');
          const blob = await exportTemplatePageToPngBlob(first);
          triggerBrowserDownload(blob, `${safeName}-${first.label}.png`);
        }
        setExportOpen(false);
      } catch (err) {
        setExportError(err instanceof Error ? err.message : 'Export failed.');
      } finally {
        setExportBusy(false);
      }
      return;
    }

    if (!pdfDoc) return;

    let targetPages: number[] = [];
    if (exportScope === 'current') {
      targetPages = [currentPage];
    } else if (exportScope === 'written') {
      targetPages = [...writtenPages].filter((p) => !hiddenPdfPagesSet.has(p)).sort((a, b) => a - b);
      if (targetPages.length === 0) {
        setExportError('No pages have ink strokes yet.');
        return;
      }
    } else if (exportScope === 'all') {
      targetPages = Array.from({ length: effectivePageCount }, (_, i) => i + 1).filter(
        (p) => !hiddenPdfPagesSet.has(p),
      );
    } else {
      const parsedRange = parsePageRange(exportRangeInput, effectivePageCount);
      if (!parsedRange.ok) {
        setExportError(parsedRange.error);
        return;
      }
      targetPages = parsedRange.pages;
    }

    if (exportFormat === 'png' && targetPages.length > MAX_PNG_RANGE_EXPORT_PAGES) {
      setExportError(
        `PNG export supports up to ${MAX_PNG_RANGE_EXPORT_PAGES} pages at once (selected ${targetPages.length}). Use PDF export for larger ranges.`,
      );
      return;
    }

    setExportBusy(true);
    try {
      const getStrokesForPage = async (pageNum: number): Promise<readonly InkNotebookStroke[]> => {
        const local = pagesStateRef.current.get(String(pageNum));
        if (local?.loaded) return local.strokes;
        if (!writtenPages.has(pageNum)) return [];
        const res = await api.readInkNotebookPage(vaultId, path, pageNum);
        return res.exists && res.data ? res.data.strokes : [];
      };

      if (exportFormat === 'pdf') {
        const rawBytes = pdfBytesRef.current;
        if (!rawBytes) throw new Error('Background PDF bytes are not loaded yet.');
        const outBytes = await exportNotebookPagesToPdfBytes({
          sourcePdfBytes: rawBytes,
          pages: targetPages,
          getStrokesForPage,
        });
        const suffix =
          targetPages.length === 1
            ? `p${targetPages[0]}`
            : `p${targetPages[0]}-${targetPages[targetPages.length - 1]}`;
        triggerBrowserDownload(
          new Blob([outBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
          `${safeName}-${suffix}.pdf`,
        );
      } else {
        const { blob, filename } = await exportNotebookPagesToPngArchiveOrBlob({
          pdfDoc,
          pages: targetPages,
          notebookTitle,
          getStrokesForPage,
        });
        triggerBrowserDownload(blob, filename);
      }
      setExportOpen(false);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExportBusy(false);
    }
  };

  // -------------------------------------------------------------------------
  // Fallback when `.ink.md` frontmatter is malformed

  if (!parsedManifest.ok || !background) {
    return (
      <div className="ink-nb-fallback" role="alert" data-ink-notebook-fallback="invalid_manifest">
        <div className="ink-nb-fallback-body">
          <strong>Could not open ink notebook</strong>
          <span>
            {parsedManifest.ok ? 'Missing background PDF metadata.' : parsedManifest.error}
          </span>
        </div>
        {onShowSource && (
          <button type="button" className="notes-btn small" onClick={onShowSource}>
            Source
          </button>
        )}
      </div>
    );
  }

  const showPaletteControls = tool === 'pen' || tool === 'highlighter';
  const activeCustomTool: InkCustomizableTool = tool === 'highlighter' ? 'highlighter' : 'pen';
  const activeToolSlots = toolSlots[activeCustomTool];
  const activeThicknessRange = THICKNESS_RANGES[activeCustomTool];

  const handleThicknessSlotClick = (idx: ThicknessSlotIndex, btnEl: HTMLButtonElement | null) => {
    setStickerTrayOpen(false);
    setCalendarOpen(false);
    if (activeToolSlots.activeThicknessIndex === idx) {
      slotPopoverAnchorRef.current = btnEl;
      setActiveSlotPopover((prev) =>
        prev?.kind === 'thickness' && prev.tool === activeCustomTool && prev.slotIndex === idx
          ? null
          : { kind: 'thickness', tool: activeCustomTool, slotIndex: idx },
      );
      return;
    }
    setActiveSlotPopover(null);
    mutateToolSlots((prev) => selectThicknessSlot(prev, activeCustomTool, idx));
  };

  const handleColorSlotClick = (idx: ColorSlotIndex, btnEl: HTMLButtonElement | null) => {
    setStickerTrayOpen(false);
    setCalendarOpen(false);
    if (activeToolSlots.activeColorIndex === idx) {
      slotPopoverAnchorRef.current = btnEl;
      setActiveSlotPopover((prev) =>
        prev?.kind === 'color' && prev.tool === activeCustomTool && prev.slotIndex === idx
          ? null
          : { kind: 'color', tool: activeCustomTool, slotIndex: idx },
      );
      return;
    }
    setActiveSlotPopover(null);
    mutateToolSlots((prev) => selectColorSlot(prev, activeCustomTool, idx));
  };

  const visiblePdfPageCount = isPdf ? Math.max(1, effectivePageCount - hiddenPdfPagesSet.size) : effectivePageCount;
  const totalWrittenCount = isPlanner || isPaper
    ? writtenPageKeys.size
    : [...writtenPages].filter((p) => !hiddenPdfPagesSet.has(p)).length;
  const activePaperPage =
    background.kind === 'paper' ? background.pages[Math.max(0, Math.min(background.pages.length - 1, currentPage - 1))] : null;
  const activePaperTemplate =
    background.kind === 'paper' && activePaperPage
      ? paperTemplateForNotebookPage(background, activePaperPage.id)
      : null;

  const statusBarControls = (
    <div className="ink-nb-status-controls" data-testid="ink-nb-status-controls">
      <div className="ink-nb-status-group" role="group" aria-label="Page history">
        <button
          type="button"
          className="ink-nb-status-btn"
          title="Previous visited page (Alt+Left)"
          aria-label="Back to previous visited page"
          data-testid="ink-nb-nav-back"
          disabled={!canGoBack}
          onClick={handleNavBack}
        >
          <Icon name="arrow-left" size={13} />
        </button>
        <button
          type="button"
          className="ink-nb-status-btn"
          title="Next visited page (Alt+Right)"
          aria-label="Forward to next visited page"
          data-testid="ink-nb-nav-forward"
          disabled={!canGoForward}
          onClick={handleNavForward}
        >
          <Icon name="arrow-right" size={13} />
        </button>
      </div>

      <span className="ink-nb-status-sep" aria-hidden="true" />

      {background.kind === 'planner' && plannerSpec ? (
        <div className="ink-nb-status-group" role="group" aria-label="Planner date navigation">
          <button
            type="button"
            className="ink-nb-status-btn"
            title={`Previous (${plannerSpec.prevKey})`}
            aria-label="Previous date"
            data-testid="ink-nb-planner-prev"
            onClick={() => navigateToDateKey(plannerSpec.prevKey)}
          >
            ‹
          </button>
          <span className="ink-nb-planner-date-pill" data-testid="ink-nb-planner-date-label">
            {plannerSpec.dateKey}
          </span>
          <button
            type="button"
            className="ink-nb-status-btn"
            title={`Next (${plannerSpec.nextKey})`}
            aria-label="Next date"
            data-testid="ink-nb-planner-next"
            onClick={() => navigateToDateKey(plannerSpec.nextKey)}
          >
            ›
          </button>
          <div className="ink-nb-planner-views" role="group" aria-label="Planner view">
            {(['year', 'month', 'week', 'day'] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={`ink-nb-status-view-btn${plannerSpec.pageDate.kind === v ? ' active' : ''}`}
                data-testid={`ink-nb-planner-view-${v}`}
                aria-pressed={plannerSpec.pageDate.kind === v}
                onClick={() => switchPlannerView(v)}
              >
                {v[0]!.toUpperCase() + v.slice(1)}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <form className="ink-nb-page-jump" onSubmit={handlePageJumpSubmit}>
          <input
            type="text"
            inputMode="numeric"
            className="ink-nb-page-input"
            aria-label="Current page number"
            data-testid="ink-nb-page-input"
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onBlur={() => setPageInput(String(currentPage))}
          />
          <span
            className="ink-nb-page-total"
            title={
              isPdf && hiddenPdfPages.length > 0
                ? `${visiblePdfPageCount} visible of ${effectivePageCount} PDF pages (${hiddenPdfPages.length} removed from view)`
                : undefined
            }
          >
            / {effectivePageCount}
          </span>
        </form>
      )}

      {background.kind === 'paper' && activePaperPage && activePaperTemplate && (
        <>
          <span className="ink-nb-status-sep" aria-hidden="true" />
          <div className="ink-nb-paper-bar" role="group" aria-label="Paper page controls">
            <button
              type="button"
              className="ink-nb-status-view-btn"
              disabled={paperBusy}
              title="Add new page after current page"
              data-testid="ink-nb-paper-add-page"
              onClick={() => void runPaperPageAction({ op: 'add', afterPageId: activePaperPage.id })}
            >
              + Page
            </button>
            <select
              className="ink-nb-paper-template-select"
              aria-label="Current page paper template"
              data-testid="ink-nb-paper-template-select"
              disabled={paperBusy}
              value={activePaperTemplate}
              onChange={(e) =>
                void runPaperPageAction({
                  op: 'set_template',
                  pageId: activePaperPage.id,
                  template: e.target.value as InkPaperTemplate,
                })
              }
            >
              <option value="blank">Blank</option>
              <option value="lined">Lined</option>
              <option value="grid">Grid</option>
              <option value="dotted">Dotted</option>
            </select>
          </div>
        </>
      )}

      <span className="ink-nb-status-sep" aria-hidden="true" />

      <div className="ink-nb-status-group" role="group" aria-label="Zoom controls">
        <button
          type="button"
          className="ink-nb-status-btn"
          title="Zoom out"
          aria-label="Zoom out"
          data-testid="ink-nb-zoom-out"
          onClick={() => applyZoom(zoom / 1.25)}
        >
          <Icon name="minus" size={12} />
        </button>
        <button
          type="button"
          className="ink-nb-status-zoom-label"
          title="Reset zoom to fit width"
          aria-label="Reset zoom"
          data-testid="ink-nb-zoom-reset"
          onClick={() => applyZoom(1)}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          className="ink-nb-status-btn"
          title="Zoom in"
          aria-label="Zoom in"
          data-testid="ink-nb-zoom-in"
          onClick={() => applyZoom(zoom * 1.25)}
        >
          <Icon name="plus" size={12} />
        </button>
        <button
          type="button"
          className="ink-nb-status-view-btn ink-nb-status-fit-btn"
          title="Fit page to width (100%)"
          aria-label="Fit page to width"
          data-testid="ink-nb-zoom-fit"
          disabled={zoom === 1}
          onClick={() => applyZoom(1)}
        >
          Fit
        </button>
      </div>

      <span className="ink-nb-status-sep" aria-hidden="true" />

      <span
        className={`ink-nb-save-pill state-${saveState}`}
        role="status"
        title={saveError ?? undefined}
        data-testid="ink-nb-save-status"
      >
        {saveState === 'saving'
          ? 'Saving…'
          : saveState === 'error'
            ? 'Save error'
            : `${totalWrittenCount}p saved`}
      </span>

      {(pdfAnnotations.length > 0 || annotationsSidecarState === 'invalid') && (
        <>
          <span className="ink-nb-status-sep" aria-hidden="true" />
          <button
            type="button"
            className={`ink-nb-status-view-btn${annotationsPanelOpen ? ' active' : ''}`}
            aria-pressed={annotationsPanelOpen}
            title="Show saved PDF highlights and remarks"
            data-testid="ink-nb-annotations-toggle"
            onClick={() => setAnnotationsPanelOpen((v) => !v)}
          >
            Annotations ({pdfAnnotations.length})
          </button>
        </>
      )}
    </div>
  );

  return (
    <div
      className={`ink-nb-view${isDesktop ? '' : ' is-phone'}`}
      data-ink-notebook-view="true"
      data-notebook-kind={background.kind}
      data-current-page={currentPage}
      data-current-date-key={isPlanner ? currentDateKey : undefined}
      data-page-count={effectivePageCount}
      data-written-pages={totalWrittenCount}
      data-active-tool={tool}
      data-touch-draw={touchDraw ? 'true' : 'false'}
      data-shape-snap={shapeSnapEnabled ? 'true' : 'false'}
      data-save-state={saveState}
    >
      {/* PA-302: Single-Row Goodnotes-Style Primary Toolbar */}
      <div className="ink-nb-toolbar" role="toolbar" aria-label="Ink notebook tools" data-testid="ink-nb-toolbar">
        {/* Left: Pages sidebar toggle (when not hoisted into Ink Breakout Row 1) · Undo · Redo */}
        <div className="ink-nb-toolbar-left">
          {!hideToolbarPagesToggle && (
            <button
              type="button"
              className={`ink-nb-tool-btn${thumbsOpen ? ' active' : ''}`}
              title={thumbsOpen ? 'Hide pages panel' : 'Show pages panel'}
              aria-label="Toggle page thumbnails"
              aria-pressed={thumbsOpen}
              data-testid="ink-nb-thumbs-toggle"
              onClick={() => setThumbsOpen((v) => !v)}
            >
              <Icon name="panel-left" size={15} />
            </button>
          )}
          <button
            type="button"
            className="ink-nb-tool-btn"
            title="Undo (Ctrl/Cmd+Z)"
            aria-label="Undo"
            data-testid="ink-nb-undo"
            disabled={!undoRedoState.canUndo}
            onClick={handleUndo}
          >
            <Icon name="undo" size={15} />
          </button>
          <button
            type="button"
            className="ink-nb-tool-btn"
            title="Redo (Ctrl/Cmd+Shift+Z)"
            aria-label="Redo"
            data-testid="ink-nb-redo"
            disabled={!undoRedoState.canRedo}
            onClick={handleRedo}
          >
            <Icon name="redo" size={15} />
          </button>
        </div>

        {/* Center: Primary Drawing & Element Tools */}
        {isDesktop ? (
          <div className="ink-nb-toolbar-center" role="group" aria-label="Drawing tools">
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'hand' ? ' active' : ''}`}
              title="Navigate & follow PDF links"
              aria-label="Hand tool (follow links)"
              aria-pressed={tool === 'hand'}
              data-testid="ink-nb-tool-hand"
              onClick={() => selectTool('hand')}
            >
              <Icon name="hand" size={16} />
            </button>
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'pen' ? ' active' : ''}`}
              title="Pen (pressure-sensitive)"
              aria-label="Pen tool"
              aria-pressed={tool === 'pen'}
              data-testid="ink-nb-tool-pen"
              onClick={() => selectTool('pen')}
            >
              <Icon name="pen-tool" size={16} />
            </button>
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'stroke_eraser' ? ' active' : ''}`}
              title="Stroke eraser (erases whole strokes)"
              aria-label="Stroke eraser"
              aria-pressed={tool === 'stroke_eraser'}
              data-testid="ink-nb-tool-stroke-eraser"
              onClick={() => selectTool('stroke_eraser')}
            >
              <Icon name="eraser" size={16} />
            </button>
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'partial_eraser' ? ' active' : ''}`}
              title="Partial eraser (splits strokes)"
              aria-label="Partial eraser"
              aria-pressed={tool === 'partial_eraser'}
              data-testid="ink-nb-tool-partial-eraser"
              onClick={() => selectTool('partial_eraser')}
            >
              <Icon name="scissors" size={16} />
            </button>
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'highlighter' ? ' active' : ''}`}
              title="Highlighter (time blocks & highlights)"
              aria-label="Highlighter tool"
              aria-pressed={tool === 'highlighter'}
              data-testid="ink-nb-tool-highlighter"
              onClick={() => selectTool('highlighter')}
            >
              <Icon name="highlighter" size={16} />
            </button>
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'lasso' ? ' active' : ''}`}
              title="Lasso select (move, resize, recolor, delete)"
              aria-label="Lasso select"
              aria-pressed={tool === 'lasso'}
              data-testid="ink-nb-tool-lasso"
              onClick={() => selectTool('lasso')}
            >
              <Icon name="lasso" size={16} />
            </button>
            <button
              ref={stickersBtnRef}
              type="button"
              className={`ink-nb-tool-btn${stickerTrayOpen ? ' active' : ''}`}
              title="Stickers tray (tap once to place)"
              aria-label="Stickers"
              aria-pressed={stickerTrayOpen}
              data-testid="ink-nb-stickers-btn"
              onClick={() => {
                setStickerTrayOpen((v) => !v);
                setActiveSlotPopover(null);
                setCalendarOpen(false);
                setSearchOpen(false);
              }}
            >
              <Icon name="sparkles" size={16} />
            </button>
            <button
              type="button"
              className={`ink-nb-tool-btn${tool === 'text' ? ' active' : ''}`}
              title="Text box (Markdown, [[wikilinks]], #tags, Scribble)"
              aria-label="Text box tool"
              aria-pressed={tool === 'text'}
              data-testid="ink-nb-tool-text"
              onClick={() => selectTool('text')}
            >
              <span className="ink-nb-tool-text-glyph" aria-hidden="true">T</span>
            </button>

            {/* Right contextual section: Pen/Highlighter 3 thickness + 4 color slots */}
            {showPaletteControls && (
              <div
                className="ink-nb-toolbar-slots"
                data-testid="ink-nb-contextual-slots"
                data-slot-tool={activeCustomTool}
              >
                <span className="ink-nb-toolbar-sep" aria-hidden="true" />
                <div
                  className="ink-nb-thickness-slots"
                  role="group"
                  aria-label={`${activeCustomTool === 'highlighter' ? 'Highlighter' : 'Pen'} thickness slots`}
                  data-testid="ink-nb-thickness-slots"
                >
                  {([0, 1, 2] as const).map((idx) => {
                    const mm = activeToolSlots.thicknessesMm[idx];
                    const isActive = activeToolSlots.activeThicknessIndex === idx;
                    const ratio = Math.max(
                      0,
                      Math.min(
                        1,
                        (mm - activeThicknessRange.minMm) /
                          Math.max(0.01, activeThicknessRange.maxMm - activeThicknessRange.minMm),
                      ),
                    );
                    const strokeW = 1.5 + ratio * 4.1;
                    const circleR = 3.2 + ratio * 4.8;
                    return (
                      <button
                        key={idx}
                        ref={(el) => {
                          thicknessSlotRefs.current[idx] = el;
                        }}
                        type="button"
                        className={`ink-nb-thickness-slot${isActive ? ' active' : ''}`}
                        title={
                          isActive
                            ? `${formatThicknessMm(mm)} — click again to customize slot ${idx + 1}`
                            : `Thickness slot ${idx + 1}: ${formatThicknessMm(mm)}`
                        }
                        aria-label={`${activeCustomTool === 'highlighter' ? 'Highlighter' : 'Pen'} thickness slot ${idx + 1} (${formatThicknessMm(mm)})`}
                        aria-pressed={isActive}
                        data-testid={`ink-nb-thickness-slot-${idx}`}
                        data-thickness-mm={mm}
                        onClick={(e) => handleThicknessSlotClick(idx, e.currentTarget)}
                      >
                        {activeCustomTool === 'highlighter' ? (
                          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                            <circle cx="10" cy="10" r={circleR} fill="currentColor" />
                          </svg>
                        ) : (
                          <svg width="20" height="16" viewBox="0 0 20 16" aria-hidden="true">
                            <line
                              x1="2.5"
                              y1="8"
                              x2="17.5"
                              y2="8"
                              stroke="currentColor"
                              strokeWidth={strokeW}
                              strokeLinecap="round"
                            />
                          </svg>
                        )}
                      </button>
                    );
                  })}
                </div>

                <span className="ink-nb-toolbar-sep ink-nb-toolbar-sep--subtle" aria-hidden="true" />

                <div
                  className="ink-nb-color-slots"
                  role="group"
                  aria-label={`${activeCustomTool === 'highlighter' ? 'Highlighter' : 'Pen'} color slots`}
                  data-testid="ink-nb-color-slots"
                >
                  {([0, 1, 2, 3] as const).map((idx) => {
                    const hex = activeToolSlots.colors[idx];
                    const isActive = activeToolSlots.activeColorIndex === idx;
                    const light = isLightHexColor(hex);
                    return (
                      <button
                        key={idx}
                        ref={(el) => {
                          colorSlotRefs.current[idx] = el;
                        }}
                        type="button"
                        className={`ink-nb-color-slot${isActive ? ' active' : ''}${light ? ' is-light' : ''}`}
                        title={
                          isActive
                            ? `${hex} — click again to customize color slot ${idx + 1}`
                            : `Color slot ${idx + 1} (${hex})`
                        }
                        aria-label={`${activeCustomTool === 'highlighter' ? 'Highlighter' : 'Pen'} color slot ${idx + 1} (${hex})`}
                        aria-pressed={isActive}
                        data-testid={`ink-nb-color-slot-${idx}`}
                        data-color-hex={hex}
                        onClick={(e) => handleColorSlotClick(idx, e.currentTarget)}
                      >
                        <span className="ink-nb-color-slot-fill" style={{ backgroundColor: hex }}>
                          {isActive && (
                            <svg
                              className="ink-nb-color-slot-chevron"
                              width="10"
                              height="10"
                              viewBox="0 0 10 10"
                              aria-hidden="true"
                            >
                              <path
                                d="M2.2 3.7L5 6.5L7.8 3.7"
                                fill="none"
                                stroke={light ? '#111827' : '#ffffff'}
                                strokeWidth="1.6"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {tool === 'text' && (
              <div className="ink-nb-toolbar-slots" data-testid="ink-nb-text-presets">
                <span className="ink-nb-toolbar-sep" aria-hidden="true" />
                <div className="ink-nb-swatches" role="group" aria-label="Text box color presets">
                  {INK_TEXT_BOX_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`ink-nb-swatch${textColor.toLowerCase() === c.hex.toLowerCase() ? ' active' : ''}`}
                      style={{ backgroundColor: c.hex }}
                      title={c.label}
                      aria-label={`Text color ${c.label}`}
                      aria-pressed={textColor.toLowerCase() === c.hex.toLowerCase()}
                      onClick={() => setTextColor(c.hex)}
                    />
                  ))}
                </div>
                <div className="ink-nb-widths" role="group" aria-label="Text box font size presets">
                  {INK_TEXT_BOX_FONT_SIZES.map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`ink-nb-tool-btn ink-nb-tool-btn--size${textFontSizePt === sz ? ' active' : ''}`}
                      title={`${sz} pt`}
                      aria-pressed={textFontSizePt === sz}
                      onClick={() => setTextFontSizePt(sz)}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Phone compact single-row controls */
          <div className="ink-nb-toolbar-center">
            <button
              type="button"
              className={`ink-nb-tool-btn ink-nb-tool-btn--pill${phoneDrawBarOpen ? ' active' : ''}`}
              aria-pressed={phoneDrawBarOpen}
              data-testid="ink-nb-phone-draw-toggle"
              onClick={() => {
                setPhoneDrawBarOpen((open) => {
                  const next = !open;
                  if (next) {
                    setTool(lastInkTool);
                    setTouchDraw(true);
                  } else {
                    setTool('hand');
                    setTouchDraw(false);
                  }
                  return next;
                });
              }}
            >
              <Icon name="pen-tool" size={14} />
              <span>{phoneDrawBarOpen ? 'Done' : 'Draw'}</span>
            </button>
            <button
              ref={stickersBtnRef}
              type="button"
              className={`ink-nb-tool-btn${stickerTrayOpen ? ' active' : ''}`}
              title="Stickers tray"
              aria-label="Stickers"
              aria-pressed={stickerTrayOpen}
              data-testid="ink-nb-stickers-btn"
              onClick={() => {
                setStickerTrayOpen((v) => !v);
                setCalendarOpen(false);
                setSearchOpen(false);
              }}
            >
              <Icon name="sparkles" size={15} />
            </button>
          </div>
        )}
      </div>

      {/* Contextual Pen / Highlighter Thickness & Color Slot Popovers */}
      {activeSlotPopover?.kind === 'thickness' && (
        <InkThicknessPopover
          open={true}
          tool={activeSlotPopover.tool}
          slotIndex={activeSlotPopover.slotIndex}
          thicknessMm={toolSlots[activeSlotPopover.tool].thicknessesMm[activeSlotPopover.slotIndex]}
          pageWidthPt={defaultWidthPt}
          anchorRef={slotPopoverAnchorRef}
          onChangeThickness={(nextMm) =>
            mutateToolSlots((prev) =>
              updateThicknessSlot(prev, activeSlotPopover.tool, activeSlotPopover.slotIndex, nextMm),
            )
          }
          onClose={() => setActiveSlotPopover(null)}
        />
      )}

      {activeSlotPopover?.kind === 'color' && (
        <InkColorPopover
          open={true}
          tool={activeSlotPopover.tool}
          slotIndex={activeSlotPopover.slotIndex}
          color={toolSlots[activeSlotPopover.tool].colors[activeSlotPopover.slotIndex]}
          history={toolSlots[activeSlotPopover.tool].colorHistory}
          anchorRef={slotPopoverAnchorRef}
          onSelectColor={(hex) =>
            mutateToolSlots((prev) =>
              updateColorSlot(prev, activeSlotPopover.tool, activeSlotPopover.slotIndex, hex),
            )
          }
          onClose={() => setActiveSlotPopover(null)}
        />
      )}

      {/* Unconfirmed planner dates banner */}
      {!datesConfirmed && Object.keys(pageDates).length > 0 && !calendarOpen && (
        <div className="ink-nb-status-banner" data-testid="ink-nb-dates-banner">
          <span>
            Detected {Object.values(pageDates).filter((d) => d.kind === 'day').length} day pages,{' '}
            {Object.values(pageDates).filter((d) => d.kind === 'week').length} week pages,{' '}
            {Object.values(pageDates).filter((d) => d.kind === 'month').length} month pages — looks right?
          </span>
          <div className="ink-nb-tool-group">
            <button
              type="button"
              className="notes-btn small primary"
              onClick={() => {
                void api
                  .updateInkNotebookDates(vaultId, { path, datesConfirmed: true })
                  .then(() => onReloadNote?.());
              }}
            >
              Confirm
            </button>
            <button
              type="button"
              className="notes-btn small"
              onClick={() => setCalendarOpen(true)}
            >
              Adjust
            </button>
          </div>
        </div>
      )}

      <StickerTray
        api={api}
        vaultId={vaultId}
        mode="notebook"
        variant="popover"
        open={stickerTrayOpen}
        anchorRef={stickersBtnRef}
        onClose={() => setStickerTrayOpen(false)}
        onSelectForNotebook={(st) => void handleOneTapStickerPlace(st)}
      />

      <InkNotebookCalendarDrawer
        api={api}
        vaultId={vaultId}
        notebookPath={path}
        open={calendarOpen}
        anchorRef={calendarBtnRef}
        fallbackAnchorRef={fabLauncherRef}
        pageCount={effectivePageCount}
        currentPage={currentPage}
        writtenPages={writtenPages}
        pageDates={pageDates}
        datesConfirmed={datesConfirmed}
        plannerBackground={background.kind === 'planner' ? background : null}
        currentDateKey={isPlanner ? currentDateKey : undefined}
        writtenPageKeys={writtenPageKeys}
        onSelectDateKey={(dk) => {
          navigateToDateKey(dk);
          setCalendarOpen(false);
        }}
        onClose={() => setCalendarOpen(false)}
        onSelectPage={(p) => scrollToPage(p, { fromPage: currentPage })}
        onDatesUpdated={() => onReloadNote?.()}
      />

      {saveError && (
        <div className="ink-nb-status-banner error" role="alert">
          <span>{saveError}</span>
          <button type="button" className="notes-btn small" onClick={() => setSaveError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {convertError && (
        <div className="ink-nb-status-banner error" role="alert" data-testid="ink-nb-convert-error">
          <span>{convertError}</span>
          <button type="button" className="notes-btn small" onClick={() => setConvertError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {convertBusy && (
        <div className="ink-nb-status-banner" role="status" data-testid="ink-nb-convert-busy">
          <span>Recognizing selected handwriting…</span>
        </div>
      )}

      {/* Main body: optional Thumbnail Strip + Virtualized Scroll Viewport */}
      <div className="ink-nb-body">
        {thumbsOpen && (
          <InkNotebookThumbnailStrip
            background={background}
            pdfDoc={pdfDoc}
            currentPage={currentPage}
            writtenPages={writtenPages}
            writtenPageKeys={writtenPageKeys}
            flaggedPageKeys={flaggedPageKeys}
            currentDateKey={isPlanner ? currentDateKey : undefined}
            inkedOnly={inkedOnly}
            activeTab={panelTab}
            onSelectTab={handleSelectPanelTab}
            pageDates={pageDates}
            onToggleInkedOnly={() => handleSelectPanelTab(panelTab === 'inked' ? 'all' : 'inked')}
            onToggleFlagPage={(pageKey) => void handleToggleFlagPage(pageKey)}
            panelPref={panelPref}
            onChangePanelPref={handleChangePanelPref}
            onClose={() => setThumbsOpen(false)}
            onSelectPage={(p) => {
              scrollToPage(p, { fromPage: currentPage });
              if (!isDesktop) setThumbsOpen(false);
            }}
            onSelectDateKey={(dk) => {
              navigateToDateKey(dk);
              if (!isDesktop) setThumbsOpen(false);
            }}
            pdfBusy={pdfPageBusy}
            onHidePdfPage={(page) => void runPdfPageAction({ op: 'hide', page })}
            onRestorePdfPage={(page) => void runPdfPageAction({ op: 'restore', page })}
            onRestoreAllPdfPages={() => void runPdfPageAction({ op: 'restore_all' })}
            paperBusy={paperBusy}
            onAddPaperPage={(afterId) =>
              void runPaperPageAction({ op: 'add', ...(afterId ? { afterPageId: afterId } : {}) })
            }
            onDuplicatePaperPage={(pageId) => void runPaperPageAction({ op: 'duplicate', pageId })}
            onDeletePaperPage={(pageId) => void runPaperPageAction({ op: 'delete', pageId })}
            onMovePaperPage={(pageId, delta) => {
              if (background.kind !== 'paper') return;
              const ids = background.pages.map((p) => p.id);
              const idx = ids.indexOf(pageId);
              const target = idx + delta;
              if (idx < 0 || target < 0 || target >= ids.length) return;
              const next = [...ids];
              const [moved] = next.splice(idx, 1);
              next.splice(target, 0, moved!);
              void runPaperPageAction({ op: 'reorder', pageIds: next }, target + 1);
            }}
            onReorderPaperPages={(pageIds) => void runPaperPageAction({ op: 'reorder', pageIds })}
            onChangePaperTemplate={(pageId, template) =>
              void runPaperPageAction({ op: 'set_template', pageId, template })
            }
          />
        )}

        <div
          ref={scrollRef}
          className={`ink-nb-viewport${zoom > 1 ? ' is-zoomed' : ''}`}
          data-testid="ink-nb-viewport"
          onScroll={handleViewportScroll}
        >
          {inkedOnly && layout.items.length === 0 ? (
            <div className="ink-nb-empty-filter">
              <span>No inked pages yet.</span>
              <button type="button" className="notes-btn small" onClick={() => setInkedOnly(false)}>
                Show all pages
              </button>
            </div>
          ) : pdfError ? (
            <div className="ink-nb-error-state" role="alert">
              <Icon name="alert-triangle" size={20} />
              <strong>Could not load background PDF</strong>
              <span>{pdfError}</span>
            </div>
          ) : isPdf && pdfLoading && !pdfDoc ? (
            <div className="ink-nb-loading-state">
              <div className="spinner">Loading PDF ({background.pageCount} pages)…</div>
            </div>
          ) : (
            <div
              className="ink-nb-pages-canvas"
              style={{
                position: 'relative',
                height: `${layout.totalHeight}px`,
                width: zoom > 1 ? `${Math.max(viewportSize.width, layout.maxWidthPx)}px` : '100%',
              }}
            >
              {visiblePages.map((item) => {
                const st = pagesState.get(item.storageKey);
                return (
                  <InkNotebookPageSurface
                    key={item.storageKey}
                    pageNumber={item.page}
                    pageKey={item.pageKey}
                    pageBadgeLabel={item.badgeLabel}
                    widthPt={item.widthPt}
                    heightPt={item.heightPt}
                    displayWidthPx={item.displayWidthPx}
                    displayHeightPx={item.displayHeightPx}
                    topPx={item.topPx}
                    pdfDoc={isPdf ? pdfDoc : null}
                    pdfCache={pdfCacheRef.current!}
                    linkCache={linkCacheRef.current}
                    templateDrawOps={item.templateDrawOps ?? null}
                    templateLinks={item.templateLinks ?? null}
                    shapeSnapEnabled={shapeSnapEnabled}
                    strokes={st?.strokes ?? []}
                    stickers={st?.stickers ?? []}
                    textBoxes={st?.textBoxes ?? []}
                    tombstones={st?.tombstones ?? []}
                    stickerTombstones={st?.stickerTombstones ?? []}
                    textBoxTombstones={st?.textBoxTombstones ?? []}
                    pageDate={
                      isPlanner
                        ? plannerSpec?.pageDate ?? null
                        : pageDates[String(item.page)] ?? null
                    }
                    pageInvalidError={st?.invalidError ?? null}
                    highlightedGroup={resolveHighlightForPage(item.page, item.storageKey)}
                    onDismissHighlight={() => setHighlightedTarget(null)}
                    tool={tool}
                    lastInkTool={lastInkTool}
                    penColor={penColor}
                    penWidthPt={penWidthPt}
                    highlighterColor={highlighterColor}
                    highlighterWidthPt={highlighterWidthPt}
                    textFontSizePt={textFontSizePt}
                    textColor={textColor}
                    noteRenderContext={noteRenderContext}
                    onNavigateNote={onNavigateNote}
                    touchDraw={touchDraw}
                    allowHorizontalPan={zoom > 1}
                    resolveStickerUrl={(stk) =>
                      stk.assetPath
                        ? api.docWorkspaceFileDownloadUrl(vaultId, stk.assetPath, true)
                        : api.clipartFileUrl(stk.stickerId)
                    }
                    onPenDetected={handlePenDetected}
                    onCommitPageMutation={(p, nextS, nextT) =>
                      handleCommitPageMutation(p, nextS, nextT, item.storageKey)
                    }
                    onCommitElementsMutation={(p, patch) =>
                      handleCommitElementsMutation(p, patch, item.storageKey)
                    }
                    onAskAiWithImage={onAskAiWithImage}
                    onConvertToText={(p, sids, clearSel) =>
                      void executeConvertToTextRequest(p, sids, clearSel, item.storageKey)
                    }
                    onFollowInternalLink={(target, from) =>
                      scrollToPage(target, { fromPage: from })
                    }
                    onFollowTemplateLink={(targetKey) => navigateToDateKey(targetKey)}
                    onRequestExternalLink={(url) => setPendingExternalUrl(url)}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* PA-302: Floating round Start-Menu launcher + horizontal slide-out action bar (expands to 2 rows in-place for Search) */}
        <InkFloatingActionBar
          open={fabOpen}
          onToggleOpen={() => {
            setFabOpen((v) => {
              if (v) setSearchOpen(false);
              return !v;
            });
            setActiveSlotPopover(null);
            setStickerTrayOpen(false);
          }}
          onClose={() => {
            setFabOpen(false);
            setSearchOpen(false);
          }}
          launcherRef={fabLauncherRef}
          calendarBtnRef={calendarBtnRef}
          showToday={isPlanner || todayPage !== null}
          todayTitle={
            isPlanner ? `Jump to today (${localTodayIso()})` : `Jump to today (Page ${todayPage})`
          }
          onJumpToday={() => {
            if (isPlanner) {
              navigateToDateKey(localTodayIso());
            } else if (todayPage !== null) {
              scrollToPage(todayPage, { fromPage: currentPage });
            }
          }}
          showDailyNote={Boolean(
            dailyCrossLinks?.dailyNotePath && dailyCrossLinks.dailyNoteExists && onNavigateNote,
          )}
          dailyNoteTitle={
            dailyCrossLinks?.dailyNotePath
              ? `Open daily note: ${dailyCrossLinks.dailyNotePath}`
              : undefined
          }
          onOpenDailyNote={() => {
            if (dailyCrossLinks?.dailyNotePath && onNavigateNote) {
              onNavigateNote(dailyCrossLinks.dailyNotePath);
            }
          }}
          searchOpen={searchOpen}
          onToggleSearch={() => {
            setFabOpen(true);
            setSearchOpen((v) => !v);
            setStickerTrayOpen(false);
            setCalendarOpen(false);
            setActiveSlotPopover(null);
          }}
          search={{
            query: searchQuery,
            onChangeQuery: handleChangeSearchQuery,
            loading: searchLoading,
            executed: searchExecuted,
            error: searchError,
            hits: searchHits,
            activeIndex: searchActiveIndex,
            onSubmit: (e) => void handleRunNotebookSearch(e),
            onPrev: () => handleStepSearchHit(-1),
            onNext: () => handleStepSearchHit(1),
            onSelectHit: (hit, idx) => handleSelectNotebookSearchHit(hit, idx),
            onCloseSearch: () => setSearchOpen(false),
          }}
          calendarOpen={calendarOpen}
          onToggleCalendar={() => {
            setCalendarOpen((v) => !v);
            setStickerTrayOpen(false);
            setSearchOpen(false);
            setActiveSlotPopover(null);
          }}
          exportDisabled={isPdf && !pdfDoc}
          onOpenExport={() => {
            setActiveSlotPopover(null);
            setStickerTrayOpen(false);
            setCalendarOpen(false);
            openExportDialog();
          }}
          showDrawToggles={isDesktop}
          touchDraw={touchDraw}
          onToggleTouchDraw={() => setTouchDraw((v) => !v)}
          shapeSnapEnabled={shapeSnapEnabled}
          onToggleShapeSnap={() => setShapeSnapEnabled((v) => !v)}
          extraActions={nativeInkExtraActions}
        />

        {annotationsPanelOpen && (
          <InkNotebookAnnotationsPanel
            annotations={pdfAnnotations}
            sidecarState={annotationsSidecarState}
            sidecarError={annotationsSidecarError}
            onJumpToPage={(pageNum) => scrollToPage(pageNum, { fromPage: currentPage })}
            onClose={() => setAnnotationsPanelOpen(false)}
          />
        )}
      </div>

      {/* Bottom status bar controls: portal into NotesVaultPage .notes-status-bar-left when available */}
      {statusBarLeftSlot
        ? createPortal(statusBarControls, statusBarLeftSlot)
        : (
          <div className="ink-nb-status-bar-fallback" data-testid="ink-nb-status-bar-fallback">
            {statusBarControls}
          </div>
        )}

      {/* Optional Phone bottom drawing bar */}
      {!isDesktop && phoneDrawBarOpen && (
        <div
          className="ink-nb-phone-draw-bar"
          role="toolbar"
          aria-label="Mobile drawing tools"
          data-testid="ink-nb-phone-draw-bar"
        >
          <button
            type="button"
            className={`notes-btn small${tool === 'pen' ? ' active' : ''}`}
            aria-label="Pen tool"
            data-testid="ink-nb-tool-pen"
            onClick={() => selectTool('pen')}
          >
            <Icon name="pen-tool" size={14} />
          </button>
          <button
            type="button"
            className={`notes-btn small${tool === 'highlighter' ? ' active' : ''}`}
            aria-label="Highlighter tool"
            data-testid="ink-nb-tool-highlighter"
            onClick={() => selectTool('highlighter')}
          >
            <Icon name="highlighter" size={14} />
          </button>
          <button
            type="button"
            className={`notes-btn small${tool === 'stroke_eraser' ? ' active' : ''}`}
            aria-label="Stroke eraser"
            data-testid="ink-nb-tool-stroke-eraser"
            onClick={() => selectTool('stroke_eraser')}
          >
            <Icon name="eraser" size={14} />
          </button>
          <button
            type="button"
            className={`notes-btn small${tool === 'partial_eraser' ? ' active' : ''}`}
            aria-label="Partial eraser"
            data-testid="ink-nb-tool-partial-eraser"
            onClick={() => selectTool('partial_eraser')}
          >
            <Icon name="scissors" size={14} />
          </button>
          <button
            type="button"
            className={`notes-btn small${tool === 'lasso' ? ' active' : ''}`}
            aria-label="Lasso select"
            data-testid="ink-nb-tool-lasso"
            onClick={() => selectTool('lasso')}
          >
            <Icon name="lasso" size={14} />
          </button>
          <button
            type="button"
            className={`notes-btn small${tool === 'text' ? ' active' : ''}`}
            aria-label="Text box tool"
            data-testid="ink-nb-phone-tool-text"
            onClick={() => selectTool('text')}
          >
            <span className="ink-nb-tool-text-glyph" aria-hidden="true">T</span>
          </button>
          <button
            type="button"
            className="notes-btn small"
            disabled={!undoRedoState.canUndo}
            onClick={handleUndo}
            aria-label="Undo"
          >
            <Icon name="undo" size={14} />
          </button>
          <button
            type="button"
            className="notes-btn small"
            disabled={!undoRedoState.canRedo}
            onClick={handleRedo}
            aria-label="Redo"
          >
            <Icon name="redo" size={14} />
          </button>
          {showPaletteControls && (
            <div className="ink-nb-swatches compact">
              {([0, 1, 2, 3] as const).map((idx) => {
                const hex = activeToolSlots.colors[idx];
                const isActive = activeToolSlots.activeColorIndex === idx;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={`ink-nb-swatch tiny${isActive ? ' active' : ''}`}
                    style={{ backgroundColor: hex }}
                    aria-label={`Color slot ${idx + 1} (${hex})`}
                    onClick={() => mutateToolSlots((prev) => selectColorSlot(prev, activeCustomTool, idx))}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* External URI confirmation dialog */}
      {pendingExternalUrl && (
        <ConfirmDialog
          title="Open external link?"
          body={`This PDF link points to an external URL:\n\n${pendingExternalUrl}\n\nOpen it in a new browser tab?`}
          confirmLabel="Open link"
          onCancel={() => setPendingExternalUrl(null)}
          onConfirm={() => {
            const url = pendingExternalUrl;
            setPendingExternalUrl(null);
            window.open(url, '_blank', 'noopener,noreferrer');
          }}
        />
      )}

      {/* PA-298: Opt-in confirmation when Convert to text is used on a vault with recognition off */}
      {convertEnableConfirm && (
        <ConfirmDialog
          title="Enable handwriting recognition for this vault?"
          body={`Handwriting recognition is currently off for this vault. Enabling it sends cropped ink images to ${convertEnableConfirm.status.providerLabel ?? 'your configured provider'} (${convertEnableConfirm.status.providerBaseUrl ?? 'provider URL not set'}) using model ${convertEnableConfirm.status.modelLabel ?? convertEnableConfirm.status.modelId ?? 'configured model'}.\n\nEnable it for this vault and convert the selected ink?`}
          confirmLabel="Enable & convert"
          onCancel={() => setConvertEnableConfirm(null)}
          onConfirm={() => void handleConfirmEnableForConvert()}
        />
      )}

      {/* PA-298: Lasso -> Convert to text review & insert dialog */}
      {convertDialog &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="dialog-backdrop"
            role="presentation"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setConvertDialog(null);
            }}
          >
            <div
              className="dialog notes-small-dialog ink-nb-convert-dialog"
              role="dialog"
              aria-modal="true"
              aria-label="Convert handwriting to text"
              data-testid="ink-nb-convert-dialog"
            >
              <h2>Convert handwriting to text</h2>
              <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                {convertDialog.fromCache ? 'From recognition cache' : 'Recognized with vision model'} ·
                Confidence {Math.round(convertDialog.confidence * 100)}%
              </p>
              <label className="notes-field">
                <span>Recognized text</span>
                <textarea
                  className="ink-nb-convert-textarea"
                  rows={3}
                  value={convertDialog.text}
                  data-testid="ink-nb-convert-textarea"
                  onChange={(e) =>
                    setConvertDialog((prev) =>
                      prev ? { ...prev, text: e.target.value, copied: false } : null,
                    )
                  }
                />
              </label>
              <label className="ink-nb-convert-checkbox">
                <input
                  type="checkbox"
                  checked={convertDialog.removeOriginalStrokes}
                  data-testid="ink-nb-convert-remove-strokes"
                  onChange={(e) =>
                    setConvertDialog((prev) =>
                      prev ? { ...prev, removeOriginalStrokes: e.target.checked } : null,
                    )
                  }
                />
                <span>
                  Remove original {convertDialog.strokeIds.length} handwritten{' '}
                  {convertDialog.strokeIds.length === 1 ? 'stroke' : 'strokes'}
                </span>
              </label>
              <div className="dialog-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setConvertDialog(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={!convertDialog.text.trim()}
                  data-testid="ink-nb-convert-copy"
                  onClick={() => void handleCopyConvertedText()}
                >
                  {convertDialog.copied ? 'Copied' : 'Copy text'}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!convertDialog.text.trim()}
                  data-testid="ink-nb-convert-insert-textbox"
                  onClick={handleInsertConvertedTextBox}
                >
                  Insert as text box
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* PA-336: Native PencilKit spike preview & optional export/insert dialog */}
      {nativeInkPreview &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="dialog-backdrop"
            role="presentation"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !nativeInkPreview.saving) {
                setNativeInkPreview(null);
              }
            }}
          >
            <div
              className="dialog notes-small-dialog ink-nb-native-ink-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={`Native ${nativeInkEngineLabel} capture`}
              data-testid="ink-nb-native-ink-dialog"
            >
              <h2>Native {nativeInkEngineLabel} capture</h2>
              <p className="muted ink-nb-native-ink-meta" data-testid="ink-nb-native-ink-meta">
                {nativeInkPreview.result.widthPx}×{nativeInkPreview.result.heightPx} px @{' '}
                {nativeInkPreview.result.scale}× · {formatByteSize(nativeInkPreview.byteLength)} ·{' '}
                {nativeInkPreview.result.strokeCount}{' '}
                {nativeInkPreview.result.strokeCount === 1 ? 'stroke' : 'strokes'} (
                {nativeInkPreview.result.pointCount} pts) ·{' '}
                {nativeInkPreview.result.exportDurationMs} ms export
              </p>
              <div className="ink-nb-native-ink-preview">
                <img
                  src={nativeInkPreview.dataUrl}
                  alt={`Captured ${nativeInkEngineLabel} sketch`}
                  data-testid="ink-nb-native-ink-image"
                />
              </div>
              {nativeInkPreview.savedPath && (
                <p className="ink-nb-native-ink-status ok" role="status">
                  Saved PNG to {nativeInkPreview.savedPath}
                </p>
              )}
              {nativeInkPreview.error && (
                <div className="error-box" role="alert">
                  {nativeInkPreview.error}
                </div>
              )}
              <div className="dialog-actions ink-nb-native-ink-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={nativeInkPreview.saving}
                  data-testid="ink-nb-native-ink-discard"
                  onClick={() => setNativeInkPreview(null)}
                >
                  Discard
                </button>
                {nativeInkPreview.result.vector && (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={nativeInkPreview.saving}
                    data-testid="ink-nb-native-ink-copy-json"
                    onClick={() => {
                      const json = JSON.stringify(nativeInkPreview.result.vector, null, 2);
                      void copyText(json).then((ok) => {
                        setNativeInkPreview((prev) =>
                          prev ? { ...prev, copiedJson: ok, error: ok ? null : 'Could not copy stroke JSON.' } : null,
                        );
                      });
                    }}
                  >
                    {nativeInkPreview.copiedJson ? 'JSON copied' : 'Copy JSON'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={nativeInkPreview.saving}
                  data-testid="ink-nb-native-ink-download"
                  onClick={() => {
                    const file = nativeInkResultToPngFile(
                      nativeInkPreview.result,
                      formatNativeInkFilename('native-ink', nativeInkPreview.result.createdAt),
                    );
                    if (file) triggerBrowserDownload(file, file.name);
                  }}
                >
                  Download PNG
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={nativeInkPreview.saving}
                  data-testid="ink-nb-native-ink-save"
                  onClick={() => {
                    const file = nativeInkResultToPngFile(
                      nativeInkPreview.result,
                      formatNativeInkFilename('native-ink', nativeInkPreview.result.createdAt),
                    );
                    if (!file) return;
                    setNativeInkPreview((prev) => (prev ? { ...prev, saving: true, error: null } : null));
                    void api
                      .uploadNoteAttachment(vaultId, file, { notePath: path, name: file.name })
                      .then((uploaded) => {
                        setNativeInkPreview((prev) =>
                          prev ? { ...prev, saving: false, savedPath: uploaded.path } : null,
                        );
                      })
                      .catch((err: unknown) => {
                        const msg = err instanceof Error ? err.message : 'Failed to save PNG.';
                        setNativeInkPreview((prev) =>
                          prev ? { ...prev, saving: false, error: msg } : null,
                        );
                      });
                  }}
                >
                  {nativeInkPreview.saving ? 'Saving…' : 'Save to vault'}
                </button>
                {onAskAiWithImage && (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={nativeInkPreview.saving}
                    data-testid="ink-nb-native-ink-ask-ai"
                    onClick={() => {
                      const file = nativeInkResultToPngFile(
                        nativeInkPreview.result,
                        formatNativeInkFilename('native-ink', nativeInkPreview.result.createdAt),
                      );
                      if (!file) return;
                      setNativeInkPreview(null);
                      onAskAiWithImage(file, `Here is a native ${nativeInkEngineLabel} sketch.`);
                    }}
                  >
                    Ask AI
                  </button>
                )}
                {nativeInkPreview.result.vector &&
                  nativeInkPreview.result.vector.strokes.length > 0 && (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={nativeInkPreview.saving}
                      data-testid="ink-nb-native-ink-insert"
                      onClick={() => void handleInsertNativeInkStrokes(nativeInkPreview.result)}
                    >
                      Insert strokes
                    </button>
                  )}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Export PDF / PNG dialog */}
      {exportOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="dialog-backdrop"
            role="presentation"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !exportBusy) setExportOpen(false);
            }}
          >
            <div
              className="dialog notes-small-dialog"
              role="dialog"
              aria-modal="true"
              aria-label="Export ink notebook"
            >
              <h2>Export notebook</h2>
              {exportError && (
                <div className="error-box" role="alert">
                  {exportError}
                </div>
              )}
              <form onSubmit={(e) => void handleRunExport(e)} className="notes-create-form">
                <label className="notes-field">
                  <span>Format</span>
                  <select
                    value={exportFormat}
                    disabled={exportBusy}
                    data-testid="ink-nb-export-format"
                    onChange={(e) => setExportFormat(e.target.value as 'pdf' | 'png')}
                  >
                    <option value="pdf">PDF (flattened vector background + ink)</option>
                    <option value="png">PNG image (single .png or multi-page .zip)</option>
                  </select>
                </label>

                <label className="notes-field">
                  <span>Pages</span>
                  <select
                    value={exportScope}
                    disabled={exportBusy}
                    data-testid="ink-nb-export-scope"
                    onChange={(e) =>
                      setExportScope(e.target.value as 'current' | 'written' | 'range' | 'all')
                    }
                  >
                    <option value="current">
                      Current page ({isPlanner ? currentDateKey : `Page ${currentPage}`})
                    </option>
                    <option value="written">
                      Written pages only ({totalWrittenCount}{' '}
                      {totalWrittenCount === 1 ? 'page' : 'pages'})
                    </option>
                    {!isPlanner && <option value="range">Custom page range…</option>}
                    {!isPlanner && exportFormat === 'pdf' && (
                      <option value="all">All pages ({effectivePageCount})</option>
                    )}
                  </select>
                </label>

                {exportScope === 'range' && (
                  <label className="notes-field">
                    <span>Page range (e.g. 1-3, 10, 137)</span>
                    <input
                      type="text"
                      value={exportRangeInput}
                      disabled={exportBusy}
                      data-testid="ink-nb-export-range-input"
                      onChange={(e) => setExportRangeInput(e.target.value)}
                      placeholder="1-5, 12"
                    />
                  </label>
                )}

                <div className="dialog-actions">
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={exportBusy}
                    onClick={() => setExportOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={exportBusy}
                    data-testid="ink-nb-export-submit"
                  >
                    {exportBusy ? 'Exporting…' : `Export ${exportFormat.toUpperCase()}`}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

// Re-export helper for tests needing an empty page state factory
export { createEmptyNotebookPage };

export interface InkNotebookAnnotationsPanelProps {
  annotations: readonly NoteAnnotation[];
  sidecarState: 'ok' | 'invalid';
  sidecarError: string | null;
  onJumpToPage: (pageNumber: number) => void;
  onClose: () => void;
}

/**
 * PA-355: Non-destructive `.annotations/` panel embedded inside `InkNotebookView`
 * so Highlight → Annotate entries created via Apple Pencil Pro (both text-selected
 * and region-only highlights) are immediately visible with one-click `Page N` jumps.
 */
export function InkNotebookAnnotationsPanel({
  annotations,
  sidecarState,
  sidecarError,
  onJumpToPage,
  onClose,
}: InkNotebookAnnotationsPanelProps): JSX.Element {
  return (
    <aside
      className="ink-nb-annotations-panel"
      aria-label="PDF annotations"
      data-testid="ink-nb-annotations-panel"
    >
      <div className="ink-nb-annotations-header">
        <strong>Annotations ({annotations.length})</strong>
        <button
          type="button"
          className="ink-nb-status-btn"
          aria-label="Close annotations panel"
          onClick={onClose}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
      {sidecarState === 'invalid' && (
        <div className="ink-nb-annotations-error" role="alert">
          Annotations file is invalid and read-only
          {sidecarError ? `: ${sidecarError}` : '.'}
        </div>
      )}
      <div className="ink-nb-annotations-list">
        {annotations.length === 0 ? (
          <div className="ink-nb-annotations-empty">No saved highlights or remarks yet.</div>
        ) : (
          annotations.map((ann) => {
            const pageNum = parsePdfPageTargetRef(ann.targetRef);
            return (
              <div
                key={ann.id}
                className="ink-nb-annotation-item"
                data-testid={`ink-nb-annotation-item-${ann.id}`}
                data-annotation-color={ann.color}
              >
                <div className="ink-nb-annotation-meta">
                  <span
                    className={`ink-nb-annotation-dot color-${ann.color}`}
                    aria-hidden="true"
                  />
                  {pageNum !== null ? (
                    <button
                      type="button"
                      className="ink-nb-annotation-page-btn"
                      onClick={() => onJumpToPage(pageNum)}
                    >
                      Page {pageNum}
                    </button>
                  ) : (
                    <span className="ink-nb-annotation-title">
                      {ann.title || 'Annotation'}
                    </span>
                  )}
                </div>
                <blockquote className="ink-nb-annotation-quote">
                  {ann.quote.exact}
                </blockquote>
                {ann.body.trim().length > 0 && (
                  <p className="ink-nb-annotation-body">{ann.body}</p>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
