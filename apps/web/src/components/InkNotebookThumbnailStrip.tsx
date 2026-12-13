import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  pageSizeForNotebookPage,
  type InkNotebookPageDate,
  type InkNotebookPdfBackground,
} from '@pocketagent/protocol';
import {
  PdfCanvasLruCache,
  pdfRenderCacheKey,
  type PdfDocumentProxy,
} from '../notes/pdf-loader.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Virtualized lazy-rendered page
 * thumbnail strip for navigating 500+ page planners smoothly without rendering
 * off-screen pages.
 */

const THUMB_WIDTH_PX = 104;
const THUMB_ITEM_GAP_PX = 10;
const THUMB_LABEL_H_PX = 20;

export interface InkNotebookThumbnailStripProps {
  background: InkNotebookPdfBackground;
  pdfDoc: PdfDocumentProxy | null;
  currentPage: number;
  writtenPages: ReadonlySet<number>;
  inkedOnly?: boolean;
  pageDates?: Readonly<Record<string, InkNotebookPageDate>>;
  onToggleInkedOnly?: () => void;
  onSelectPage: (page: number) => void;
}

const ThumbnailItem = memo(function ThumbnailItem({
  pageNumber,
  thumbWidthPx,
  thumbHeightPx,
  topPx,
  isCurrent,
  hasInk,
  dateBadge,
  pdfDoc,
  thumbCache,
  onSelect,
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
  onSelect: (page: number) => void;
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
    <button
      type="button"
      className={`ink-nb-thumb-item${isCurrent ? ' active' : ''}`}
      data-thumb-page={pageNumber}
      aria-current={isCurrent ? 'page' : undefined}
      onClick={() => onSelect(pageNumber)}
      style={{
        position: 'absolute',
        top: `${topPx}px`,
        left: '8px',
        right: '8px',
        height: `${thumbHeightPx + THUMB_LABEL_H_PX}px`,
      }}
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
      <span className="ink-nb-thumb-label">
        {pageNumber}
        {dateBadge ? ` · ${dateBadge}` : ''}
      </span>
    </button>
  );
});

export function InkNotebookThumbnailStrip({
  background,
  pdfDoc,
  currentPage,
  writtenPages,
  inkedOnly = false,
  pageDates,
  onToggleInkedOnly,
  onSelectPage,
}: InkNotebookThumbnailStripProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const thumbCacheRef = useRef<PdfCanvasLruCache | null>(null);
  if (!thumbCacheRef.current) {
    thumbCacheRef.current = new PdfCanvasLruCache({ maxEntries: 48, maxPixels: 6_000_000 });
  }

  useEffect(() => {
    const cache = thumbCacheRef.current;
    return () => cache?.clear();
  }, [pdfDoc]);

  const layout = useMemo(() => {
    const items: Array<{ page: number; top: number; height: number; thumbH: number; dateBadge: string | null }> = [];
    let y = 8;
    for (let p = 1; p <= background.pageCount; p++) {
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
  }, [background, inkedOnly, writtenPages, pageDates]);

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
  }, []);

  // Keep active thumbnail scrolled gently into view when jumping via PDF link.
  useEffect(() => {
    const el = scrollRef.current;
    const item = layout.items.find((it) => it.page === currentPage);
    if (!el || !item) return;
    const itemBottom = item.top + item.height;
    if (item.top < el.scrollTop + 12 || itemBottom > el.scrollTop + el.clientHeight - 12) {
      el.scrollTop = Math.max(0, item.top - el.clientHeight / 3);
    }
  }, [currentPage, layout]);

  const overscan = 240;
  const visible = useMemo(() => {
    const minY = scrollTop - overscan;
    const maxY = scrollTop + viewportH + overscan;
    // Binary search for first visible index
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
      {onToggleInkedOnly && (
        <div className="ink-nb-thumb-filter">
          <button
            type="button"
            className={`notes-btn small${inkedOnly ? ' active' : ''}`}
            data-testid="ink-nb-inked-only-toggle"
            aria-pressed={inkedOnly}
            onClick={onToggleInkedOnly}
          >
            Inked only ({writtenPages.size})
          </button>
        </div>
      )}
      {inkedOnly && layout.items.length === 0 ? (
        <div className="ink-nb-thumb-empty">No inked pages yet.</div>
      ) : (
        <div style={{ position: 'relative', height: `${layout.totalHeight}px` }}>
          {visible.map((item) => (
            <ThumbnailItem
              key={item.page}
              pageNumber={item.page}
              thumbWidthPx={THUMB_WIDTH_PX}
              thumbHeightPx={item.thumbH}
              topPx={item.top}
              isCurrent={item.page === currentPage}
              hasInk={writtenPages.has(item.page)}
              dateBadge={item.dateBadge}
              pdfDoc={pdfDoc}
              thumbCache={thumbCacheRef.current!}
              onSelect={onSelectPage}
            />
          ))}
        </div>
      )}
    </aside>
  );
}
