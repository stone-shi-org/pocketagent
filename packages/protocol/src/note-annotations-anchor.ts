import type {
  NoteAnnotation,
  NoteAnnotationCalloutStyle,
  NoteAnnotationColor,
  NoteAnnotationDisplayMode,
  NoteAnnotationKind,
} from './note-annotations.js';

/**
 * PA-281 (Epic PA-280, port of IQB IN-105 `annotations-anchor.ts`):
 * Pure edit-resilient W3C multi-selector anchoring engine, match-all
 * occurrence finder, and sweep-line overlap partitioner.
 *
 * Intentionally DOM-free with zero external runtime imports so both the server
 * (quote verification for agent tools in 4/5) and the browser (render) compute
 * the exact same offsets and spans — same rule as `cron-expr.ts`.
 */

export const MAX_MATCH_ALL_OCCURRENCES = 50;
export const FUZZY_MIN_QUOTE_CHARS = 20;
export const FUZZY_MIN_SIMILARITY = 0.85;
export const FUZZY_SEARCH_RADIUS = 2_000;
export const CONTEXT_WINDOW_CHARS = 64;
export const HEADING_MATCH_BONUS = 25;

export interface AnchorHeading {
  id: string;
  text: string;
  level: number;
  /** Start offset of the heading element itself in `fullText`. */
  start: number;
  /** End offset of the heading element itself in `fullText`. */
  end: number;
  /** End offset of the section governed by this heading. */
  sectionEnd: number;
}

export interface TextRunMeta {
  start: number;
  end: number;
  inHeading: boolean;
  inPre: boolean;
}

export interface PlainTextIndex {
  fullText: string;
  headings: AnchorHeading[];
  runs?: TextRunMeta[];
}

export interface AnchorSelectorInput {
  quoteExact: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  startOffset: number;
  endOffset: number;
  headingAnchor?: string | null;
}

export type ReanchorStatus = 'exact_offset' | 'context_matched' | 'fuzzy_matched' | 'orphaned';

export interface ReanchorResult {
  status: ReanchorStatus;
  tier: 1 | 2 | 3 | 0;
  start: number;
  end: number;
  matchedText: string;
  similarity: number;
}

export interface MatchRange {
  start: number;
  end: number;
}

export interface ResolvedSpanInput {
  annotationId: string;
  kind: NoteAnnotationKind;
  color: NoteAnnotationColor;
  calloutStyle: NoteAnnotationCalloutStyle | null;
  displayMode: NoteAnnotationDisplayMode;
  isSecondary: boolean;
  start: number;
  end: number;
  createdAtMs?: number;
}

export interface PartitionedSpan {
  start: number;
  end: number;
  annIds: string[];
  primaryId: string;
  primaryKind: NoteAnnotationKind;
  primaryColor: NoteAnnotationColor;
  primaryIsSecondary: boolean;
}

export interface ResolvedAnnotationEntry {
  annotation: NoteAnnotation;
  reanchor: ReanchorResult;
  secondaryMatches: MatchRange[];
}

export interface NoteAnnotationsResolution {
  resolved: ResolvedAnnotationEntry[];
  orphaned: NoteAnnotation[];
  spans: PartitionedSpan[];
}

// ---------------------------------------------------------------------------
// Heading & run helpers

export function findHeadingAtOffset(
  headings: readonly AnchorHeading[],
  offset: number,
): AnchorHeading | null {
  let found: AnchorHeading | null = null;
  for (const h of headings) {
    if (h.start <= offset) {
      found = h;
    } else {
      break;
    }
  }
  return found;
}

function rangeOverlapsRuns(
  runs: readonly TextRunMeta[] | undefined,
  start: number,
  end: number,
  predicate: (run: TextRunMeta) => boolean,
): boolean {
  if (!runs || runs.length === 0) return false;
  // Binary search for first run with run.end > start
  let lo = 0;
  let hi = runs.length - 1;
  let first = runs.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid]!.end > start) {
      first = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  for (let i = first; i < runs.length; i++) {
    const r = runs[i]!;
    if (r.start >= end) break;
    if (r.end > start && r.start < end && predicate(r)) {
      return true;
    }
  }
  return false;
}

function isRangeInHeading(index: PlainTextIndex, start: number, end: number): boolean {
  if (index.runs && index.runs.length > 0) {
    if (rangeOverlapsRuns(index.runs, start, end, (r) => r.inHeading)) return true;
  }
  for (const h of index.headings) {
    if (h.start >= end) break;
    if (h.end > start && h.start < end) return true;
  }
  return false;
}

function isRangeInPre(index: PlainTextIndex, start: number, end: number): boolean {
  return rangeOverlapsRuns(index.runs, start, end, (r) => r.inPre);
}

// ---------------------------------------------------------------------------
// Tier 2: Context scoring & whitespace-collapsed fallback

function commonSuffixLen(a: string, b: string, maxLen: number): number {
  const limit = Math.min(a.length, b.length, maxLen);
  let k = 0;
  while (k < limit && a[a.length - 1 - k] === b[b.length - 1 - k]) {
    k++;
  }
  return k;
}

function commonPrefixLen(a: string, b: string, maxLen: number): number {
  const limit = Math.min(a.length, b.length, maxLen);
  let k = 0;
  while (k < limit && a[k] === b[k]) {
    k++;
  }
  return k;
}

function scoreCandidate(
  index: PlainTextIndex,
  candStart: number,
  candEnd: number,
  anchor: AnchorSelectorInput,
): number {
  const { fullText, headings } = index;
  const targetPrefix = (anchor.quotePrefix ?? '').slice(-CONTEXT_WINDOW_CHARS);
  const targetSuffix = (anchor.quoteSuffix ?? '').slice(0, CONTEXT_WINDOW_CHARS);

  const actualPrefix = fullText.slice(Math.max(0, candStart - targetPrefix.length), candStart);
  const actualSuffix = fullText.slice(candEnd, Math.min(fullText.length, candEnd + targetSuffix.length));

  let score =
    commonSuffixLen(targetPrefix, actualPrefix, CONTEXT_WINDOW_CHARS) +
    commonPrefixLen(targetSuffix, actualSuffix, CONTEXT_WINDOW_CHARS);

  if (anchor.headingAnchor) {
    const candHeading = findHeadingAtOffset(headings, candStart);
    if (candHeading && candHeading.id === anchor.headingAnchor) {
      score += HEADING_MATCH_BONUS;
    }
  }

  // Strictly < 1 tie-breaker so proximity never overrides context or heading matches.
  const dist = Math.abs(candStart - anchor.startOffset);
  score += 0.5 / (1 + dist);
  return score;
}

function findAllExactOccurrences(haystack: string, needle: string, maxHits = 1_000): number[] {
  if (!needle) return [];
  const hits: number[] = [];
  let pos = 0;
  while (hits.length < maxHits) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    hits.push(idx);
    pos = idx + 1;
  }
  return hits;
}

interface CollapsedMapping {
  text: string;
  rawStart: number[];
  rawEnd: number[];
}

function buildWhitespaceCollapsed(raw: string): CollapsedMapping {
  const chars: string[] = [];
  const rawStart: number[] = [];
  const rawEnd: number[] = [];

  let i = 0;
  while (i < raw.length) {
    if (/\s/.test(raw[i]!)) {
      const wsStart = i;
      while (i < raw.length && /\s/.test(raw[i]!)) i++;
      if (chars.length > 0 && i < raw.length) {
        chars.push(' ');
        rawStart.push(wsStart);
        rawEnd.push(i);
      }
    } else {
      chars.push(raw[i]!);
      rawStart.push(i);
      rawEnd.push(i + 1);
      i++;
    }
  }

  return { text: chars.join(''), rawStart, rawEnd };
}

function tryTier2ContextMatch(
  index: PlainTextIndex,
  anchor: AnchorSelectorInput,
): ReanchorResult | null {
  const { fullText } = index;
  const quote = anchor.quoteExact;
  if (!quote) return null;

  const exactPositions = findAllExactOccurrences(fullText, quote);
  if (exactPositions.length > 0) {
    let bestPos = exactPositions[0]!;
    let bestScore = -1;
    for (const pos of exactPositions) {
      const s = scoreCandidate(index, pos, pos + quote.length, anchor);
      if (s > bestScore) {
        bestScore = s;
        bestPos = pos;
      }
    }
    return {
      status: 'context_matched',
      tier: 2,
      start: bestPos,
      end: bestPos + quote.length,
      matchedText: fullText.slice(bestPos, bestPos + quote.length),
      similarity: 1,
    };
  }

  // Whitespace-collapsed fallback
  const collapsedQuote = quote.replace(/\s+/g, ' ').trim();
  if (!collapsedQuote) return null;

  const collapsed = buildWhitespaceCollapsed(fullText);
  const collapsedPositions = findAllExactOccurrences(collapsed.text, collapsedQuote);
  if (collapsedPositions.length === 0) return null;

  let bestRange: MatchRange | null = null;
  let bestScore = -1;
  for (const cPos of collapsedPositions) {
    const rawS = collapsed.rawStart[cPos];
    const rawE = collapsed.rawEnd[cPos + collapsedQuote.length - 1];
    if (rawS === undefined || rawE === undefined || rawE <= rawS) continue;
    const s = scoreCandidate(index, rawS, rawE, anchor);
    if (s > bestScore) {
      bestScore = s;
      bestRange = { start: rawS, end: rawE };
    }
  }

  if (!bestRange) return null;
  return {
    status: 'context_matched',
    tier: 2,
    start: bestRange.start,
    end: bestRange.end,
    matchedText: fullText.slice(bestRange.start, bestRange.end),
    similarity: 1,
  };
}

/**
 * Finds an exact substring (or whitespace-collapsed exact substring) inside
 * `index.fullText`, returning authoritative offsets and matched plain text.
 * Does NOT perform fuzzy matching — used for server-side quote verification.
 */
export function findExactOrCollapsedQuoteMatch(
  index: PlainTextIndex,
  quote: string,
): { start: number; end: number; matchedText: string } | null {
  const { fullText } = index;
  if (!fullText || !quote || !quote.trim()) return null;

  const exactIdx = fullText.indexOf(quote);
  if (exactIdx !== -1) {
    return {
      start: exactIdx,
      end: exactIdx + quote.length,
      matchedText: quote,
    };
  }

  const collapsedQuote = quote.replace(/\s+/g, ' ').trim();
  if (!collapsedQuote) return null;

  const collapsed = buildWhitespaceCollapsed(fullText);
  const cPos = collapsed.text.indexOf(collapsedQuote);
  if (cPos === -1) return null;

  const rawS = collapsed.rawStart[cPos];
  const rawE = collapsed.rawEnd[cPos + collapsedQuote.length - 1];
  if (rawS === undefined || rawE === undefined || rawE <= rawS) return null;

  return {
    start: rawS,
    end: rawE,
    matchedText: fullText.slice(rawS, rawE),
  };
}

// ---------------------------------------------------------------------------
// Tier 3: Bounded trigram + semi-global Levenshtein fuzzy matcher

function semiGlobalBestSpan(
  query: string,
  target: string,
): { localStart: number; localEnd: number; similarity: number } | null {
  const m = query.length;
  const n = target.length;
  if (m === 0 || n === 0) return null;

  let prevCost = new Int32Array(n + 1);
  let currCost = new Int32Array(n + 1);
  let prevStart = new Int32Array(n + 1);
  let currStart = new Int32Array(n + 1);

  for (let j = 0; j <= n; j++) {
    prevCost[j] = 0;
    prevStart[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    currCost[0] = i;
    currStart[0] = 0;
    const qCh = query[i - 1];
    for (let j = 1; j <= n; j++) {
      const subCost = prevCost[j - 1]! + (qCh === target[j - 1] ? 0 : 1);
      const delCost = prevCost[j]! + 1;
      const insCost = currCost[j - 1]! + 1;

      if (subCost <= delCost && subCost <= insCost) {
        currCost[j] = subCost;
        currStart[j] = prevStart[j - 1]!;
      } else if (delCost <= insCost) {
        currCost[j] = delCost;
        currStart[j] = prevStart[j]!;
      } else {
        currCost[j] = insCost;
        currStart[j] = currStart[j - 1]!;
      }
    }
    const tmpC = prevCost;
    prevCost = currCost;
    currCost = tmpC;
    const tmpS = prevStart;
    prevStart = currStart;
    currStart = tmpS;
  }

  let bestSim = 0;
  let bestStart = 0;
  let bestEnd = 0;

  for (let j = 1; j <= n; j++) {
    const start = prevStart[j]!;
    const spanLen = j - start;
    if (spanLen <= 0) continue;
    const dist = prevCost[j]!;
    const sim = 1 - dist / Math.max(m, spanLen);
    if (sim > bestSim) {
      bestSim = sim;
      bestStart = start;
      bestEnd = j;
    }
  }

  if (bestEnd <= bestStart) return null;
  return { localStart: bestStart, localEnd: bestEnd, similarity: bestSim };
}

function findTrigramCandidateOffsets(
  windowText: string,
  query: string,
  maxCandidates = 12,
): number[] {
  const L = query.length;
  if (windowText.length <= L + 64) {
    return [0];
  }

  const queryTrigrams = new Map<string, number>();
  for (let i = 0; i <= L - 3; i++) {
    const tri = query.slice(i, i + 3);
    queryTrigrams.set(tri, (queryTrigrams.get(tri) ?? 0) + 1);
  }

  const step = Math.max(1, Math.floor(L / 20));
  const scored: Array<{ offset: number; hits: number }> = [];

  for (let pos = 0; pos <= windowText.length - Math.min(L, windowText.length); pos += step) {
    const sliceEnd = Math.min(windowText.length, pos + L);
    let hits = 0;
    const seen = new Map<string, number>();
    for (let i = pos; i <= sliceEnd - 3; i++) {
      const tri = windowText.slice(i, i + 3);
      const qCount = queryTrigrams.get(tri);
      if (!qCount) continue;
      const cur = seen.get(tri) ?? 0;
      if (cur < qCount) {
        seen.set(tri, cur + 1);
        hits++;
      }
    }
    if (hits > 0) {
      scored.push({ offset: pos, hits });
    }
  }

  scored.sort((a, b) => b.hits - a.hits);

  // Deduplicate nearby peak offsets so we inspect distinct candidate regions.
  const picked: number[] = [];
  const minSeparation = Math.max(8, Math.floor(L * 0.35));
  for (const item of scored) {
    if (picked.some((p) => Math.abs(p - item.offset) < minSeparation)) continue;
    picked.push(item.offset);
    if (picked.length >= maxCandidates) break;
  }

  return picked;
}

function tryTier3FuzzyMatch(
  index: PlainTextIndex,
  anchor: AnchorSelectorInput,
): ReanchorResult | null {
  const quote = anchor.quoteExact;
  if (quote.length < FUZZY_MIN_QUOTE_CHARS) return null;

  const { fullText, headings } = index;
  if (!fullText) return null;

  let winStart = Math.max(0, anchor.startOffset - FUZZY_SEARCH_RADIUS);
  let winEnd = Math.min(fullText.length, anchor.endOffset + FUZZY_SEARCH_RADIUS);

  if (anchor.headingAnchor) {
    const matchedHeading = headings.find((h) => h.id === anchor.headingAnchor);
    if (matchedHeading) {
      winStart = Math.max(0, matchedHeading.start);
      winEnd = Math.min(fullText.length, matchedHeading.sectionEnd);
    }
  }

  if (winEnd - winStart < Math.floor(quote.length * FUZZY_MIN_SIMILARITY)) {
    return null;
  }

  const windowText = fullText.slice(winStart, winEnd);
  const pad = Math.max(8, Math.ceil(quote.length * 0.25));

  // For very long quotes (> 600 chars), compare prefix/suffix-anchored slice via banded/direct DP
  if (quote.length > 600) {
    const probeQuery = quote.slice(0, 120);
    const tailQuery = quote.slice(-120);
    const headPeaks = findTrigramCandidateOffsets(windowText, probeQuery, 6);
    let best: ReanchorResult | null = null;
    for (const peak of headPeaks) {
      const sStart = Math.max(0, peak - 24);
      const sEnd = Math.min(windowText.length, peak + probeQuery.length + 32);
      const headHit = semiGlobalBestSpan(probeQuery, windowText.slice(sStart, sEnd));
      if (!headHit || headHit.similarity < 0.75) continue;

      const absStart = winStart + sStart + headHit.localStart;
      const approxEnd = Math.min(winEnd, absStart + quote.length);
      const tailSliceStart = Math.max(absStart, approxEnd - 160);
      const tailSliceEnd = Math.min(winEnd, approxEnd + 160);
      const tailHit = semiGlobalBestSpan(
        tailQuery,
        fullText.slice(tailSliceStart, tailSliceEnd),
      );
      if (!tailHit || tailHit.similarity < 0.75) continue;

      const absEnd = tailSliceStart + tailHit.localEnd;
      const candidateText = fullText.slice(absStart, absEnd);
      const approxSim = (headHit.similarity + tailHit.similarity) / 2;
      if (approxSim >= FUZZY_MIN_SIMILARITY) {
        if (!best || approxSim > best.similarity) {
          best = {
            status: 'fuzzy_matched',
            tier: 3,
            start: absStart,
            end: absEnd,
            matchedText: candidateText,
            similarity: approxSim,
          };
        }
      }
    }
    return best;
  }

  const peaks = findTrigramCandidateOffsets(windowText, quote, 12);
  let bestResult: ReanchorResult | null = null;
  let bestCombinedScore = -1;

  for (const peak of peaks) {
    const sliceStart = Math.max(0, peak - pad);
    const sliceEnd = Math.min(windowText.length, peak + quote.length + pad);
    const hit = semiGlobalBestSpan(quote, windowText.slice(sliceStart, sliceEnd));
    if (!hit || hit.similarity < FUZZY_MIN_SIMILARITY) continue;

    const absStart = winStart + sliceStart + hit.localStart;
    const absEnd = winStart + sliceStart + hit.localEnd;
    const ctxScore = scoreCandidate(index, absStart, absEnd, anchor);
    const combined = hit.similarity * 1000 + ctxScore;

    if (combined > bestCombinedScore) {
      bestCombinedScore = combined;
      bestResult = {
        status: 'fuzzy_matched',
        tier: 3,
        start: absStart,
        end: absEnd,
        matchedText: fullText.slice(absStart, absEnd),
        similarity: hit.similarity,
      };
    }
  }

  return bestResult;
}

// ---------------------------------------------------------------------------
// Public 3-tier re-anchoring cascade

export function reanchorAnnotation(
  index: PlainTextIndex,
  anchor: AnchorSelectorInput,
): ReanchorResult {
  const { fullText } = index;
  const { quoteExact, startOffset, endOffset } = anchor;

  // Tier 1: O(1) exact offset check
  if (
    quoteExact.length > 0 &&
    startOffset >= 0 &&
    endOffset >= startOffset &&
    endOffset <= fullText.length &&
    fullText.slice(startOffset, endOffset) === quoteExact
  ) {
    return {
      status: 'exact_offset',
      tier: 1,
      start: startOffset,
      end: endOffset,
      matchedText: quoteExact,
      similarity: 1,
    };
  }

  // Tier 2: Context-scored exact quote search (+ whitespace-collapsed fallback)
  const tier2 = tryTier2ContextMatch(index, anchor);
  if (tier2) return tier2;

  // Tier 3: Bounded fuzzy match for selections >= 20 chars
  const tier3 = tryTier3FuzzyMatch(index, anchor);
  if (tier3) return tier3;

  // Tier 4: Orphaned fallback (zero data loss)
  return {
    status: 'orphaned',
    tier: 0,
    start: startOffset,
    end: endOffset,
    matchedText: '',
    similarity: 0,
  };
}

// ---------------------------------------------------------------------------
// Match-all occurrence finder (matchAll = true)

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

export function findMatchAllOccurrences(
  index: PlainTextIndex,
  annotation: Pick<NoteAnnotation, 'kind' | 'anchorType' | 'matchAll'> & {
    quote: Pick<NoteAnnotation['quote'], 'exact'>;
  },
  primaryRange: MatchRange,
  maxOccurrences = MAX_MATCH_ALL_OCCURRENCES,
): MatchRange[] {
  if (
    !annotation.matchAll ||
    annotation.kind !== 'callout' ||
    annotation.anchorType !== 'text'
  ) {
    return [];
  }

  const term = annotation.quote.exact;
  if (term.length < 2 || term.length > 80 || /[\r\n]/.test(term)) {
    return [];
  }

  const { fullText } = index;
  if (!fullText) return [];

  const leftBoundary = isWordChar(term[0]!) ? '(?<![A-Za-z0-9_])' : '';
  const rightBoundary = isWordChar(term[term.length - 1]!) ? '(?![A-Za-z0-9_])' : '';
  const pattern = new RegExp(`${leftBoundary}${escapeRegExp(term)}${rightBoundary}`, 'gi');

  const primaryInPre = isRangeInPre(index, primaryRange.start, primaryRange.end);
  const hits: MatchRange[] = [];

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(fullText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start) {
      pattern.lastIndex = start + 1;
      continue;
    }

    // Skip primary occurrence (or anything overlapping it)
    if (start < primaryRange.end && end > primaryRange.start) continue;

    // Skip headings H1..H6
    if (isRangeInHeading(index, start, end)) continue;

    // Skip <pre> unless the primary occurrence itself is inside <pre>
    if (!primaryInPre && isRangeInPre(index, start, end)) continue;

    hits.push({ start, end });
    if (hits.length >= maxOccurrences) break;
  }

  return hits;
}

// ---------------------------------------------------------------------------
// Sweep-line overlap partitioner

const KIND_PRIORITY: Record<NoteAnnotationKind, number> = {
  callout: 3,
  remark: 2,
  highlight: 1,
  ink: 0,
};

function compareSpanPrecedence(a: ResolvedSpanInput, b: ResolvedSpanInput): number {
  const kindDiff = KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind];
  if (kindDiff !== 0) return kindDiff;

  const primaryDiff = Number(a.isSecondary) - Number(b.isSecondary);
  if (primaryDiff !== 0) return primaryDiff;

  const timeDiff = (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0);
  if (timeDiff !== 0) return timeDiff;

  // ULIDs sort chronologically: lexicographically larger id is newer.
  return a.annotationId < b.annotationId ? 1 : a.annotationId > b.annotationId ? -1 : 0;
}

export function partitionAnnotationSpans(
  spans: readonly ResolvedSpanInput[],
): PartitionedSpan[] {
  const valid = spans.filter((s) => s.end > s.start);
  if (valid.length === 0) return [];

  interface SweepEvent {
    pos: number;
    delta: 1 | -1;
    span: ResolvedSpanInput;
  }

  const events: SweepEvent[] = [];
  for (const span of valid) {
    events.push({ pos: span.start, delta: 1, span });
    events.push({ pos: span.end, delta: -1, span });
  }
  events.sort((a, b) => a.pos - b.pos || a.delta - b.delta);

  const active: ResolvedSpanInput[] = [];
  const out: PartitionedSpan[] = [];
  let idx = 0;

  while (idx < events.length) {
    const pos = events[idx]!.pos;
    while (idx < events.length && events[idx]!.pos === pos) {
      const ev = events[idx]!;
      if (ev.delta === 1) {
        active.push(ev.span);
      } else {
        const rmIdx = active.indexOf(ev.span);
        if (rmIdx !== -1) active.splice(rmIdx, 1);
      }
      idx++;
    }

    if (idx >= events.length) break;
    const nextPos = events[idx]!.pos;
    if (nextPos <= pos || active.length === 0) continue;

    const sorted = [...active].sort(compareSpanPrecedence);
    const primary = sorted[0]!;
    const annIds: string[] = [];
    for (const s of sorted) {
      if (!annIds.includes(s.annotationId)) {
        annIds.push(s.annotationId);
      }
    }

    out.push({
      start: pos,
      end: nextPos,
      annIds,
      primaryId: primary.annotationId,
      primaryKind: primary.kind,
      primaryColor: primary.color,
      primaryIsSecondary: primary.isSecondary,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// High-level note resolver

export function resolveAnnotationsForNote(
  index: PlainTextIndex,
  annotations: readonly NoteAnnotation[],
): NoteAnnotationsResolution {
  const resolved: ResolvedAnnotationEntry[] = [];
  const orphaned: NoteAnnotation[] = [];
  const spanInputs: ResolvedSpanInput[] = [];

  for (const ann of annotations) {
    if (ann.deleted === true) continue;
    if (ann.anchorType !== 'text' || ann.kind === 'ink') continue;

    const reanchor = reanchorAnnotation(index, {
      quoteExact: ann.quote.exact,
      quotePrefix: ann.quote.prefix,
      quoteSuffix: ann.quote.suffix,
      startOffset: ann.startOffset,
      endOffset: ann.endOffset,
      headingAnchor: ann.headingAnchor,
    });

    if (reanchor.status === 'orphaned') {
      orphaned.push(ann);
      continue;
    }

    const createdAtMs = ann.createdAt ? Date.parse(ann.createdAt) || 0 : 0;
    const primaryRange = { start: reanchor.start, end: reanchor.end };

    spanInputs.push({
      annotationId: ann.id,
      kind: ann.kind,
      color: ann.color,
      calloutStyle: ann.calloutStyle,
      displayMode: ann.displayMode,
      isSecondary: false,
      start: reanchor.start,
      end: reanchor.end,
      createdAtMs,
    });

    const secondaryMatches = findMatchAllOccurrences(index, ann, primaryRange);
    for (const hit of secondaryMatches) {
      spanInputs.push({
        annotationId: ann.id,
        kind: ann.kind,
        color: ann.color,
        calloutStyle: ann.calloutStyle,
        displayMode: 'popover',
        isSecondary: true,
        start: hit.start,
        end: hit.end,
        createdAtMs,
      });
    }

    resolved.push({
      annotation: ann,
      reanchor,
      secondaryMatches,
    });
  }

  return {
    resolved,
    orphaned,
    spans: partitionAnnotationSpans(spanInputs),
  };
}

// ---------------------------------------------------------------------------
// PA-284: Zero-dependency Markdown -> PlainTextIndex & server-side quote check

function anchorHeadingSlug(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  );
}

function decodeSimpleHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripLeadingYamlFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return normalized;
  const closeIdx = normalized.indexOf('\n---', 4);
  if (closeIdx === -1) return normalized;
  const afterClose = closeIdx + 4;
  const nextChar = normalized[afterClose];
  if (nextChar !== undefined && nextChar !== '\n') return normalized;
  return nextChar === '\n' ? normalized.slice(afterClose + 1) : '';
}

function formatWikilinkPlainText(inner: string): string {
  const pipeIdx = inner.indexOf('|');
  if (pipeIdx >= 0) {
    const alias = inner.slice(pipeIdx + 1).trim();
    if (alias) return alias;
  }
  const beforePipe = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
  const hashIdx = beforePipe.indexOf('#');
  if (hashIdx >= 0) {
    const target = beforePipe.slice(0, hashIdx).trim();
    const frag = beforePipe.slice(hashIdx + 1).trim();
    if (!target) return frag.replace(/^\^/, '');
    if (frag.startsWith('^')) return target;
    return frag ? `${target} > ${frag}` : target;
  }
  // Strip `.md` extension if present, matching `resolveWikilinkTarget` display text.
  return beforePipe.replace(/\.(md|markdown)$/i, '');
}

/**
 * Strips inline Markdown syntax into rendered plain text matching Read mode's
 * DOM `textContent` (protecting inline code spans, stripping embeds/images,
 * unwrapping links/wikilinks/emphasis/highlights/HTML tags).
 */
export function extractPlainTextFromMarkdownInline(raw: string): string {
  if (!raw) return '';
  const codePlaceholders: string[] = [];
  // Protect inline code spans first so `*`, `_`, `[`, etc. inside code stay literal.
  let text = raw.replace(/(`+)([\s\S]*?)\1/g, (_m, _ticks: string, body: string) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(body);
    return `\uE000CODE${idx}\uE001`;
  });

  // Remove HTML comments
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  // Remove Obsidian embeds `![[...]]` and Markdown images `![alt](url)`
  text = text.replace(/!\[\[[^[\]\n]+\]\]/g, '');
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  // Wikilinks `[[target|alias]]` -> display text
  text = text.replace(/\[\[([^[\]\n]+)\]\]/g, (_m, inner: string) => formatWikilinkPlainText(inner));
  // Markdown links `[label](url)` -> label (handle one level of nested brackets)
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Unwrap bold/italic/strikethrough/highlight markers
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  text = text.replace(/___([^_]+)___/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/==([^=]+)==/g, '$1');
  text = text.replace(/(^|[^\w\\])\*([^*\n]+)\*/g, '$1$2');
  text = text.replace(/(^|[^\w\\])_([^_\n]+)_/g, '$1$2');
  // Strip inline HTML tags
  text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?>/g, '');
  // Unescape backslash-escaped markdown punctuation
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!~|])/g, '$1');
  text = decodeSimpleHtmlEntities(text);

  // Restore inline code spans
  text = text.replace(/\uE000CODE(\d+)\uE001/g, (_m, idxStr: string) => codePlaceholders[Number(idxStr)] ?? '');
  return text;
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/;
const ATX_HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const CALLOUT_HEADER_RE = /^\[!([^\]]+)\][+-]?\s*(.*)$/;

/**
 * Builds a `PlainTextIndex` (plain text + headings + runs) directly from a
 * note's Markdown source without a DOM, mirroring `annotations-dom.ts`'s
 * Read-mode plain-text extraction (frontmatter and Mermaid blocks skipped,
 * headings indexed with `headingSlug`, fenced code marked `inPre`).
 */
export function buildPlainTextIndexFromMarkdown(markdown: string): PlainTextIndex {
  const body = stripLeadingYamlFrontmatter(markdown);
  if (!body) return { fullText: '', headings: [], runs: [] };

  const lines = body.split('\n');
  const textParts: string[] = [];
  const headings: AnchorHeading[] = [];
  const runs: TextRunMeta[] = [];
  let cursor = 0;

  const appendRun = (text: string, inHeading: boolean, inPre: boolean): void => {
    if (!text) return;
    const start = cursor;
    const end = cursor + text.length;
    cursor = end;
    textParts.push(text);
    runs.push({ start, end, inHeading, inPre });
  };

  let inFence: { marker: string; len: number; skipMermaid: boolean } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;

    if (inFence) {
      const closeRe = new RegExp(`^\\s{0,3}${inFence.marker[0]}{${inFence.len},}\\s*$`);
      if (closeRe.test(rawLine)) {
        inFence = null;
        continue;
      }
      if (!inFence.skipMermaid) {
        appendRun(`${rawLine}\n`, false, true);
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(rawLine);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const lang = (fenceOpen[2] ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      inFence = { marker, len: marker.length, skipMermaid: lang === 'mermaid' };
      continue;
    }

    if (!rawLine.trim() || HR_RE.test(rawLine) || TABLE_DELIM_RE.test(rawLine)) {
      continue;
    }

    // Strip blockquote prefixes (`> `), handling Obsidian callout header line
    let line = rawLine;
    let isBlockquote = false;
    while (/^\s*>\s?/.test(line)) {
      isBlockquote = true;
      line = line.replace(/^\s*>\s?/, '');
    }
    if (isBlockquote) {
      const calloutMatch = CALLOUT_HEADER_RE.exec(line.trim());
      if (calloutMatch) {
        const calloutType = calloutMatch[1]!.trim();
        const customTitle = calloutMatch[2]!.trim();
        const titleText = customTitle
          ? extractPlainTextFromMarkdownInline(customTitle)
          : calloutType
            ? calloutType[0]!.toUpperCase() + calloutType.slice(1).toLowerCase()
            : '';
        if (titleText) appendRun(`${titleText}\n`, false, false);
        continue;
      }
      if (!line.trim()) continue;
    }

    // ATX Heading
    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const plain = extractPlainTextFromMarkdownInline(headingMatch[2]!).trim();
      if (plain) {
        const start = cursor;
        appendRun(plain, true, false);
        const end = cursor;
        appendRun('\n', false, false);
        headings.push({
          id: anchorHeadingSlug(plain),
          text: plain,
          level,
          start,
          end,
          sectionEnd: end,
        });
      }
      continue;
    }

    // Table row: split on unescaped pipes
    if (line.trim().startsWith('|') && line.trim().endsWith('|') && line.trim().length > 2) {
      const cells = line
        .trim()
        .slice(1, -1)
        .split('|')
        .map((c) => extractPlainTextFromMarkdownInline(c.trim()))
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        appendRun(`${cells.join(' ')}\n`, false, false);
      }
      continue;
    }

    // List / task item prefix
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
    const plain = extractPlainTextFromMarkdownInline(line);
    if (plain.trim().length > 0) {
      appendRun(`${plain}\n`, false, false);
    }
  }

  const fullText = textParts.join('');
  for (let i = 0; i < headings.length; i++) {
    let sectionEnd = fullText.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= headings[i]!.level) {
        sectionEnd = headings[j]!.start;
        break;
      }
    }
    headings[i]!.sectionEnd = sectionEnd;
  }

  return { fullText, headings, runs };
}

export interface VerifiedQuoteAnchor {
  quoteExact: string;
  quotePrefix: string;
  quoteSuffix: string;
  startOffset: number;
  endOffset: number;
  headingAnchor: string | null;
  headingLabel: string | null;
}

function rawMarkdownContainsQuote(rawBody: string, quote: string): boolean {
  if (rawBody.includes(quote)) return true;
  const collapsedQuote = quote.replace(/\s+/g, ' ').trim();
  if (!collapsedQuote) return false;
  return rawBody.replace(/\s+/g, ' ').includes(collapsedQuote);
}

/**
 * PA-284: Server-side quote verification for `create_note_annotation`.
 * Resolves `quote` against the note's rendered plain text (exact or
 * whitespace-collapsed — never fuzzy), computing authoritative offsets,
 * prefix/suffix context, and governing heading anchor.
 *
 * If the agent copied verbatim Markdown syntax from `read_note`/`read_file`
 * (e.g. `**consensus**`), falls back to verifying the raw quote exists verbatim
 * in the Markdown body AND its rendered plain text matches in the index,
 * emitting clean rendered plain text so Read mode anchors it cleanly.
 */
export function verifyQuoteAgainstMarkdown(
  markdown: string,
  quote: string,
): VerifiedQuoteAnchor | null {
  const trimmed = quote.trim();
  if (!trimmed) return null;

  const index = buildPlainTextIndexFromMarkdown(markdown);
  if (!index.fullText) return null;

  let match = findExactOrCollapsedQuoteMatch(index, quote);
  if (!match && quote !== trimmed) {
    match = findExactOrCollapsedQuoteMatch(index, trimmed);
  }
  if (!match) {
    const rawBody = stripLeadingYamlFrontmatter(markdown);
    if (rawMarkdownContainsQuote(rawBody, trimmed)) {
      const renderedQuote = buildPlainTextIndexFromMarkdown(trimmed).fullText.trim();
      if (renderedQuote) {
        match = findExactOrCollapsedQuoteMatch(index, renderedQuote);
      }
    }
  }
  if (!match) return null;

  const quotePrefix = index.fullText.slice(Math.max(0, match.start - CONTEXT_WINDOW_CHARS), match.start);
  const quoteSuffix = index.fullText.slice(
    match.end,
    Math.min(index.fullText.length, match.end + CONTEXT_WINDOW_CHARS),
  );
  const heading = findHeadingAtOffset(index.headings, match.start);
  return {
    quoteExact: match.matchedText,
    quotePrefix,
    quoteSuffix,
    startOffset: match.start,
    endOffset: match.end,
    headingAnchor: heading && heading.id ? heading.id : null,
    headingLabel: heading && heading.text ? heading.text : null,
  };
}
