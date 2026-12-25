import type {
  NativeQuickLookCancelledResult,
  NativeQuickLookResult,
} from '../native-bridge.js';

const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47] as const; // \x89PNG
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;

const EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const ALLOWED_QUICKLOOK_MIMES: ReadonlySet<string> = new Set(Object.values(EXTENSION_TO_MIME));

const MARKUP_SUPPORTED_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
]);

/**
 * Resolves a Quick Look allowlisted MIME type from an explicit media type or filename extension.
 * Returns `null` if the file type is not supported by native Quick Look.
 */
export function inferQuickLookMimeType(
  filename: string,
  explicitMimeType?: string | null,
): string | null {
  if (typeof explicitMimeType === 'string') {
    const base = explicitMimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (ALLOWED_QUICKLOOK_MIMES.has(base)) {
      return base;
    }
  }
  const cleanName = filename.split('/').pop()?.split('\\').pop() ?? '';
  const dot = cleanName.lastIndexOf('.');
  if (dot <= 0 || dot === cleanName.length - 1) return null;
  const ext = cleanName.slice(dot + 1).toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? null;
}

export function supportsQuickLookMarkup(mimeType: string | null | undefined): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return MARKUP_SUPPORTED_MIMES.has(base);
}

/**
 * Decodes base64 directly via `atob` (never `fetch('data:...')`, which
 * `APP_CSP` blocks under `connect-src 'self' ws: wss:`).
 */
export function decodeQuickLookBase64(base64: string): Uint8Array | null {
  if (typeof base64 !== 'string') return null;
  const compact = base64.replace(/\s+/g, '');
  if (!compact || !BASE64_RE.test(compact) || compact.length % 4 === 1) return null;
  try {
    const binary = atob(compact);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function matchesSignature(bytes: Uint8Array, sig: readonly number[]): boolean {
  if (bytes.byteLength < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Converts a completed Quick Look Markup result (`status === 'done' && annotated`)
 * into a browser `File` ready to drop into chat (`PromptBox`) or upload to Notes.
 * Returns `null` on cancel, unmodified dismissal, or invalid payloads.
 */
export function quickLookResultToFile(result: NativeQuickLookResult): File | null {
  if (!result || result.status !== 'done' || !result.annotated) return null;
  if (!supportsQuickLookMarkup(result.mimeType)) return null;
  const bytes = decodeQuickLookBase64(result.dataBase64);
  if (!bytes || bytes.byteLength === 0) return null;

  if (result.mimeType === 'application/pdf' && !matchesSignature(bytes, PDF_SIGNATURE)) {
    return null;
  }
  if (result.mimeType === 'image/png' && !matchesSignature(bytes, PNG_SIGNATURE)) {
    return null;
  }
  if (result.mimeType === 'image/jpeg' && !matchesSignature(bytes, JPEG_SIGNATURE)) {
    return null;
  }

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const safeName =
    result.filename
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
      .trim() || 'annotated-preview';
  return new File([copy], safeName, { type: result.mimeType });
}

/**
 * Maps a cancelled/failed Quick Look result to an operator-facing message, or `null`
 * when cancel / unmodified dismissal should leave the UI completely untouched.
 */
export function describeQuickLookError(
  result: Pick<NativeQuickLookCancelledResult, 'reason'>,
): string | null {
  switch (result.reason) {
    case 'too_large':
      return 'File is too large for Quick Look preview or annotated return.';
    case 'fetch_failed':
      return 'Could not load the file for Quick Look preview.';
    case 'unauthorized_origin':
      return 'Refused to open a cross-origin file in Quick Look.';
    case 'failed':
      return 'Quick Look could not open or save this file.';
    case 'user':
    case 'unmodified':
    case 'unavailable':
    case 'busy':
    case 'dismissed':
    case 'locked':
    default:
      return null;
  }
}
