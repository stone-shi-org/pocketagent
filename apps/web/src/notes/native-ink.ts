import {
  INK_PAGE_COORD_MAX_PT,
  INK_PAGE_COORD_MIN_PT,
  MAX_INK_PAGE_POINTS_PER_STROKE,
  MAX_INK_PAGE_STROKES,
  generateUlid,
  type InkNotebookPoint,
  type InkNotebookStroke,
} from '@pocketagent/protocol';
import type {
  NativeInkDoneResult,
  NativeInkVectorPayload,
} from '../native-bridge.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MIN_PNG_BYTES = 33;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function round(value: number, places: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** places;
  const out = Math.round(value * factor) / factor;
  return Object.is(out, -0) ? 0 : out;
}

/**
 * Decodes a base64 string directly via `atob` (never `fetch('data:...')`, which
 * `APP_CSP` blocks under `connect-src 'self' ws: wss:`).
 */
export function decodeNativeInkBase64(base64: string): Uint8Array | null {
  if (typeof base64 !== 'string') return null;
  const compact = base64.trim();
  if (!compact || !BASE64_RE.test(compact)) return null;
  const normalized = compact.replace(/\s+/g, '');
  if (normalized.length % 4 === 1) return null;
  try {
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function isValidPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MIN_PNG_BYTES) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Builds a `data:image/png;base64,...` URL compatible with `APP_CSP`
 * (`img-src 'self' data:`; `blob:` is intentionally disallowed for `<img>`).
 */
export function nativeInkPngDataUrl(pngBase64: string): string | null {
  if (typeof pngBase64 !== 'string') return null;
  const compact = pngBase64.replace(/\s+/g, '');
  if (!compact || !BASE64_RE.test(compact)) return null;
  return `data:image/png;base64,${compact}`;
}

export function formatNativeInkFilename(prefix = 'native-ink', createdAt?: string): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'native-ink';
  const parsed = createdAt ? new Date(createdAt) : new Date();
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
  return `${safePrefix}-${stamp}.png`;
}

export function nativeInkResultToPngFile(
  result: Pick<NativeInkDoneResult, 'pngBase64' | 'createdAt'>,
  filename?: string,
): File | null {
  const bytes = decodeNativeInkBase64(result.pngBase64);
  if (!bytes || !isValidPngBytes(bytes)) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], filename ?? formatNativeInkFilename('native-ink', result.createdAt), {
    type: 'image/png',
  });
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface ConvertNativeInkOptions {
  marginRatio?: number;
  idFactory?: () => string;
  nowIso?: string;
}

/**
 * Converts exported PencilKit vector strokes into `InkNotebookStroke[]` fitted
 * uniformly inside a target notebook page (preserving 1:1 aspect ratio and
 * never scaling up strokes that already fit naturally).
 */
export function convertNativeInkStrokesToPageStrokes(
  vector: NativeInkVectorPayload,
  targetWidthPt: number,
  targetHeightPt: number,
  opts: ConvertNativeInkOptions = {},
): InkNotebookStroke[] {
  if (!vector || !Array.isArray(vector.strokes) || vector.strokes.length === 0) {
    return [];
  }
  const pageW = Number.isFinite(targetWidthPt) && targetWidthPt > 0 ? targetWidthPt : 612;
  const pageH = Number.isFinite(targetHeightPt) && targetHeightPt > 0 ? targetHeightPt : 792;
  const marginRatio = clamp(opts.marginRatio ?? 0.08, 0, 0.35);
  const idFactory = opts.idFactory ?? generateUlid;
  const fallbackIso =
    opts.nowIso && ISO_DATETIME_RE.test(opts.nowIso) ? opts.nowIso : new Date().toISOString();

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const stroke of vector.strokes.slice(0, MAX_INK_PAGE_STROKES)) {
    for (const pt of stroke.points.slice(0, MAX_INK_PAGE_POINTS_PER_STROKE)) {
      if (!Number.isFinite(pt.xPt) || !Number.isFinite(pt.yPt)) continue;
      if (pt.xPt < minX) minX = pt.xPt;
      if (pt.yPt < minY) minY = pt.yPt;
      if (pt.xPt > maxX) maxX = pt.xPt;
      if (pt.yPt > maxY) maxY = pt.yPt;
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return [];

  const srcX = Number.isFinite(vector.boundsPt?.x) ? Math.min(minX, vector.boundsPt.x) : minX;
  const srcY = Number.isFinite(vector.boundsPt?.y) ? Math.min(minY, vector.boundsPt.y) : minY;
  const srcMaxX =
    Number.isFinite(vector.boundsPt?.x) && Number.isFinite(vector.boundsPt?.width)
      ? Math.max(maxX, vector.boundsPt.x + vector.boundsPt.width)
      : maxX;
  const srcMaxY =
    Number.isFinite(vector.boundsPt?.y) && Number.isFinite(vector.boundsPt?.height)
      ? Math.max(maxY, vector.boundsPt.y + vector.boundsPt.height)
      : maxY;

  const srcW = Math.max(1, srcMaxX - srcX);
  const srcH = Math.max(1, srcMaxY - srcY);
  const availW = Math.max(1, pageW * (1 - marginRatio * 2));
  const availH = Math.max(1, pageH * (1 - marginRatio * 2));
  const scale = Math.min(1, availW / srcW, availH / srcH);
  const offsetX = (pageW - srcW * scale) / 2;
  const offsetY = (pageH - srcH * scale) / 2;

  const out: InkNotebookStroke[] = [];
  for (const stroke of vector.strokes.slice(0, MAX_INK_PAGE_STROKES)) {
    const points: InkNotebookPoint[] = [];
    for (const pt of stroke.points.slice(0, MAX_INK_PAGE_POINTS_PER_STROKE)) {
      if (!Number.isFinite(pt.xPt) || !Number.isFinite(pt.yPt)) continue;
      const xPt = round(
        clamp(offsetX + (pt.xPt - srcX) * scale, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT),
        2,
      );
      const yPt = round(
        clamp(offsetY + (pt.yPt - srcY) * scale, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT),
        2,
      );
      const pressure = round(clamp(pt.pressure, 0, 2), 3);
      const tiltX = round(clamp(pt.tiltX, -90, 90), 2);
      const tiltY = round(clamp(pt.tiltY, -90, 90), 2);
      const tOffsetMs = round(clamp(pt.tOffsetMs, 0, 86_400_000), 1);
      points.push([xPt, yPt, pressure, tiltX, tiltY, tOffsetMs]);
    }
    if (points.length === 0) continue;

    const rawId = String(idFactory()).replace(/[^A-Za-z0-9_.:-]+/g, '').slice(0, 74) || 'stroke';
    const createdAt = ISO_DATETIME_RE.test(stroke.createdAt) ? stroke.createdAt : fallbackIso;
    const color = HEX_COLOR_RE.test(stroke.color) ? stroke.color.toLowerCase() : '#0b0b0d';
    const tool = stroke.mappedTool === 'highlighter' ? 'highlighter' : 'pen';
    const widthPt = round(clamp((stroke.baseWidthPt > 0 ? stroke.baseWidthPt : 2) * scale, 0.5, 256), 2);
    const opacity = round(clamp(stroke.opacity > 0 ? stroke.opacity : 1, 0.05, 1), 3);

    out.push({
      id: `pk_${rawId}`,
      tool,
      color,
      widthPt,
      opacity,
      createdAt,
      updatedAt: createdAt,
      points,
    });
  }
  return out;
}
