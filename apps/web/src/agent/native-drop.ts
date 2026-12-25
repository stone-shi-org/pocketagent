import {
  MAX_NATIVE_DROP_FILE_BYTES,
  MAX_NATIVE_DROP_ITEMS,
  MAX_NATIVE_DROP_TOTAL_BYTES,
  type NativeDropEventDetail,
  type NativeDropItem,
} from '../native-bridge.js';

/**
 * PA-352: Helpers for handling `pocketagent:native-drop` payloads delivered
 * from iPad Split-View / Slide Over `UIDropInteraction` into Chat (`PromptBox`)
 * and Notes (`NotesVaultPage` / `NotesQuickCaptureSheet`).
 *
 * Strict no-op in regular browsers: none of these listeners attach unless
 * `nativeBridge.capabilities.nativeDrop` is `true`.
 */

const ALLOWED_DROP_FILE_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/bmp',
]);

function decodeBase64ToBytes(base64: string): Uint8Array | null {
  try {
    const clean = base64.replace(/\s+/g, '');
    if (!clean) return null;
    if (typeof atob === 'function') {
      const binary = atob(clean);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(clean, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeDropFileName(raw: string | null | undefined, mimeType: string, idx: number): string {
  const extByMime: Record<string, string> = {
    'application/pdf': 'pdf',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'image/tiff': 'tiff',
    'image/bmp': 'bmp',
  };
  const fallbackExt = extByMime[mimeType] ?? 'bin';
  const fallback = `${mimeType === 'application/pdf' ? 'document' : 'image'}-${idx + 1}.${fallbackExt}`;
  if (typeof raw !== 'string') return fallback;
  const lastSeg = (raw.replace(/\\/g, '/').split('/').pop() ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\ufeff\u202a-\u202e\u2066-\u2069:]/g, '')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  if (!lastSeg || lastSeg === '.' || lastSeg === '..') return fallback;
  return lastSeg.slice(0, 200);
}

function isSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Decodes validated `image` and `pdf` drop items into browser `File` objects,
 * enforcing the MIME allowlist, 5-item cap, 20 MiB per-file cap, and 20 MiB
 * cumulative budget.
 */
export function nativeDropItemsToFiles(items: readonly NativeDropItem[]): File[] {
  if (typeof File === 'undefined') return [];
  const files: File[] = [];
  let totalBytes = 0;

  for (let i = 0; i < items.length && files.length < MAX_NATIVE_DROP_ITEMS; i += 1) {
    const item = items[i];
    if (!item || (item.kind !== 'image' && item.kind !== 'pdf')) continue;
    const mime = item.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!ALLOWED_DROP_FILE_MIMES.has(mime)) continue;
    if (!item.dataBase64) continue;
    const bytes = decodeBase64ToBytes(item.dataBase64);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_NATIVE_DROP_FILE_BYTES) {
      continue;
    }
    if (totalBytes + bytes.byteLength > MAX_NATIVE_DROP_TOTAL_BYTES) continue;
    totalBytes += bytes.byteLength;
    const name = sanitizeDropFileName(item.filename, mime, files.length);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    files.push(new File([copy.buffer], name, { type: mime }));
  }

  return files;
}

export function extractNativeDropUrls(items: readonly NativeDropItem[]): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || item.kind !== 'url' || typeof item.url !== 'string') continue;
    const safe = isSafeHttpUrl(item.url);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    urls.push(safe);
  }
  return urls;
}

export function extractNativeDropTexts(items: readonly NativeDropItem[]): string[] {
  const texts: string[] = [];
  for (const item of items) {
    if (!item || item.kind !== 'text' || typeof item.text !== 'string') continue;
    const trimmed = item.text.replace(/\0/g, '').trim();
    if (!trimmed) continue;
    texts.push(trimmed);
  }
  return texts;
}

/**
 * Inserts dropped URLs and/or plain text cleanly into an active Chat prompt
 * draft without overwriting existing typed text or duplicating an identical snippet.
 */
export function mergeNativeDropIntoDraft(
  existingDraft: string,
  dropped: { readonly urls: readonly string[]; readonly texts: readonly string[] },
): string {
  const additions: string[] = [];
  for (const url of dropped.urls) {
    if (!existingDraft.includes(url)) {
      additions.push(url);
    }
  }
  for (const text of dropped.texts) {
    if (!existingDraft.includes(text)) {
      additions.push(text);
    }
  }
  if (additions.length === 0) return existingDraft;
  const block = additions.join('\n\n');
  if (existingDraft.trim().length === 0) return block;
  return `${existingDraft.trimEnd()}\n\n${block}`;
}

export interface NotesNativeDropPlan {
  readonly target: 'clip' | 'daily';
  readonly clipUrl: string | null;
  readonly text: string;
  readonly files: readonly File[];
}

/**
 * Classifies a `pocketagent:native-drop` event onto `NotesVaultPage`:
 * - URL with no files -> opens Quick Capture in `'clip'` mode pre-filled with the URL (+ optional note text).
 * - Files (images/PDFs) or plain text -> opens Quick Capture in `'daily'` mode with staged files and/or text.
 * Returns `null` if the payload contains no actionable items.
 */
export function classifyNotesNativeDrop(detail: NativeDropEventDetail): NotesNativeDropPlan | null {
  const files = nativeDropItemsToFiles(detail.items);
  const urls = extractNativeDropUrls(detail.items);
  const texts = extractNativeDropTexts(detail.items);

  if (files.length === 0 && urls.length === 0 && texts.length === 0) {
    return null;
  }

  if (files.length === 0 && urls.length > 0) {
    const primaryUrl = urls[0]!;
    const extraParts = [...urls.slice(1), ...texts];
    return {
      target: 'clip',
      clipUrl: primaryUrl,
      text: extraParts.join('\n\n'),
      files: [],
    };
  }

  const combinedText = [...urls, ...texts].join('\n\n');
  return {
    target: 'daily',
    clipUrl: null,
    text: combinedText,
    files,
  };
}
