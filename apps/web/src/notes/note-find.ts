import { buildPlainTextIndex, type TextSegment } from './annotations-dom.js';

/**
 * Pure & DOM helpers for in-note search, highlighting, and stepping between
 * matches in Read mode and plain-text / CodeMirror editors.
 */

export const FIND_MARK_ATTR = 'data-pa-note-find';
export const FIND_INDEX_ATTR = 'data-pa-find-index';
export const FIND_MARK_CLASS = 'notes-find-mark';
export const FIND_MARK_ACTIVE_CLASS = 'notes-find-mark--active';
export const MAX_FIND_MATCHES = 2000;

export interface FindTextMatch {
  from: number;
  to: number;
}

/**
 * Finds all non-overlapping case-insensitive substring occurrences of `query`
 * in `text`. Whitespace-only queries return no matches so stray spaces never
 * flood the DOM with thousands of highlight marks.
 */
export function findTextMatches(
  text: string,
  query: string,
  maxMatches = MAX_FIND_MATCHES,
): FindTextMatch[] {
  if (!query || query.trim().length === 0 || text.length === 0 || maxMatches <= 0) {
    return [];
  }
  const needle = query.toLowerCase();
  const haystack = text.toLowerCase();
  const needleLen = needle.length;
  if (needleLen === 0) return [];

  const matches: FindTextMatch[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needleLen && matches.length < maxMatches) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1) break;
    const from = Math.min(found, text.length);
    const to = Math.min(found + needleLen, text.length);
    if (to > from) {
      matches.push({ from, to });
    }
    cursor = found + needleLen;
  }
  return matches;
}

/**
 * Steps the active find-match index forward (`delta = 1`) or backward
 * (`delta = -1`) with wrap-around. Returns `-1` when there are no matches.
 */
export function stepFindMatchIndex(
  currentIndex: number,
  matchCount: number,
  delta: 1 | -1,
): number {
  if (matchCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= matchCount) {
    return delta === 1 ? 0 : matchCount - 1;
  }
  return ((currentIndex + delta) % matchCount + matchCount) % matchCount;
}

/**
 * Finds the index of the first match starting at or after `offset`, wrapping
 * around to `0` when all remaining matches precede `offset`. Returns `-1` when
 * `matches` is empty.
 *
 * Used after replacing a match so self-containing replacements (e.g. replacing
 * `foo` with `foobar`) advance past the inserted text instead of re-selecting it.
 */
export function findNextMatchIndexAfter(
  matches: readonly FindTextMatch[],
  offset: number,
): number {
  if (matches.length === 0) return -1;
  for (let i = 0; i < matches.length; i++) {
    if (matches[i]!.from >= offset) return i;
  }
  return 0;
}

export interface ReplaceSingleResult {
  text: string;
  replaced: boolean;
  /** Offset right after the inserted replacement text (for cursor/scroll placement). */
  replacedEnd: number;
  nextMatchCount: number;
  nextActiveIndex: number;
}

/**
 * Replaces the active case-insensitive occurrence of `query` in `text` with
 * `replacement` (treated literally, with no `$` replacement patterns) and
 * computes the next active match index.
 */
export function replaceFindMatchAt(
  text: string,
  query: string,
  activeIndex: number,
  replacement: string,
  maxMatches = MAX_FIND_MATCHES,
): ReplaceSingleResult {
  const matches = findTextMatches(text, query, maxMatches);
  if (matches.length === 0) {
    return { text, replaced: false, replacedEnd: 0, nextMatchCount: 0, nextActiveIndex: -1 };
  }
  const idx = activeIndex >= 0 && activeIndex < matches.length ? activeIndex : 0;
  const hit = matches[idx]!;
  const nextText = text.slice(0, hit.from) + replacement + text.slice(hit.to);
  const replacedEnd = hit.from + replacement.length;
  const remaining = findTextMatches(nextText, query, maxMatches);
  const nextActiveIndex = findNextMatchIndexAfter(remaining, replacedEnd);
  return {
    text: nextText,
    replaced: true,
    replacedEnd,
    nextMatchCount: remaining.length,
    nextActiveIndex,
  };
}

export interface ReplaceAllResult {
  text: string;
  replacedCount: number;
}

/**
 * Replaces every non-overlapping case-insensitive occurrence of `query` in
 * `text` with `replacement` (treated literally, without regex or `$` patterns).
 */
export function replaceAllFindMatches(
  text: string,
  query: string,
  replacement: string,
): ReplaceAllResult {
  const matches = findTextMatches(text, query, Number.POSITIVE_INFINITY);
  if (matches.length === 0) {
    return { text, replacedCount: 0 };
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const m of matches) {
    parts.push(text.slice(cursor, m.from), replacement);
    cursor = m.to;
  }
  parts.push(text.slice(cursor));
  return {
    text: parts.join(''),
    replacedCount: matches.length,
  };
}

/**
 * Unwraps all `<mark data-pa-note-find="1">` nodes inside `root` and rejoins
 * split sibling text nodes so Read mode's DOM returns to its clean state.
 */
export function clearReadModeFindHighlights(root: HTMLElement): void {
  const marks = root.querySelectorAll(`mark[${FIND_MARK_ATTR}="1"]`);
  if (marks.length === 0) return;

  const touchedParents = new Set<Node>();
  for (const mark of Array.from(marks)) {
    const parent = mark.parentNode;
    if (!parent) continue;
    touchedParents.add(parent);
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }
  for (const parent of touchedParents) {
    if (typeof (parent as Element).normalize === 'function') {
      (parent as Element).normalize();
    }
  }
}

interface FindSegmentSlice {
  localStart: number;
  localEnd: number;
  matchIndex: number;
}

function isInterBlockPureNewlineSegment(seg: TextSegment): boolean {
  if (seg.blockEl !== null) return false;
  const text = seg.node.textContent || '';
  return text.length > 0 && /^[\r\n\t ]+$/.test(text) && /[\r\n]/.test(text);
}

/**
 * Wraps every case-insensitive match of `query` inside Read mode's article DOM
 * using `<mark data-pa-note-find="1" data-pa-find-index="N">` without disturbing
 * existing inline tags or annotation marks. Returns the number of matches.
 */
export function applyReadModeFindHighlights(root: HTMLElement, query: string): number {
  clearReadModeFindHighlights(root);

  if (!query || query.trim().length === 0) return 0;

  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) return 0;

  const index = buildPlainTextIndex(root);
  const matches = findTextMatches(index.fullText, query);
  if (matches.length === 0) return 0;

  const segmentSlices = new Map<TextSegment, FindSegmentSlice[]>();
  let matchCursor = 0;

  for (const seg of index.segments) {
    if (isInterBlockPureNewlineSegment(seg)) continue;

    while (matchCursor < matches.length && matches[matchCursor]!.to <= seg.start) {
      matchCursor++;
    }

    const slices: FindSegmentSlice[] = [];
    for (let j = matchCursor; j < matches.length; j++) {
      const m = matches[j]!;
      if (m.from >= seg.end) break;
      const overlapStart = Math.max(seg.start, m.from);
      const overlapEnd = Math.min(seg.end, m.to);
      if (overlapEnd > overlapStart) {
        slices.push({
          localStart: overlapStart - seg.start,
          localEnd: overlapEnd - seg.start,
          matchIndex: j,
        });
      }
    }

    if (slices.length > 0) {
      segmentSlices.set(seg, slices);
    }
  }

  // Wrap each TextSegment back-to-front so splitText() keeps earlier offsets valid.
  const wrappedMatchIndices = new Set<number>();
  for (const [seg, slices] of Array.from(segmentSlices.entries())) {
    const textNode = seg.node;
    if (!textNode.parentNode) continue;

    for (let i = slices.length - 1; i >= 0; i--) {
      const { localStart, localEnd, matchIndex } = slices[i]!;
      const curLen = (textNode.textContent || '').length;
      if (localStart >= curLen || localEnd <= localStart) continue;

      if (localEnd < curLen) {
        textNode.splitText(localEnd);
      }
      const targetNode = localStart > 0 ? textNode.splitText(localStart) : textNode;
      const parent = targetNode.parentNode;
      if (!parent) continue;

      const mark = doc.createElement('mark');
      mark.setAttribute(FIND_MARK_ATTR, '1');
      mark.setAttribute(FIND_INDEX_ATTR, String(matchIndex));
      mark.className = FIND_MARK_CLASS;
      parent.insertBefore(mark, targetNode);
      mark.appendChild(targetNode);
      wrappedMatchIndices.add(matchIndex);
    }
  }

  return wrappedMatchIndices.size > 0 ? matches.length : 0;
}

/**
 * Updates which match carries the active highlight class in Read mode and
 * optionally scrolls it into view within `scrollContainer`.
 */
export function setActiveReadModeFindMatch(
  root: HTMLElement,
  activeIndex: number,
  opts?: { scrollContainer?: HTMLElement | null; scroll?: boolean },
): boolean {
  const prevActive = root.querySelectorAll(`mark.${FIND_MARK_ACTIVE_CLASS}`);
  for (const el of Array.from(prevActive)) {
    el.classList.remove(FIND_MARK_ACTIVE_CLASS);
  }

  if (activeIndex < 0) return false;

  const nextMarks = root.querySelectorAll(
    `mark[${FIND_MARK_ATTR}="1"][${FIND_INDEX_ATTR}="${activeIndex}"]`,
  );
  if (nextMarks.length === 0) return false;

  for (const el of Array.from(nextMarks)) {
    el.classList.add(FIND_MARK_ACTIVE_CLASS);
  }

  if (opts?.scroll !== false) {
    const firstMark = nextMarks[0] as HTMLElement;
    const container = opts?.scrollContainer ?? null;
    if (container) {
      const containerRect = container.getBoundingClientRect();
      if (containerRect.height > 0) {
        const markRect = firstMark.getBoundingClientRect();
        const targetTop = Math.max(
          0,
          container.scrollTop + (markRect.top - containerRect.top) - containerRect.height * 0.35,
        );
        container.scrollTo({ top: targetTop });
        return true;
      }
    }
    if (typeof firstMark.scrollIntoView === 'function') {
      firstMark.scrollIntoView({ block: 'center' });
    }
  }

  return true;
}
