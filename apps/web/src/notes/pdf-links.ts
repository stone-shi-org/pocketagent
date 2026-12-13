/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): PDF link annotation extraction,
 * destination resolution (memoized for planners with 400+ links per page and
 * 8,000+ internal destinations), URL scheme validation, and geometric hit-testing
 * in top-left page points (pt).
 */

export interface PdfLinkRectPt {
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
}

export type PdfPageLink =
  | {
      id: string;
      kind: 'internal';
      rect: PdfLinkRectPt;
      /** 1-based target page number. */
      targetPage: number;
    }
  | {
      id: string;
      kind: 'external';
      rect: PdfLinkRectPt;
      url: string;
    };

/** Minimal pdf.js annotation shape needed for link extraction (decoupled for unit tests). */
export interface PdfRawLinkAnnotation {
  id?: string;
  subtype?: string;
  rect?: readonly number[];
  url?: string | null;
  unsafeUrl?: string | null;
  dest?: string | readonly unknown[] | null;
  action?: string | null;
}

/** Minimal pdf.js viewport interface for transforming PDF user-space rects to top-left pt. */
export interface PdfViewportLike {
  width: number;
  height: number;
  convertToViewportPoint?: (x: number, y: number) => number[];
  convertToViewportRectangle?: (rect: readonly number[]) => number[];
}

/** Minimal pdf.js document interface for destination resolution. */
export interface PdfDocLinkResolverLike {
  numPages: number;
  getDestination: (id: string) => Promise<unknown[] | null>;
  getPageIndex: (ref: { num: number; gen: number }) => Promise<number>;
}

/** Minimal pdf.js page interface for reading link annotations. */
export interface PdfPageLinkSourceLike {
  getViewport: (params: { scale: number }) => PdfViewportLike;
  getAnnotations: (params?: { intent?: string }) => Promise<unknown[]>;
}

/**
 * Per-document memoization cache so resolving 400+ links on a year-calendar page
 * (and 8,000+ links across a 506-page planner) avoids redundant worker round-trips.
 */
export interface PdfLinkResolutionCache {
  namedDestToPage: Map<string, number | null>;
  refKeyToPage: Map<string, number | null>;
  pageLinks: Map<number, PdfPageLink[]>;
}

export function createPdfLinkResolutionCache(): PdfLinkResolutionCache {
  return {
    namedDestToPage: new Map(),
    refKeyToPage: new Map(),
    pageLinks: new Map(),
  };
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Validates an external link URI strictly, allowing only `http:`, `https:`, and
 * `mailto:` (blocking `javascript:`, `data:`, `file:`, `vbscript:`, etc.).
 */
export function sanitizeExternalPdfUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isPageRefObject(val: unknown): val is { num: number; gen: number } {
  if (!val || typeof val !== 'object') return false;
  const rec = val as { num?: unknown; gen?: unknown };
  return typeof rec.num === 'number' && typeof rec.gen === 'number';
}

/**
 * Resolves a pdf.js explicit or named destination to a 1-based page number,
 * using `cache` to memoize both named destinations and indirect page refs.
 */
export async function resolvePdfDestinationToPage(
  pdfDoc: PdfDocLinkResolverLike,
  dest: string | readonly unknown[],
  cache: PdfLinkResolutionCache,
): Promise<number | null> {
  let explicit: readonly unknown[] | null = null;
  if (typeof dest === 'string') {
    if (cache.namedDestToPage.has(dest)) {
      return cache.namedDestToPage.get(dest) ?? null;
    }
    try {
      explicit = await pdfDoc.getDestination(dest);
    } catch {
      explicit = null;
    }
    if (!Array.isArray(explicit) || explicit.length === 0) {
      cache.namedDestToPage.set(dest, null);
      return null;
    }
    const resolved = await resolveExplicitDestArray(pdfDoc, explicit, cache);
    cache.namedDestToPage.set(dest, resolved);
    return resolved;
  }

  if (Array.isArray(dest) && dest.length > 0) {
    return resolveExplicitDestArray(pdfDoc, dest, cache);
  }
  return null;
}

async function resolveExplicitDestArray(
  pdfDoc: PdfDocLinkResolverLike,
  dest: readonly unknown[],
  cache: PdfLinkResolutionCache,
): Promise<number | null> {
  const first = dest[0];
  if (typeof first === 'number' && Number.isInteger(first)) {
    const oneBased = first + 1;
    return oneBased >= 1 && oneBased <= pdfDoc.numPages ? oneBased : null;
  }
  if (isPageRefObject(first)) {
    const key = `${first.num}:${first.gen}`;
    if (cache.refKeyToPage.has(key)) {
      return cache.refKeyToPage.get(key) ?? null;
    }
    try {
      const idx = await pdfDoc.getPageIndex(first);
      const oneBased = Number.isInteger(idx) && idx >= 0 && idx < pdfDoc.numPages ? idx + 1 : null;
      cache.refKeyToPage.set(key, oneBased);
      return oneBased;
    } catch {
      cache.refKeyToPage.set(key, null);
      return null;
    }
  }
  return null;
}

/**
 * Converts a PDF user-space rectangle `[x1, y1, x2, y2]` through a `scale: 1`
 * viewport into a normalized top-left page-point box `{ xPt, yPt, widthPt, heightPt }`.
 */
export function convertPdfRectToPagePt(
  rect: readonly number[],
  viewport: PdfViewportLike,
): PdfLinkRectPt | null {
  if (rect.length < 4) return null;
  const r0 = rect[0]!;
  const r1 = rect[1]!;
  const r2 = rect[2]!;
  const r3 = rect[3]!;
  if (!Number.isFinite(r0) || !Number.isFinite(r1) || !Number.isFinite(r2) || !Number.isFinite(r3)) {
    return null;
  }
  let minX: number;
  let maxX: number;
  let minY: number;
  let maxY: number;
  if (typeof viewport.convertToViewportPoint === 'function') {
    const p1 = viewport.convertToViewportPoint(r0, r1);
    const p2 = viewport.convertToViewportPoint(r2, r1);
    const p3 = viewport.convertToViewportPoint(r2, r3);
    const p4 = viewport.convertToViewportPoint(r0, r3);
    if (!p1 || !p2 || !p3 || !p4 || p1.length < 2 || p2.length < 2 || p3.length < 2 || p4.length < 2) {
      return null;
    }
    minX = Math.min(p1[0]!, p2[0]!, p3[0]!, p4[0]!);
    maxX = Math.max(p1[0]!, p2[0]!, p3[0]!, p4[0]!);
    minY = Math.min(p1[1]!, p2[1]!, p3[1]!, p4[1]!);
    maxY = Math.max(p1[1]!, p2[1]!, p3[1]!, p4[1]!);
  } else if (typeof viewport.convertToViewportRectangle === 'function') {
    const converted = viewport.convertToViewportRectangle([r0, r1, r2, r3]);
    if (!converted || converted.length < 4) return null;
    minX = Math.min(converted[0]!, converted[2]!);
    maxX = Math.max(converted[0]!, converted[2]!);
    minY = Math.min(converted[1]!, converted[3]!);
    maxY = Math.max(converted[1]!, converted[3]!);
  } else {
    return null;
  }
  const widthPt = maxX - minX;
  const heightPt = maxY - minY;
  if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0.5 || heightPt <= 0.5) {
    return null;
  }
  return {
    xPt: minX,
    yPt: minY,
    widthPt,
    heightPt,
  };
}

/**
 * Extracts and resolves all internal and external link annotations from one PDF
 * page, returning top-left page-point rects cached in `cache.pageLinks`.
 * Handles pages with 400+ link rects cleanly in a single pass with memoized ref lookups.
 */
export async function extractPdfPageLinks(
  pdfDoc: PdfDocLinkResolverLike,
  page: PdfPageLinkSourceLike,
  pageNumber: number,
  cache: PdfLinkResolutionCache,
): Promise<PdfPageLink[]> {
  const cached = cache.pageLinks.get(pageNumber);
  if (cached) return cached;

  const viewport = page.getViewport({ scale: 1 });
  let rawAnnotations: unknown[];
  try {
    rawAnnotations = await page.getAnnotations({ intent: 'display' });
  } catch {
    rawAnnotations = [];
  }

  const links: PdfPageLink[] = [];
  let seq = 0;

  for (const raw of rawAnnotations) {
    if (!raw || typeof raw !== 'object') continue;
    const ann = raw as PdfRawLinkAnnotation;
    if (ann.subtype !== 'Link' || !Array.isArray(ann.rect)) continue;

    const box = convertPdfRectToPagePt(ann.rect, viewport);
    if (!box) continue;

    const id = typeof ann.id === 'string' && ann.id ? ann.id : `p${pageNumber}-l${seq++}`;

    // External URI link (explicitly check url/unsafeUrl and sanitize scheme)
    if (ann.url || ann.unsafeUrl) {
      const safeUrl = sanitizeExternalPdfUrl(ann.url ?? ann.unsafeUrl);
      if (safeUrl) {
        links.push({ id, kind: 'external', rect: box, url: safeUrl });
      }
      continue;
    }

    // Internal destination (explicit array or named destination string)
    if (ann.dest) {
      const targetPage = await resolvePdfDestinationToPage(pdfDoc, ann.dest, cache);
      if (targetPage !== null) {
        links.push({ id, kind: 'internal', rect: box, targetPage });
      }
      continue;
    }

    // Standard PDF named actions (NextPage / PrevPage / FirstPage / LastPage)
    if (typeof ann.action === 'string') {
      const act = ann.action;
      let targetPage: number | null = null;
      if (act === 'NextPage') targetPage = Math.min(pdfDoc.numPages, pageNumber + 1);
      else if (act === 'PrevPage') targetPage = Math.max(1, pageNumber - 1);
      else if (act === 'FirstPage') targetPage = 1;
      else if (act === 'LastPage') targetPage = pdfDoc.numPages;
      if (targetPage !== null) {
        links.push({ id, kind: 'internal', rect: box, targetPage });
      }
    }
  }

  cache.pageLinks.set(pageNumber, links);
  return links;
}

/**
 * Fast geometric hit-test for a point `(xPt, yPt)` against a page's link rects.
 * Prefers the smallest-area containing link rect when rects overlap (common on
 * dense planner calendars where a small day cell sits inside a week/month header).
 */
export function hitTestPdfLink(
  links: readonly PdfPageLink[],
  xPt: number,
  yPt: number,
  paddingPt = 0,
): PdfPageLink | null {
  let best: PdfPageLink | null = null;
  let bestArea = Number.POSITIVE_INFINITY;

  for (let i = 0; i < links.length; i++) {
    const link = links[i]!;
    const r = link.rect;
    if (
      xPt >= r.xPt - paddingPt &&
      xPt <= r.xPt + r.widthPt + paddingPt &&
      yPt >= r.yPt - paddingPt &&
      yPt <= r.yPt + r.heightPt + paddingPt
    ) {
      const area = r.widthPt * r.heightPt;
      if (area < bestArea) {
        bestArea = area;
        best = link;
      }
    }
  }
  return best;
}
