import type {
  NativeDocumentScanCancelledResult,
  NativeDocumentScanResult,
} from '../native-bridge.js';

const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;

/**
 * Decodes base64 directly via `atob` (never `fetch('data:...')`, which
 * `APP_CSP` blocks under `connect-src 'self' ws: wss:`).
 */
export function decodeDocumentScanBase64(base64: string): Uint8Array | null {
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

export function isValidPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_SIGNATURE.length) return false;
  for (let i = 0; i < PDF_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PDF_SIGNATURE[i]) return false;
  }
  return true;
}

export function isValidJpegBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < JPEG_SIGNATURE.length) return false;
  for (let i = 0; i < JPEG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== JPEG_SIGNATURE[i]) return false;
  }
  return true;
}

export function formatDocumentScanFilename(
  ext: 'pdf' | 'jpg',
  createdAt?: string,
  pageNumber?: number,
): string {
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
  const pageSuffix = pageNumber !== undefined ? `-p${pageNumber}` : '';
  return `scan-${stamp}${pageSuffix}.${ext}`;
}

/**
 * Converts a completed VisionKit scan payload (`pdf` or `jpeg` pages) into
 * browser `File` objects ready to hand to `NotesQuickCaptureSheet` or `PromptBox`.
 * Returns `[]` on cancellation or invalid/corrupt payloads.
 */
export function documentScanResultToFiles(result: NativeDocumentScanResult): File[] {
  if (!result || result.status !== 'done') return [];

  if (result.outputFormat === 'pdf') {
    const bytes = decodeDocumentScanBase64(result.pdfBase64);
    if (!bytes || !isValidPdfBytes(bytes)) return [];
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return [
      new File([copy], formatDocumentScanFilename('pdf', result.createdAt), {
        type: 'application/pdf',
      }),
    ];
  }

  if (result.outputFormat === 'jpeg' && Array.isArray(result.pages)) {
    const files: File[] = [];
    const multi = result.pages.length > 1;
    for (let i = 0; i < result.pages.length; i += 1) {
      const page = result.pages[i];
      if (!page) continue;
      const bytes = decodeDocumentScanBase64(page.jpegBase64);
      if (!bytes || !isValidJpegBytes(bytes)) continue;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const filename = formatDocumentScanFilename(
        'jpg',
        result.createdAt,
        multi ? i + 1 : undefined,
      );
      files.push(new File([copy], filename, { type: 'image/jpeg' }));
    }
    return files;
  }

  return [];
}

/**
 * Maps a cancelled/failed scan result to an operator-facing message, or `null`
 * when cancellation should silently leave the UI untouched.
 */
export function describeDocumentScanError(
  result: Pick<NativeDocumentScanCancelledResult, 'reason'>,
): string | null {
  switch (result.reason) {
    case 'too_large':
      return 'Scanned document is too large to attach — try scanning fewer pages.';
    case 'failed':
      return 'Could not finish scanning the document. Try again.';
    case 'user':
    case 'empty':
    case 'unavailable':
    case 'busy':
    case 'dismissed':
    case 'locked':
    default:
      return null;
  }
}
