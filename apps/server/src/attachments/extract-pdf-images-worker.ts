/**
 * PA-297 (Epic PA-295, Ink Notebooks 2): Sandboxed child-process worker that
 * extracts embedded images (including JPEG + /SMask soft-mask composites) from
 * a PDF and encodes them as deduplicated transparent PNGs.
 *
 * Self-contained on purpose (Node builtins + `unpdf` only, erasable TypeScript,
 * `fetch` disabled, empty env, parent-enforced RSS & timeout caps) following
 * PA-137's `extract-worker.ts` isolation contract.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

export interface ExtractPdfImagesJob {
  path: string;
  maxImages: number;
  maxDimPx: number;
  maxPages: number;
}

export interface ExtractedPdfImageItem {
  sha256: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  page: number;
  pngBase64: string;
}

export type ExtractPdfImagesWorkerMessage =
  | { type: 'image'; item: ExtractedPdfImageItem }
  | {
      type: 'done';
      totalImages: number;
      withAlphaCount: number;
      deduplicatedCount: number;
      pagesScanned: number;
      totalPages: number;
    }
  | { type: 'error'; error: string };

// Disable network access before loading PDF parsers.
(globalThis as { fetch?: unknown }).fetch = () =>
  Promise.reject(new Error('Network access is disabled while extracting PDF images.'));

function sendIpc(msg: ExtractPdfImagesWorkerMessage): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof process.send === 'function') {
      process.send(msg, () => resolve());
    } else {
      resolve();
    }
  });
}

// ---- Pure-Node PNG encoder & area-average downscaler ----------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function downscaleRgbaIfNeeded(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  maxDimPx: number,
): { rgba: Uint8Array; width: number; height: number } {
  if (srcW <= maxDimPx && srcH <= maxDimPx) {
    return { rgba: src, width: srcW, height: srcH };
  }
  const scale = maxDimPx / Math.max(srcW, srcH);
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const dst = new Uint8Array(dstW * dstH * 4);

  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = Math.floor(dy * scaleY);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((dy + 1) * scaleY)));
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = Math.floor(dx * scaleX);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((dx + 1) * scaleX)));
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * srcW + sx) * 4;
          const a = src[i + 3]!;
          sumR += src[i]! * a;
          sumG += src[i + 1]! * a;
          sumB += src[i + 2]! * a;
          sumA += a;
          count++;
        }
      }
      const outIdx = (dy * dstW + dx) * 4;
      if (sumA > 0) {
        dst[outIdx] = Math.round(sumR / sumA);
        dst[outIdx + 1] = Math.round(sumG / sumA);
        dst[outIdx + 2] = Math.round(sumB / sumA);
        dst[outIdx + 3] = Math.round(sumA / count);
      } else {
        dst[outIdx] = 0;
        dst[outIdx + 1] = 0;
        dst[outIdx + 2] = 0;
        dst[outIdx + 3] = 0;
      }
    }
  }

  return { rgba: dst, width: dstW, height: dstH };
}

interface RawPdfImageObj {
  width?: number;
  height?: number;
  kind?: number;
  data?: Uint8Array | Uint8ClampedArray;
}

function normalizePdfImageToRgba(img: RawPdfImageObj): {
  rgba: Uint8Array;
  width: number;
  height: number;
  hasAlpha: boolean;
} | null {
  const width = img.width ?? 0;
  const height = img.height ?? 0;
  const data = img.data;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 4 || height < 4 || !data) {
    return null;
  }
  if (width > 8192 || height > 8192) return null;

  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  let hasAlpha = false;

  if (img.kind === 3 || data.length === pixelCount * 4) {
    rgba.set(data.subarray(0, pixelCount * 4));
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i]! < 255) {
        hasAlpha = true;
        break;
      }
    }
  } else if (img.kind === 2 || data.length === pixelCount * 3) {
    for (let p = 0; p < pixelCount; p++) {
      const s = p * 3;
      const d = p * 4;
      rgba[d] = data[s]!;
      rgba[d + 1] = data[s + 1]!;
      rgba[d + 2] = data[s + 2]!;
      rgba[d + 3] = 255;
    }
  } else if (data.length === pixelCount) {
    // 8-bit grayscale
    for (let p = 0; p < pixelCount; p++) {
      const g = data[p]!;
      const d = p * 4;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
  } else if (img.kind === 1) {
    // 1bpp packed bits (MSB first per row)
    const rowBytes = Math.ceil(width / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byteVal = data[y * rowBytes + (x >> 3)] ?? 0;
        const bit = (byteVal >> (7 - (x & 7))) & 1;
        const v = bit ? 255 : 0;
        const d = (y * width + x) * 4;
        rgba[d] = v;
        rgba[d + 1] = v;
        rgba[d + 2] = v;
        rgba[d + 3] = 255;
      }
    }
  } else {
    return null;
  }

  // Skip completely transparent or completely blank solid images
  let nonZeroAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! > 0) {
      nonZeroAlpha = true;
      break;
    }
  }
  if (!nonZeroAlpha) return null;

  return { rgba, width, height, hasAlpha };
}

async function resolvePageObj<T>(
  objs: { has?: (id: string) => boolean; get: (id: string, cb?: (obj: T) => void) => T },
  id: string,
): Promise<T | null> {
  if (typeof objs.has === 'function' && !objs.has(id)) {
    // Give pdf.js a short chance if still resolving
    return await new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 500);
      try {
        objs.get(id, (obj) => {
          clearTimeout(timer);
          resolve(obj ?? null);
        });
      } catch {
        clearTimeout(timer);
        resolve(null);
      }
    });
  }
  return await new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 500);
    try {
      const syncOrCb = objs.get(id, (obj) => {
        clearTimeout(timer);
        resolve(obj ?? null);
      });
      if (syncOrCb && typeof syncOrCb === 'object') {
        clearTimeout(timer);
        resolve(syncOrCb);
      }
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

async function run(job: ExtractPdfImagesJob): Promise<void> {
  const bytes = await fs.promises.readFile(job.path);
  const unpdf = await import('unpdf');
  const pdfjs = await unpdf.getResolvedPDFJS();
  const doc = await unpdf.getDocumentProxy(new Uint8Array(bytes), {
    disableFontFace: true,
    enableXfa: false,
    useSystemFonts: false,
    stopAtErrors: false,
  });

  try {
    const totalPages = doc.numPages;
    const pagesToScan = Math.min(totalPages, job.maxPages);
    const seenHashes = new Set<string>();
    let totalImages = 0;
    let withAlphaCount = 0;
    let deduplicatedCount = 0;

    for (let pageNum = 1; pageNum <= pagesToScan; pageNum++) {
      if (seenHashes.size >= job.maxImages) break;
      const page = await doc.getPage(pageNum);
      try {
        const ops = await page.getOperatorList();
        const seenObjIdsOnPage = new Set<string>();

        for (let i = 0; i < ops.fnArray.length; i++) {
          if (seenHashes.size >= job.maxImages) break;
          const fn = ops.fnArray[i];
          const arg0 = ops.argsArray[i]?.[0];
          let rawImg: RawPdfImageObj | null = null;

          if (
            fn === pdfjs.OPS.paintImageXObject ||
            fn === pdfjs.OPS.paintImageMaskXObject
          ) {
            if (typeof arg0 === 'string') {
              if (seenObjIdsOnPage.has(arg0)) continue;
              seenObjIdsOnPage.add(arg0);
              rawImg = await resolvePageObj<RawPdfImageObj>(page.objs as never, arg0);
            } else if (arg0 && typeof arg0 === 'object') {
              rawImg = arg0 as RawPdfImageObj;
            }
          } else if (fn === pdfjs.OPS.paintInlineImageXObject) {
            if (arg0 && typeof arg0 === 'object') {
              rawImg = arg0 as RawPdfImageObj;
            }
          }

          if (!rawImg) continue;
          const normalized = normalizePdfImageToRgba(rawImg);
          if (!normalized) continue;

          totalImages += 1;
          const scaled = downscaleRgbaIfNeeded(
            normalized.rgba,
            normalized.width,
            normalized.height,
            job.maxDimPx,
          );
          const pngBuf = encodeRgbaToPng(scaled.rgba, scaled.width, scaled.height);
          const sha256 = crypto.createHash('sha256').update(pngBuf).digest('hex');

          if (seenHashes.has(sha256)) {
            deduplicatedCount += 1;
            continue;
          }
          seenHashes.add(sha256);
          if (normalized.hasAlpha) withAlphaCount += 1;

          await sendIpc({
            type: 'image',
            item: {
              sha256,
              width: scaled.width,
              height: scaled.height,
              hasAlpha: normalized.hasAlpha,
              page: pageNum,
              pngBase64: pngBuf.toString('base64'),
            },
          });
        }
      } finally {
        page.cleanup();
      }
    }

    await sendIpc({
      type: 'done',
      totalImages,
      withAlphaCount,
      deduplicatedCount,
      pagesScanned: pagesToScan,
      totalPages,
    });
  } finally {
    const cleanupFn =
      (doc as { destroy?: () => Promise<void>; cleanup?: () => Promise<void> }).destroy ??
      (doc as { cleanup?: () => Promise<void> }).cleanup;
    if (typeof cleanupFn === 'function') {
      await cleanupFn.call(doc).catch(() => undefined);
    }
  }
}

process.on('message', (job: ExtractPdfImagesJob) => {
  void run(job).catch(async (err) => {
    await sendIpc({
      type: 'error',
      error: err instanceof Error ? err.message : String(err),
    });
  });
});
