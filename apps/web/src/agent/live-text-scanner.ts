import type {
  NativeLiveTextCancelledResult,
  NativeLiveTextScanResult,
} from '../native-bridge.js';

/**
 * Merges Live Text OCR / barcode output into an existing composer draft without
 * losing prior text, separating multi-line blocks cleanly.
 */
export function mergeLiveTextIntoDraft(existing: string, scannedText: string): string {
  const clean = scannedText.replace(/\r\n?/g, '\n').trim();
  if (!clean) return existing;
  const trimmedExisting = existing.trimEnd();
  if (!trimmedExisting) return clean;
  const separator = clean.includes('\n') || trimmedExisting.includes('\n') ? '\n' : ' ';
  return `${trimmedExisting}${separator}${clean}`;
}

/**
 * Maps a cancelled/failed VisionKit Live Text result to an operator-facing
 * error message, or `null` when cancellation should leave the UI untouched.
 */
export function describeLiveTextScanError(
  result: Pick<NativeLiveTextCancelledResult, 'reason'>,
): string | null {
  switch (result.reason) {
    case 'denied':
      return 'Camera access was denied. Enable Camera access for PocketAgent in Settings to scan Live Text.';
    case 'failed':
      return 'Could not finish Live Text scan. Try again.';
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

/** Extracts clean text from a completed Live Text result, or `null` if cancelled/empty. */
export function extractLiveTextScanText(result: NativeLiveTextScanResult): string | null {
  if (!result || result.status !== 'done') return null;
  const trimmed = typeof result.text === 'string' ? result.text.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}
