import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { nativeBridge } from '../native-bridge.js';
import {
  generatePaperPageSpec,
  generatePlannerPageSpec,
  normalizeHiddenPdfPages,
  pageSizeForNotebookPage,
  paperTemplateForNotebookPage,
  parsePlannerDateKey,
  type InkNotebookBackground,
  type InkNotebookPageDate,
  type InkPaperTemplate,
  type TemplateDrawOp,
} from '@pocketagent/protocol';
import { DRAG_CLICK_THRESHOLD, moveFromDrag } from '../notes/floating-panel.js';
import {
  DEFAULT_INK_PANEL_PREF,
  INK_PANEL_FLOAT_HEIGHT,
  INK_PANEL_FLOAT_WIDTH,
  INK_PANEL_MARGIN,
  INK_PANEL_WIDTH,
  clampInkPanelPosition,
  type InkPanelDockMode,
  type InkPanelPref,
  type InkPanelTab,
} from '../notes/ink-panel-pref.js';
import {
  createPdfLinkResolutionCache,
  resolvePdfDestinationToPage,
} from '../notes/pdf-links.js';
import {
  PdfCanvasLruCache,
  pdfRenderCacheKey,
  type PdfDocumentProxy,
} from '../notes/pdf-loader.js';
import { renderTemplateDrawOpsToCanvas } from '../notes/template-renderer.js';
import { Icon } from './Icon.js';

/**
 * Virtualized lazy-rendered page side panel matching NoteOutlinePanel chrome
 * (docked / floating draggable / minimized) with a Goodnotes-style 3-tab pill
 * (All pages | Flagged | Inked & PDF Outline).
 */

const THUMB_WIDTH_PX = 122;
const THUMB_ITEM_GAP_PX = 10;
const THUMB_LABEL_H_PX = 24;
const PAPER_ACTIONS_H_PX = 24;

interface PdfOutlineEntry {
  id: string;
  title: string;
  level: number;
  page: number;
}

export interface InkNotebookThumbnailStripProps {
  background: InkNotebookBackground;
  pdfDoc: PdfDocumentProxy | null;
  currentPage: number;
  writtenPages: ReadonlySet<number>;
  /** PA-300: Set of written non-numeric pageKeys (planner date keys or paper page IDs). */
  writtenPageKeys?: ReadonlySet<string>;
  /** Flagged / bookmarked page keys (`"1"`, `"p_..."`, `"2027-12-14"`). */
  flaggedPageKeys?: ReadonlySet<string>;
  /** PA-300: Active planner dateKey (for `kind === 'planner'`). */
  currentDateKey?: string;
  inkedOnly?: boolean;
  /** Active Goodnotes pill tab (`all` | `flagged` | `inked`). Defaults from `inkedOnly`. */
  activeTab?: InkPanelTab;
  onSelectTab?: (tab: InkPanelTab) => void;
  pageDates?: Readonly<Record<string, InkNotebookPageDate>>;
  onToggleInkedOnly?: () => void;
  onToggleFlagPage?: (pageKey: string) => void;
  onSelectPage: (page: number) => void;
  onSelectDateKey?: (dateKey: string) => void;
  /** Outline-style dock / floating / minimize preference. */
  panelPref?: InkPanelPref;
  onChangePanelPref?: (next: InkPanelPref) => void;
  onClose?: () => void;
  /** PDF notebook view-only page hide/restore callbacks (underlying PDF is never modified). */
  pdfBusy?: boolean;
  onHidePdfPage?: (page: number) => void;
  onRestorePdfPage?: (page: number) => void;
  onRestoreAllPdfPages?: () => void;
  /** PA-300: Paper notebook page management callbacks. */
  paperBusy?: boolean;
  onAddPaperPage?: (afterPageId?: string) => void;
  onDuplicatePaperPage?: (pageId: string) => void;
  onDeletePaperPage?: (pageId: string) => void;
  onMovePaperPage?: (pageId: string, delta: -1 | 1) => void;
  onReorderPaperPages?: (pageIds: string[]) => void;
  onChangePaperTemplate?: (pageId: string, template: InkPaperTemplate) => void;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, select, input, a, [role="button"], [data-no-drag]'));
}

const PdfThumbnailItem = memo(function PdfThumbnailItem({
  pageNumber,
  thumbWidthPx,
  thumbHeightPx,
  topPx,
  isCurrent,
  hasInk,
  isFlagged,
  dateBadge,
  pdfDoc,
  thumbCache,
  canHide,
  busy,
  onSelect,
  onToggleFlag,
  onHide,
}: {
  pageNumber: number;
  thumbWidthPx: number;
  thumbHeightPx: number;
  topPx: number;
  isCurrent: boolean;
  hasInk: boolean;
  isFlagged: boolean;
  dateBadge?: string | null;
  pdfDoc: PdfDocumentProxy | null;
  thumbCache: PdfCanvasLruCache;
  canHide: boolean;
  busy: boolean;
  onSelect: (page: number) => void;
  onToggleFlag?: (pageKey: string) => void;
  onHide?: (page: number) => void;
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!pdfDoc) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    const blit = (src: HTMLCanvasElement) => {
      canvas.width = src.width;
      canvas.height = src.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(src, 0, 0);
    };

    const cached = thumbCache.get(pageNumber, 1);
    if (cached) {
      blit(cached.canvas);
      return;
    }

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const page = await pdfDoc.getPage(pageNumber);
          if (cancelled) return;
          const baseVp = page.getViewport({ scale: 1 });
          const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
          const scale = (thumbWidthPx * dpr) / Math.max(1, baseVp.width);
          const vp = page.getViewport({ scale });
          const off = document.createElement('canvas');
          off.width = Math.max(1, Math.round(vp.width));
          off.height = Math.max(1, Math.round(vp.height));
          const ctx = off.getContext('2d');
          if (!ctx) return;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, off.width, off.height);
          const task = page.render({ canvasContext: ctx, canvas: off, viewport: vp });
          renderTask = task;
          await task.promise;
          if (cancelled) {
            off.width = 0;
            off.height = 0;
            return;
          }
          thumbCache.set({
            key: pdfRenderCacheKey(pageNumber, 1),
            pageNumber,
            renderScale: 1,
            pixelWidth: off.width,
            pixelHeight: off.height,
            canvas: off,
          });
          blit(off);
        } catch {
          // Ignore cancelled thumbnail render.
        }
      })();
    }, 40);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
    };
  }, [pdfDoc, pageNumber, thumbWidthPx, thumbCache]);

  const pageKey = String(pageNumber);

  return (
    <div
      className={`ink-nb-thumb-item ink-nb-thumb-item--pdf${isCurrent ? ' active' : ''}`}
      data-thumb-page={pageNumber}
      style={{
        position: 'absolute',
        top: `${topPx}px`,
        left: '8px',
        right: '8px',
        height: `${thumbHeightPx + THUMB_LABEL_H_PX}px`,
      }}
    >
      <button
        type="button"
        className="ink-nb-thumb-select"
        aria-label={`Go to page ${pageNumber}`}
        aria-current={isCurrent ? 'page' : undefined}
        onClick={() => onSelect(pageNumber)}
      >
        <div
          className="ink-nb-thumb-frame"
          style={{ width: `${thumbWidthPx}px`, height: `${thumbHeightPx}px` }}
        >
          <canvas ref={canvasRef} className="ink-nb-thumb-canvas" />
          {hasInk && (
            <span className="ink-nb-thumb-ink-dot" title="Page has ink strokes" aria-label="Has ink" />
          )}
        </div>
      </button>
      <div className="ink-nb-thumb-footer" style={{ width: `${thumbWidthPx}px` }}>
        <span className="ink-nb-thumb-label">
          {pageNumber}
          {dateBadge ? ` · ${dateBadge}` : ''}
        </span>
        <div className="ink-nb-thumb-footer-actions">
          {onToggleFlag && (
            <button
              type="button"
              className={`ink-nb-thumb-flag${isFlagged ? ' active' : ''}`}
              title={isFlagged ? 'Remove flag' : 'Flag page'}
              aria-label={isFlagged ? `Unflag page ${pageNumber}` : `Flag page ${pageNumber}`}
              aria-pressed={isFlagged}
              data-testid={`ink-nb-flag-page-${pageNumber}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleFlag(pageKey);
              }}
            >
              <Icon name="bookmark" size={12} />
            </button>
          )}
          {onHide && (
            <button
              type="button"
              className="ink-nb-thumb-remove"
              title="Remove page from ink view (PDF unchanged)"
              aria-label={`Remove page ${pageNumber} from view`}
              data-testid={`ink-nb-pdf-page-del-${pageNumber}`}
              disabled={busy || !canHide}
              onClick={(e) => {
                e.stopPropagation();
                onHide(pageNumber);
              }}
            >
              ×
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

const VectorThumbnailCanvas = memo(function VectorThumbnailCanvas({
  widthPt,
  heightPt,
  thumbWidthPx,
  thumbHeightPx,
  drawOps,
}: {
  widthPt: number;
  heightPt: number;
  thumbWidthPx: number;
  thumbHeightPx: number;
  drawOps: readonly TemplateDrawOp[];
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 1.5);
    const pw = Math.max(1, Math.round(thumbWidthPx * dpr));
    const ph = Math.max(1, Math.round(thumbHeightPx * dpr));
    canvas.width = pw;
    canvas.height = ph;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pw, ph);
    renderTemplateDrawOpsToCanvas(ctx, drawOps, pw / Math.max(1, widthPt), ph / Math.max(1, heightPt));
  }, [widthPt, heightPt, thumbWidthPx, thumbHeightPx, drawOps]);

  return <canvas ref={canvasRef} className="ink-nb-thumb-canvas" />;
});

/** Goodnotes-style 3-icon segmented pill: All pages | Flagged | Inked (& PDF Outline). */
function GoodnotesFilterPill({
  tab,
  flaggedCount,
  inkedCount,
  onSelect,
}: {
  tab: InkPanelTab;
  flaggedCount: number;
  inkedCount: number;
  onSelect: (next: InkPanelTab) => void;
}): JSX.Element {
  return (
    <div className="ink-nb-pill-bar">
      <div className="ink-nb-pill-segmented" role="tablist" aria-label="Page filter">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'all'}
          className={`ink-nb-pill-seg${tab === 'all' ? ' active' : ''}`}
          title="All pages"
          aria-label="All pages"
          data-testid="ink-nb-panel-tab-all"
          onClick={() => {
            if (tab !== 'all') nativeBridge.haptic('selection');
            onSelect('all');
          }}
        >
          <Icon name="dashboard" size={14} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'flagged'}
          className={`ink-nb-pill-seg${tab === 'flagged' ? ' active' : ''}`}
          title={`Flagged pages (${flaggedCount})`}
          aria-label={`Flagged pages (${flaggedCount})`}
          data-testid="ink-nb-panel-tab-flagged"
          onClick={() => {
            if (tab !== 'flagged') nativeBridge.haptic('selection');
            onSelect('flagged');
          }}
        >
          <Icon name="bookmark" size={14} />
          {flaggedCount > 0 && <span className="ink-nb-pill-badge">{flaggedCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'inked'}
          className={`ink-nb-pill-seg${tab === 'inked' ? ' active' : ''}`}
          title={`Inked pages & outline (${inkedCount})`}
          aria-label={`Inked only (${inkedCount})`}
          data-testid="ink-nb-inked-only-toggle"
          aria-pressed={tab === 'inked'}
          onClick={() => {
            nativeBridge.haptic('selection');
            onSelect(tab === 'inked' ? 'all' : 'inked');
          }}
        >
          <Icon name="outline" size={14} />
          {inkedCount > 0 && <span className="ink-nb-pill-badge">{inkedCount}</span>}
        </button>
      </div>
    </div>
  );
}

export function InkNotebookThumbnailStrip({
  background,
  pdfDoc,
  currentPage,
  writtenPages,
  writtenPageKeys,
  flaggedPageKeys,
  currentDateKey,
  inkedOnly = false,
  activeTab: activeTabProp,
  onSelectTab,
  pageDates,
  onToggleInkedOnly,
  onToggleFlagPage,
  onSelectPage,
  onSelectDateKey,
  panelPref = DEFAULT_INK_PANEL_PREF,
  onChangePanelPref,
  onClose,
  pdfBusy = false,
  onHidePdfPage,
  onRestorePdfPage,
  onRestoreAllPdfPages,
  paperBusy = false,
  onAddPaperPage,
  onDuplicatePaperPage,
  onDeletePaperPage,
  onMovePaperPage,
  onReorderPaperPages,
}: InkNotebookThumbnailStripProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const floatingRef = useRef<HTMLDivElement | null>(null);
  const thumbCacheRef = useRef<PdfCanvasLruCache | null>(null);
  if (!thumbCacheRef.current) {
    thumbCacheRef.current = new PdfCanvasLruCache({ maxEntries: 48, maxPixels: 6_000_000 });
  }
  const [dragPageId, setDragPageId] = useState<string | null>(null);
  const [isDraggingPanel, setIsDraggingPanel] = useState(false);
  const [internalTab, setInternalTab] = useState<InkPanelTab>(inkedOnly ? 'inked' : 'all');

  const activeTab: InkPanelTab = activeTabProp ?? (inkedOnly ? 'inked' : internalTab);

  const handleSelectTab = useCallback(
    (next: InkPanelTab) => {
      setInternalTab(next);
      if (onSelectTab) {
        onSelectTab(next);
      } else if (onToggleInkedOnly) {
        if ((next === 'inked') !== inkedOnly) {
          onToggleInkedOnly();
        }
      }
    },
    [onSelectTab, onToggleInkedOnly, inkedOnly],
  );

  useEffect(() => {
    const cache = thumbCacheRef.current;
    return () => cache?.clear();
  }, [pdfDoc]);

  const setMode = (mode: InkPanelDockMode) => {
    onChangePanelPref?.({ ...panelPref, mode, collapsed: false });
  };
  const setCollapsed = (collapsed: boolean) => {
    onChangePanelPref?.({ ...panelPref, collapsed });
  };

  // Draggable header handler for floating mode (mirrors NoteOutlinePanel)
  const startFloatingDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (panelPref.mode !== 'floating' || !onChangePanelPref) return;
    if (e.button !== 0 || isInteractiveTarget(e.target)) return;
    const el = floatingRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startX = rect.left;
    const startY = rect.top;
    const width = rect.width || INK_PANEL_FLOAT_WIDTH;
    const height = rect.height || (panelPref.collapsed ? 42 : INK_PANEL_FLOAT_HEIGHT);
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startClientX;
      const dy = ev.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD) return;
      if (!moved) {
        moved = true;
        setIsDraggingPanel(true);
      }
      const nextPos = moveFromDrag(
        { x: startX, y: startY },
        dx,
        dy,
        { width, height },
        {
          width: window.innerWidth,
          height: window.innerHeight,
          topInset: 48,
          margin: INK_PANEL_MARGIN,
        },
      );
      onChangePanelPref({ ...panelPref, x: nextPos.x, y: nextPos.y });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setIsDraggingPanel(false);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Clamp floating panel on window resize
  useEffect(() => {
    if (panelPref.mode !== 'floating' || !onChangePanelPref) return;
    const onResize = () => {
      const clamped = clampInkPanelPosition(panelPref, {
        width: window.innerWidth,
        height: window.innerHeight,
        topInset: 48,
        margin: INK_PANEL_MARGIN,
      });
      if (clamped.x !== panelPref.x || clamped.y !== panelPref.y) {
        onChangePanelPref(clamped);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [panelPref, onChangePanelPref]);

  const flaggedSet = flaggedPageKeys ?? new Set<string>();

  // Compute badge counts & active label for header
  const { visibleCount, flaggedCount, inkedCount, activeLabel } = useMemo(() => {
    if (background.kind === 'planner') {
      return {
        visibleCount: 13 + (writtenPageKeys?.size ?? 0),
        flaggedCount: flaggedSet.size,
        inkedCount: writtenPageKeys?.size ?? 0,
        activeLabel: currentDateKey ?? String(background.startYear),
      };
    }
    if (background.kind === 'paper') {
      const validIds = new Set(background.pages.map((p) => p.id));
      let f = 0;
      for (const k of flaggedSet) if (validIds.has(k)) f += 1;
      let w = 0;
      for (const k of writtenPageKeys ?? []) if (validIds.has(k)) w += 1;
      return {
        visibleCount: background.pages.length,
        flaggedCount: f,
        inkedCount: w,
        activeLabel: `P${currentPage}`,
      };
    }
    const hidden = new Set(normalizeHiddenPdfPages(background.hiddenPages, background.pageCount));
    let f = 0;
    for (const k of flaggedSet) {
      const n = Number(k);
      if (Number.isInteger(n) && n >= 1 && n <= background.pageCount && !hidden.has(n)) f += 1;
    }
    let w = 0;
    for (const p of writtenPages) {
      if (!hidden.has(p)) w += 1;
    }
    return {
      visibleCount: Math.max(0, background.pageCount - hidden.size),
      flaggedCount: f,
      inkedCount: w,
      activeLabel: `P${currentPage}`,
    };
  }, [background, flaggedSet, writtenPages, writtenPageKeys, currentPage, currentDateKey]);

  // Minimized pill when docked + collapsed: floats unobtrusively at top-left of notebook body
  if (panelPref.mode === 'docked' && panelPref.collapsed && onChangePanelPref) {
    return (
      <div className="ink-nb-panel-minimized-pill" data-testid="ink-nb-panel-minimized">
        <button
          type="button"
          className="notes-btn small"
          onClick={() => setCollapsed(false)}
          title="Expand Pages panel"
          aria-label="Expand Pages panel"
        >
          <Icon name="panel-left" size={13} />
          <span>Pages · {activeLabel}</span>
          {flaggedCount > 0 && <span className="ink-nb-pill-badge">{flaggedCount}</span>}
        </button>
      </div>
    );
  }

  const renderPanelHeader = () => (
    <div
      className={`notes-outline-header ink-nb-panel-header${panelPref.mode === 'floating' ? ' notes-outline-drag-handle' : ''}`}
      title={panelPref.mode === 'floating' ? 'Drag to move · double-click to collapse' : undefined}
      onPointerDown={startFloatingDrag}
      onDoubleClick={(e) => {
        if (panelPref.mode === 'floating' && !isInteractiveTarget(e.target) && onChangePanelPref) {
          setCollapsed(!panelPref.collapsed);
        }
      }}
    >
      <div className="notes-outline-title">
        {panelPref.mode === 'floating' && <Icon name="grip" size={12} className="notes-outline-grip" />}
        <strong>Pages</strong>
        {panelPref.collapsed ? (
          <span className="notes-outline-collapsed-current">· {activeLabel}</span>
        ) : (
          <span className="project-count">{visibleCount}</span>
        )}
      </div>
      <div className="notes-outline-actions">
        {onChangePanelPref && (
          <button
            type="button"
            className="notes-outline-icon-btn"
            data-testid="ink-nb-panel-minimize"
            title={panelPref.collapsed ? 'Expand panel' : 'Minimize panel'}
            aria-label={panelPref.collapsed ? 'Expand pages panel' : 'Minimize pages panel'}
            onClick={() => setCollapsed(!panelPref.collapsed)}
          >
            <Icon name={panelPref.collapsed ? 'chevron-down' : 'minimize'} size={13} />
          </button>
        )}
        {onChangePanelPref && (
          <button
            type="button"
            className="notes-outline-icon-btn"
            data-testid="ink-nb-panel-dock-toggle"
            title={panelPref.mode === 'floating' ? 'Dock panel to left' : 'Float panel over canvas'}
            aria-label={panelPref.mode === 'floating' ? 'Dock panel to left' : 'Float panel over canvas'}
            onClick={() => setMode(panelPref.mode === 'floating' ? 'docked' : 'floating')}
          >
            <Icon name={panelPref.mode === 'floating' ? 'dock-left' : 'float-window'} size={13} />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="notes-outline-icon-btn"
            data-testid="ink-nb-panel-close"
            title="Close pages panel"
            aria-label="Close pages panel"
            onClick={onClose}
          >
            <Icon name="close" size={13} />
          </button>
        )}
      </div>
    </div>
  );

  const renderPanelContent = () => {
    if (background.kind === 'planner') {
      const activeYear =
        currentDateKey && /^\d{4}/.test(currentDateKey)
          ? Number(currentDateKey.slice(0, 4))
          : background.startYear;
      const [wPt, hPt] = background.defaultSize;
      const thumbH = Math.max(48, Math.min(120, Math.round((hPt / Math.max(1, wPt)) * THUMB_WIDTH_PX)));

      const allKeys: string[] = [
        String(activeYear),
        ...Array.from({ length: 12 }, (_, i) => `${activeYear}-${String(i + 1).padStart(2, '0')}`),
        ...[...(writtenPageKeys ?? [])]
          .filter((k) => k !== String(activeYear) && !/^\d{4}-\d{2}$/.test(k))
          .sort(),
      ];
      const plannerKeys: string[] =
        activeTab === 'inked'
          ? [...(writtenPageKeys ?? [])].sort()
          : activeTab === 'flagged'
            ? [...flaggedSet].sort()
            : allKeys;

      return (
        <div className="ink-nb-panel-scroll">
          {plannerKeys.length === 0 ? (
            <div className="ink-nb-thumb-empty">
              {activeTab === 'flagged' ? 'No flagged pages yet.' : 'No written pages yet.'}
            </div>
          ) : (
            <div className="ink-nb-thumb-list">
              {plannerKeys.map((key) => {
                const parsed = parsePlannerDateKey(key, background.weekStart);
                if (!parsed) return null;
                const spec = generatePlannerPageSpec(key, {
                  template: background.template,
                  weekStart: background.weekStart,
                  widthPt: wPt,
                  heightPt: hPt,
                });
                const hasInk = Boolean(writtenPageKeys?.has(key));
                const isFlagged = flaggedSet.has(key);
                const isCurrent = currentDateKey === key;
                return (
                  <div
                    key={key}
                    className={`ink-nb-thumb-item static${isCurrent ? ' active' : ''}`}
                    data-thumb-date-key={key}
                  >
                    <button
                      type="button"
                      className="ink-nb-thumb-select"
                      aria-current={isCurrent ? 'page' : undefined}
                      onClick={() => onSelectDateKey?.(key)}
                    >
                      <div
                        className="ink-nb-thumb-frame"
                        style={{ width: `${THUMB_WIDTH_PX}px`, height: `${thumbH}px` }}
                      >
                        <VectorThumbnailCanvas
                          widthPt={wPt}
                          heightPt={hPt}
                          thumbWidthPx={THUMB_WIDTH_PX}
                          thumbHeightPx={thumbH}
                          drawOps={spec.drawOps}
                        />
                        {hasInk && (
                          <span className="ink-nb-thumb-ink-dot" title="Page has ink" aria-label="Has ink" />
                        )}
                      </div>
                    </button>
                    <div className="ink-nb-thumb-footer" style={{ width: `${THUMB_WIDTH_PX}px` }}>
                      <span className="ink-nb-thumb-label">{key}</span>
                      {onToggleFlagPage && (
                        <button
                          type="button"
                          className={`ink-nb-thumb-flag${isFlagged ? ' active' : ''}`}
                          title={isFlagged ? 'Remove flag' : 'Flag page'}
                          aria-pressed={isFlagged}
                          onClick={() => onToggleFlagPage(key)}
                        >
                          <Icon name="bookmark" size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    if (background.kind === 'paper') {
      const pages = background.pages;
      const displayed = pages
        .map((entry, idx) => ({ entry, pageNumber: idx + 1 }))
        .filter((it) => {
          if (activeTab === 'inked') return Boolean(writtenPageKeys?.has(it.entry.id));
          if (activeTab === 'flagged') return flaggedSet.has(it.entry.id);
          return true;
        });

      const handleDropOn = (targetPageId: string) => {
        if (!dragPageId || dragPageId === targetPageId || !onReorderPaperPages) return;
        const ids = pages.map((p) => p.id);
        const fromIdx = ids.indexOf(dragPageId);
        const toIdx = ids.indexOf(targetPageId);
        if (fromIdx < 0 || toIdx < 0) return;
        const next = [...ids];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved!);
        setDragPageId(null);
        onReorderPaperPages(next);
      };

      return (
        <div className="ink-nb-panel-scroll" data-testid="ink-nb-paper-thumbs">
          {onAddPaperPage && (
            <div className="ink-nb-panel-subbar">
              <button
                type="button"
                className="notes-btn small primary"
                disabled={paperBusy}
                data-testid="ink-nb-thumb-add-page"
                onClick={() => onAddPaperPage(pages[currentPage - 1]?.id)}
              >
                + Page
              </button>
            </div>
          )}
          {displayed.length === 0 ? (
            <div className="ink-nb-thumb-empty">
              {activeTab === 'flagged' ? 'No flagged pages yet.' : 'No inked pages yet.'}
            </div>
          ) : (
            <div className="ink-nb-thumb-list">
              {displayed.map(({ entry, pageNumber }) => {
                const [wPt, hPt] = pageSizeForNotebookPage(background, entry.id);
                const tpl = paperTemplateForNotebookPage(background, entry.id);
                const thumbH = Math.max(48, Math.min(144, Math.round((hPt / Math.max(1, wPt)) * THUMB_WIDTH_PX)));
                const spec = generatePaperPageSpec({ template: tpl, widthPt: wPt, heightPt: hPt });
                const hasInk = Boolean(writtenPageKeys?.has(entry.id));
                const isFlagged = flaggedSet.has(entry.id);
                const isCurrent = pageNumber === currentPage;

                return (
                  <div
                    key={entry.id}
                    className={`ink-nb-paper-thumb-card${isCurrent ? ' active' : ''}`}
                    data-paper-page-id={entry.id}
                    data-thumb-page={pageNumber}
                    data-paper-template={tpl}
                    draggable={!paperBusy && activeTab === 'all' && pages.length > 1}
                    onDragStart={() => setDragPageId(entry.id)}
                    onDragOver={(e) => {
                      if (dragPageId && dragPageId !== entry.id) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleDropOn(entry.id);
                    }}
                    onDragEnd={() => setDragPageId(null)}
                  >
                    <button
                      type="button"
                      className="ink-nb-thumb-select"
                      aria-current={isCurrent ? 'page' : undefined}
                      onClick={() => onSelectPage(pageNumber)}
                    >
                      <div
                        className="ink-nb-thumb-frame"
                        style={{ width: `${THUMB_WIDTH_PX}px`, height: `${thumbH}px` }}
                      >
                        <VectorThumbnailCanvas
                          widthPt={wPt}
                          heightPt={hPt}
                          thumbWidthPx={THUMB_WIDTH_PX}
                          thumbHeightPx={thumbH}
                          drawOps={spec.drawOps}
                        />
                        {hasInk && (
                          <span className="ink-nb-thumb-ink-dot" title="Page has ink" aria-label="Has ink" />
                        )}
                      </div>
                    </button>
                    <div className="ink-nb-thumb-footer" style={{ width: `${THUMB_WIDTH_PX}px` }}>
                      <span className="ink-nb-thumb-label">
                        {pageNumber} · {tpl}
                      </span>
                      {onToggleFlagPage && (
                        <button
                          type="button"
                          className={`ink-nb-thumb-flag${isFlagged ? ' active' : ''}`}
                          title={isFlagged ? 'Remove flag' : 'Flag page'}
                          aria-pressed={isFlagged}
                          onClick={() => onToggleFlagPage(entry.id)}
                        >
                          <Icon name="bookmark" size={12} />
                        </button>
                      )}
                    </div>
                    <div className="ink-nb-paper-thumb-actions" style={{ minHeight: `${PAPER_ACTIONS_H_PX}px` }}>
                      <button
                        type="button"
                        className="notes-btn small"
                        title="Move page up"
                        aria-label={`Move page ${pageNumber} up`}
                        data-testid={`ink-nb-page-up-${pageNumber}`}
                        disabled={paperBusy || pageNumber <= 1}
                        onClick={() => onMovePaperPage?.(entry.id, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="notes-btn small"
                        title="Move page down"
                        aria-label={`Move page ${pageNumber} down`}
                        data-testid={`ink-nb-page-down-${pageNumber}`}
                        disabled={paperBusy || pageNumber >= pages.length}
                        onClick={() => onMovePaperPage?.(entry.id, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="notes-btn small"
                        title="Duplicate page"
                        aria-label={`Duplicate page ${pageNumber}`}
                        data-testid={`ink-nb-page-dup-${pageNumber}`}
                        disabled={paperBusy}
                        onClick={() => onDuplicatePaperPage?.(entry.id)}
                      >
                        ⧉
                      </button>
                      <button
                        type="button"
                        className="notes-btn small"
                        title="Delete page"
                        aria-label={`Delete page ${pageNumber}`}
                        data-testid={`ink-nb-page-del-${pageNumber}`}
                        disabled={paperBusy || pages.length <= 1}
                        onClick={() => onDeletePaperPage?.(entry.id)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    return (
      <PdfThumbnailStripBody
        scrollRef={scrollRef}
        thumbCache={thumbCacheRef.current!}
        background={background}
        pdfDoc={pdfDoc}
        currentPage={currentPage}
        writtenPages={writtenPages}
        flaggedPageKeys={flaggedSet}
        activeTab={activeTab}
        pageDates={pageDates}
        busy={pdfBusy}
        onSelectPage={onSelectPage}
        onToggleFlagPage={onToggleFlagPage}
        onHidePdfPage={onHidePdfPage}
        onRestorePdfPage={onRestorePdfPage}
        onRestoreAllPdfPages={onRestoreAllPdfPages}
      />
    );
  };

  if (panelPref.mode === 'floating') {
    const hasPos = typeof panelPref.x === 'number' && typeof panelPref.y === 'number';
    return (
      <aside
        ref={floatingRef}
        className={`notes-outline-panel notes-outline-floating ink-nb-pages-panel ink-nb-pages-panel--floating${panelPref.collapsed ? ' is-collapsed' : ''}${isDraggingPanel ? ' is-dragging' : ''}`}
        aria-label="Page thumbnails"
        data-testid="ink-nb-pages-floating"
        style={{
          width: `${INK_PANEL_FLOAT_WIDTH}px`,
          ...(panelPref.collapsed ? {} : { height: `min(${INK_PANEL_FLOAT_HEIGHT}px, calc(100vh - 110px))` }),
          ...(hasPos
            ? { left: `${panelPref.x}px`, top: `${panelPref.y}px`, right: 'auto' }
            : { top: '86px', left: '16px', right: 'auto' }),
        }}
      >
        {renderPanelHeader()}
        {!panelPref.collapsed && (
          <>
            <GoodnotesFilterPill
              tab={activeTab}
              flaggedCount={flaggedCount}
              inkedCount={inkedCount}
              onSelect={handleSelectTab}
            />
            {renderPanelContent()}
          </>
        )}
      </aside>
    );
  }

  return (
    <aside
      className="notes-outline-panel ink-nb-pages-panel ink-nb-pages-panel--docked"
      aria-label="Page thumbnails"
      data-testid="ink-nb-pages-docked"
      style={{ width: `${INK_PANEL_WIDTH}px` }}
    >
      {renderPanelHeader()}
      <GoodnotesFilterPill
        tab={activeTab}
        flaggedCount={flaggedCount}
        inkedCount={inkedCount}
        onSelect={handleSelectTab}
      />
      {renderPanelContent()}
    </aside>
  );
}

function PdfThumbnailStripBody({
  scrollRef,
  thumbCache,
  background,
  pdfDoc,
  currentPage,
  writtenPages,
  flaggedPageKeys,
  activeTab,
  pageDates,
  busy,
  onSelectPage,
  onToggleFlagPage,
  onHidePdfPage,
  onRestorePdfPage,
  onRestoreAllPdfPages,
}: {
  scrollRef: React.MutableRefObject<HTMLDivElement | null>;
  thumbCache: PdfCanvasLruCache;
  background: Extract<InkNotebookBackground, { kind: 'pdf' }>;
  pdfDoc: PdfDocumentProxy | null;
  currentPage: number;
  writtenPages: ReadonlySet<number>;
  flaggedPageKeys: ReadonlySet<string>;
  activeTab: InkPanelTab;
  pageDates?: Readonly<Record<string, InkNotebookPageDate>>;
  busy: boolean;
  onSelectPage: (page: number) => void;
  onToggleFlagPage?: (pageKey: string) => void;
  onHidePdfPage?: (page: number) => void;
  onRestorePdfPage?: (page: number) => void;
  onRestoreAllPdfPages?: () => void;
}): JSX.Element {
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [outlineEntries, setOutlineEntries] = useState<PdfOutlineEntry[]>([]);
  const [outlineOpen, setOutlineOpen] = useState(true);

  const hiddenPages = useMemo(
    () => normalizeHiddenPdfPages(background.hiddenPages, background.pageCount),
    [background.hiddenPages, background.pageCount],
  );
  const hiddenSet = useMemo(() => new Set(hiddenPages), [hiddenPages]);
  const visibleTotalCount = Math.max(0, background.pageCount - hiddenSet.size);

  useEffect(() => {
    if (hiddenPages.length === 0) setHiddenOpen(false);
  }, [hiddenPages.length]);

  // Lazily extract embedded PDF bookmarks/outline when available
  useEffect(() => {
    if (!pdfDoc) {
      setOutlineEntries([]);
      return;
    }
    let cancelled = false;
    const cache = createPdfLinkResolutionCache();
    void (async () => {
      try {
        const rawOutline = await pdfDoc.getOutline();
        if (cancelled || !Array.isArray(rawOutline) || rawOutline.length === 0) {
          if (!cancelled) setOutlineEntries([]);
          return;
        }
        const collected: PdfOutlineEntry[] = [];
        const walk = async (items: readonly unknown[], level: number) => {
          for (const raw of items) {
            if (cancelled || collected.length >= 200) return;
            if (!raw || typeof raw !== 'object') continue;
            const node = raw as { title?: unknown; dest?: string | readonly unknown[] | null; items?: unknown[] };
            const title = typeof node.title === 'string' ? node.title.trim() : '';
            if (title && node.dest) {
              const targetPage = await resolvePdfDestinationToPage(pdfDoc, node.dest, cache);
              if (targetPage && targetPage >= 1 && targetPage <= background.pageCount) {
                collected.push({
                  id: `${collected.length}-${targetPage}`,
                  title,
                  level: Math.min(level, 3),
                  page: targetPage,
                });
              }
            }
            if (Array.isArray(node.items) && node.items.length > 0) {
              await walk(node.items, level + 1);
            }
          }
        };
        await walk(rawOutline, 0);
        if (!cancelled) setOutlineEntries(collected);
      } catch {
        if (!cancelled) setOutlineEntries([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, background.pageCount]);

  const layout = useMemo(() => {
    const items: Array<{ page: number; top: number; height: number; thumbH: number; dateBadge: string | null }> = [];
    let y = 8;
    for (let p = 1; p <= background.pageCount; p++) {
      if (hiddenSet.has(p)) continue;
      if (activeTab === 'inked' && !writtenPages.has(p)) continue;
      if (activeTab === 'flagged' && !flaggedPageKeys.has(String(p))) continue;
      const [wPt, hPt] = pageSizeForNotebookPage(background, p);
      const thumbH = Math.max(48, Math.min(168, Math.round((hPt / Math.max(1, wPt)) * THUMB_WIDTH_PX)));
      const itemH = thumbH + THUMB_LABEL_H_PX;
      const pd = pageDates?.[String(p)];
      const dateBadge = pd?.date ? (pd.date.length === 10 ? pd.date.slice(5) : pd.date) : null;
      items.push({ page: p, top: y, height: itemH, thumbH, dateBadge });
      y += itemH + THUMB_ITEM_GAP_PX;
    }
    return { items, totalHeight: y + 8 };
  }, [background, hiddenSet, activeTab, writtenPages, flaggedPageKeys, pageDates]);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateSize = () => setViewportH(el.clientHeight || 600);
    updateSize();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    const item = layout.items.find((it) => it.page === currentPage);
    if (!el || !item) return;
    const itemBottom = item.top + item.height;
    if (item.top < el.scrollTop + 12 || itemBottom > el.scrollTop + el.clientHeight - 12) {
      el.scrollTop = Math.max(0, item.top - el.clientHeight / 3);
    }
  }, [currentPage, layout, scrollRef]);

  const overscan = 240;
  const visible = useMemo(() => {
    const minY = scrollTop - overscan;
    const maxY = scrollTop + viewportH + overscan;
    const arr = layout.items;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const it = arr[mid]!;
      if (it.top + it.height < minY) lo = mid + 1;
      else hi = mid;
    }
    const out: typeof arr = [];
    for (let i = lo; i < arr.length; i++) {
      const it = arr[i]!;
      if (it.top > maxY) break;
      out.push(it);
    }
    return out;
  }, [layout, scrollTop, viewportH]);

  const visibleOutline = useMemo(
    () => outlineEntries.filter((entry) => !hiddenSet.has(entry.page)),
    [outlineEntries, hiddenSet],
  );

  return (
    <div
      ref={scrollRef}
      className="ink-nb-panel-scroll"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      {hiddenPages.length > 0 && (
        <div className="ink-nb-panel-subbar">
          <button
            type="button"
            className={`notes-btn small${hiddenOpen ? ' active' : ''}`}
            data-testid="ink-nb-hidden-pages-toggle"
            aria-expanded={hiddenOpen}
            onClick={() => setHiddenOpen((v) => !v)}
          >
            Removed ({hiddenPages.length})
          </button>
        </div>
      )}
      {hiddenOpen && hiddenPages.length > 0 && (
        <div className="ink-nb-hidden-panel" data-testid="ink-nb-hidden-pages-panel">
          <div className="ink-nb-hidden-panel-head">
            <span>Removed from view</span>
            {onRestoreAllPdfPages && (
              <button
                type="button"
                className="notes-btn small"
                data-testid="ink-nb-restore-all-pages"
                disabled={busy}
                onClick={onRestoreAllPdfPages}
              >
                Restore all
              </button>
            )}
          </div>
          <div className="ink-nb-hidden-list">
            {hiddenPages.map((p) => (
              <div key={p} className="ink-nb-hidden-row">
                <span>Page {p}</span>
                {onRestorePdfPage && (
                  <button
                    type="button"
                    className="notes-btn small"
                    data-testid={`ink-nb-restore-page-${p}`}
                    disabled={busy}
                    onClick={() => onRestorePdfPage(p)}
                  >
                    Restore
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {activeTab === 'inked' && visibleOutline.length > 0 && (
        <div className="ink-nb-pdf-outline" data-testid="ink-nb-pdf-outline">
          <button
            type="button"
            className="ink-nb-pdf-outline-toggle"
            aria-expanded={outlineOpen}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <Icon name={outlineOpen ? 'chevron-down' : 'chevron-right'} size={12} />
            <span>PDF Outline ({visibleOutline.length})</span>
          </button>
          {outlineOpen && (
            <ul className="ink-nb-pdf-outline-list">
              {visibleOutline.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    className={`ink-nb-pdf-outline-item${entry.page === currentPage ? ' active' : ''}`}
                    style={{ paddingLeft: `${8 + entry.level * 10}px` }}
                    title={`${entry.title} (Page ${entry.page})`}
                    onClick={() => onSelectPage(entry.page)}
                  >
                    <span className="ink-nb-pdf-outline-title">{entry.title}</span>
                    <span className="ink-nb-pdf-outline-page">{entry.page}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {layout.items.length === 0 ? (
        <div className="ink-nb-thumb-empty">
          {activeTab === 'flagged'
            ? 'No flagged pages yet.'
            : activeTab === 'inked'
              ? 'No inked pages yet.'
              : 'No visible pages.'}
        </div>
      ) : (
        <div style={{ position: 'relative', height: `${layout.totalHeight}px` }}>
          {visible.map((item) => (
            <PdfThumbnailItem
              key={item.page}
              pageNumber={item.page}
              thumbWidthPx={THUMB_WIDTH_PX}
              thumbHeightPx={item.thumbH}
              topPx={item.top}
              isCurrent={item.page === currentPage}
              hasInk={writtenPages.has(item.page)}
              isFlagged={flaggedPageKeys.has(String(item.page))}
              dateBadge={item.dateBadge}
              pdfDoc={pdfDoc}
              thumbCache={thumbCache}
              canHide={visibleTotalCount > 1}
              busy={busy}
              onSelect={onSelectPage}
              onToggleFlag={onToggleFlagPage}
              onHide={onHidePdfPage}
            />
          ))}
        </div>
      )}
    </div>
  );
}
