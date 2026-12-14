import { memo, useEffect, useMemo, useRef, useState } from 'react';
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
import {
  PdfCanvasLruCache,
  pdfRenderCacheKey,
  type PdfDocumentProxy,
} from '../notes/pdf-loader.js';
import { renderTemplateDrawOpsToCanvas } from '../notes/template-renderer.js';

/**
 * PA-296 / PA-300: Virtualized lazy-rendered page thumbnail strip supporting:
 * - PDF-backed notebooks (lazy pdf.js thumbnails, Inked only filter)
 * - Generated planner notebooks (active year + 12 months + written date pages)
 * - Blank/paper notebooks (vector thumbnails + add/duplicate/reorder/delete/template controls)
 */

const THUMB_WIDTH_PX = 104;
const THUMB_ITEM_GAP_PX = 10;
const THUMB_LABEL_H_PX = 22;
const PAPER_ACTIONS_H_PX = 24;

export interface InkNotebookThumbnailStripProps {
  background: InkNotebookBackground;
  pdfDoc: PdfDocumentProxy | null;
  currentPage: number;
  writtenPages: ReadonlySet<number>;
  /** PA-300: Set of written non-numeric pageKeys (planner date keys or paper page IDs). */
  writtenPageKeys?: ReadonlySet<string>;
  /** PA-300: Active planner dateKey (for `kind === 'planner'`). */
  currentDateKey?: string;
  inkedOnly?: boolean;
  pageDates?: Readonly<Record<string, InkNotebookPageDate>>;
  onToggleInkedOnly?: () => void;
  onSelectPage: (page: number) => void;
  onSelectDateKey?: (dateKey: string) => void;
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

const PdfThumbnailItem = memo(function PdfThumbnailItem({
  pageNumber,
  thumbWidthPx,
  thumbHeightPx,
  topPx,
  isCurrent,
  hasInk,
  dateBadge,
  pdfDoc,
  thumbCache,
  canHide,
  busy,
  onSelect,
  onHide,
}: {
  pageNumber: number;
  thumbWidthPx: number;
  thumbHeightPx: number;
  topPx: number;
  isCurrent: boolean;
  hasInk: boolean;
  dateBadge?: string | null;
  pdfDoc: PdfDocumentProxy | null;
  thumbCache: PdfCanvasLruCache;
  canHide: boolean;
  busy: boolean;
  onSelect: (page: number) => void;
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
      <div className="ink-nb-thumb-footer">
        <span className="ink-nb-thumb-label">
          {pageNumber}
          {dateBadge ? ` · ${dateBadge}` : ''}
        </span>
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

export function InkNotebookThumbnailStrip({
  background,
  pdfDoc,
  currentPage,
  writtenPages,
  writtenPageKeys,
  currentDateKey,
  inkedOnly = false,
  pageDates,
  onToggleInkedOnly,
  onSelectPage,
  onSelectDateKey,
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
  const thumbCacheRef = useRef<PdfCanvasLruCache | null>(null);
  if (!thumbCacheRef.current) {
    thumbCacheRef.current = new PdfCanvasLruCache({ maxEntries: 48, maxPixels: 6_000_000 });
  }
  const [dragPageId, setDragPageId] = useState<string | null>(null);

  useEffect(() => {
    const cache = thumbCacheRef.current;
    return () => cache?.clear();
  }, [pdfDoc]);

  // -------------------------------------------------------------------------
  // Generated planner thumbnail strip: Year + 12 Months + Written date keys
  if (background.kind === 'planner') {
    const activeYear =
      currentDateKey && /^\d{4}/.test(currentDateKey)
        ? Number(currentDateKey.slice(0, 4))
        : background.startYear;
    const [wPt, hPt] = background.defaultSize;
    const thumbH = Math.max(48, Math.min(120, Math.round((hPt / Math.max(1, wPt)) * THUMB_WIDTH_PX)));

    const plannerKeys: string[] = inkedOnly
      ? [...(writtenPageKeys ?? [])].sort()
      : [
          String(activeYear),
          ...Array.from({ length: 12 }, (_, i) => `${activeYear}-${String(i + 1).padStart(2, '0')}`),
          ...[...(writtenPageKeys ?? [])]
            .filter((k) => k !== String(activeYear) && !/^\d{4}-\d{2}$/.test(k))
            .sort(),
        ];

    return (
      <aside className="ink-nb-thumb-strip" aria-label="Planner pages">
        {onToggleInkedOnly && (
          <div className="ink-nb-thumb-filter">
            <button
              type="button"
              className={`notes-btn small${inkedOnly ? ' active' : ''}`}
              data-testid="ink-nb-inked-only-toggle"
              aria-pressed={inkedOnly}
              onClick={onToggleInkedOnly}
            >
              Written ({writtenPageKeys?.size ?? 0})
            </button>
          </div>
        )}
        {plannerKeys.length === 0 ? (
          <div className="ink-nb-thumb-empty">No written pages yet.</div>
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
              const isCurrent = currentDateKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  className={`ink-nb-thumb-item static${isCurrent ? ' active' : ''}`}
                  data-thumb-date-key={key}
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
                  <span className="ink-nb-thumb-label">{key}</span>
                </button>
              );
            })}
          </div>
        )}
      </aside>
    );
  }

  // -------------------------------------------------------------------------
  // Blank / Paper notebook thumbnail strip with add / duplicate / reorder / delete
  if (background.kind === 'paper') {
    const pages = background.pages;
    const displayed = inkedOnly
      ? pages.map((entry, idx) => ({ entry, pageNumber: idx + 1 })).filter((it) => writtenPageKeys?.has(it.entry.id))
      : pages.map((entry, idx) => ({ entry, pageNumber: idx + 1 }));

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
      <aside className="ink-nb-thumb-strip" aria-label="Paper pages" data-testid="ink-nb-paper-thumbs">
        <div className="ink-nb-thumb-filter">
          {onAddPaperPage && (
            <button
              type="button"
              className="notes-btn small primary"
              disabled={paperBusy}
              data-testid="ink-nb-thumb-add-page"
              onClick={() => onAddPaperPage(pages[currentPage - 1]?.id)}
            >
              + Page
            </button>
          )}
          {onToggleInkedOnly && (
            <button
              type="button"
              className={`notes-btn small${inkedOnly ? ' active' : ''}`}
              data-testid="ink-nb-inked-only-toggle"
              aria-pressed={inkedOnly}
              onClick={onToggleInkedOnly}
            >
              Inked ({writtenPageKeys?.size ?? 0})
            </button>
          )}
        </div>
        {displayed.length === 0 ? (
          <div className="ink-nb-thumb-empty">No inked pages yet.</div>
        ) : (
          <div className="ink-nb-thumb-list">
            {displayed.map(({ entry, pageNumber }) => {
              const [wPt, hPt] = pageSizeForNotebookPage(background, entry.id);
              const tpl = paperTemplateForNotebookPage(background, entry.id);
              const thumbH = Math.max(48, Math.min(144, Math.round((hPt / Math.max(1, wPt)) * THUMB_WIDTH_PX)));
              const spec = generatePaperPageSpec({ template: tpl, widthPt: wPt, heightPt: hPt });
              const hasInk = Boolean(writtenPageKeys?.has(entry.id));
              const isCurrent = pageNumber === currentPage;

              return (
                <div
                  key={entry.id}
                  className={`ink-nb-paper-thumb-card${isCurrent ? ' active' : ''}`}
                  data-paper-page-id={entry.id}
                  data-thumb-page={pageNumber}
                  data-paper-template={tpl}
                  draggable={!paperBusy && !inkedOnly && pages.length > 1}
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
                    className={`ink-nb-thumb-item static${isCurrent ? ' active' : ''}`}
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
                    <span className="ink-nb-thumb-label">
                      {pageNumber} · {tpl}
                    </span>
                  </button>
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
      </aside>
    );
  }

  // -------------------------------------------------------------------------
  // PDF-backed notebook thumbnail strip (supports non-destructive view-only hide/restore)
  return (
    <PdfThumbnailStripBody
      scrollRef={scrollRef}
      thumbCache={thumbCacheRef.current!}
      background={background}
      pdfDoc={pdfDoc}
      currentPage={currentPage}
      writtenPages={writtenPages}
      inkedOnly={inkedOnly}
      pageDates={pageDates}
      busy={pdfBusy}
      onToggleInkedOnly={onToggleInkedOnly}
      onSelectPage={onSelectPage}
      onHidePdfPage={onHidePdfPage}
      onRestorePdfPage={onRestorePdfPage}
      onRestoreAllPdfPages={onRestoreAllPdfPages}
    />
  );
}

function PdfThumbnailStripBody({
  scrollRef,
  thumbCache,
  background,
  pdfDoc,
  currentPage,
  writtenPages,
  inkedOnly,
  pageDates,
  busy,
  onToggleInkedOnly,
  onSelectPage,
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
  inkedOnly: boolean;
  pageDates?: Readonly<Record<string, InkNotebookPageDate>>;
  busy: boolean;
  onToggleInkedOnly?: () => void;
  onSelectPage: (page: number) => void;
  onHidePdfPage?: (page: number) => void;
  onRestorePdfPage?: (page: number) => void;
  onRestoreAllPdfPages?: () => void;
}): JSX.Element {
  const [hiddenOpen, setHiddenOpen] = useState(false);

  const hiddenPages = useMemo(
    () => normalizeHiddenPdfPages(background.hiddenPages, background.pageCount),
    [background.hiddenPages, background.pageCount],
  );
  const hiddenSet = useMemo(() => new Set(hiddenPages), [hiddenPages]);
  const visibleTotalCount = Math.max(0, background.pageCount - hiddenSet.size);
  const visibleWrittenCount = useMemo(() => {
    let n = 0;
    for (const p of writtenPages) {
      if (!hiddenSet.has(p)) n += 1;
    }
    return n;
  }, [writtenPages, hiddenSet]);

  useEffect(() => {
    if (hiddenPages.length === 0) setHiddenOpen(false);
  }, [hiddenPages.length]);

  const layout = useMemo(() => {
    const items: Array<{ page: number; top: number; height: number; thumbH: number; dateBadge: string | null }> = [];
    let y = 8;
    for (let p = 1; p <= background.pageCount; p++) {
      if (hiddenSet.has(p)) continue;
      if (inkedOnly && !writtenPages.has(p)) continue;
      const [wPt, hPt] = pageSizeForNotebookPage(background, p);
      const thumbH = Math.max(48, Math.min(156, Math.round((hPt / Math.max(1, wPt)) * THUMB_WIDTH_PX)));
      const itemH = thumbH + THUMB_LABEL_H_PX;
      const pd = pageDates?.[String(p)];
      const dateBadge = pd?.date ? (pd.date.length === 10 ? pd.date.slice(5) : pd.date) : null;
      items.push({ page: p, top: y, height: itemH, thumbH, dateBadge });
      y += itemH + THUMB_ITEM_GAP_PX;
    }
    return { items, totalHeight: y + 8 };
  }, [background, hiddenSet, inkedOnly, writtenPages, pageDates]);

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

  return (
    <aside
      ref={scrollRef}
      className="ink-nb-thumb-strip"
      aria-label="Page thumbnails"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      {(onToggleInkedOnly || hiddenPages.length > 0) && (
        <div className="ink-nb-thumb-filter">
          {onToggleInkedOnly && (
            <button
              type="button"
              className={`notes-btn small${inkedOnly ? ' active' : ''}`}
              data-testid="ink-nb-inked-only-toggle"
              aria-pressed={inkedOnly}
              onClick={onToggleInkedOnly}
            >
              Inked only ({visibleWrittenCount})
            </button>
          )}
          {hiddenPages.length > 0 && (
            <button
              type="button"
              className={`notes-btn small${hiddenOpen ? ' active' : ''}`}
              data-testid="ink-nb-hidden-pages-toggle"
              aria-expanded={hiddenOpen}
              onClick={() => setHiddenOpen((v) => !v)}
            >
              Removed ({hiddenPages.length})
            </button>
          )}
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
      {inkedOnly && layout.items.length === 0 ? (
        <div className="ink-nb-thumb-empty">No inked pages yet.</div>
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
              dateBadge={item.dateBadge}
              pdfDoc={pdfDoc}
              thumbCache={thumbCache}
              canHide={visibleTotalCount > 1}
              busy={busy}
              onSelect={onSelectPage}
              onHide={onHidePdfPage}
            />
          ))}
        </div>
      )}
    </aside>
  );
}
