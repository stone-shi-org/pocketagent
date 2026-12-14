/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Lazy `pdfjs-dist` loader + bounded
 * LRU rendered-canvas cache for smooth 500-page planner scrolling on iPad.
 *
 * - Uses `pdfjs-dist/legacy/build/pdf.mjs` + self-hosted `/pdfjs-assets/pdf.worker.min.mjs`
 *   so iPadOS Safari and strict `APP_CSP` (`script-src 'self'`, no CDN, no blob
 *   workers, no wasm-unsafe-eval) both work reliably.
 * - Evicted canvases are shrunk to 0x0 immediately so iOS Safari releases GPU
 *   backing-store memory without waiting for GC.
 */

import type * as PdfJsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

export type PdfJsModule = typeof PdfJsLib;
export type PdfDocumentProxy = Awaited<ReturnType<PdfJsModule['getDocument']>['promise']>;
export type PdfPageProxy = Awaited<ReturnType<PdfDocumentProxy['getPage']>>;

let pdfJsPromise: Promise<PdfJsModule> | null = null;

export async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    // Load the pre-minified self-hosted ES module from `/pdfjs-assets/pdf.min.mjs`
    // (served by `pdfjsAssetsPlugin()` in dev and `@fastify/static` in prod).
    // Avoiding Rollup re-parsing pdf.js keeps production builds fast & low-memory
    // while staying strictly same-origin `'self'` under `APP_CSP`.
    const moduleUrl = '/pdfjs-assets/pdf.min.mjs';
    pdfJsPromise = (import(/* @vite-ignore */ moduleUrl) as Promise<PdfJsModule>).then((mod) => {
      if (typeof window !== 'undefined' && mod.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/pdfjs-assets/pdf.worker.min.mjs';
      }
      return mod;
    });
  }
  return pdfJsPromise;
}

/**
 * Fetches a vault PDF once over authenticated same-origin HTTP and opens it in
 * pdf.js's web worker. Returns both the `PDFDocumentProxy` and a retained copy
 * of the raw PDF bytes (for fast vector PDF export without re-fetching).
 */
export async function loadVaultPdfDocument(
  downloadUrl: string,
  signal?: AbortSignal,
): Promise<{ pdfDoc: PdfDocumentProxy; rawBytes: Uint8Array }> {
  const res = await fetch(downloadUrl, {
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error(`Could not load background PDF (HTTP ${res.status}).`);
  }
  const arrayBuffer = await res.arrayBuffer();
  const rawBytes = new Uint8Array(arrayBuffer);
  // Hand pdf.js a cloned copy because its worker transfers/detaches the underlying ArrayBuffer.
  const workerCopy = rawBytes.slice();

  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: workerCopy,
    cMapUrl: '/pdfjs-assets/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs-assets/standard_fonts/',
    useWasm: false,
    stopAtErrors: false,
  });

  if (signal) {
    const onAbort = () => {
      void loadingTask.destroy().catch(() => undefined);
    };
    if (signal.aborted) {
      onAbort();
      throw new DOMException('Aborted', 'AbortError');
    }
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const pdfDoc = await loadingTask.promise;
      return { pdfDoc, rawBytes };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  const pdfDoc = await loadingTask.promise;
  return { pdfDoc, rawBytes };
}

/** Releases pdf.js worker and document resources across pdfjs-dist versions. */
export async function destroyPdfDocument(doc: PdfDocumentProxy): Promise<void> {
  try {
    const task = (doc as unknown as { loadingTask?: { destroy?: () => Promise<void> } }).loadingTask;
    if (task && typeof task.destroy === 'function') {
      await task.destroy();
      return;
    }
    const maybeDestroy = (doc as unknown as { destroy?: () => Promise<void> }).destroy;
    if (typeof maybeDestroy === 'function') {
      await maybeDestroy.call(doc);
      return;
    }
    await doc.cleanup();
  } catch {
    // Ignore teardown errors during unmount / abort.
  }
}

// ---------------------------------------------------------------------------
// Bounded LRU Rendered Page Cache (reclaims canvas memory on eviction)

export interface CachedRenderedPage {
  key: string;
  pageNumber: number;
  renderScale: number;
  pixelWidth: number;
  pixelHeight: number;
  canvas: HTMLCanvasElement;
}

/**
 * Quantizes render scale into discrete 0.25 buckets so smooth pinch/wheel zoom
 * reuses cached bitmaps and avoids thrashing pdf.js renders.
 */
export function quantizePdfRenderScale(scale: number): number {
  const clamped = Math.max(0.25, Math.min(4, Number.isFinite(scale) ? scale : 1));
  return Math.round(clamped * 4) / 4;
}

export function pdfRenderCacheKey(pageNumber: number, renderScale: number): string {
  return `${pageNumber}@${renderScale.toFixed(2)}`;
}

/**
 * Bounded LRU cache for rendered PDF page canvases, capped by BOTH max entry
 * count and total backing-store pixels (e.g. 12 pages / 48 megapixels).
 * Evicting a canvas zeros its `width`/`height` so iPadOS Safari immediately
 * frees GPU memory.
 */
export class PdfCanvasLruCache {
  private readonly maxEntries: number;
  private readonly maxPixels: number;
  private readonly map = new Map<string, CachedRenderedPage>();
  private totalPixels = 0;

  constructor(opts?: { maxEntries?: number; maxPixels?: number }) {
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 12);
    this.maxPixels = Math.max(1_000_000, opts?.maxPixels ?? 48_000_000);
  }

  get size(): number {
    return this.map.size;
  }

  get currentPixels(): number {
    return this.totalPixels;
  }

  get(pageNumber: number, renderScale: number): CachedRenderedPage | null {
    const key = pdfRenderCacheKey(pageNumber, renderScale);
    const entry = this.map.get(key);
    if (!entry) return null;
    // Touch LRU order
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  /**
   * Returns any cached render for `pageNumber` (preferring the closest scale)
   * so zooming can immediately display a scaled preview while the sharper render runs.
   */
  getBestForPage(pageNumber: number, targetScale: number): CachedRenderedPage | null {
    const exact = this.get(pageNumber, targetScale);
    if (exact) return exact;
    let best: CachedRenderedPage | null = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const entry of this.map.values()) {
      if (entry.pageNumber !== pageNumber) continue;
      const diff = Math.abs(entry.renderScale - targetScale);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = entry;
      }
    }
    return best;
  }

  set(entry: CachedRenderedPage): void {
    const existing = this.map.get(entry.key);
    if (existing) {
      this.releaseEntry(existing);
      this.map.delete(entry.key);
    }
    this.map.set(entry.key, entry);
    this.totalPixels += entry.pixelWidth * entry.pixelHeight;
    this.evictIfNeeded();
  }

  clear(): void {
    for (const entry of this.map.values()) {
      this.releaseEntry(entry);
    }
    this.map.clear();
    this.totalPixels = 0;
  }

  private evictIfNeeded(): void {
    while (
      this.map.size > this.maxEntries ||
      (this.totalPixels > this.maxPixels && this.map.size > 1)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) this.releaseEntry(oldest);
    }
  }

  private releaseEntry(entry: CachedRenderedPage): void {
    this.totalPixels = Math.max(0, this.totalPixels - entry.pixelWidth * entry.pixelHeight);
    try {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    } catch {
      // Ignore synthetic canvas mocks in tests.
    }
  }
}
