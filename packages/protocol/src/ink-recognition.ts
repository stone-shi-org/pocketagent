import { z } from 'zod';
import {
  MAX_INK_NOTEBOOK_PAGES,
  rectOverlapArea,
  strokeBoundingBoxPt,
  type InkNotebookLayoutRegion,
  type InkNotebookPageDate,
  type InkNotebookRectPt,
  type InkNotebookStroke,
} from './ink-notebook.js';
import type { NoteSearchInkMatch } from './notes.js';

/**
 * PA-298 (Epic PA-295, Ink Notebooks 3): Pure isomorphic stroke grouping,
 * PA-297 layout-region context join, content-hash keys, strict recognition
 * JSON schema/parser, `.ink.md` line tagging, and search-hit context extraction.
 */

// ---------------------------------------------------------------------------
// Pure isomorphic SHA-256 (Node + browser, zero external dependencies)

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const UTF8_ENC = new TextEncoder();

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256HexSync(input: string): string {
  const data = UTF8_ENC.encode(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

// ---------------------------------------------------------------------------
// 1. Stroke Grouping (pure, deterministic, position + time)

export interface InkHighlighterSpan {
  strokeId: string;
  color: string;
  bbox: InkNotebookRectPt;
  startMs: number;
  endMs: number;
}

export interface InkStrokeGroup {
  /** Deterministic id (`g_<10-hex>`) derived from sorted member stroke IDs. */
  id: string;
  strokeIds: string[];
  bbox: InkNotebookRectPt;
  lineIndex: number;
  wordIndex: number;
  /** Deterministic geometry/style content hash (changes ONLY if a stroke in this group changes). */
  contentHash: string;
  startMs: number;
  endMs: number;
}

export interface InkStrokeGroupingResult {
  groups: InkStrokeGroup[];
  highlighters: InkHighlighterSpan[];
}

export interface InkGroupingOptions {
  /** Max horizontal gap ratio relative to `refH` when strokes are written <= 4s apart (default 0.72). */
  closeTimeHorizontalGapRatio?: number;
  /** Max horizontal gap ratio when strokes are 4s..15s apart (default 0.45). */
  mediumTimeHorizontalGapRatio?: number;
  /** Max horizontal gap ratio when strokes are > 15s apart (default 0.2). */
  farTimeHorizontalGapRatio?: number;
  /** Close time threshold in ms (default 4000). */
  closeTimeMs?: number;
  /** Medium time threshold in ms (default 15000). */
  mediumTimeMs?: number;
}

interface StrokeMetrics {
  stroke: InkNotebookStroke;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  tStart: number;
  tEnd: number;
}

function strokeTimeBounds(stroke: InkNotebookStroke): { tStart: number; tEnd: number } {
  const base = Date.parse(stroke.createdAt);
  const tStart = Number.isFinite(base) ? base : 0;
  let maxOffset = 0;
  for (const pt of stroke.points) {
    if (pt[5] > maxOffset) maxOffset = pt[5];
  }
  return { tStart, tEnd: tStart + maxOffset };
}

function computeGroupContentHash(strokes: readonly InkNotebookStroke[]): string {
  const canonical = strokes
    .map((s) => ({
      tool: s.tool,
      color: s.color.toLowerCase(),
      widthPt: round2(s.widthPt),
      points: s.points.map((p) => [round2(p[0]), round2(p[1])]),
    }))
    .sort((a, b) => {
      const a0 = a.points[0];
      const b0 = b.points[0];
      const dx = (a0?.[0] ?? 0) - (b0?.[0] ?? 0);
      if (dx !== 0) return dx;
      const dy = (a0?.[1] ?? 0) - (b0?.[1] ?? 0);
      if (dy !== 0) return dy;
      return a.points.length - b.points.length;
    });
  return sha256HexSync(JSON.stringify(canonical));
}

export function computeInkGroupId(strokeIds: readonly string[]): string {
  const sorted = [...strokeIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `g_${sha256HexSync(sorted.join(',')).slice(0, 10)}`;
}

/**
 * Clusters a page's strokes into reading-order lines and word groups by
 * position and writing time.
 *
 * - Highlighter strokes (`tool === 'highlighter'`) are excluded from recognition
 *   groups and returned separately in `highlighters` so they serve as context
 *   (e.g. `"time block 10:00–12:00"`).
 * - Pen strokes are clustered into word groups (keeping i-dots, t-bars, and
 *   CJK radicals together while splitting distinct words separated by spaces,
 *   columns, lines, or long pauses).
 * - Each group carries a deterministic `id` and `contentHash` so editing one
 *   word invalidates ONLY that group's cache entry.
 */
export function clusterInkStrokes(
  strokes: readonly InkNotebookStroke[],
  opts: InkGroupingOptions = {},
): InkStrokeGroupingResult {
  const closeRatio = opts.closeTimeHorizontalGapRatio ?? 0.72;
  const mediumRatio = opts.mediumTimeHorizontalGapRatio ?? 0.45;
  const farRatio = opts.farTimeHorizontalGapRatio ?? 0.2;
  const closeTimeMs = opts.closeTimeMs ?? 4_000;
  const mediumTimeMs = opts.mediumTimeMs ?? 15_000;

  const highlighters: InkHighlighterSpan[] = [];
  const penItems: StrokeMetrics[] = [];

  for (const stroke of strokes) {
    const bbox = strokeBoundingBoxPt(stroke);
    if (!bbox) continue;
    const { tStart, tEnd } = strokeTimeBounds(stroke);
    if (stroke.tool === 'highlighter') {
      highlighters.push({
        strokeId: stroke.id,
        color: stroke.color,
        bbox,
        startMs: tStart,
        endMs: tEnd,
      });
      continue;
    }
    penItems.push({
      stroke,
      x1: bbox.xPt,
      y1: bbox.yPt,
      x2: bbox.xPt + bbox.widthPt,
      y2: bbox.yPt + bbox.heightPt,
      w: bbox.widthPt,
      h: bbox.heightPt,
      cx: bbox.xPt + bbox.widthPt / 2,
      cy: bbox.yPt + bbox.heightPt / 2,
      tStart,
      tEnd,
    });
  }

  if (penItems.length === 0) {
    return { groups: [], highlighters };
  }

  // Estimate typical character height from pen strokes, ignoring tiny dots (< 4pt).
  const substantiveHeights = penItems
    .map((m) => m.h)
    .filter((h) => h >= 4)
    .sort((a, b) => a - b);
  const rawMedianH =
    substantiveHeights.length > 0
      ? substantiveHeights[Math.floor(substantiveHeights.length * 0.5)]!
      : 20;
  const medianH = Math.max(10, Math.min(48, rawMedianH));

  // Union-Find over pen strokes
  const n = penItems.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;

  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root]!;
    let cur = i;
    while (parent[cur] !== root) {
      const next = parent[cur]!;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // Sort indices by y1 so spatial sweep skips far-apart vertical pairs quickly.
  const orderByY = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => penItems[a]!.y1 - penItems[b]!.y1 || penItems[a]!.x1 - penItems[b]!.x1,
  );
  const maxVerticalSearch = Math.max(80, medianH * 3.5);

  for (let oi = 0; oi < n; oi++) {
    const i = orderByY[oi]!;
    const a = penItems[i]!;
    for (let oj = oi + 1; oj < n; oj++) {
      const j = orderByY[oj]!;
      const b = penItems[j]!;
      if (b.y1 - a.y2 > maxVerticalSearch) break;

      const refH = Math.max(10, Math.min(48, Math.max(medianH, Math.min(a.h, b.h))));
      const vOverlap = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      const vGap = Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
      const hOverlap = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      const hGap = Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2));
      const centerDy = Math.abs(a.cy - b.cy);
      const timeGapMs = Math.max(0, Math.max(a.tStart, b.tStart) - Math.min(a.tEnd, b.tEnd));

      // Case 1: Overlapping or tightly stacked parts of the same glyph (i-dot, t-bar, accents, CJK radicals).
      const isTinyDotOrBar = Math.min(a.w, a.h) <= refH * 0.45 || Math.min(b.w, b.h) <= refH * 0.45;
      if (
        hOverlap >= -0.25 * refH &&
        vGap <= (isTinyDotOrBar ? 0.75 : 0.45) * refH &&
        centerDy <= 1.25 * refH
      ) {
        union(i, j);
        continue;
      }

      // Case 2: Same-line horizontally adjacent strokes within a word.
      const sameLine = vOverlap > 0 || (centerDy <= 0.55 * refH && vGap <= 0.25 * refH);
      if (!sameLine) continue;

      const maxHGap =
        timeGapMs <= closeTimeMs
          ? closeRatio * refH
          : timeGapMs <= mediumTimeMs
            ? mediumRatio * refH
            : farRatio * refH;
      if (hGap <= maxHGap) {
        union(i, j);
      }
    }
  }

  // Collect connected components
  const byRoot = new Map<number, StrokeMetrics[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let bucket = byRoot.get(r);
    if (!bucket) {
      bucket = [];
      byRoot.set(r, bucket);
    }
    bucket.push(penItems[i]!);
  }

  interface RawCluster {
    items: StrokeMetrics[];
    bbox: InkNotebookRectPt;
    cy: number;
    startMs: number;
    endMs: number;
  }

  const rawClusters: RawCluster[] = [];
  for (const items of byRoot.values()) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let startMs = Number.POSITIVE_INFINITY;
    let endMs = Number.NEGATIVE_INFINITY;
    for (const m of items) {
      if (m.x1 < minX) minX = m.x1;
      if (m.y1 < minY) minY = m.y1;
      if (m.x2 > maxX) maxX = m.x2;
      if (m.y2 > maxY) maxY = m.y2;
      if (m.tStart < startMs) startMs = m.tStart;
      if (m.tEnd > endMs) endMs = m.tEnd;
    }
    const bbox: InkNotebookRectPt = {
      xPt: round2(minX),
      yPt: round2(minY),
      widthPt: round2(Math.max(2, maxX - minX)),
      heightPt: round2(Math.max(2, maxY - minY)),
    };
    rawClusters.push({
      items,
      bbox,
      cy: bbox.yPt + bbox.heightPt / 2,
      startMs: Number.isFinite(startMs) ? startMs : 0,
      endMs: Number.isFinite(endMs) ? endMs : 0,
    });
  }

  // Assign visual lines (sorted top-to-bottom, words left-to-right within each line)
  rawClusters.sort((a, b) => a.cy - b.cy || a.bbox.xPt - b.bbox.xPt);
  const lines: Array<{ clusters: RawCluster[]; avgCy: number; minY: number; maxY: number }> = [];

  for (const cl of rawClusters) {
    let bestLine: (typeof lines)[number] | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    const clY1 = cl.bbox.yPt;
    const clY2 = cl.bbox.yPt + cl.bbox.heightPt;
    for (const line of lines) {
      const vOv = Math.min(clY2, line.maxY) - Math.max(clY1, line.minY);
      const minH = Math.max(4, Math.min(cl.bbox.heightPt, line.maxY - line.minY));
      const dist = Math.abs(cl.cy - line.avgCy);
      if ((vOv >= minH * 0.3 || dist <= 0.65 * Math.max(medianH, minH)) && dist < bestDist) {
        bestDist = dist;
        bestLine = line;
      }
    }
    if (bestLine) {
      bestLine.clusters.push(cl);
      const count = bestLine.clusters.length;
      bestLine.avgCy = (bestLine.avgCy * (count - 1) + cl.cy) / count;
      bestLine.minY = Math.min(bestLine.minY, clY1);
      bestLine.maxY = Math.max(bestLine.maxY, clY2);
    } else {
      lines.push({
        clusters: [cl],
        avgCy: cl.cy,
        minY: clY1,
        maxY: clY2,
      });
    }
  }

  lines.sort((a, b) => a.avgCy - b.avgCy);

  const groups: InkStrokeGroup[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    line.clusters.sort((a, b) => a.bbox.xPt - b.bbox.xPt || a.bbox.yPt - b.bbox.yPt);
    for (let wordIdx = 0; wordIdx < line.clusters.length; wordIdx++) {
      const cl = line.clusters[wordIdx]!;
      const memberStrokes = cl.items.map((m) => m.stroke);
      const strokeIds = memberStrokes
        .map((s) => s.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      groups.push({
        id: computeInkGroupId(strokeIds),
        strokeIds,
        bbox: cl.bbox,
        lineIndex: lineIdx,
        wordIndex: wordIdx,
        contentHash: computeGroupContentHash(memberStrokes),
        startMs: cl.startMs,
        endMs: cl.endMs,
      });
    }
  }

  return { groups, highlighters };
}

// ---------------------------------------------------------------------------
// 2. Date formatting & PA-297 Layout Region Context Join

const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/**
 * Formats an ISO date string (`YYYY-MM-DD`) into `"Wed Apr 1 2026"` deterministically in UTC.
 * Falls back gracefully for month (`YYYY-MM`), week (`YYYY-Www`), or year (`YYYY`) dates.
 */
export function formatInkDisplayDate(rawDate: string | null | undefined): string | null {
  if (!rawDate) return null;
  const trimmed = rawDate.trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (ymd?.[1] && ymd[2] && ymd[3]) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
      const dow = SHORT_WEEKDAYS[dt.getUTCDay()];
      const mon = SHORT_MONTHS[dt.getUTCMonth()];
      if (dow && mon) {
        return `${dow} ${mon} ${dt.getUTCDate()} ${dt.getUTCFullYear()}`;
      }
    }
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (ym?.[1] && ym[2]) {
    const m = Number(ym[2]);
    const mon = m >= 1 && m <= 12 ? SHORT_MONTHS[m - 1] : null;
    if (mon) return `${mon} ${ym[1]}`;
  }
  return trimmed || null;
}

export interface InkHighlighterContext {
  span: InkHighlighterSpan;
  timeRange: string | null;
  sectionLabel: string | null;
  dayCellDate: string | null;
  description: string | null;
}

export interface InkStrokeGroupWithContext {
  group: InkStrokeGroup;
  timeSlot: InkNotebookLayoutRegion | null;
  section: InkNotebookLayoutRegion | null;
  dayCell: InkNotebookLayoutRegion | null;
  highlighters: InkHighlighterContext[];
  effectiveDate: string | null;
  displayDate: string | null;
  /** Concise label stored in `.ink.md` lines (e.g. `12:00`, `10:00–12:00`, `TO DO`). */
  contextLabel: string | null;
  /** Human-readable search context label (e.g. `~12:00`, `10:00–12:00`, `TO DO`). */
  searchContextLabel: string | null;
  /** Prompt context sent to the vision model alongside the cropped ink image. */
  promptContext: string;
  /** Stable local-context hash (time slot + section + highlighter) for recognition caching. */
  contextKey: string;
}

function expandRect(r: InkNotebookRectPt, padPt: number): InkNotebookRectPt {
  return {
    xPt: r.xPt - padPt,
    yPt: r.yPt - padPt,
    widthPt: r.widthPt + padPt * 2,
    heightPt: r.heightPt + padPt * 2,
  };
}

function verticalOverlap(a: InkNotebookRectPt, b: InkNotebookRectPt): number {
  return Math.max(0, Math.min(a.yPt + a.heightPt, b.yPt + b.heightPt) - Math.max(a.yPt, b.yPt));
}

function horizontalOverlap(a: InkNotebookRectPt, b: InkNotebookRectPt): number {
  return Math.max(0, Math.min(a.xPt + a.widthPt, b.xPt + b.widthPt) - Math.max(a.xPt, b.xPt));
}

function parseTimeMinutes(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m?.[1] || !m[2]) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function formatMinutesAsTime(totalMinutes: number): string {
  const clamped = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function inferHighlighterTimeRange(
  span: InkHighlighterSpan,
  sortedTimeSlots: readonly InkNotebookLayoutRegion[],
): string | null {
  if (sortedTimeSlots.length === 0) return null;

  const matchedIndices: number[] = [];
  for (let i = 0; i < sortedTimeSlots.length; i++) {
    const slot = sortedTimeSlots[i]!;
    const vOv = verticalOverlap(span.bbox, slot.rect);
    const hOv = horizontalOverlap(span.bbox, expandRect(slot.rect, 12));
    if (vOv > 2 && hOv > 0) {
      matchedIndices.push(i);
    }
  }
  if (matchedIndices.length === 0) return null;

  const firstIdx = matchedIndices[0]!;
  const lastIdx = matchedIndices[matchedIndices.length - 1]!;
  const firstSlot = sortedTimeSlots[firstIdx]!;
  const lastSlot = sortedTimeSlots[lastIdx]!;
  const startTime = firstSlot.time ?? firstSlot.label;
  if (!startTime) return null;

  // Estimate step size between adjacent schedule rows (typically 60 or 30 min).
  let stepMinutes = 60;
  for (let i = 1; i < sortedTimeSlots.length; i++) {
    const a = parseTimeMinutes(sortedTimeSlots[i - 1]!.time);
    const b = parseTimeMinutes(sortedTimeSlots[i]!.time);
    if (a !== null && b !== null && b > a && b - a <= 120) {
      stepMinutes = b - a;
      break;
    }
  }

  const lastSlotBottom = lastSlot.rect.yPt + lastSlot.rect.heightPt;
  const spanBottom = span.bbox.yPt + span.bbox.heightPt;
  const coverageOfLast =
    lastSlot.rect.heightPt > 0
      ? Math.max(0, Math.min(spanBottom, lastSlotBottom) - lastSlot.rect.yPt) / lastSlot.rect.heightPt
      : 0;

  if (matchedIndices.length >= 2) {
    // If the highlighter fills most of the final overlapped row and stops right before the next row,
    // advance the end label to the next row boundary (e.g. covering full 10:00 and 11:00 rows -> 10:00–12:00).
    if (coverageOfLast >= 0.65 && lastIdx + 1 < sortedTimeSlots.length) {
      const nextTime = sortedTimeSlots[lastIdx + 1]!.time;
      if (nextTime && nextTime !== startTime) {
        return `${startTime}–${nextTime}`;
      }
    }
    const endTime = lastSlot.time ?? lastSlot.label;
    if (endTime && endTime !== startTime) {
      return `${startTime}–${endTime}`;
    }
  }

  // Single slot: if the highlighter spans >= 60% of the row height, report `[start]–[start+step]`
  if (coverageOfLast >= 0.6) {
    const nextSlotTime = sortedTimeSlots[firstIdx + 1]?.time;
    if (nextSlotTime && nextSlotTime !== startTime) {
      return `${startTime}–${nextSlotTime}`;
    }
    const startMin = parseTimeMinutes(startTime);
    if (startMin !== null) {
      return `${startTime}–${formatMinutesAsTime(startMin + stepMinutes)}`;
    }
  }
  return startTime;
}

/**
 * Joins each clustered ink group and highlighter span to PA-297's deterministic
 * layout regions (`time-slot`, `section`, `day-cell`) and page date.
 */
export function joinInkGroupsWithLayoutRegions(opts: {
  groups: readonly InkStrokeGroup[];
  highlighters: readonly InkHighlighterSpan[];
  regions: readonly InkNotebookLayoutRegion[];
  pageDate: InkNotebookPageDate | null;
}): {
  groups: InkStrokeGroupWithContext[];
  highlighters: InkHighlighterContext[];
} {
  const { groups, highlighters, regions, pageDate } = opts;
  const timeSlots = regions
    .filter((r) => r.kind === 'time-slot')
    .sort((a, b) => a.rect.yPt - b.rect.yPt || a.rect.xPt - b.rect.xPt);
  const sections = regions.filter((r) => r.kind === 'section');
  const dayCells = regions.filter((r) => r.kind === 'day-cell');

  const findBestRegion = (
    bbox: InkNotebookRectPt,
    candidates: readonly InkNotebookLayoutRegion[],
    padPt = 0,
  ): InkNotebookLayoutRegion | null => {
    const cx = bbox.xPt + bbox.widthPt / 2;
    const cy = bbox.yPt + bbox.heightPt / 2;
    let best: InkNotebookLayoutRegion | null = null;
    let bestScore = -1;
    for (const reg of candidates) {
      const target = padPt > 0 ? expandRect(reg.rect, padPt) : reg.rect;
      const ov = rectOverlapArea(bbox, target);
      const containsCenter =
        cx >= target.xPt &&
        cx <= target.xPt + target.widthPt &&
        cy >= target.yPt &&
        cy <= target.yPt + target.heightPt;
      if (ov <= 0 && !containsCenter) continue;
      const boxArea = Math.max(1, bbox.widthPt * bbox.heightPt);
      const regArea = Math.max(1, reg.rect.widthPt * reg.rect.heightPt);
      // Prefer highest overlap ratio, then center containment, then smaller/more-specific region.
      const score = ov / boxArea + (containsCenter ? 0.5 : 0) + 1 / (1 + regArea / 10_000);
      if (score > bestScore) {
        bestScore = score;
        best = reg;
      }
    }
    return best;
  };

  const findBestTimeSlot = (bbox: InkNotebookRectPt): InkNotebookLayoutRegion | null => {
    if (timeSlots.length === 0) return null;
    const cy = bbox.yPt + bbox.heightPt / 2;
    let best: InkNotebookLayoutRegion | null = null;
    let bestScore = -1;

    for (const slot of timeSlots) {
      const expanded = expandRect(slot.rect, 6);
      const hOv = horizontalOverlap(bbox, expanded);
      // PA-297 time-slot regions already span the schedule column width; avoid
      // reaching across column gutters into adjacent sections like `TO DO`.
      if (hOv <= 0) continue;

      const vOv = verticalOverlap(bbox, expanded);
      const slotCy = slot.rect.yPt + slot.rect.heightPt / 2;
      const dy = Math.abs(cy - slotCy);
      if (vOv <= 0 && dy > Math.max(12, slot.rect.heightPt * 0.65)) continue;

      const score = vOv / Math.max(1, bbox.heightPt) + 0.5 - dy / 500;
      if (score > bestScore) {
        bestScore = score;
        best = slot;
      }
    }
    return best;
  };

  // Resolve highlighter context spans
  const highlighterContexts: InkHighlighterContext[] = highlighters.map((span) => {
    const timeRange = inferHighlighterTimeRange(span, timeSlots);
    const sec = findBestRegion(span.bbox, sections, 4);
    const dayCell = findBestRegion(span.bbox, dayCells, 2);
    const parts: string[] = [];
    if (timeRange) parts.push(`time block ${timeRange}`);
    if (sec?.label) parts.push(`highlighted in ${sec.label}`);
    if (dayCell?.date) parts.push(`highlighted on ${dayCell.date}`);
    return {
      span,
      timeRange,
      sectionLabel: sec?.label ?? null,
      dayCellDate: dayCell?.date ?? null,
      description: parts.length > 0 ? parts.join('; ') : null,
    };
  });

  const joinedGroups: InkStrokeGroupWithContext[] = groups.map((group) => {
    const timeSlot = findBestTimeSlot(group.bbox);
    const section = findBestRegion(group.bbox, sections, 4);
    const dayCell = findBestRegion(group.bbox, dayCells, 2);
    const matchingHighlighters = highlighterContexts.filter(
      (hc) => rectOverlapArea(expandRect(group.bbox, 6), hc.span.bbox) > 0,
    );

    const hlTimeRange = matchingHighlighters.find((h) => h.timeRange)?.timeRange ?? null;
    const effectiveDate = dayCell?.date ?? pageDate?.date ?? null;
    const displayDate = formatInkDisplayDate(effectiveDate);

    // Concise context label for `.ink.md` bullet prefix (e.g. `12:00`, `10:00–12:00`, `TO DO`).
    let contextLabel: string | null = null;
    let searchContextLabel: string | null = null;
    if (hlTimeRange) {
      contextLabel = hlTimeRange;
      searchContextLabel = hlTimeRange;
    } else if (timeSlot?.time) {
      contextLabel = timeSlot.time;
      searchContextLabel = `~${timeSlot.time}`;
    } else if (section?.label) {
      contextLabel = section.label;
      searchContextLabel = section.label;
    } else if (dayCell?.date && dayCell.date !== pageDate?.date) {
      contextLabel = dayCell.date;
      searchContextLabel = formatInkDisplayDate(dayCell.date) ?? dayCell.date;
    }

    // Build prompt context string passed to the vision model
    const promptParts: string[] = [];
    if (displayDate && effectiveDate && displayDate !== effectiveDate) {
      promptParts.push(`Page date: ${displayDate} (${effectiveDate})`);
    } else if (effectiveDate) {
      promptParts.push(`Page date: ${effectiveDate}`);
    }
    if (timeSlot?.time) {
      promptParts.push(`schedule row: ${timeSlot.time}`);
    }
    if (section?.label) {
      promptParts.push(`section: ${section.label}`);
    }
    if (dayCell?.date && dayCell.date !== pageDate?.date) {
      promptParts.push(`day cell: ${dayCell.date}`);
    }
    for (const hc of matchingHighlighters) {
      if (hc.description) {
        promptParts.push(hc.description);
      }
    }
    const promptContext = promptParts.length > 0 ? promptParts.join('; ') : 'unstructured planner page';

    // Local context key excludes page date so updating pageDates rewrites `.ink.md`
    // immediately without invalidating cached OCR text for unchanged ink.
    const localContextSig = JSON.stringify({
      t: timeSlot?.time ?? null,
      s: section?.label ?? null,
      hl: hlTimeRange ?? null,
    });
    const contextKey = sha256HexSync(localContextSig).slice(0, 12);

    return {
      group,
      timeSlot,
      section,
      dayCell,
      highlighters: matchingHighlighters,
      effectiveDate,
      displayDate,
      contextLabel,
      searchContextLabel,
      promptContext,
      contextKey,
    };
  });

  return { groups: joinedGroups, highlighters: highlighterContexts };
}

// ---------------------------------------------------------------------------
// 3. Strict LLM JSON Response Schema & Parser (English first, mixed EN + ZH allowed)

export const InkRecognitionLanguage = z.enum(['en', 'zh', 'mixed', 'other']);
export type InkRecognitionLanguage = z.infer<typeof InkRecognitionLanguage>;

export const InkRecognitionLlmGroupItem = z
  .object({
    groupId: z.string().trim().min(1).max(80),
    text: z.string().max(1_000),
    confidence: z.number().finite().min(0).max(1),
    language: InkRecognitionLanguage.optional(),
  })
  .strict();
export type InkRecognitionLlmGroupItem = z.infer<typeof InkRecognitionLlmGroupItem>;

export const InkRecognitionLlmResponse = z
  .object({
    groups: z.array(InkRecognitionLlmGroupItem).max(64),
  })
  .strict();
export type InkRecognitionLlmResponse = z.infer<typeof InkRecognitionLlmResponse>;

export type ParseInkRecognitionResponseResult =
  | { ok: true; items: InkRecognitionLlmGroupItem[] }
  | { ok: false; error: string };

/**
 * Parses and strictly validates the vision model's JSON response against
 * `InkRecognitionLlmResponse`, filtering out unknown `groupId`s and normalizing
 * whitespace. Never logs raw text.
 */
export function parseInkRecognitionLlmResponse(
  rawText: string,
  expectedGroupIds?: ReadonlySet<string>,
): ParseInkRecognitionResponseResult {
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { ok: false, error: 'Model reply did not contain a JSON object.' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    return {
      ok: false,
      error: `Model reply was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const validated = InkRecognitionLlmResponse.safeParse(parsedJson);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const loc = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      error: `Recognition JSON schema validation failed (${loc}${issue?.message ?? 'invalid structure'}).`,
    };
  }

  const seen = new Set<string>();
  const items: InkRecognitionLlmGroupItem[] = [];
  for (const item of validated.data.groups) {
    if (expectedGroupIds && !expectedGroupIds.has(item.groupId)) continue;
    if (seen.has(item.groupId)) continue;
    seen.add(item.groupId);
    const cleanText = item.text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    items.push({
      groupId: item.groupId,
      text: cleanText,
      confidence: Math.round(item.confidence * 1000) / 1000,
      ...(item.language ? { language: item.language } : {}),
    });
  }

  return { ok: true, items };
}

// ---------------------------------------------------------------------------
// 4. `.ink.md` Line Tagging & Search Hit Context Extraction

export const INK_GROUP_MARKER_PREFIX = '<!-- pa-ink:';
const INK_GROUP_MARKER_RE = /\s*<!--\s*pa-ink:([A-Za-z0-9_.:-]+)\s*-->/g;
const INK_GROUP_MARKER_SINGLE_RE = /<!--\s*pa-ink:([A-Za-z0-9_.:-]+)\s*-->/;
const PAGE_HEADING_LOCATION_RE = /^§?(?:(\d{4}(?:-\d{2}(?:-\d{2})?|-W\d{2})?)(?:\s*\([^)]+\))?\s*—\s*)?Page\s+(\d+)$/i;

/** Strips `<!-- pa-ink:... -->` HTML comment tags from snippets for clean display. */
export function stripInkGroupMarkers(text: string): string {
  return text.replace(INK_GROUP_MARKER_RE, '').replace(/\s{2,}/g, ' ').trim();
}

function formatContextForSearchDisplay(rawContext: string | null): string | undefined {
  if (!rawContext) return undefined;
  const trimmed = rawContext.trim();
  if (!trimmed) return undefined;
  if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
    return `~${trimmed}`;
  }
  return trimmed;
}

/**
 * Extracts structured ink notebook search hit metadata (`page`, `groupId`,
 * `date`, `displayDate`, `context`, `matchedText`, `summary`) from an indexed
 * `.ink.md` chunk's `location`, `content`, and user `query`.
 */
export function extractInkSearchMatchFromChunk(opts: {
  location: string;
  content: string;
  query: string;
}): NoteSearchInkMatch | null {
  const locMatch = PAGE_HEADING_LOCATION_RE.exec(opts.location.trim());
  const pageFromLoc = locMatch?.[2] ? Number(locMatch[2]) : null;
  const dateFromLoc = locMatch?.[1] ?? undefined;

  let page = pageFromLoc;
  let date = dateFromLoc;

  const lines = opts.content.split(/\r?\n/);
  if (page === null) {
    for (const rawLine of lines) {
      const head = /^##\s+(.*)$/.exec(rawLine.trim());
      if (!head?.[1]) continue;
      const hm = PAGE_HEADING_LOCATION_RE.exec(head[1].trim());
      if (hm?.[2]) {
        page = Number(hm[2]);
        if (!date && hm[1]) date = hm[1];
        break;
      }
    }
  }
  if (page === null || !Number.isInteger(page) || page < 1) {
    return null;
  }

  // Tokenize query supporting both Latin words and CJK characters
  const queryLower = opts.query.trim().toLowerCase();
  const queryTokens = (queryLower.match(/[\p{Script=Han}]|[\p{L}\p{N}_]+/gu) ?? []).filter(
    (t) => t.length >= 1,
  );

  interface CandidateLine {
    groupId?: string;
    context?: string;
    matchedText: string;
    score: number;
  }

  let bestLine: CandidateLine | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('- ')) continue;
    const markerMatch = INK_GROUP_MARKER_SINGLE_RE.exec(trimmed);
    const groupId = markerMatch?.[1];
    const cleanBody = stripInkGroupMarkers(trimmed.slice(2));
    if (!cleanBody) continue;

    let rawCtx: string | null = null;
    let bodyText = cleanBody;
    const sepIdx = cleanBody.indexOf(' · ');
    if (sepIdx > 0) {
      rawCtx = cleanBody.slice(0, sepIdx).trim();
      bodyText = cleanBody.slice(sepIdx + 3).trim();
    }

    const hayLower = cleanBody.toLowerCase();
    let score = 0;
    if (queryLower && hayLower.includes(queryLower)) {
      score += 100;
    }
    for (const tok of queryTokens) {
      if (hayLower.includes(tok)) score += tok.length >= 2 ? 10 : 4;
    }
    if (groupId) score += 2; // slightly prefer tagged recognized ink lines on tie

    if (score > 0 && (!bestLine || score > bestLine.score)) {
      bestLine = {
        ...(groupId ? { groupId } : {}),
        ...(rawCtx ? { context: formatContextForSearchDisplay(rawCtx) } : {}),
        matchedText: bodyText || cleanBody,
        score,
      };
    }
  }

  // If query matched only the date heading (or a non-bullet line), fall back to first tagged ink line if any
  if (!bestLine) {
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('- ')) continue;
      const markerMatch = INK_GROUP_MARKER_SINGLE_RE.exec(trimmed);
      if (!markerMatch?.[1]) continue;
      const cleanBody = stripInkGroupMarkers(trimmed.slice(2));
      const sepIdx = cleanBody.indexOf(' · ');
      const rawCtx = sepIdx > 0 ? cleanBody.slice(0, sepIdx).trim() : null;
      const bodyText = sepIdx > 0 ? cleanBody.slice(sepIdx + 3).trim() : cleanBody;
      bestLine = {
        groupId: markerMatch[1],
        ...(rawCtx ? { context: formatContextForSearchDisplay(rawCtx) } : {}),
        matchedText: bodyText || cleanBody,
        score: 1,
      };
      break;
    }
  }

  const displayDate = formatInkDisplayDate(date) ?? undefined;
  const summaryParts = [
    displayDate ?? date ?? `Page ${page}`,
    bestLine?.context,
    bestLine?.matchedText,
  ].filter((p): p is string => Boolean(p && p.trim()));

  return {
    page,
    ...(bestLine?.groupId ? { groupId: bestLine.groupId } : {}),
    ...(date ? { date } : {}),
    ...(displayDate ? { displayDate } : {}),
    ...(bestLine?.context ? { context: bestLine.context } : {}),
    ...(bestLine?.matchedText ? { matchedText: bestLine.matchedText.slice(0, 300) } : {}),
    ...(summaryParts.length > 0 ? { summary: summaryParts.join(' · ').slice(0, 400) } : {}),
  };
}

// ---------------------------------------------------------------------------
// 5. Recognition API DTOs

export const InkRecognitionState = z.enum(['off', 'idle', 'running', 'error']);
export type InkRecognitionState = z.infer<typeof InkRecognitionState>;

export const InkRecognitionStatusResponse = z.object({
  vaultId: z.string(),
  enabled: z.boolean(),
  configured: z.boolean(),
  modelId: z.string().nullable(),
  modelLabel: z.string().nullable(),
  providerLabel: z.string().nullable(),
  providerBaseUrl: z.string().nullable(),
  state: InkRecognitionState,
  pendingPages: z.number().int().nonnegative(),
  recognizedPages: z.number().int().nonnegative(),
  recognizedGroups: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
});
export type InkRecognitionStatusResponse = z.infer<typeof InkRecognitionStatusResponse>;

export const InkRecognizedGroupDto = z.object({
  groupId: z.string(),
  strokeIds: z.array(z.string()),
  bbox: z.object({
    xPt: z.number(),
    yPt: z.number(),
    widthPt: z.number(),
    heightPt: z.number(),
  }),
  lineIndex: z.number().int().nonnegative(),
  wordIndex: z.number().int().nonnegative(),
  text: z.string(),
  confidence: z.number().min(0).max(1),
  language: InkRecognitionLanguage.optional(),
  contextLabel: z.string().nullable(),
  effectiveDate: z.string().nullable(),
  highlighterContext: z.string().nullable().optional(),
});
export type InkRecognizedGroupDto = z.infer<typeof InkRecognizedGroupDto>;

export const InkNotebookPageRecognitionResponse = z.object({
  notebookPath: z.string(),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  enabled: z.boolean(),
  groups: z.array(InkRecognizedGroupDto),
  updatedAt: z.string().nullable(),
});
export type InkNotebookPageRecognitionResponse = z.infer<typeof InkNotebookPageRecognitionResponse>;

export const ConvertInkToTextRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().trim().min(1).max(64).optional(),
  strokeIds: z.array(z.string().min(1).max(80)).min(1).max(2_000),
});
export type ConvertInkToTextRequest = z.infer<typeof ConvertInkToTextRequest>;

export const ConvertInkToTextResponse = z.object({
  ok: z.literal(true),
  text: z.string(),
  confidence: z.number().min(0).max(1),
  language: InkRecognitionLanguage.optional(),
  bbox: z.object({
    xPt: z.number(),
    yPt: z.number(),
    widthPt: z.number(),
    heightPt: z.number(),
  }),
  fromCache: z.boolean(),
});
export type ConvertInkToTextResponse = z.infer<typeof ConvertInkToTextResponse>;
