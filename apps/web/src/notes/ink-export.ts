import {
  inkNotebookPageFilename,
  type InkNotebookPageData,
  type InkNotebookStroke,
} from '@pocketagent/protocol';
import {
  buildNotebookRibbonOutlinePt,
  renderNotebookStrokesToCanvas,
} from './ink-notebook-engine.js';
import type { PdfDocumentProxy } from './pdf-loader.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Export a single page or a page range
 * of a PDF-backed ink notebook to:
 * - Flattened PDF (original vector background pages + vector ink paths with
 *   alpha ExtGState and `/BM /Multiply` for highlighter)
 * - Flattened PNG (high-DPI rendered background + ink; single `.png` for 1 page
 *   or a zero-dependency STORE-mode `.zip` archive for multi-page ranges)
 */

export const MAX_PNG_RANGE_EXPORT_PAGES = 30;

/**
 * Parses a human-entered page range string like `"1-5, 10, 137-140"` into a
 * sorted, deduplicated array of 1-based page numbers within `1..pageCount`.
 */
export function parsePageRange(
  raw: string,
  pageCount: number,
): { ok: true; pages: number[] } | { ok: false; error: string } {
  const maxPage = Math.max(1, Math.trunc(pageCount));
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a page number or range (e.g. 1-5, 12).' };
  }

  const out = new Set<number>();
  const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, error: 'Enter at least one page number.' };
  }

  for (const part of parts) {
    const dash = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (dash) {
      const start = Number(dash[1]);
      const end = Number(dash[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < 1) {
        return { ok: false, error: `Invalid page range "${part}".` };
      }
      if (start > end) {
        return { ok: false, error: `Start page exceeds end page in "${part}".` };
      }
      if (end > maxPage) {
        return { ok: false, error: `Page ${end} exceeds notebook page count (${maxPage}).` };
      }
      for (let p = start; p <= end; p++) out.add(p);
      continue;
    }

    if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 1 || n > maxPage) {
        return { ok: false, error: `Page ${part} is out of range (1..${maxPage}).` };
      }
      out.add(n);
      continue;
    }

    return { ok: false, error: `Unrecognized page range token "${part}".` };
  }

  const pages = [...out].sort((a, b) => a - b);
  return { ok: true, pages };
}

function parseHexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  if (clean.length === 3 || clean.length === 4) {
    const r = parseInt(clean[0]! + clean[0]!, 16) / 255;
    const g = parseInt(clean[1]! + clean[1]!, 16) / 255;
    const b = parseInt(clean[2]! + clean[2]!, 16) / 255;
    return [r, g, b];
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return [r, g, b];
  }
  return [0, 0, 0];
}

function normalizeRot(deg: number): number {
  return ((Math.round(deg) % 360) + 360) % 360;
}

/**
 * Maps a top-left display-space PDF point `(xPt, yPt)` (matching pdf.js
 * `scale: 1` viewport) into the PDF page's raw unrotated user space `(ux, uy)`
 * accounting for CropBox/MediaBox origin and `/Rotate`.
 */
function displayPtToPdfUserSpace(
  xPt: number,
  yPt: number,
  box: { x: number; y: number; width: number; height: number },
  rotationDeg: number,
): [number, number] {
  const rot = normalizeRot(rotationDeg);
  if (rot === 90) {
    return [box.x + yPt, box.y + xPt];
  }
  if (rot === 180) {
    return [box.x + box.width - xPt, box.y + yPt];
  }
  if (rot === 270) {
    return [box.x + box.width - yPt, box.y + box.height - xPt];
  }
  // 0 deg: flip Y from top-left to PDF bottom-left origin
  return [box.x + xPt, box.y + box.height - yPt];
}

/**
 * Flattens the selected 1-based `pages` of `sourcePdfBytes` with their vector
 * ink strokes into a brand-new PDF document (`Uint8Array`). Original PDF pages
 * stay 100% vector; ink strokes are emitted as filled vector PDF paths with
 * graphics-state alpha (`/ca`) and `/BM /Multiply` for highlighter strokes.
 */
export async function exportNotebookPagesToPdfBytes(opts: {
  sourcePdfBytes: Uint8Array;
  pages: readonly number[];
  getStrokesForPage: (page: number) => Promise<readonly InkNotebookStroke[]> | readonly InkNotebookStroke[];
}): Promise<Uint8Array> {
  const { PDFDocument, PDFName, PDFNumber, pushGraphicsState, popGraphicsState, moveTo, appendBezierCurve, closePath, fill, setFillingRgbColor, setGraphicsState } =
    await import('pdf-lib');

  const srcDoc = await PDFDocument.load(opts.sourcePdfBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  const outDoc = await PDFDocument.create();

  const totalPages = srcDoc.getPageCount();
  const validIndices = opts.pages
    .map((p) => p - 1)
    .filter((idx) => idx >= 0 && idx < totalPages);
  if (validIndices.length === 0) {
    throw new Error('No valid pages selected for PDF export.');
  }

  const copiedPages = await outDoc.copyPages(srcDoc, validIndices);

  for (let i = 0; i < copiedPages.length; i++) {
    const pdfPage = copiedPages[i]!;
    outDoc.addPage(pdfPage);
    const pageNumber = validIndices[i]! + 1;
    const strokes = await opts.getStrokesForPage(pageNumber);
    if (!strokes || strokes.length === 0) continue;

    const crop = pdfPage.getCropBox();
    const media = pdfPage.getMediaBox();
    const box =
      crop && crop.width > 0 && crop.height > 0
        ? crop
        : media && media.width > 0 && media.height > 0
          ? media
          : { x: 0, y: 0, width: pdfPage.getWidth(), height: pdfPage.getHeight() };
    const rotationDeg = pdfPage.getRotation().angle;

    // Cache ExtGState resources per `(opacity, multiply)` on this page.
    const gsByKey = new Map<string, string>();
    const ensureExtGState = (opacity: number, isHighlighter: boolean): string => {
      const alphaKey = opacity.toFixed(3);
      const key = `${alphaKey}:${isHighlighter ? 'M' : 'N'}`;
      const existing = gsByKey.get(key);
      if (existing) return existing;

      const gsName = `PAInkGS${gsByKey.size + 1}`;
      const gsDict = outDoc.context.obj({
        Type: PDFName.of('ExtGState'),
        ca: PDFNumber.of(opacity),
        CA: PDFNumber.of(opacity),
        ...(isHighlighter ? { BM: PDFName.of('Multiply') } : {}),
      });
      const gsRef = outDoc.context.register(gsDict);
      pdfPage.node.setExtGState(PDFName.of(gsName), gsRef);
      gsByKey.set(key, gsName);
      return gsName;
    };

    for (const stroke of strokes) {
      const outline = buildNotebookRibbonOutlinePt(stroke);
      if (outline.length < 3) continue;

      const mapped = outline.map(([xPt, yPt]) => displayPtToPdfUserSpace(xPt, yPt, box, rotationDeg));
      const [r, g, b] = parseHexToRgb01(stroke.color);
      const gsName = ensureExtGState(stroke.opacity, stroke.tool === 'highlighter');

      const ops = [
        pushGraphicsState(),
        setGraphicsState(gsName),
        setFillingRgbColor(r, g, b),
      ];

      // Convert closed quadratic-midpoint ribbon into exact cubic Bezier PDF operators.
      const first = mapped[0]!;
      const last = mapped[mapped.length - 1]!;
      let prevX = (first[0] + last[0]) / 2;
      let prevY = (first[1] + last[1]) / 2;
      ops.push(moveTo(prevX, prevY));

      for (let k = 0; k < mapped.length; k++) {
        const ctrl = mapped[k]!;
        const next = mapped[(k + 1) % mapped.length]!;
        const endX = (ctrl[0] + next[0]) / 2;
        const endY = (ctrl[1] + next[1]) / 2;
        // Exact degree elevation: quadratic (P0, Q, P2) -> cubic (P0, P0 + 2/3(Q-P0), P2 + 2/3(Q-P2), P2)
        const c1x = prevX + (2 / 3) * (ctrl[0] - prevX);
        const c1y = prevY + (2 / 3) * (ctrl[1] - prevY);
        const c2x = endX + (2 / 3) * (ctrl[0] - endX);
        const c2y = endY + (2 / 3) * (ctrl[1] - endY);
        ops.push(appendBezierCurve(c1x, c1y, c2x, c2y, endX, endY));
        prevX = endX;
        prevY = endY;
      }

      ops.push(closePath(), fill(), popGraphicsState());
      pdfPage.pushOperators(...ops);
    }
  }

  return outDoc.save();
}

/**
 * Renders one PDF page + its ink strokes onto an offscreen canvas and encodes
 * it as a PNG `Blob`.
 */
export async function exportNotebookPageToPngBlob(opts: {
  pdfDoc: PdfDocumentProxy;
  pageNumber: number;
  strokes: readonly InkNotebookStroke[];
  maxEdgePx?: number;
}): Promise<Blob> {
  const { pdfDoc, pageNumber, strokes, maxEdgePx = 2400 } = opts;
  const page = await pdfDoc.getPage(pageNumber);
  const baseVp = page.getViewport({ scale: 1 });
  const longest = Math.max(baseVp.width, baseVp.height, 1);
  const scale = Math.min(2, maxEdgePx / longest);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not acquire 2D canvas context for PNG export.');
  }

  // White paper background so transparent PDFs export cleanly.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvasContext: ctx, canvas, viewport }).promise;

  if (strokes.length > 0) {
    renderNotebookStrokesToCanvas(ctx, strokes, scale);
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) {
    throw new Error('Failed to encode exported page as PNG.');
  }
  return blob;
}

// ---------------------------------------------------------------------------
// Zero-dependency STORE-only ZIP builder for multi-page PNG export
// (PNG bytes are already DEFLATE-compressed, so STORE is fast and lossless.)

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildStoreZip(files: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const crc = crc32(file.data);
    const size = file.data.byteLength;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localParts.push(local, file.data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.byteLength + size;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

export async function exportNotebookPagesToPngArchiveOrBlob(opts: {
  pdfDoc: PdfDocumentProxy;
  pages: readonly number[];
  notebookTitle: string;
  getStrokesForPage: (page: number) => Promise<readonly InkNotebookStroke[]> | readonly InkNotebookStroke[];
}): Promise<{ blob: Blob; filename: string }> {
  const safeBase = opts.notebookTitle.replace(/[^A-Za-z0-9._ -]+/g, '_').trim() || 'notebook';
  if (opts.pages.length === 1) {
    const p = opts.pages[0]!;
    const strokes = await opts.getStrokesForPage(p);
    const blob = await exportNotebookPageToPngBlob({
      pdfDoc: opts.pdfDoc,
      pageNumber: p,
      strokes,
    });
    const suffix = inkNotebookPageFilename(p).replace(/\.json$/, '.png');
    return { blob, filename: `${safeBase}-${suffix}` };
  }

  if (opts.pages.length > MAX_PNG_RANGE_EXPORT_PAGES) {
    throw new Error(
      `PNG export is limited to ${MAX_PNG_RANGE_EXPORT_PAGES} pages at once; use PDF export for larger ranges.`,
    );
  }

  const entries: Array<{ name: string; data: Uint8Array }> = [];
  for (const p of opts.pages) {
    const strokes = await opts.getStrokesForPage(p);
    const pngBlob = await exportNotebookPageToPngBlob({
      pdfDoc: opts.pdfDoc,
      pageNumber: p,
      strokes,
    });
    const data = new Uint8Array(await pngBlob.arrayBuffer());
    const name = inkNotebookPageFilename(p).replace(/\.json$/, '.png');
    entries.push({ name, data });
  }
  const zipBytes = buildStoreZip(entries);
  return {
    blob: new Blob([zipBytes.buffer as ArrayBuffer], { type: 'application/zip' }),
    filename: `${safeBase}-pages.zip`,
  };
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

export type InkPageLoaderFn = (page: number) => Promise<InkNotebookPageData | null>;
