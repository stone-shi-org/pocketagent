/**
 * PA-189 (Notes 2): Preserves textarea cursor/selection across an in-place
 * live reload when an outside edit modifies the open note without unsaved
 * local changes.
 */

export interface CursorRange {
  start: number;
  end: number;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  const safe = clamp(offset, 0, text.length);
  let line = 0;
  let lastNewline = -1;
  for (let i = 0; i < safe; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNewline = i;
    }
  }
  return { line, col: safe - lastNewline - 1 };
}

function lineColToOffset(text: string, targetLine: number, targetCol: number): number {
  if (targetLine <= 0) {
    const firstNl = text.indexOf('\n');
    const lineLen = firstNl === -1 ? text.length : firstNl;
    return clamp(targetCol, 0, lineLen);
  }
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      if (line === targetLine) {
        lineStart = i + 1;
        const nextNl = text.indexOf('\n', lineStart);
        const lineLen = nextNl === -1 ? text.length - lineStart : nextNl - lineStart;
        return lineStart + clamp(targetCol, 0, lineLen);
      }
    }
  }
  return text.length;
}

function mapSingleOffset(prevText: string, nextText: string, prevOffset: number): number {
  const clampedPrev = clamp(prevOffset, 0, prevText.length);
  if (prevText === nextText) return clampedPrev;

  // Compute common prefix and common suffix lengths between old and new text.
  let prefix = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix++;
  }

  // Edit happened strictly after this cursor position: offset is untouched.
  if (clampedPrev <= prefix) {
    return clampedPrev;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) ===
      nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix++;
  }

  // Edit happened strictly before this cursor position: shift by net delta so
  // the cursor stays pinned to the exact same text.
  if (clampedPrev >= prevText.length - suffix) {
    const delta = nextText.length - prevText.length;
    return clamp(clampedPrev + delta, 0, nextText.length);
  }

  // Cursor was inside the edited region: preserve (line, col) clamped to the new line.
  const { line, col } = offsetToLineCol(prevText, clampedPrev);
  return lineColToOffset(nextText, line, col);
}

export function preserveCursorPosition(
  prevText: string,
  nextText: string,
  selectionStart: number,
  selectionEnd: number,
): CursorRange {
  const nextStart = mapSingleOffset(prevText, nextText, selectionStart);
  if (selectionStart === selectionEnd) {
    return { start: nextStart, end: nextStart };
  }
  const nextEnd = mapSingleOffset(prevText, nextText, selectionEnd);
  return nextStart <= nextEnd ? { start: nextStart, end: nextEnd } : { start: nextEnd, end: nextStart };
}

/**
 * Normalizes raw disk text into the same line-break coordinate space that
 * CodeMirror 6 uses when configured with `detectLineSeparator`: pure-CRLF
 * documents count each `\r\n` as 1 line-break character in `state.doc`, while
 * LF and mixed-line-ending documents split strictly on `\n`.
 *
 * Kept free of `@codemirror/*` imports so `NotesVaultPage` never pulls
 * CodeMirror into the phone bundle.
 */
function normalizeForCodeMirrorOffsets(raw: string): string {
  if (!raw.includes('\r\n')) return raw;
  let crlfCount = 0;
  let bareLfCount = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 10) {
      if (i > 0 && raw.charCodeAt(i - 1) === 13) crlfCount++;
      else bareLfCount++;
    }
  }
  return crlfCount > 0 && bareLfCount === 0 ? raw.replace(/\r\n/g, '\n') : raw;
}

/**
 * PA-194: Maps a CodeMirror 6 selection range across an in-place reload of raw
 * disk content, avoiding offset drift on CRLF files and LF↔CRLF conversions.
 */
export function preserveCodeMirrorCursorPosition(
  prevRawText: string,
  nextRawText: string,
  selectionStart: number,
  selectionEnd: number,
): CursorRange {
  return preserveCursorPosition(
    normalizeForCodeMirrorOffsets(prevRawText),
    normalizeForCodeMirrorOffsets(nextRawText),
    selectionStart,
    selectionEnd,
  );
}
