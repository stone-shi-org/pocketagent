import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type {
  InkNotebookLayoutRegion,
  InkNotebookPageData,
  InkNotebookRectPt,
  InkNotebookSticker,
  InkNotebookStroke,
  InkNotebookTextBox,
  TemplateDrawOp,
} from '@pocketagent/protocol';

/**
 * PA-298 (Epic PA-295, Ink Notebooks 3): Pure-Node PNG encoder/decoder,
 * anti-aliased ink/sticker/text-box rasterizer, group-crop rasterizer for
 * vision recognition, and full-page PNG renderer (`render_ink_page`).
 *
 * - Uses `pdftoppm` (`execFile`, zero shell) when installed to render vector
 *   PDF backgrounds faithfully, with graceful fallback to a clean white page
 *   + subtle layout outlines if `pdftoppm` is absent.
 * - Zero native Node dependencies (uses `node:zlib` only).
 * - Never logs image bytes, ink coordinates, or text content.
 */

const execFileAsync = promisify(execFile);

export const RENDER_INK_PAGE_DEFAULT_MAX_DIM_PX = 1200;
export const RENDER_INK_PAGE_MIN_DIM_PX = 256;
export const RENDER_INK_PAGE_MAX_DIM_PX = 1600;
export const RENDER_INK_PAGE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB cap

// ---------------------------------------------------------------------------
// Pure-Node PNG encoder & decoder

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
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
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes a standard 8-bit non-interlaced PNG (color types 0, 2, 3, 4, 6) into
 * an RGBA pixel buffer. Returns `null` for unsupported/corrupt inputs.
 */
export function decodePngToRgba(
  pngBytes: Uint8Array,
): { rgba: Uint8Array; width: number; height: number } | null {
  if (pngBytes.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (pngBytes[i] !== PNG_SIG[i]) return null;
  }

  const buf = Buffer.isBuffer(pngBytes) ? pngBytes : Buffer.from(pngBytes);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Buffer[] = [];

  let off = 8;
  while (off + 12 <= buf.length) {
    const length = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) return null;

    if (type === 'IHDR' && length >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      interlace = buf[dataStart + 12]!;
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  if (
    width < 1 ||
    height < 1 ||
    width > 8192 ||
    height > 8192 ||
    bitDepth !== 8 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return null;
  }

  let bpp = 0;
  if (colorType === 0) bpp = 1;
  else if (colorType === 2) bpp = 3;
  else if (colorType === 3) bpp = 1;
  else if (colorType === 4) bpp = 2;
  else if (colorType === 6) bpp = 4;
  else return null;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const rowBytes = width * bpp;
  if (inflated.length < height * (1 + rowBytes)) return null;

  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (1 + rowBytes)]!;
    const srcRow = y * (1 + rowBytes) + 1;
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const rawByte = inflated[srcRow + x]!;
      const a = x >= bpp ? recon[dstRow + x - bpp]! : 0;
      const b = y > 0 ? recon[prevRow + x]! : 0;
      const c = x >= bpp && y > 0 ? recon[prevRow + x - bpp]! : 0;

      let val = rawByte;
      if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) return null;
      recon[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(recon);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]!;
      rgba[j + 1] = recon[i + 1]!;
      rgba[j + 2] = recon[i + 2]!;
      rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const v = recon[i]!;
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      const v = recon[i]!;
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = recon[i + 1]!;
    }
  } else if (colorType === 3) {
    if (!palette) return null;
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const idx = recon[i]!;
      const pOff = idx * 3;
      rgba[j] = palette[pOff] ?? 0;
      rgba[j + 1] = palette[pOff + 1] ?? 0;
      rgba[j + 2] = palette[pOff + 2] ?? 0;
      rgba[j + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }

  return { rgba, width, height };
}

export function downscaleRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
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
      }
    }
  }
  return dst;
}

// ---------------------------------------------------------------------------
// Software RGBA drawing primitives

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number; // 0..1
}

function parseHexColor(hex: string | undefined, fallback: RgbaColor = { r: 24, g: 24, b: 27, a: 1 }): RgbaColor {
  if (!hex) return fallback;
  const raw = hex.trim().replace(/^#/, '');
  if (raw.length === 3 || raw.length === 4) {
    const r = parseInt(raw[0]! + raw[0]!, 16);
    const g = parseInt(raw[1]! + raw[1]!, 16);
    const b = parseInt(raw[2]! + raw[2]!, 16);
    const a = raw.length === 4 ? parseInt(raw[3]! + raw[3]!, 16) / 255 : 1;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return { r, g, b, a };
    }
  } else if (raw.length === 6 || raw.length === 8) {
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    const a = raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return { r, g, b, a };
    }
  }
  return fallback;
}

function createSolidCanvas(width: number, height: number, r = 255, g = 255, b = 255, a = 255): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

function blendPixel(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
  multiply = false,
): void {
  if (x < 0 || y < 0 || x >= width || y >= height || alpha <= 0) return;
  const idx = (y * width + x) * 4;
  const srcA = Math.min(1, alpha);
  const dstR = buf[idx]!;
  const dstG = buf[idx + 1]!;
  const dstB = buf[idx + 2]!;
  const dstA = buf[idx + 3]! / 255;

  if (multiply) {
    const mR = (dstR * r) / 255;
    const mG = (dstG * g) / 255;
    const mB = (dstB * b) / 255;
    buf[idx] = Math.round(dstR * (1 - srcA) + mR * srcA);
    buf[idx + 1] = Math.round(dstG * (1 - srcA) + mG * srcA);
    buf[idx + 2] = Math.round(dstB * (1 - srcA) + mB * srcA);
    buf[idx + 3] = Math.round(Math.min(1, dstA + srcA * (1 - dstA)) * 255);
    return;
  }

  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + dstR * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + dstG * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + dstB * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

/** Anti-aliased capsule (line segment with round caps and optional variable endpoint radii). */
function drawCapsule(
  buf: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  r0: number,
  x1: number,
  y1: number,
  r1: number,
  color: RgbaColor,
  multiply = false,
  coverageLayer?: Float32Array,
): void {
  const maxR = Math.max(r0, r1, 0.75);
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - maxR - 1));
  const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1) + maxR + 1));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - maxR - 1));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1) + maxR + 1));

  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;

  for (let py = minY; py <= maxY; py++) {
    const cy = py + 0.5;
    for (let px = minX; px <= maxX; px++) {
      const cx = px + 0.5;
      let t = 0;
      if (lenSq > 1e-6) {
        t = ((cx - x0) * dx + (cy - y0) * dy) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const projX = x0 + t * dx;
      const projY = y0 + t * dy;
      const dist = Math.hypot(cx - projX, cy - projY);
      const rad = r0 + (r1 - r0) * t;
      const cov = Math.max(0, Math.min(1, rad + 0.5 - dist));
      if (cov <= 0) continue;

      if (coverageLayer) {
        const idx = py * width + px;
        if (cov > coverageLayer[idx]!) coverageLayer[idx] = cov;
      } else {
        blendPixel(buf, width, height, px, py, color.r, color.g, color.b, color.a * cov, multiply);
      }
    }
  }
}

function drawInkStroke(
  buf: Uint8Array,
  width: number,
  height: number,
  stroke: InkNotebookStroke,
  offsetXPt: number,
  offsetYPt: number,
  scale: number,
): void {
  if (stroke.points.length === 0) return;
  const baseColor = parseHexColor(stroke.color);
  const isHl = stroke.tool === 'highlighter';
  const strokeAlpha = Math.max(0.05, Math.min(1, stroke.opacity * baseColor.a));
  const color: RgbaColor = {
    r: baseColor.r,
    g: baseColor.g,
    b: baseColor.b,
    a: isHl ? Math.min(0.42, strokeAlpha) : strokeAlpha,
  };

  // Use a per-stroke coverage buffer so translucent highlighters / overlapping segments
  // do not double-darken at segment joints.
  const pts = stroke.points;
  let minPx = width;
  let minPy = height;
  let maxPx = 0;
  let maxPy = 0;
  const mapped: Array<{ x: number; y: number; r: number }> = [];
  for (const p of pts) {
    const x = (p[0] - offsetXPt) * scale;
    const y = (p[1] - offsetYPt) * scale;
    const pressureFactor = isHl ? 1 : 0.65 + Math.min(1.5, Math.max(0.1, p[2])) * 0.55;
    const r = Math.max(0.8, (stroke.widthPt * scale * 0.5) * pressureFactor);
    mapped.push({ x, y, r });
    if (x - r - 2 < minPx) minPx = x - r - 2;
    if (y - r - 2 < minPy) minPy = y - r - 2;
    if (x + r + 2 > maxPx) maxPx = x + r + 2;
    if (y + r + 2 > maxPy) maxPy = y + r + 2;
  }

  const bx0 = Math.max(0, Math.floor(minPx));
  const by0 = Math.max(0, Math.floor(minPy));
  const bx1 = Math.min(width - 1, Math.ceil(maxPx));
  const by1 = Math.min(height - 1, Math.ceil(maxPy));
  if (bx1 < bx0 || by1 < by0) return;

  const bw = bx1 - bx0 + 1;
  const bh = by1 - by0 + 1;
  const covLayer = new Float32Array(bw * bh);

  if (mapped.length === 1) {
    const p0 = mapped[0]!;
    drawCapsule(buf, bw, bh, p0.x - bx0, p0.y - by0, p0.r, p0.x - bx0, p0.y - by0, p0.r, color, isHl, covLayer);
  } else {
    for (let i = 1; i < mapped.length; i++) {
      const a = mapped[i - 1]!;
      const b = mapped[i]!;
      drawCapsule(buf, bw, bh, a.x - bx0, a.y - by0, a.r, b.x - bx0, b.y - by0, b.r, color, isHl, covLayer);
    }
  }

  for (let ly = 0; ly < bh; ly++) {
    const py = by0 + ly;
    for (let lx = 0; lx < bw; lx++) {
      const cov = covLayer[ly * bw + lx]!;
      if (cov <= 0) continue;
      blendPixel(buf, width, height, bx0 + lx, py, color.r, color.g, color.b, color.a * cov, isHl);
    }
  }
}

function drawRectFilled(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: RgbaColor,
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width - 1, Math.ceil(x + w) - 1);
  const y1 = Math.min(height - 1, Math.ceil(y + h) - 1);
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      blendPixel(buf, width, height, px, py, color.r, color.g, color.b, color.a);
    }
  }
}

function drawRectOutline(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: RgbaColor,
  thickness = 1,
): void {
  drawRectFilled(buf, width, height, x, y, w, thickness, color);
  drawRectFilled(buf, width, height, x, y + h - thickness, w, thickness, color);
  drawRectFilled(buf, width, height, x, y, thickness, h, color);
  drawRectFilled(buf, width, height, x + w - thickness, y, thickness, h, color);
}

// ---------------------------------------------------------------------------
// Minimal 5x7 ASCII bitmap font for rendering text boxes & fallback labels

const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00100', '00100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function drawBitmapText(
  buf: Uint8Array,
  width: number,
  height: number,
  text: string,
  startX: number,
  startY: number,
  maxWidth: number,
  maxHeight: number,
  pixelSize: number,
  color: RgbaColor,
): void {
  const stepX = 6 * pixelSize;
  const stepY = 9 * pixelSize;
  let x = startX;
  let y = startY;
  for (const ch of text.toUpperCase()) {
    if (ch === '\n' || x + stepX > startX + maxWidth) {
      x = startX;
      y += stepY;
      if (y + 7 * pixelSize > startY + maxHeight) break;
      if (ch === '\n') continue;
    }
    const glyph = FONT_5X7[ch] ?? FONT_5X7[' ']!;
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy]!;
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] === '1') {
          drawRectFilled(buf, width, height, x + gx * pixelSize, y + gy * pixelSize, pixelSize, pixelSize, color);
        }
      }
    }
    x += stepX;
  }
}

// ---------------------------------------------------------------------------
// Sticker compositing (PNG bilinear + lightweight SVG primitive rasterizer)

function compositeRgbaInto(
  dst: Uint8Array,
  dstW: number,
  dstH: number,
  src: Uint8Array,
  srcW: number,
  srcH: number,
  x: number,
  y: number,
  targetW: number,
  targetH: number,
  opacity: number,
  rotationDeg: number,
): void {
  const cx = x + targetW / 2;
  const cy = y + targetH / 2;
  const rad = (-rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const halfDiag = Math.hypot(targetW, targetH) / 2 + 2;

  const minX = Math.max(0, Math.floor(cx - halfDiag));
  const maxX = Math.min(dstW - 1, Math.ceil(cx + halfDiag));
  const minY = Math.max(0, Math.floor(cy - halfDiag));
  const maxY = Math.min(dstH - 1, Math.ceil(cy + halfDiag));

  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      const rx = px + 0.5 - cx;
      const ry = py + 0.5 - cy;
      const lx = rx * cos - ry * sin + targetW / 2;
      const ly = rx * sin + ry * cos + targetH / 2;
      if (lx < 0 || ly < 0 || lx >= targetW || ly >= targetH) continue;

      const u = (lx / targetW) * srcW - 0.5;
      const v = (ly / targetH) * srcH - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(u)));
      const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(v)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const y1 = Math.min(srcH - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, u - x0));
      const fy = Math.max(0, Math.min(1, v - y0));

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const a = (src[i00 + 3]! * w00 + src[i10 + 3]! * w10 + src[i01 + 3]! * w01 + src[i11 + 3]! * w11) / 255;
      if (a <= 0.004) continue;
      const r = src[i00]! * w00 + src[i10]! * w10 + src[i01]! * w01 + src[i11]! * w11;
      const g = src[i00 + 1]! * w00 + src[i10 + 1]! * w10 + src[i01 + 1]! * w01 + src[i11 + 1]! * w11;
      const b = src[i00 + 2]! * w00 + src[i10 + 2]! * w10 + src[i01 + 2]! * w01 + src[i11 + 2]! * w11;
      blendPixel(dst, dstW, dstH, px, py, r, g, b, a * opacity);
    }
  }
}

function parseXmlAttr(tag: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function rasterizeSimpleSvgToRgba(svgText: string, outW: number, outH: number): Uint8Array {
  const buf = new Uint8Array(outW * outH * 4);
  const vbMatch = /viewBox\s*=\s*["']\s*([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i.exec(
    svgText,
  );
  const vbX = vbMatch ? Number(vbMatch[1]) : 0;
  const vbY = vbMatch ? Number(vbMatch[2]) : 0;
  const vbW = vbMatch && Number(vbMatch[3]) > 0 ? Number(vbMatch[3]) : 64;
  const vbH = vbMatch && Number(vbMatch[4]) > 0 ? Number(vbMatch[4]) : 64;
  const sx = outW / vbW;
  const sy = outH / vbH;
  const sAvg = (sx + sy) / 2;

  const mapX = (x: number) => (x - vbX) * sx;
  const mapY = (y: number) => (y - vbY) * sy;

  const fillCircle = (cx: number, cy: number, rx: number, ry: number, color: RgbaColor) => {
    const x0 = Math.max(0, Math.floor(cx - rx - 1));
    const x1 = Math.min(outW - 1, Math.ceil(cx + rx + 1));
    const y0 = Math.max(0, Math.floor(cy - ry - 1));
    const y1 = Math.min(outH - 1, Math.ceil(cy + ry + 1));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const nx = (px + 0.5 - cx) / Math.max(0.5, rx);
        const ny = (py + 0.5 - cy) / Math.max(0.5, ry);
        const d = Math.hypot(nx, ny);
        if (d <= 1) {
          blendPixel(buf, outW, outH, px, py, color.r, color.g, color.b, color.a);
        }
      }
    }
  };

  const fillPolygon = (pts: ReadonlyArray<[number, number]>, color: RgbaColor) => {
    if (pts.length < 3) return;
    let minY = outH;
    let maxY = 0;
    for (const [, y] of pts) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(outH - 1, Math.ceil(maxY));
    for (let py = y0; py <= y1; py++) {
      const scanY = py + 0.5;
      const xs: number[] = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i]!;
        const [xj, yj] = pts[j]!;
        if ((yi > scanY) !== (yj > scanY)) {
          xs.push(xj + ((scanY - yj) * (xi - xj)) / (yi - yj));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xStart = Math.max(0, Math.floor(xs[k]!));
        const xEnd = Math.min(outW - 1, Math.ceil(xs[k + 1]!));
        for (let px = xStart; px <= xEnd; px++) {
          blendPixel(buf, outW, outH, px, py, color.r, color.g, color.b, color.a);
        }
      }
    }
  };

  const elemRe = /<(rect|circle|ellipse|line|polygon|polyline|path)\b([^>]*)\/?>/gi;
  let match: RegExpExecArray | null;
  let drewAnything = false;

  while ((match = elemRe.exec(svgText)) !== null) {
    const tag = match[1]!.toLowerCase();
    const attrs = match[2] ?? '';
    const fillAttr = parseXmlAttr(attrs, 'fill');
    const strokeAttr = parseXmlAttr(attrs, 'stroke');
    const opacityAttr = parseXmlAttr(attrs, 'opacity');
    const op = opacityAttr !== null && Number.isFinite(Number(opacityAttr)) ? Math.max(0, Math.min(1, Number(opacityAttr))) : 1;
    const swAttr = parseXmlAttr(attrs, 'stroke-width');
    const sw = (swAttr !== null && Number.isFinite(Number(swAttr)) ? Number(swAttr) : 2) * sAvg;

    const hasFill = fillAttr !== 'none' && (fillAttr !== null || tag !== 'line');
    const fillCol: RgbaColor | null = hasFill
      ? (() => {
          const c = parseHexColor(fillAttr ?? '#4f46e5');
          return { ...c, a: c.a * op };
        })()
      : null;
    const strokeCol: RgbaColor | null =
      strokeAttr && strokeAttr !== 'none'
        ? (() => {
            const c = parseHexColor(strokeAttr);
            return { ...c, a: c.a * op };
          })()
        : null;

    if (tag === 'rect') {
      const rx = mapX(Number(parseXmlAttr(attrs, 'x') ?? 0));
      const ry = mapY(Number(parseXmlAttr(attrs, 'y') ?? 0));
      const rw = Number(parseXmlAttr(attrs, 'width') ?? 0) * sx;
      const rh = Number(parseXmlAttr(attrs, 'height') ?? 0) * sy;
      if (rw > 0 && rh > 0) {
        if (fillCol) drawRectFilled(buf, outW, outH, rx, ry, rw, rh, fillCol);
        if (strokeCol) drawRectOutline(buf, outW, outH, rx, ry, rw, rh, strokeCol, Math.max(1, Math.round(sw)));
        drewAnything = true;
      }
    } else if (tag === 'circle') {
      const cx = mapX(Number(parseXmlAttr(attrs, 'cx') ?? 0));
      const cy = mapY(Number(parseXmlAttr(attrs, 'cy') ?? 0));
      const r = Number(parseXmlAttr(attrs, 'r') ?? 0);
      if (r > 0) {
        if (fillCol) fillCircle(cx, cy, r * sx, r * sy, fillCol);
        drewAnything = true;
      }
    } else if (tag === 'ellipse') {
      const cx = mapX(Number(parseXmlAttr(attrs, 'cx') ?? 0));
      const cy = mapY(Number(parseXmlAttr(attrs, 'cy') ?? 0));
      const rx = Number(parseXmlAttr(attrs, 'rx') ?? 0) * sx;
      const ry = Number(parseXmlAttr(attrs, 'ry') ?? 0) * sy;
      if (rx > 0 && ry > 0) {
        if (fillCol) fillCircle(cx, cy, rx, ry, fillCol);
        drewAnything = true;
      }
    } else if (tag === 'line') {
      const x1 = mapX(Number(parseXmlAttr(attrs, 'x1') ?? 0));
      const y1 = mapY(Number(parseXmlAttr(attrs, 'y1') ?? 0));
      const x2 = mapX(Number(parseXmlAttr(attrs, 'x2') ?? 0));
      const y2 = mapY(Number(parseXmlAttr(attrs, 'y2') ?? 0));
      if (strokeCol) {
        drawCapsule(buf, outW, outH, x1, y1, sw * 0.5, x2, y2, sw * 0.5, strokeCol);
        drewAnything = true;
      }
    } else if (tag === 'polygon' || tag === 'polyline') {
      const ptsRaw = parseXmlAttr(attrs, 'points') ?? '';
      const nums = ptsRaw
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter((n) => Number.isFinite(n));
      const pts: Array<[number, number]> = [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        pts.push([mapX(nums[i]!), mapY(nums[i + 1]!)]);
      }
      if (pts.length >= 2) {
        if (tag === 'polygon' && fillCol) fillPolygon(pts, fillCol);
        if (strokeCol) {
          for (let i = 1; i < pts.length; i++) {
            drawCapsule(buf, outW, outH, pts[i - 1]![0], pts[i - 1]![1], sw * 0.5, pts[i]![0], pts[i]![1], sw * 0.5, strokeCol);
          }
          if (tag === 'polygon' && pts.length > 2) {
            drawCapsule(buf, outW, outH, pts[pts.length - 1]![0], pts[pts.length - 1]![1], sw * 0.5, pts[0]![0], pts[0]![1], sw * 0.5, strokeCol);
          }
        }
        drewAnything = true;
      }
    } else if (tag === 'path') {
      const d = parseXmlAttr(attrs, 'd') ?? '';
      const tokens = d.match(/[A-Za-z]|[+-]?\d*\.?\d+(?:e[+-]?\d+)?/g) ?? [];
      const subpaths: Array<Array<[number, number]>> = [];
      let cur: Array<[number, number]> = [];
      let cx = 0;
      let cy = 0;
      let idx = 0;
      let cmd = '';
      const readNum = () => (idx < tokens.length ? Number(tokens[idx++]) : 0);

      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (/^[A-Za-z]$/.test(tok)) {
          cmd = tok;
          idx++;
        }
        if (cmd === 'M' || cmd === 'm') {
          if (cur.length > 0) subpaths.push(cur);
          const x = readNum();
          const y = readNum();
          cx = cmd === 'm' ? cx + x : x;
          cy = cmd === 'm' ? cy + y : y;
          cur = [[mapX(cx), mapY(cy)]];
          cmd = cmd === 'm' ? 'l' : 'L';
        } else if (cmd === 'L' || cmd === 'l') {
          const x = readNum();
          const y = readNum();
          cx = cmd === 'l' ? cx + x : x;
          cy = cmd === 'l' ? cy + y : y;
          cur.push([mapX(cx), mapY(cy)]);
        } else if (cmd === 'H' || cmd === 'h') {
          const x = readNum();
          cx = cmd === 'h' ? cx + x : x;
          cur.push([mapX(cx), mapY(cy)]);
        } else if (cmd === 'V' || cmd === 'v') {
          const y = readNum();
          cy = cmd === 'v' ? cy + y : y;
          cur.push([mapX(cx), mapY(cy)]);
        } else if (cmd === 'Q' || cmd === 'q') {
          const x1 = readNum();
          const y1 = readNum();
          const x2 = readNum();
          const y2 = readNum();
          const ax1 = cmd === 'q' ? cx + x1 : x1;
          const ay1 = cmd === 'q' ? cy + y1 : y1;
          const ax2 = cmd === 'q' ? cx + x2 : x2;
          const ay2 = cmd === 'q' ? cy + y2 : y2;
          for (let step = 1; step <= 6; step++) {
            const t = step / 6;
            const mt = 1 - t;
            const px = mt * mt * cx + 2 * mt * t * ax1 + t * t * ax2;
            const py = mt * mt * cy + 2 * mt * t * ay1 + t * t * ay2;
            cur.push([mapX(px), mapY(py)]);
          }
          cx = ax2;
          cy = ay2;
        } else if (cmd === 'C' || cmd === 'c') {
          const x1 = readNum();
          const y1 = readNum();
          const x2 = readNum();
          const y2 = readNum();
          const x3 = readNum();
          const y3 = readNum();
          const ax1 = cmd === 'c' ? cx + x1 : x1;
          const ay1 = cmd === 'c' ? cy + y1 : y1;
          const ax2 = cmd === 'c' ? cx + x2 : x2;
          const ay2 = cmd === 'c' ? cy + y2 : y2;
          const ax3 = cmd === 'c' ? cx + x3 : x3;
          const ay3 = cmd === 'c' ? cy + y3 : y3;
          for (let step = 1; step <= 8; step++) {
            const t = step / 8;
            const mt = 1 - t;
            const px = mt * mt * mt * cx + 3 * mt * mt * t * ax1 + 3 * mt * t * t * ax2 + t * t * t * ax3;
            const py = mt * mt * mt * cy + 3 * mt * mt * t * ay1 + 3 * mt * t * t * ay2 + t * t * t * ay3;
            cur.push([mapX(px), mapY(py)]);
          }
          cx = ax3;
          cy = ay3;
        } else if (cmd === 'Z' || cmd === 'z') {
          if (cur.length > 0) subpaths.push(cur);
          cur = [];
        } else {
          idx++;
        }
      }
      if (cur.length > 0) subpaths.push(cur);

      for (const sp of subpaths) {
        if (sp.length >= 3 && fillCol) fillPolygon(sp, fillCol);
        if (sp.length >= 2 && strokeCol) {
          for (let i = 1; i < sp.length; i++) {
            drawCapsule(buf, outW, outH, sp[i - 1]![0], sp[i - 1]![1], sw * 0.5, sp[i]![0], sp[i]![1], sw * 0.5, strokeCol);
          }
        }
        if (sp.length >= 2) drewAnything = true;
      }
    }
  }

  if (!drewAnything) {
    // Minimal recognizable sticker badge fallback if an SVG uses unsupported features
    fillCircle(outW / 2, outH / 2, outW * 0.42, outH * 0.42, { r: 245, g: 158, b: 11, a: 0.9 });
  }
  return buf;
}

// ---------------------------------------------------------------------------
// 1. Group Crop Rasterizer (for vision recognition batches)

export interface RasterizeInkGroupOptions {
  strokes: readonly InkNotebookStroke[];
  highlighters?: readonly InkNotebookStroke[];
  bbox: InkNotebookRectPt;
  marginPt?: number;
  maxWidthPx?: number;
  maxHeightPx?: number;
}

export function rasterizeInkGroupCropPng(opts: RasterizeInkGroupOptions): {
  png: Buffer;
  width: number;
  height: number;
} {
  const marginPt = opts.marginPt ?? 16;
  const maxW = opts.maxWidthPx ?? 768;
  const maxH = opts.maxHeightPx ?? 512;

  const cropX = opts.bbox.xPt - marginPt;
  const cropY = opts.bbox.yPt - marginPt;
  const cropW = Math.max(24, opts.bbox.widthPt + marginPt * 2);
  const cropH = Math.max(20, opts.bbox.heightPt + marginPt * 2);

  // Target crisp ~2.5 px/pt, clamped cleanly so small words remain legible to Claude.
  let scale = 2.5;
  if (cropW * scale < 128) scale = Math.min(5, 128 / cropW);
  if (cropH * scale < 64) scale = Math.max(scale, Math.min(5, 64 / cropH));
  if (cropW * scale > maxW) scale = Math.min(scale, maxW / cropW);
  if (cropH * scale > maxH) scale = Math.min(scale, maxH / cropH);

  const width = Math.max(32, Math.min(maxW, Math.round(cropW * scale)));
  const height = Math.max(32, Math.min(maxH, Math.round(cropH * scale)));

  const canvas = createSolidCanvas(width, height, 255, 255, 255, 255);

  // Draw overlapping highlighters first (soft context)
  for (const hl of opts.highlighters ?? []) {
    drawInkStroke(canvas, width, height, hl, cropX, cropY, scale);
  }
  // Draw pen strokes on top
  for (const st of opts.strokes) {
    drawInkStroke(canvas, width, height, st, cropX, cropY, scale);
  }

  return {
    png: encodeRgbaToPng(canvas, width, height),
    width,
    height,
  };
}

// ---------------------------------------------------------------------------
// 2. Full-Page PNG Renderer (`render_ink_page`)

async function renderPdfPageViaPdftoppm(
  pdfAbsPath: string,
  pageNumber: number,
  maxDimPx: number,
): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pa-ink-render-'));
  const outPrefix = path.join(tmpDir, 'page');
  try {
    await execFileAsync(
      'pdftoppm',
      [
        '-png',
        '-f',
        String(pageNumber),
        '-l',
        String(pageNumber),
        '-scale-to',
        String(maxDimPx),
        '-singlefile',
        pdfAbsPath,
        outPrefix,
      ],
      {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const pngPath = `${outPrefix}.png`;
    if (!fs.existsSync(pngPath)) return null;
    const bytes = await fsp.readFile(pngPath);
    return decodePngToRgba(bytes);
  } catch {
    return null;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function drawCircleFilled(
  buf: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  r: number,
  color: RgbaColor,
): void {
  const rad = Math.max(0.6, r);
  const x0 = Math.max(0, Math.floor(cx - rad - 1));
  const x1 = Math.min(width - 1, Math.ceil(cx + rad + 1));
  const y0 = Math.max(0, Math.floor(cy - rad - 1));
  const y1 = Math.min(height - 1, Math.ceil(cy + rad + 1));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy);
      const cov = Math.max(0, Math.min(1, rad + 0.5 - dist));
      if (cov > 0) {
        blendPixel(buf, width, height, px, py, color.r, color.g, color.b, color.a * cov);
      }
    }
  }
}

/** PA-300: Renders pure protocol `TemplateDrawOp[]` (generated planner / paper templates) onto an RGBA canvas. */
export function renderTemplateDrawOpsToRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  ops: readonly TemplateDrawOp[],
  scaleX: number,
  scaleY: number,
): void {
  const sAvg = (scaleX + scaleY) / 2;
  for (const op of ops) {
    if (op.kind === 'rect') {
      const x = op.x * scaleX;
      const y = op.y * scaleY;
      const w = op.w * scaleX;
      const h = op.h * scaleY;
      if (op.fill) {
        drawRectFilled(buf, width, height, x, y, w, h, parseHexColor(op.fill));
      }
      if (op.stroke) {
        const lw = Math.max(1, Math.round((op.lineWidth ?? 1) * sAvg));
        drawRectOutline(buf, width, height, x, y, w, h, parseHexColor(op.stroke), lw);
      }
    } else if (op.kind === 'line') {
      const x1 = op.x1 * scaleX;
      const y1 = op.y1 * scaleY;
      const x2 = op.x2 * scaleX;
      const y2 = op.y2 * scaleY;
      const col = parseHexColor(op.stroke);
      const rad = Math.max(0.45, ((op.lineWidth ?? 1) * sAvg) / 2);
      if (op.dashed) {
        const total = Math.hypot(x2 - x1, y2 - y1);
        const dash = Math.max(4, 6 * sAvg);
        const gap = Math.max(3, 4 * sAvg);
        if (total > 1) {
          const ux = (x2 - x1) / total;
          const uy = (y2 - y1) / total;
          for (let d = 0; d < total; d += dash + gap) {
            const dEnd = Math.min(total, d + dash);
            drawCapsule(buf, width, height, x1 + ux * d, y1 + uy * d, rad, x1 + ux * dEnd, y1 + uy * dEnd, rad, col);
          }
        }
      } else {
        drawCapsule(buf, width, height, x1, y1, rad, x2, y2, rad, col);
      }
    } else if (op.kind === 'circle') {
      const cx = op.cx * scaleX;
      const cy = op.cy * scaleY;
      const r = Math.max(0.8, op.r * sAvg);
      if (op.fill) {
        drawCircleFilled(buf, width, height, cx, cy, r, parseHexColor(op.fill));
      }
    } else if (op.kind === 'text') {
      const col = parseHexColor(op.color);
      const pxSize = Math.max(1, Math.min(4, Math.round((op.size * scaleY) / 9.5)));
      const charW = 6 * pxSize;
      const textW = op.text.length * charW;
      const textH = 7 * pxSize;
      let startX = op.x * scaleX;
      if (op.align === 'center') startX -= textW / 2;
      else if (op.align === 'right') startX -= textW;
      const startY = op.y * scaleY - textH;
      drawBitmapText(
        buf,
        width,
        height,
        op.text,
        startX,
        startY,
        Math.max(textW + charW, (op.maxWidth ?? width) * scaleX),
        textH + 4,
        pxSize,
        col,
      );
    }
  }
}

export interface RenderInkPagePngOptions {
  pdfAbsPath: string | null;
  page: number;
  widthPt: number;
  heightPt: number;
  pageData: InkNotebookPageData | null;
  regions?: readonly InkNotebookLayoutRegion[];
  /** PA-300: Vector template draw ops for generated planner / blank-paper pages. */
  templateDrawOps?: readonly TemplateDrawOp[] | null;
  /** Safely loads raw sticker bytes + format for a placed sticker (returns null if unavailable). */
  loadStickerBytes?: (sticker: InkNotebookSticker) => Promise<{ bytes: Buffer; format: 'svg' | 'png' | 'webp' } | null>;
  maxDimPx?: number;
}

export interface RenderInkPagePngResult {
  png: Buffer;
  width: number;
  height: number;
  usedPdfBackground: boolean;
}

export async function renderInkNotebookPagePng(
  opts: RenderInkPagePngOptions,
): Promise<RenderInkPagePngResult> {
  const maxDim = Math.max(
    RENDER_INK_PAGE_MIN_DIM_PX,
    Math.min(RENDER_INK_PAGE_MAX_DIM_PX, Math.trunc(opts.maxDimPx ?? RENDER_INK_PAGE_DEFAULT_MAX_DIM_PX)),
  );

  let width = 0;
  let height = 0;
  let canvas: Uint8Array;
  let usedPdfBackground = false;

  if (opts.pdfAbsPath && fs.existsSync(opts.pdfAbsPath)) {
    const bg = await renderPdfPageViaPdftoppm(opts.pdfAbsPath, opts.page, maxDim);
    if (bg) {
      width = bg.width;
      height = bg.height;
      canvas = bg.rgba;
      usedPdfBackground = true;
    } else {
      const scale = maxDim / Math.max(opts.widthPt, opts.heightPt, 1);
      width = Math.max(64, Math.round(opts.widthPt * scale));
      height = Math.max(64, Math.round(opts.heightPt * scale));
      canvas = createSolidCanvas(width, height, 255, 255, 255, 255);
    }
  } else {
    const scale = maxDim / Math.max(opts.widthPt, opts.heightPt, 1);
    width = Math.max(64, Math.round(opts.widthPt * scale));
    height = Math.max(64, Math.round(opts.heightPt * scale));
    canvas = createSolidCanvas(width, height, 255, 255, 255, 255);
  }

  const scaleX = width / Math.max(1, opts.widthPt);
  const scaleY = height / Math.max(1, opts.heightPt);
  const scale = (scaleX + scaleY) / 2;

  // PA-300: Render generated planner or paper template vector background when present
  if (!usedPdfBackground && opts.templateDrawOps && opts.templateDrawOps.length > 0) {
    renderTemplateDrawOpsToRgba(canvas, width, height, opts.templateDrawOps, scaleX, scaleY);
  } else if (!usedPdfBackground && opts.regions && opts.regions.length > 0) {
    // Fallback subtle region outlines if pdftoppm wasn't available
    const borderCol: RgbaColor = { r: 210, g: 216, b: 226, a: 0.9 };
    const labelCol: RgbaColor = { r: 100, g: 116, b: 139, a: 0.9 };
    for (const reg of opts.regions) {
      const rx = reg.rect.xPt * scaleX;
      const ry = reg.rect.yPt * scaleY;
      const rw = reg.rect.widthPt * scaleX;
      const rh = reg.rect.heightPt * scaleY;
      drawRectOutline(canvas, width, height, rx, ry, rw, rh, borderCol, 1);
      const lbl = reg.time ?? reg.label ?? reg.date ?? '';
      if (lbl) {
        drawBitmapText(canvas, width, height, lbl.slice(0, 20), rx + 4, ry + 4, Math.max(20, rw - 8), Math.max(12, rh - 6), 1, labelCol);
      }
    }
  }

  if (opts.pageData) {
    // 1. Highlighters first (underneath pen ink)
    for (const s of opts.pageData.strokes) {
      if (s.tool === 'highlighter') {
        drawInkStroke(canvas, width, height, s, 0, 0, scale);
      }
    }

    // 2. Pen strokes
    for (const s of opts.pageData.strokes) {
      if (s.tool !== 'highlighter') {
        drawInkStroke(canvas, width, height, s, 0, 0, scale);
      }
    }

    // 3. Placed stickers
    for (const stk of opts.pageData.stickers ?? []) {
      const sx = stk.xPt * scaleX;
      const sy = stk.yPt * scaleY;
      const sw = Math.max(4, stk.widthPt * scaleX);
      const sh = Math.max(4, stk.heightPt * scaleY);
      const loaded = opts.loadStickerBytes ? await opts.loadStickerBytes(stk).catch(() => null) : null;
      if (loaded && loaded.format === 'png') {
        const decoded = decodePngToRgba(loaded.bytes);
        if (decoded) {
          compositeRgbaInto(
            canvas,
            width,
            height,
            decoded.rgba,
            decoded.width,
            decoded.height,
            sx,
            sy,
            sw,
            sh,
            stk.opacity ?? 1,
            stk.rotationDeg ?? 0,
          );
          continue;
        }
      }
      if (loaded && loaded.format === 'svg') {
        const svgW = Math.max(16, Math.min(256, Math.round(sw)));
        const svgH = Math.max(16, Math.min(256, Math.round(sh)));
        const svgRgba = rasterizeSimpleSvgToRgba(loaded.bytes.toString('utf8'), svgW, svgH);
        compositeRgbaInto(
          canvas,
          width,
          height,
          svgRgba,
          svgW,
          svgH,
          sx,
          sy,
          sw,
          sh,
          stk.opacity ?? 1,
          stk.rotationDeg ?? 0,
        );
        continue;
      }
      // Subtle placeholder badge if sticker asset is webp or unavailable
      drawRectFilled(canvas, width, height, sx, sy, sw, sh, { r: 251, g: 191, b: 36, a: 0.55 });
      drawRectOutline(canvas, width, height, sx, sy, sw, sh, { r: 217, g: 119, b: 6, a: 0.9 }, 1);
    }

    // 4. Text boxes
    for (const tb of opts.pageData.textBoxes ?? []) {
      renderTextBoxOverlay(canvas, width, height, tb, scaleX, scaleY);
    }
  }

  let curRgba = canvas;
  let curW = width;
  let curH = height;
  let png = encodeRgbaToPng(curRgba, curW, curH);

  // Enforce strict byte cap by progressively downscaling if needed
  let attempts = 0;
  while (png.byteLength > RENDER_INK_PAGE_MAX_BYTES && attempts < 4 && curW > 320 && curH > 320) {
    const nextW = Math.max(256, Math.round(curW * 0.75));
    const nextH = Math.max(256, Math.round(curH * 0.75));
    curRgba = downscaleRgba(curRgba, curW, curH, nextW, nextH);
    curW = nextW;
    curH = nextH;
    png = encodeRgbaToPng(curRgba, curW, curH);
    attempts++;
  }

  return {
    png,
    width: curW,
    height: curH,
    usedPdfBackground,
  };
}

function renderTextBoxOverlay(
  buf: Uint8Array,
  width: number,
  height: number,
  tb: InkNotebookTextBox,
  scaleX: number,
  scaleY: number,
): void {
  const x = tb.xPt * scaleX;
  const y = tb.yPt * scaleY;
  const w = Math.max(24, tb.widthPt * scaleX);
  const h = Math.max(16, tb.heightPt * scaleY);
  const textCol = parseHexColor(tb.color, { r: 31, g: 41, b: 55, a: 1 });

  drawRectFilled(buf, width, height, x, y, w, h, { r: 255, g: 255, b: 255, a: 0.88 });
  drawRectOutline(buf, width, height, x, y, w, h, { r: 148, g: 163, b: 184, a: 0.9 }, 1);
  const pxSize = Math.max(1, Math.min(3, Math.round(((tb.fontSizePt ?? 14) * scaleY) / 11)));
  drawBitmapText(buf, width, height, tb.text, x + 4, y + 4, Math.max(12, w - 8), Math.max(10, h - 8), pxSize, textCol);
}
