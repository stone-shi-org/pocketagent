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
  INK_PAGE_SCHEMA_VERSION,
  inkNotebookDirRelPath,
  pageSizeForNotebookPage,
  parseInkNotebookFrontmatter,
  parseInkNotebookPageRelPath,
  stripInkNotebookExtension,
  type InkNotebookPageData,
  type InkNotebookStroke,
  type InkNotebookStrokeTombstone,
} from '@pocketagent/protocol';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  MAX_PNG_RANGE_EXPORT_PAGES,
  exportNotebookPagesToPdfBytes,
  exportNotebookPagesToPngArchiveOrBlob,
  parsePageRange,
  triggerBrowserDownload,
} from '../notes/ink-export.js';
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
  NOTEBOOK_HIGHLIGHTER_COLORS,
  NOTEBOOK_PEN_COLORS,
  applyNotebookRedo,
  applyNotebookUndo,
  createEmptyNotebookPage,
  createNotebookUndoHistory,
  notebookWidthPresetsForPage,
  pushNotebookUndoEntry,
  type NotebookInkWidthPresetId,
  type NotebookTool,
  type NotebookUndoHistory,
} from '../notes/ink-notebook-engine.js';
import { InkPageSaveQueue } from '../notes/ink-page-save-queue.js';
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
import { InkNotebookPageSurface } from './InkNotebookPageSurface.js';
import { InkNotebookThumbnailStrip } from './InkNotebookThumbnailStrip.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Registered `.ink.md` PDF-backed
 * Goodnotes-style ink notebook editor & phone viewer.
 */

const PAGE_GAP_PX = 20;
const PAGE_PAD_X_PX = 24;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 4.0;
const WIDTH_PRESET_KEYS: readonly NotebookInkWidthPresetId[] = ['XS', 'S', 'M', 'L'];

interface PageStateEntry {
  strokes: InkNotebookStroke[];
  tombstones: InkNotebookStrokeTombstone[];
  loaded: boolean;
  invalidError: string | null;
}

export default function InkNotebookView({
  vaultId,
  path,
  content,
  onShowSource,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();
  const isDesktop = useIsDesktop();

  const parsedManifest = useMemo(
    () => parseInkNotebookFrontmatter(content, path),
    [content, path],
  );
  const background = parsedManifest.ok ? parsedManifest.metadata.background : null;
  const backgroundPath = parsedManifest.ok ? parsedManifest.backgroundPath : null;
  const inkDirRelPath = useMemo(() => inkNotebookDirRelPath(path), [path]);
  const notebookTitle = useMemo(
    () => stripInkNotebookExtension(path.split('/').pop() ?? 'Notebook'),
    [path],
  );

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

  // Sparse written pages set + per-page loaded ink state
  const [writtenPages, setWrittenPages] = useState<Set<number>>(() => new Set());
  const [pagesState, setPagesState] = useState<Map<number, PageStateEntry>>(() => new Map());
  const pagesStateRef = useRef(pagesState);
  pagesStateRef.current = pagesState;
  const loadingPagesRef = useRef<Set<number>>(new Set());

  // Save queue & status
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveQueueRef = useRef<InkPageSaveQueue | null>(null);

  // Tool & palette state (phone starts in 'hand' view mode; desktop starts in 'pen' or 'hand')
  const [tool, setTool] = useState<NotebookTool>(() => (isDesktop ? 'pen' : 'hand'));
  const [lastInkTool, setLastInkTool] = useState<Exclude<NotebookTool, 'hand'>>('pen');
  const [phoneDrawBarOpen, setPhoneDrawBarOpen] = useState(false);
  const [touchDraw, setTouchDraw] = useState(false);

  const defaultWidthPt = background?.defaultSize[0] ?? 612;
  const penPresets = useMemo(
    () => notebookWidthPresetsForPage('pen', defaultWidthPt),
    [defaultWidthPt],
  );
  const hlPresets = useMemo(
    () => notebookWidthPresetsForPage('highlighter', defaultWidthPt),
    [defaultWidthPt],
  );

  const [penColor, setPenColor] = useState<string>(NOTEBOOK_PEN_COLORS[0].hex);
  const [penPreset, setPenPreset] = useState<NotebookInkWidthPresetId>('M');
  const [highlighterColor, setHighlighterColor] = useState<string>(NOTEBOOK_HIGHLIGHTER_COLORS[0].hex);
  const [highlighterPreset, setHighlighterPreset] = useState<NotebookInkWidthPresetId>('M');

  const penWidthPt = penPresets[penPreset];
  const highlighterWidthPt = hlPresets[highlighterPreset];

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
  const [thumbsOpen, setThumbsOpen] = useState(isDesktop);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [navHistory, setNavHistory] = useState<InkNavHistoryState>(() => createInkNavHistory(1));

  // External link confirmation modal
  const [pendingExternalUrl, setPendingExternalUrl] = useState<string | null>(null);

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
    if (next !== 'hand') {
      setLastInkTool(next);
    }
  }, []);

  const handlePenDetected = useCallback(() => {
    setTouchDraw(false);
  }, []);

  // -------------------------------------------------------------------------
  // Initialize per-notebook save queue & pagehide flush

  useEffect(() => {
    const queue = new InkPageSaveQueue({
      api,
      vaultId,
      notebookPath: path,
      callbacks: {
        onSaveStart: () => {
          setSaveState('saving');
          setSaveError(null);
        },
        onSaveSuccess: (pageNum, res, mergedOnConflict) => {
          if (res.version) {
            setWrittenPages((prev) => {
              if (prev.has(pageNum)) return prev;
              const next = new Set(prev);
              next.add(pageNum);
              return next;
            });
          }
          if (mergedOnConflict) {
            setPagesState((prev) => {
              const next = new Map(prev);
              next.set(pageNum, {
                strokes: res.data.strokes,
                tombstones: res.data.tombstones ?? [],
                loaded: true,
                invalidError: null,
              });
              return next;
            });
          }
          if (!queue.hasPendingWork()) {
            setSaveState('saved');
          }
        },
        onSaveError: (pageNum, err) => {
          setSaveState('error');
          setSaveError(
            err instanceof Error ? `Page ${pageNum}: ${err.message}` : `Failed to save page ${pageNum}.`,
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
    setPagesState(new Map());
    loadingPagesRef.current.clear();
    undoHistoryRef.current = createNotebookUndoHistory(100);
    setUndoRedoState({ canUndo: false, canRedo: false });
    setCurrentPage(1);
    setPageInput('1');
    setNavHistory(createInkNavHistory(1));
    setSaveState('saved');
    setSaveError(null);
  }, [vaultId, path]);

  // -------------------------------------------------------------------------
  // Load background PDF once + list sparse written pages

  useEffect(() => {
    if (!backgroundPath) {
      setPdfDoc(null);
      pdfBytesRef.current = null;
      return;
    }

    const ac = new AbortController();
    let loadedDoc: PdfDocumentProxy | null = null;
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
          for (const item of pagesList.writtenPages) {
            nextWritten.add(item.page);
            saveQueueRef.current?.setKnownVersion(item.page, item.version);
          }
          setWrittenPages(nextWritten);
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
  }, [api, vaultId, path, backgroundPath]);

  // -------------------------------------------------------------------------
  // Live reload via vault SSE bus (`file_changed` / `file_deleted` on `*.ink/page-NNNN.json`)

  const loadPageFromServer = useCallback(
    async (pageNumber: number, force = false): Promise<void> => {
      if (!force && (loadingPagesRef.current.has(pageNumber) || pagesStateRef.current.get(pageNumber)?.loaded)) {
        return;
      }
      loadingPagesRef.current.add(pageNumber);
      try {
        const res = await api.readInkNotebookPage(vaultId, path, pageNumber);
        saveQueueRef.current?.setKnownVersion(pageNumber, res.version);
        if (res.exists) {
          setWrittenPages((prev) => {
            if (prev.has(pageNumber)) return prev;
            const next = new Set(prev);
            next.add(pageNumber);
            return next;
          });
        }
        setPagesState((prev) => {
          const next = new Map(prev);
          if (res.state === 'invalid') {
            next.set(pageNumber, {
              strokes: prev.get(pageNumber)?.strokes ?? [],
              tombstones: prev.get(pageNumber)?.tombstones ?? [],
              loaded: true,
              invalidError: res.error ?? 'Invalid JSON',
            });
          } else if (res.exists && res.data) {
            next.set(pageNumber, {
              strokes: res.data.strokes,
              tombstones: res.data.tombstones ?? [],
              loaded: true,
              invalidError: null,
            });
          } else {
            next.set(pageNumber, {
              strokes: [],
              tombstones: [],
              loaded: true,
              invalidError: null,
            });
          }
          return next;
        });
      } catch {
        // Transient network failure; keep local state.
      } finally {
        loadingPagesRef.current.delete(pageNumber);
      }
    },
    [api, vaultId, path],
  );

  useEffect(() => {
    return subscribeVaultInkEvents(vaultId, (event) => {
      if (event.type === 'file_changed' && event.path) {
        const parsed = parseInkNotebookPageRelPath(event.path);
        if (!parsed || parsed.inkDirRelPath.toLowerCase() !== inkDirRelPath.toLowerCase()) return;
        const q = saveQueueRef.current;
        if (q?.shouldSkipSseRefresh(parsed.page, event.version)) return;
        setWrittenPages((prev) => {
          if (prev.has(parsed.page)) return prev;
          const next = new Set(prev);
          next.add(parsed.page);
          return next;
        });
        if (!q?.hasPendingWork(parsed.page)) {
          void loadPageFromServer(parsed.page, true);
        }
      } else if (event.type === 'file_deleted' && event.path) {
        const parsed = parseInkNotebookPageRelPath(event.path);
        if (!parsed || parsed.inkDirRelPath.toLowerCase() !== inkDirRelPath.toLowerCase()) return;
        setWrittenPages((prev) => {
          if (!prev.has(parsed.page)) return prev;
          const next = new Set(prev);
          next.delete(parsed.page);
          return next;
        });
        saveQueueRef.current?.setKnownVersion(parsed.page, null);
        if (!saveQueueRef.current?.hasPendingWork(parsed.page)) {
          setPagesState((prev) => {
            const next = new Map(prev);
            next.set(parsed.page, { strokes: [], tombstones: [], loaded: true, invalidError: null });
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

  const effectivePageCount = pdfDoc?.numPages ?? background?.pageCount ?? 0;

  const layout = useMemo(() => {
    if (!background || effectivePageCount <= 0) {
      return { items: [], totalHeight: 0, maxWidthPx: 0 };
    }
    const availableW = Math.max(220, viewportSize.width - PAGE_PAD_X_PX * 2);
    const items: Array<{
      page: number;
      widthPt: number;
      heightPt: number;
      displayWidthPx: number;
      displayHeightPx: number;
      topPx: number;
    }> = [];
    let y = PAGE_GAP_PX;
    let maxW = 0;

    for (let p = 1; p <= effectivePageCount; p++) {
      const [wPt, hPt] = pageSizeForNotebookPage(background, p);
      // At zoom=1.0, each page fits comfortably inside the viewport width (capped at 1100px on wide monitors).
      const fitWidth = Math.min(availableW, 1100);
      const baseScale = fitWidth / Math.max(1, wPt);
      const displayWidthPx = Math.max(120, Math.round(wPt * baseScale * zoom));
      const displayHeightPx = Math.max(120, Math.round(hPt * baseScale * zoom));
      items.push({ page: p, widthPt: wPt, heightPt: hPt, displayWidthPx, displayHeightPx, topPx: y });
      if (displayWidthPx > maxW) maxW = displayWidthPx;
      y += displayHeightPx + PAGE_GAP_PX;
    }

    return { items, totalHeight: y, maxWidthPx: maxW };
  }, [background, effectivePageCount, viewportSize.width, zoom]);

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

  // Lazily fetch page JSON ONLY for visible pages that exist in `writtenPages`
  useEffect(() => {
    for (const item of visiblePages) {
      if (writtenPages.has(item.page)) {
        const cur = pagesStateRef.current.get(item.page);
        if (!cur || !cur.loaded) {
          void loadPageFromServer(item.page);
        }
      }
    }
  }, [visiblePages, writtenPages, loadPageFromServer]);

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
      const clamped = Math.max(1, Math.min(Math.max(1, effectivePageCount), Math.trunc(targetPage)));
      const item = layout.items[clamped - 1];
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
    [effectivePageCount, layout.items],
  );

  const handleNavBack = useCallback(() => {
    setNavHistory((prev) => {
      const res = goBackInkNav(prev);
      if (!res) return prev;
      scrollToPage(res.page, { recordHistory: false });
      return res.state;
    });
  }, [scrollToPage]);

  const handleNavForward = useCallback(() => {
    setNavHistory((prev) => {
      const res = goForwardInkNav(prev);
      if (!res) return prev;
      scrollToPage(res.page, { recordHistory: false });
      return res.state;
    });
  }, [scrollToPage]);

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
    (pageNumber: number, strokes: InkNotebookStroke[], tombstones: InkNotebookStrokeTombstone[]) => {
      if (!background) return;
      const [widthPt, heightPt] = pageSizeForNotebookPage(background, pageNumber);
      const pageData: InkNotebookPageData = {
        version: INK_PAGE_SCHEMA_VERSION,
        page: pageNumber,
        widthPt,
        heightPt,
        strokes,
        ...(tombstones.length > 0 ? { tombstones } : {}),
        updatedAt: new Date().toISOString(),
      };
      saveQueueRef.current?.enqueueSave(pageNumber, pageData);
    },
    [background],
  );

  const handleCommitPageMutation = useCallback(
    (
      pageNumber: number,
      nextStrokes: InkNotebookStroke[],
      nextTombstones: InkNotebookStrokeTombstone[],
    ) => {
      const prevEntry = pagesStateRef.current.get(pageNumber);
      const before = {
        strokes: prevEntry?.strokes ?? [],
        tombstones: prevEntry?.tombstones ?? [],
      };
      const after = { strokes: nextStrokes, tombstones: nextTombstones };

      const hState = pushNotebookUndoEntry(undoHistoryRef.current, {
        page: pageNumber,
        before,
        after,
      });
      setUndoRedoState(hState);

      setPagesState((prev) => {
        const next = new Map(prev);
        next.set(pageNumber, {
          strokes: nextStrokes,
          tombstones: nextTombstones,
          loaded: true,
          invalidError: null,
        });
        return next;
      });
      persistPage(pageNumber, nextStrokes, nextTombstones);
    },
    [persistPage],
  );

  const handleUndo = useCallback(() => {
    const res = applyNotebookUndo(undoHistoryRef.current, (p) => {
      const e = pagesStateRef.current.get(p);
      return { strokes: e?.strokes ?? [], tombstones: e?.tombstones ?? [] };
    });
    if (!res) return;
    setUndoRedoState({ canUndo: res.canUndo, canRedo: res.canRedo });
    setPagesState((prev) => {
      const next = new Map(prev);
      next.set(res.page, {
        strokes: res.snapshot.strokes,
        tombstones: res.snapshot.tombstones,
        loaded: true,
        invalidError: null,
      });
      return next;
    });
    persistPage(res.page, res.snapshot.strokes, res.snapshot.tombstones);
  }, [persistPage]);

  const handleRedo = useCallback(() => {
    const res = applyNotebookRedo(undoHistoryRef.current, (p) => {
      const e = pagesStateRef.current.get(p);
      return { strokes: e?.strokes ?? [], tombstones: e?.tombstones ?? [] };
    });
    if (!res) return;
    setUndoRedoState({ canUndo: res.canUndo, canRedo: res.canRedo });
    setPagesState((prev) => {
      const next = new Map(prev);
      next.set(res.page, {
        strokes: res.snapshot.strokes,
        tombstones: res.snapshot.tombstones,
        loaded: true,
        invalidError: null,
      });
      return next;
    });
    persistPage(res.page, res.snapshot.strokes, res.snapshot.tombstones);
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
  // Export (Flattened PDF & PNG)

  const openExportDialog = () => {
    setExportError(null);
    setExportRangeInput(String(currentPage));
    setExportScope('current');
    setExportOpen(true);
  };

  const handleRunExport = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!pdfDoc || !background) return;
    setExportError(null);

    let targetPages: number[] = [];
    if (exportScope === 'current') {
      targetPages = [currentPage];
    } else if (exportScope === 'written') {
      targetPages = [...writtenPages].sort((a, b) => a - b);
      if (targetPages.length === 0) {
        setExportError('No pages have ink strokes yet.');
        return;
      }
    } else if (exportScope === 'all') {
      targetPages = Array.from({ length: effectivePageCount }, (_, i) => i + 1);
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
        const local = pagesStateRef.current.get(pageNum);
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
        const safeName = notebookTitle.replace(/[^A-Za-z0-9._ -]+/g, '_').trim() || 'notebook';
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

  const activeColorPalette =
    tool === 'highlighter' ? NOTEBOOK_HIGHLIGHTER_COLORS : NOTEBOOK_PEN_COLORS;
  const activeColor = tool === 'highlighter' ? highlighterColor : penColor;
  const activePreset = tool === 'highlighter' ? highlighterPreset : penPreset;
  const activePresetsMap = tool === 'highlighter' ? hlPresets : penPresets;

  const setActiveColor = (hex: string) => {
    if (tool === 'highlighter') setHighlighterColor(hex);
    else setPenColor(hex);
  };
  const setActivePreset = (id: NotebookInkWidthPresetId) => {
    if (tool === 'highlighter') setHighlighterPreset(id);
    else setPenPreset(id);
  };

  const showPaletteControls = tool === 'pen' || tool === 'highlighter';

  return (
    <div
      className={`ink-nb-view${isDesktop ? '' : ' is-phone'}`}
      data-ink-notebook-view="true"
      data-current-page={currentPage}
      data-page-count={effectivePageCount}
      data-written-pages={writtenPages.size}
      data-active-tool={tool}
      data-touch-draw={touchDraw ? 'true' : 'false'}
      data-save-state={saveState}
    >
      {/* Primary Toolbar */}
      <div className="ink-nb-toolbar" role="toolbar" aria-label="Ink notebook tools">
        {/* Navigation & Thumbnails group */}
        <div className="ink-nb-tool-group">
          <button
            type="button"
            className={`notes-btn small icon-only${thumbsOpen ? ' active' : ''}`}
            title={thumbsOpen ? 'Hide thumbnails' : 'Show thumbnails'}
            aria-label="Toggle page thumbnails"
            aria-pressed={thumbsOpen}
            data-testid="ink-nb-thumbs-toggle"
            onClick={() => setThumbsOpen((v) => !v)}
          >
            <Icon name="panel-left" size={14} />
          </button>
          <button
            type="button"
            className="notes-btn small icon-only"
            title="Previous visited page (Alt+Left)"
            aria-label="Back to previous visited page"
            data-testid="ink-nb-nav-back"
            disabled={!canGoBackInkNav(navHistory)}
            onClick={handleNavBack}
          >
            <Icon name="arrow-left" size={14} />
          </button>
          <button
            type="button"
            className="notes-btn small icon-only"
            title="Next visited page (Alt+Right)"
            aria-label="Forward to next visited page"
            data-testid="ink-nb-nav-forward"
            disabled={!canGoForwardInkNav(navHistory)}
            onClick={handleNavForward}
          >
            <Icon name="arrow-right" size={14} />
          </button>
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
            <span className="ink-nb-page-total">/ {effectivePageCount}</span>
          </form>
        </div>

        {/* Zoom group */}
        <div className="ink-nb-tool-group">
          <button
            type="button"
            className="notes-btn small icon-only"
            title="Zoom out"
            aria-label="Zoom out"
            data-testid="ink-nb-zoom-out"
            onClick={() => applyZoom(zoom / 1.25)}
          >
            <Icon name="minus" size={13} />
          </button>
          <button
            type="button"
            className="notes-btn small ink-nb-zoom-label"
            title="Reset zoom to fit width"
            aria-label="Reset zoom"
            data-testid="ink-nb-zoom-reset"
            onClick={() => applyZoom(1)}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="notes-btn small icon-only"
            title="Zoom in"
            aria-label="Zoom in"
            data-testid="ink-nb-zoom-in"
            onClick={() => applyZoom(zoom * 1.25)}
          >
            <Icon name="plus" size={13} />
          </button>
        </div>

        {/* Desktop / Tablet ink tools */}
        {isDesktop ? (
          <>
            <div className="ink-nb-tool-group" role="group" aria-label="Drawing tools">
              <button
                type="button"
                className={`notes-btn small${tool === 'hand' ? ' active' : ''}`}
                title="Navigate & follow PDF links"
                aria-label="Hand tool (follow links)"
                aria-pressed={tool === 'hand'}
                data-testid="ink-nb-tool-hand"
                onClick={() => selectTool('hand')}
              >
                <Icon name="hand" size={14} />
              </button>
              <button
                type="button"
                className={`notes-btn small${tool === 'pen' ? ' active' : ''}`}
                title="Pen (pressure-sensitive)"
                aria-label="Pen tool"
                aria-pressed={tool === 'pen'}
                data-testid="ink-nb-tool-pen"
                onClick={() => selectTool('pen')}
              >
                <Icon name="pen-tool" size={14} />
              </button>
              <button
                type="button"
                className={`notes-btn small${tool === 'highlighter' ? ' active' : ''}`}
                title="Highlighter (time blocks & highlights)"
                aria-label="Highlighter tool"
                aria-pressed={tool === 'highlighter'}
                data-testid="ink-nb-tool-highlighter"
                onClick={() => selectTool('highlighter')}
              >
                <Icon name="highlighter" size={14} />
              </button>
              <button
                type="button"
                className={`notes-btn small${tool === 'stroke_eraser' ? ' active' : ''}`}
                title="Stroke eraser (erases whole strokes)"
                aria-label="Stroke eraser"
                aria-pressed={tool === 'stroke_eraser'}
                data-testid="ink-nb-tool-stroke-eraser"
                onClick={() => selectTool('stroke_eraser')}
              >
                <Icon name="eraser" size={14} />
              </button>
              <button
                type="button"
                className={`notes-btn small${tool === 'partial_eraser' ? ' active' : ''}`}
                title="Partial eraser (splits strokes)"
                aria-label="Partial eraser"
                aria-pressed={tool === 'partial_eraser'}
                data-testid="ink-nb-tool-partial-eraser"
                onClick={() => selectTool('partial_eraser')}
              >
                <Icon name="scissors" size={14} />
              </button>
              <button
                type="button"
                className={`notes-btn small${tool === 'lasso' ? ' active' : ''}`}
                title="Lasso select (move, resize, recolor, delete)"
                aria-label="Lasso select"
                aria-pressed={tool === 'lasso'}
                data-testid="ink-nb-tool-lasso"
                onClick={() => selectTool('lasso')}
              >
                <Icon name="lasso" size={14} />
              </button>
            </div>

            {showPaletteControls && (
              <div className="ink-nb-tool-group ink-nb-palette-group">
                <div className="ink-nb-swatches" role="group" aria-label="Color palette">
                  {activeColorPalette.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`ink-nb-swatch${activeColor.toLowerCase() === c.hex.toLowerCase() ? ' active' : ''}`}
                      style={{ backgroundColor: c.hex }}
                      title={c.label}
                      aria-label={c.label}
                      aria-pressed={activeColor.toLowerCase() === c.hex.toLowerCase()}
                      onClick={() => setActiveColor(c.hex)}
                    />
                  ))}
                  <label className="ink-nb-custom-color" title="Custom color">
                    <input
                      type="color"
                      aria-label="Custom ink color"
                      value={activeColor}
                      onChange={(e) => setActiveColor(e.target.value)}
                    />
                  </label>
                </div>
                <div className="ink-nb-widths" role="group" aria-label="Stroke width presets">
                  {WIDTH_PRESET_KEYS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`notes-btn small ink-nb-width-btn${activePreset === preset ? ' active' : ''}`}
                      title={`${preset} (${activePresetsMap[preset]} pt)`}
                      aria-pressed={activePreset === preset}
                      onClick={() => setActivePreset(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="ink-nb-tool-group">
              <button
                type="button"
                className="notes-btn small icon-only"
                title="Undo (Ctrl/Cmd+Z)"
                aria-label="Undo"
                data-testid="ink-nb-undo"
                disabled={!undoRedoState.canUndo}
                onClick={handleUndo}
              >
                <Icon name="undo" size={14} />
              </button>
              <button
                type="button"
                className="notes-btn small icon-only"
                title="Redo (Ctrl/Cmd+Shift+Z)"
                aria-label="Redo"
                data-testid="ink-nb-redo"
                disabled={!undoRedoState.canRedo}
                onClick={handleRedo}
              >
                <Icon name="redo" size={14} />
              </button>
              <button
                type="button"
                className={`notes-btn small${!touchDraw ? ' active' : ''}`}
                title={
                  touchDraw
                    ? 'Touch draw enabled (finger draws; switch to Hand for links)'
                    : 'Palm rejection on (Pencil writes; finger scrolls & taps PDF links)'
                }
                aria-pressed={!touchDraw}
                data-testid="ink-nb-palm-toggle"
                onClick={() => setTouchDraw((v) => !v)}
              >
                {touchDraw ? 'Touch draw' : 'Pencil only'}
              </button>
            </div>
          </>
        ) : (
          /* Phone compact toggle for optional drawing */
          <div className="ink-nb-tool-group">
            <button
              type="button"
              className={`notes-btn small${phoneDrawBarOpen ? ' active' : ''}`}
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
              <Icon name="pen-tool" size={13} />
              <span>{phoneDrawBarOpen ? 'Done' : 'Draw'}</span>
            </button>
          </div>
        )}

        {/* Right side: Export + Save Status */}
        <div className="ink-nb-tool-group ink-nb-tool-group--right">
          <button
            type="button"
            className="notes-btn small"
            title="Export flattened PDF or PNG"
            data-testid="ink-nb-export-btn"
            disabled={!pdfDoc}
            onClick={openExportDialog}
          >
            <Icon name="download" size={13} />
            {isDesktop && <span>Export</span>}
          </button>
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
                : `${writtenPages.size}p saved`}
          </span>
        </div>
      </div>

      {saveError && (
        <div className="ink-nb-status-banner error" role="alert">
          <span>{saveError}</span>
          <button type="button" className="notes-btn small" onClick={() => setSaveError(null)}>
            Dismiss
          </button>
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
            onSelectPage={(p) => {
              scrollToPage(p, { fromPage: currentPage });
              if (!isDesktop) setThumbsOpen(false);
            }}
          />
        )}

        <div
          ref={scrollRef}
          className="ink-nb-viewport"
          data-testid="ink-nb-viewport"
          onScroll={handleViewportScroll}
        >
          {pdfError ? (
            <div className="ink-nb-error-state" role="alert">
              <Icon name="alert-triangle" size={20} />
              <strong>Could not load background PDF</strong>
              <span>{pdfError}</span>
            </div>
          ) : pdfLoading && !pdfDoc ? (
            <div className="ink-nb-loading-state">
              <div className="spinner">Loading PDF ({background.pageCount} pages)…</div>
            </div>
          ) : (
            <div
              className="ink-nb-pages-canvas"
              style={{
                position: 'relative',
                height: `${layout.totalHeight}px`,
                minWidth: `${Math.max(viewportSize.width, layout.maxWidthPx + PAGE_PAD_X_PX * 2)}px`,
              }}
            >
              {visiblePages.map((item) => {
                const st = pagesState.get(item.page);
                return (
                  <InkNotebookPageSurface
                    key={item.page}
                    pageNumber={item.page}
                    widthPt={item.widthPt}
                    heightPt={item.heightPt}
                    displayWidthPx={item.displayWidthPx}
                    displayHeightPx={item.displayHeightPx}
                    topPx={item.topPx}
                    pdfDoc={pdfDoc}
                    pdfCache={pdfCacheRef.current!}
                    linkCache={linkCacheRef.current}
                    strokes={st?.strokes ?? []}
                    tombstones={st?.tombstones ?? []}
                    pageInvalidError={st?.invalidError ?? null}
                    tool={tool}
                    lastInkTool={lastInkTool}
                    penColor={penColor}
                    penWidthPt={penWidthPt}
                    highlighterColor={highlighterColor}
                    highlighterWidthPt={highlighterWidthPt}
                    touchDraw={touchDraw}
                    onPenDetected={handlePenDetected}
                    onCommitPageMutation={handleCommitPageMutation}
                    onFollowInternalLink={(target, from) =>
                      scrollToPage(target, { fromPage: from })
                    }
                    onRequestExternalLink={(url) => setPendingExternalUrl(url)}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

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
              {activeColorPalette.slice(0, 4).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`ink-nb-swatch tiny${activeColor.toLowerCase() === c.hex.toLowerCase() ? ' active' : ''}`}
                  style={{ backgroundColor: c.hex }}
                  aria-label={c.label}
                  onClick={() => setActiveColor(c.hex)}
                />
              ))}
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
                    <option value="current">Current page (Page {currentPage})</option>
                    <option value="written">
                      Written pages only ({writtenPages.size}{' '}
                      {writtenPages.size === 1 ? 'page' : 'pages'})
                    </option>
                    <option value="range">Custom page range…</option>
                    {exportFormat === 'pdf' && (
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
