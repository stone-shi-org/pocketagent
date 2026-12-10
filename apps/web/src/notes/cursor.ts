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

// ---- PA-256: Mode-switch cursor & scroll preservation helpers ---------------

export type CursorCoordinateSpace = 'codemirror' | 'textarea';

/** Selection range preserving anchor/head direction (important for backwards selections). */
export interface ModeCursorSelection {
  anchor: number;
  head: number;
}

/** Viewport anchor identifying which 1-based source line sits at the top of the viewport. */
export interface ModeScrollAnchor {
  /** 1-based line number in the full source document. */
  line: number;
  /** Desired pixel distance from scroll container top to the anchor block's top edge. */
  offsetPx: number;
  /** True when the source container was scrolled all the way to the top (`scrollTop <= 1`). */
  atTop: boolean;
}

/** Geometry of a rendered Read-mode block carrying `data-source-line`. */
export interface RenderedBlockAnchor {
  /** 1-based line number in the full source document. */
  line: number;
  /** Block top coordinate (viewport-relative for Read → Edit; scroll-content-relative for Edit → Read). */
  top: number;
  /** Block bottom coordinate in the same coordinate space as `top`. */
  bottom: number;
}

/** Last edit-mode cursor saved when switching Edit → Read so Read → Edit can restore it if unedited. */
export interface SavedEditPosition {
  notePath: string;
  content: string;
  selection: ModeCursorSelection;
  coordinateSpace: CursorCoordinateSpace;
}

/** One-shot scroll/cursor restore instruction passed across a Read ↔ Live ↔ Source transition. */
export interface ModeRestoreTarget {
  seq: number;
  notePath: string;
  anchor: ModeScrollAnchor;
  selection?: ModeCursorSelection;
  /** True for Live ↔ Source where CodeMirror stays mounted and already holds the exact selection. */
  preserveExistingSelection?: boolean;
  restoreFocus?: boolean;
}

/** Layout metrics needed to map wrapped `<textarea>` scroll positions to/from 1-based source lines. */
export interface TextareaScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  contentWidthPx: number;
  lineHeightPx: number;
  charWidthPx: number;
  paddingTopPx: number;
  paddingBottomPx: number;
}

function normalizeForCoordinateSpace(text: string, space: CursorCoordinateSpace): string {
  if (space === 'codemirror') {
    return normalizeForCodeMirrorOffsets(text);
  }
  // HTML `<textarea>.value` normalizes CRLF to LF per the DOM specification.
  return text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
}

/** Returns the 1-based total line count of `text` (at least 1). */
export function countSourceLines(text: string): number {
  if (text.length === 0) return 1;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

/**
 * Returns the 0-based character offset of column 0 on 1-based `lineNumber` in
 * `text` using the coordinate space of the target editor.
 */
export function lineNumberToOffset(
  text: string,
  lineNumber: number,
  coordinateSpace: CursorCoordinateSpace = 'codemirror',
): number {
  const normalized = normalizeForCoordinateSpace(text, coordinateSpace);
  return lineColToOffset(normalized, Math.max(0, Math.floor(lineNumber) - 1), 0);
}

/**
 * Returns the 1-based line number containing `offset` in `text` within
 * `coordinateSpace`.
 */
export function offsetToLineNumber(
  text: string,
  offset: number,
  coordinateSpace: CursorCoordinateSpace = 'codemirror',
): number {
  const normalized = normalizeForCoordinateSpace(text, coordinateSpace);
  return offsetToLineCol(normalized, offset).line + 1;
}

/**
 * Maps a cursor/selection between CodeMirror and `<textarea>` coordinate spaces
 * (handling mixed CRLF/LF documents cleanly if the viewport changes while in Read mode).
 */
export function convertSelectionCoordinateSpace(
  text: string,
  selection: ModeCursorSelection,
  from: CursorCoordinateSpace,
  to: CursorCoordinateSpace,
): ModeCursorSelection {
  const targetNorm = normalizeForCoordinateSpace(text, to);
  if (from === to) {
    return {
      anchor: clamp(selection.anchor, 0, targetNorm.length),
      head: clamp(selection.head, 0, targetNorm.length),
    };
  }
  const sourceNorm = normalizeForCoordinateSpace(text, from);
  const anchorLc = offsetToLineCol(sourceNorm, selection.anchor);
  const headLc = offsetToLineCol(sourceNorm, selection.head);
  return {
    anchor: lineColToOffset(targetNorm, anchorLc.line, anchorLc.col),
    head: lineColToOffset(targetNorm, headLc.line, headLc.col),
  };
}

/**
 * Given rendered Read-mode blocks with viewport-relative `top` and `bottom`
 * (`elRect.top - containerRect.top`), picks the top visible block and returns
 * its 1-based source line and vertical viewport offset.
 */
export function findTopVisibleRenderedBlock(
  blocks: readonly RenderedBlockAnchor[],
  opts: {
    totalLines?: number;
    snapTopThresholdPx?: number;
    minVisiblePx?: number;
  } = {},
): ModeScrollAnchor | null {
  if (blocks.length === 0) return null;
  const minVisiblePx = opts.minVisiblePx ?? 4;
  const snapTopThresholdPx = opts.snapTopThresholdPx ?? 48;

  // 1. Prefer the first block whose top edge sits cleanly near the top of the viewport.
  let topCandidate: RenderedBlockAnchor | null = null;
  for (const block of blocks) {
    if (block.bottom <= minVisiblePx) continue;
    if (block.top < -minVisiblePx || block.top > snapTopThresholdPx) continue;
    if (
      !topCandidate ||
      block.top < topCandidate.top - 1 ||
      (Math.abs(block.top - topCandidate.top) <= 1 && block.line > topCandidate.line)
    ) {
      topCandidate = block;
    }
  }
  if (topCandidate) {
    return {
      line: topCandidate.line,
      offsetPx: Math.round(topCandidate.top),
      atTop: false,
    };
  }

  // 2. Otherwise check for a tall block spanning the top edge of the viewport,
  //    preferring the deepest / latest-line block (e.g. a `<p>` inside a `<blockquote>`).
  let spanning: RenderedBlockAnchor | null = null;
  for (const block of blocks) {
    if (block.top < -minVisiblePx && block.bottom > minVisiblePx) {
      if (!spanning || block.line >= spanning.line) {
        spanning = block;
      }
    }
  }
  if (spanning) {
    let nextLine: number | null = null;
    for (const block of blocks) {
      if (block.line > spanning.line && (nextLine === null || block.line < nextLine)) {
        nextLine = block.line;
      }
    }
    const endLine =
      nextLine !== null
        ? Math.max(spanning.line, nextLine - 1)
        : Math.max(spanning.line, opts.totalLines ?? spanning.line);
    const height = spanning.bottom - spanning.top;
    if (endLine > spanning.line && height > 0) {
      const frac = clamp(-spanning.top / height, 0, 1);
      const interpolated = spanning.line + Math.floor(frac * (endLine - spanning.line));
      return { line: interpolated, offsetPx: 0, atTop: false };
    }
    return {
      line: spanning.line,
      offsetPx: Math.round(spanning.top),
      atTop: false,
    };
  }

  // 3. No block near or spanning top (e.g. below frontmatter Properties card): pick first visible block.
  let firstVisible: RenderedBlockAnchor | null = null;
  for (const block of blocks) {
    if (block.bottom <= minVisiblePx) continue;
    if (
      !firstVisible ||
      block.top < firstVisible.top - 1 ||
      (Math.abs(block.top - firstVisible.top) <= 1 && block.line > firstVisible.line)
    ) {
      firstVisible = block;
    }
  }
  if (firstVisible) {
    return {
      line: firstVisible.line,
      offsetPx: Math.round(firstVisible.top),
      atTop: false,
    };
  }

  // 4. Scrolled past every block: anchor to the last block.
  const last = blocks[blocks.length - 1]!;
  return { line: last.line, offsetPx: 0, atTop: false };
}

/**
 * Computes the inclusive 1-based source line range currently visible inside a
 * Read-mode viewport (`[0, viewportHeight]`).
 */
export function findVisibleLineRange(
  blocks: readonly RenderedBlockAnchor[],
  viewportHeight: number,
  totalLines?: number,
): { minLine: number; maxLine: number } | null {
  if (blocks.length === 0 || viewportHeight <= 0) return null;
  const topAnchor = findTopVisibleRenderedBlock(blocks, {
    ...(totalLines !== undefined ? { totalLines } : {}),
  });
  if (!topAnchor) return null;

  let maxLine = topAnchor.line;
  let nextBelowLine: number | null = null;
  for (const block of blocks) {
    if (block.top < viewportHeight && block.bottom > 0) {
      if (block.line > maxLine) maxLine = block.line;
    } else if (block.top >= viewportHeight) {
      if (nextBelowLine === null || block.line < nextBelowLine) {
        nextBelowLine = block.line;
      }
    }
  }

  const extendedMax =
    nextBelowLine !== null
      ? Math.max(maxLine, nextBelowLine - 1)
      : Math.max(maxLine, totalLines ?? maxLine);
  return { minLine: topAnchor.line, maxLine: extendedMax };
}

/**
 * Given rendered Read-mode blocks with scroll-content-relative `top`/`bottom`
 * (`elRect.top - containerRect.top + container.scrollTop`) and an edit-mode
 * `anchor`, computes the Read container `scrollTop` that keeps the same section
 * visible on screen.
 */
export function computeReadScrollTopForAnchor(
  blocks: readonly RenderedBlockAnchor[],
  anchor: ModeScrollAnchor,
  opts: {
    viewportHeight: number;
    scrollHeight: number;
    totalLines?: number;
  },
): number {
  const maxScroll = Math.max(0, opts.scrollHeight - opts.viewportHeight);
  if (anchor.atTop || anchor.line <= 1 || blocks.length === 0 || maxScroll === 0) {
    return 0;
  }

  // Deduplicate by line, keeping the innermost/last block for each distinct line.
  const byLine = new Map<number, RenderedBlockAnchor>();
  for (const block of blocks) {
    byLine.set(block.line, block);
  }
  const sorted = Array.from(byLine.values()).sort((a, b) => a.line - b.line);
  if (sorted.length === 0) return 0;

  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const maxOffset = Math.max(0, Math.min(80, Math.round(opts.viewportHeight / 3)));
  const desiredOffset = clamp(anchor.offsetPx, 0, maxOffset);

  let rawTop: number;
  if (anchor.line < first.line) {
    // Line sits inside frontmatter or leading blank lines before the first rendered body block.
    const frac = clamp((anchor.line - 1) / Math.max(1, first.line - 1), 0, 1);
    rawTop = frac * Math.max(0, first.top - desiredOffset);
  } else if (anchor.line > last.line) {
    const total = Math.max(last.line + 1, opts.totalLines ?? last.line + 1);
    const frac = clamp((anchor.line - last.line) / Math.max(1, total - last.line), 0, 1);
    rawTop = last.top + frac * Math.max(0, last.bottom - last.top) - desiredOffset;
  } else {
    let exact: RenderedBlockAnchor | null = null;
    let prev = first;
    let next: RenderedBlockAnchor | null = null;
    for (const block of sorted) {
      if (block.line === anchor.line) {
        exact = block;
        break;
      }
      if (block.line < anchor.line) {
        prev = block;
      } else {
        next = block;
        break;
      }
    }
    if (exact) {
      rawTop = exact.top - desiredOffset;
    } else if (next) {
      const frac = clamp((anchor.line - prev.line) / Math.max(1, next.line - prev.line), 0, 1);
      rawTop = prev.top + frac * Math.max(0, next.top - prev.top);
    } else {
      rawTop = prev.top - desiredOffset;
    }
  }

  return Math.round(clamp(rawTop, 0, maxScroll));
}

/**
 * Resolves the editor cursor/selection when switching Read → Edit:
 * - Restores the previous edit cursor if the note has not been edited since
 *   leaving Edit mode AND either the user did not scroll away in Read mode or
 *   that cursor's line is still inside Read mode's visible viewport.
 * - Otherwise places the cursor at the start of Read mode's top visible block
 *   (skipping collapsed frontmatter when anchored at the very top).
 */
export function resolveReadToEditCursor(params: {
  content: string;
  anchor: ModeScrollAnchor;
  savedEdit: SavedEditPosition | null;
  readScrolledAway: boolean;
  visibleLineRange: { minLine: number; maxLine: number } | null;
  targetCoordinateSpace: CursorCoordinateSpace;
  frontmatterBodyLine?: number;
}): ModeCursorSelection {
  const {
    content,
    anchor,
    savedEdit,
    readScrolledAway,
    visibleLineRange,
    targetCoordinateSpace,
    frontmatterBodyLine,
  } = params;

  if (savedEdit && savedEdit.content === content) {
    const mapped = convertSelectionCoordinateSpace(
      content,
      savedEdit.selection,
      savedEdit.coordinateSpace,
      targetCoordinateSpace,
    );
    const savedLine = offsetToLineNumber(content, mapped.head, targetCoordinateSpace);
    const stillVisible =
      visibleLineRange !== null &&
      savedLine >= visibleLineRange.minLine &&
      savedLine <= visibleLineRange.maxLine;
    if (!readScrolledAway || stillVisible) {
      return mapped;
    }
  }

  const targetLine =
    anchor.atTop && frontmatterBodyLine !== undefined && anchor.line < frontmatterBodyLine
      ? frontmatterBodyLine
      : anchor.line;
  const pos = lineNumberToOffset(content, targetLine, targetCoordinateSpace);
  return { anchor: pos, head: pos };
}

function estimateTextareaVisualRows(
  lines: readonly string[],
  metrics: TextareaScrollMetrics,
): { rowOffsets: number[]; totalRows: number; scale: number; lineHeight: number } {
  const lineHeight = Math.max(1, metrics.lineHeightPx);
  const charWidth = Math.max(1, metrics.charWidthPx);
  const charsPerRow = Math.max(1, Math.floor(Math.max(charWidth, metrics.contentWidthPx) / charWidth));
  const rowOffsets: number[] = new Array(lines.length);
  let totalRows = 0;
  for (let i = 0; i < lines.length; i++) {
    rowOffsets[i] = totalRows;
    const len = lines[i]!.length;
    totalRows += Math.max(1, Math.ceil(len / charsPerRow));
  }
  const estimatedTextHeight = Math.max(lineHeight, totalRows * lineHeight);
  const actualTextHeight = Math.max(
    lineHeight,
    metrics.scrollHeight - metrics.paddingTopPx - metrics.paddingBottomPx,
  );
  // Self-calibrate against actual DOM `scrollHeight` so word-wrapping never drifts cumulatively.
  const scale = actualTextHeight / estimatedTextHeight;
  return { rowOffsets, totalRows, scale, lineHeight };
}

/**
 * Maps a Phone `<textarea>` scroll position to a 1-based source line anchor,
 * accounting for wrapped lines and calibrating against `scrollHeight`.
 */
export function textareaScrollTopToAnchor(
  text: string,
  metrics: TextareaScrollMetrics,
): ModeScrollAnchor {
  if (metrics.scrollTop <= 1) {
    return { line: 1, offsetPx: Math.round(metrics.paddingTopPx), atTop: true };
  }
  const normalized = normalizeForCoordinateSpace(text, 'textarea');
  const lines = normalized.split('\n');
  if (lines.length === 0) {
    return { line: 1, offsetPx: Math.round(metrics.paddingTopPx), atTop: true };
  }

  const { rowOffsets, totalRows, scale, lineHeight } = estimateTextareaVisualRows(lines, metrics);
  const effectiveRowHeight = lineHeight * scale;
  const contentScroll = Math.max(0, metrics.scrollTop - metrics.paddingTopPx);

  let chosenIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineBottomRow = i + 1 < lines.length ? rowOffsets[i + 1]! : totalRows;
    const lineBottomPx = lineBottomRow * effectiveRowHeight;
    if (lineBottomPx - contentScroll >= 4) {
      chosenIdx = i;
      break;
    }
    chosenIdx = i;
  }

  const lineTopPx = rowOffsets[chosenIdx]! * effectiveRowHeight + metrics.paddingTopPx;
  return {
    line: chosenIdx + 1,
    offsetPx: Math.round(lineTopPx - metrics.scrollTop),
    atTop: false,
  };
}

/**
 * Maps a 1-based source line anchor back to a Phone `<textarea>` `scrollTop`,
 * keeping that source line at `anchor.offsetPx` below the viewport top.
 */
export function anchorToTextareaScrollTop(
  text: string,
  anchor: ModeScrollAnchor,
  metrics: TextareaScrollMetrics,
): number {
  const maxScroll = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  if (anchor.atTop || anchor.line <= 1 || maxScroll === 0) return 0;

  const normalized = normalizeForCoordinateSpace(text, 'textarea');
  const lines = normalized.split('\n');
  if (lines.length === 0) return 0;

  const { rowOffsets, scale, lineHeight } = estimateTextareaVisualRows(lines, metrics);
  const idx = clamp(Math.floor(anchor.line) - 1, 0, lines.length - 1);
  const lineTopPx = rowOffsets[idx]! * lineHeight * scale + metrics.paddingTopPx;
  const desired = lineTopPx - anchor.offsetPx;
  return Math.round(clamp(desired, 0, maxScroll));
}
